import { existsSync, readFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { dirname, resolve } from 'node:path';
import type { Duplex } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { LOCAL_BLOB_HANDLE_RE } from '../../core/proxy-host.ts';
import type { EdgeBffOptions } from '../bff.ts';
import {
  FAST_BOOT_TIMEOUT_MS,
  REMOTE_FETCH_TIMEOUT_MS,
  RemoteCoreClient,
} from '../http/remote-client.ts';
import {
  isLoopbackOriginAllowed,
  isValidRequestPath,
  safeDecodeURIComponent,
  sendJson,
} from '../http/security.ts';
import { serveStaticAsset } from '../http/static-assets.ts';
import { tryHandleBootRoutes } from './routes/boot-routes.ts';
import { tryHandleExtensionRoutes } from './routes/extension-routes.ts';
import { tryHandleLocalPanelRoutes } from './routes/local-panel-routes.ts';
import { tryHandleWorldConfigRoutes } from './routes/world-config-routes.ts';
import type { PetRouteContext } from './types.ts';

const FAST_BOOT_PATHS = new Set([
  '/api/capabilities',
  '/api/webui/manifest',
  '/api/webui/lamps',
  '/api/status',
  '/api/theme',
  '/api/config',
]);

/**
 * 单宠 BFF 路由分发器：
 * - 持有独立的 `RemoteCoreClient`（Keep-Alive 连接池 + 自动剥离上游 `Set-Cookie`）；
 * - 将启动引导、本机面板、扩展市场与 World 配置按职责拆分为 4 组薄路由模块。
 */
export class PetBffRouter {
  readonly opts: EdgeBffOptions;
  readonly remoteClient: RemoteCoreClient;
  private readonly localWss: WebSocketServer;
  private readonly layoutState: { value: Record<string, unknown> | null } = { value: null };
  private readonly routeCtx: PetRouteContext;

  constructor(opts: EdgeBffOptions) {
    this.opts = opts;
    this.localWss = new WebSocketServer({ noServer: true });
    this.remoteClient = new RemoteCoreClient({
      getRemoteCoreUrl: () => this.opts.getRemoteCoreUrl(),
      getTlsConfig: () => this.opts.getTlsConfig?.(),
      getPairingToken: () => this.opts.getPairingToken?.() ?? null,
      resolveLanguageHeader: (req) => this.resolveLanguageHeader(req),
      authSession: this.opts.remoteAuth,
      onAuthBlocked: () => this.opts.onDegradedBoot?.(),
      stripUpstreamSetCookie: true,
    });
    this.routeCtx = {
      opts: this.opts,
      remoteClient: this.remoteClient,
      isKnownOffline: () => this.isKnownOffline(),
      getLocalCapabilities: () => this.getLocalCapabilities(),
      mergeCapabilities: (remoteCaps) => this.mergeCapabilities(remoteCaps),
      resolveLanguageHeader: (req) => this.resolveLanguageHeader(req),
      readLogs: (tailLines) => this.readLogs(tailLines),
    };
  }

  dispose(): void {
    this.remoteClient.destroy();
    try {
      this.localWss.close();
    } catch { /* ignore */ }
  }

  private getLocalCapabilities(): Record<string, boolean> {
    const caps: Record<string, boolean> = {
      worlds: true,
      worldActivation: true,
      worldVisibility: true,
    };
    if (this.opts.handleLocalMarketRequest) {
      caps.extensions = true;
    }
    return caps;
  }

  private mergeCapabilities(remoteCaps: unknown): Record<string, boolean> {
    const base: Record<string, boolean> = {};
    if (remoteCaps && typeof remoteCaps === 'object' && !Array.isArray(remoteCaps)) {
      for (const [k, v] of Object.entries(remoteCaps as Record<string, unknown>)) {
        if (typeof v === 'boolean') base[k] = v;
      }
    }
    return { ...base, ...this.getLocalCapabilities() };
  }

  private isKnownOffline(): boolean {
    if (this.opts.remoteAuth?.isAuthBlocked()) return true;
    return typeof this.opts.isHubConnected === 'function' && !this.opts.isHubConnected();
  }

  private resolveLanguageHeader(req?: IncomingMessage): string | undefined {
    const fromReq = req?.headers['x-cortico-language'];
    if (typeof fromReq === 'string' && fromReq.trim()) return fromReq.trim();
    const fromCfg = this.opts.getLocalCompanionConfig?.().language;
    if (typeof fromCfg === 'string' && fromCfg.trim()) return fromCfg.trim();
    return undefined;
  }

  private readLogs(tailLines = 200): string[] {
    if (this.opts.readLocalLogs) return this.opts.readLocalLogs(tailLines);
    if (this.opts.logFilePath && existsSync(this.opts.logFilePath)) {
      const lines = readFileSync(this.opts.logFilePath, 'utf8').split(/\r?\n/).filter(Boolean);
      return lines.slice(-tailLines);
    }
    return [];
  }

  async handleRequest(
    req: IncomingMessage,
    res: ServerResponse,
    host: string,
    port: number,
  ): Promise<void> {
    if (!isLoopbackOriginAllowed(req, port)) {
      sendJson(res, 403, { error: 'Forbidden cross-origin request to Edge BFF' });
      return;
    }

    const rawUrl = req.url || '/';
    if (!isValidRequestPath(rawUrl)) {
      sendJson(res, 400, { error: 'Invalid request path' });
      return;
    }

    const expectedOrigin = `http://${host}:${port}`;
    let url: URL;
    try {
      url = new URL(rawUrl, expectedOrigin);
    } catch {
      sendJson(res, 400, { error: 'Invalid request path' });
      return;
    }
    if (url.origin !== expectedOrigin) {
      sendJson(res, 400, { error: 'Invalid request path' });
      return;
    }
    const pathname = url.pathname;
    const method = (req.method || 'GET').toUpperCase();

    // 0. 语言同步引导页
    if (method === 'GET' && pathname === '/_edge/bootstrap-lang') {
      const rawLang = (url.searchParams.get('lang') || '').trim();
      const rawNext = (url.searchParams.get('next') || '/').trim();
      const safeNext = rawNext.startsWith('/') && !rawNext.startsWith('//') ? rawNext : '/';
      const html = `<!doctype html><html><head><meta charset="utf-8"><script>try{var l=${JSON.stringify(rawLang)};if(l)localStorage.setItem('cortico.console.language',l);}catch(e){}location.replace(${JSON.stringify(safeNext)}+location.hash);</script></head><body></body></html>`;
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        'content-security-policy': "frame-ancestors 'self' http://127.0.0.1:* http://localhost:* http://[::1]:*",
      });
      res.end(html);
      return;
    }

    // 0b. 本机控制台静态页（`/coopanion/`）
    if ((method === 'GET' || method === 'HEAD') && (pathname === '/coopanion' || pathname.startsWith('/coopanion/'))) {
      const routerDir = dirname(fileURLToPath(import.meta.url));
      const consoleDir = resolve(routerDir, '..', '..', '..', '..', '..', 'build', 'console');
      if (pathname === '/coopanion') {
        res.writeHead(302, { location: '/coopanion/' + url.search });
        res.end();
        return;
      }
      const rel = safeDecodeURIComponent(pathname.slice('/coopanion/'.length));
      if (rel === null) {
        sendJson(res, 400, { error: 'Invalid URL encoding' });
        return;
      }
      const served = await serveStaticAsset(req, res, consoleDir, rel || 'index.html', {
        cacheControl: 'no-store',
        extraHeaders: {
          'content-security-policy': "frame-ancestors 'self' http://127.0.0.1:* http://localhost:* http://[::1]:*",
        },
      });
      if (served) return;
    }

    // 1. 本机桌宠/形象包静态路由与本机 WebUI 资源
    if (pathname.startsWith('/figure-frame') || pathname.startsWith('/packs/') || pathname.startsWith('/web/')) {
      if (this.opts.handleLocalStatic && (await this.opts.handleLocalStatic(req, res))) {
        return;
      }
    }
    if (pathname.startsWith('/assets/edge-local/') && this.opts.handleLocalAsset) {
      if (this.opts.handleLocalAsset(pathname, res)) {
        return;
      }
    }

    // 2. 四组薄路由模块顺序分发
    if (await tryHandleBootRoutes(this.routeCtx, req, res, url, method)) return;
    if (await tryHandleLocalPanelRoutes(this.routeCtx, req, res, url, method)) return;
    if (await tryHandleExtensionRoutes(this.routeCtx, req, res, url, method)) return;
    if (await tryHandleWorldConfigRoutes(this.routeCtx, req, res, url, method, this.layoutState)) return;

    // 2.5 本机暂存的本地事件附件直出（edge-local:<sha256>），未命中返回 404 不透传远端
    if (pathname === '/api/blob' && (method === 'GET' || method === 'HEAD')) {
      const handle = url.searchParams.get('handle') ?? '';
      if (handle.startsWith('edge-local:')) {
        const blob = LOCAL_BLOB_HANDLE_RE.test(handle) ? (this.opts.getLocalBlob?.(handle) ?? null) : null;
        if (!blob) {
          res.writeHead(404, {
            'content-type': 'application/json; charset=utf-8',
            'x-content-type-options': 'nosniff',
          });
          res.end(method === 'HEAD' ? undefined : JSON.stringify({ error: 'Local blob not found' }));
          return;
        }
        res.writeHead(200, {
          'content-type': blob.mime,
          'content-length': String(blob.bytes.byteLength),
          'content-security-policy': 'sandbox',
          'x-content-type-options': 'nosniff',
          'cache-control': 'private, max-age=31536000, immutable',
        });
        res.end(method === 'HEAD' ? undefined : blob.bytes);
        return;
      }
    }

    // 3. 零缓冲 SSE / 流式透传
    if (pathname === '/api/events/stream' || pathname.startsWith('/api/sessions/')) {
      await this.remoteClient.proxyHttp(req, res, url.pathname + url.search, { streaming: true });
      return;
    }

    // 4. 默认透明反向代理到远端 Core，并自动附带远端 WebUI 登录态 Cookie
    await this.remoteClient.proxyHttp(req, res, url.pathname + url.search, {
      timeoutMs: FAST_BOOT_PATHS.has(pathname) ? FAST_BOOT_TIMEOUT_MS : REMOTE_FETCH_TIMEOUT_MS,
    });
  }

  handleUpgrade(
    req: IncomingMessage,
    clientSocket: Duplex,
    head: Buffer,
    host: string,
    port: number,
  ): void {
    if (!isLoopbackOriginAllowed(req, port)) {
      clientSocket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
      return;
    }
    const rawUrl = req.url || '/';
    if (!isValidRequestPath(rawUrl)) {
      clientSocket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
      return;
    }

    if (this.opts.handleLocalPanelStream) {
      let parsedWsUrl: URL | null = null;
      try {
        parsedWsUrl = new URL(rawUrl, `http://${host}:${port}`);
      } catch { /* fall through */ }
      const streamMatch = parsedWsUrl?.pathname.match(/^\/ws\/providers\/([^/]+)\/panels\/([^/]+)$/);
      if (streamMatch) {
        const pageId = safeDecodeURIComponent(streamMatch[1]);
        const panelId = safeDecodeURIComponent(streamMatch[2]);
        const isLocalWorld =
          pageId?.startsWith('world:') && this.opts.listLocalWorlds().some((w) => `world:${w.id}` === pageId);
        if (pageId && panelId && isLocalWorld) {
          const lang = parsedWsUrl?.searchParams.get('language') ?? this.resolveLanguageHeader(req);
          this.localWss.handleUpgrade(req, clientSocket, head, (ws) => {
            const ok = this.opts.handleLocalPanelStream?.(pageId, panelId, ws, lang);
            if (!ok) {
              try { ws.close(1008, 'Panel stream unavailable'); } catch { /* ignore */ }
            }
          });
          return;
        }
      }
    }

    this.remoteClient.proxyUpgrade(req, clientSocket, head, rawUrl);
  }
}
