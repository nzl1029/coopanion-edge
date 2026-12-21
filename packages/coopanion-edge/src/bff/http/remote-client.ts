import {
  Agent as HttpAgent,
  request as httpRequest,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import { Agent as HttpsAgent, request as httpsRequest } from 'node:https';
import { connect as netConnect } from 'node:net';
import type { Duplex } from 'node:stream';
import { connect as tlsConnect } from 'node:tls';
import type { EventEnvelope } from 'cortico/core/types.ts';
import type { PersistedEdgeState } from '../../core/edge-state.ts';
import { buildStrictTlsOptions, type TlsTrustConfig } from '../../core/ws-client.ts';
import {
  CORTICO_AUTH_HEADER,
  mergeCookieHeader,
  type RemoteWebUiAuthSession,
} from '../remote-auth.ts';
import { normalizeProxyOrigin, resolveSafeRemoteUrl, sendJson } from './security.ts';

export const REMOTE_FETCH_TIMEOUT_MS = 30_000;
export const FAST_BOOT_TIMEOUT_MS = 5_000;

export interface RemoteProxyDeps {
  getRemoteCoreUrl: () => string | null;
  getTlsConfig?: () => TlsTrustConfig | undefined;
  getPairingToken?: () => string | null;
  resolveLanguageHeader?: (req?: IncomingMessage) => string | undefined;
  authSession?: RemoteWebUiAuthSession;
  onAuthBlocked?: () => void;
  stripUpstreamSetCookie?: boolean;
}

export interface RemoteJsonResult<T = unknown> {
  ok: boolean;
  status: number;
  body: T;
  headers?: Record<string, string | string[] | undefined>;
}

/**
 * 面向单个远端 Core 的统一 HTTP/WS 客户端：
 * - 独立 Keep-Alive `http.Agent` / `https.Agent`，关闭或配置变更时 `destroy()`，避免连接与 Cookie 残留；
 * - 强制走 `resolveSafeRemoteUrl`（内部调用 `joinRemoteUrl`），严格保留定向代理路径前缀；
 * - 严格 TLS 校验 + 401 `X-Cortico-Auth` 并发合并自动登录重试。
 */
export class RemoteCoreClient {
  private readonly deps: RemoteProxyDeps;
  private readonly httpAgent: HttpAgent;
  private readonly httpsAgent: HttpsAgent;
  private destroyed = false;

  constructor(deps: RemoteProxyDeps, opts: { keepAlive?: boolean; maxSockets?: number } = {}) {
    this.deps = deps;
    const keepAlive = opts.keepAlive !== false;
    const maxSockets = opts.maxSockets ?? 16;
    this.httpAgent = new HttpAgent({ keepAlive, maxSockets });
    this.httpsAgent = new HttpsAgent({ keepAlive, maxSockets });
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.httpAgent.destroy();
    this.httpsAgent.destroy();
  }

  async fetchJson<T = unknown>(
    method: string,
    path: string,
    body?: Record<string, unknown>,
    language?: string,
    timeoutMs = REMOTE_FETCH_TIMEOUT_MS,
    retriedAuth = false,
  ): Promise<RemoteJsonResult<T>> {
    const base = this.deps.getRemoteCoreUrl();
    if (!base) {
      return { ok: false, status: 503, body: { error: 'Remote Core URL is not configured.' } as T };
    }
    const url = resolveSafeRemoteUrl(path, base);
    if (!url) {
      return { ok: false, status: 400, body: { error: 'Invalid proxy path' } as T };
    }
    const authSession = this.deps.authSession;
    if (authSession && !authSession.getCookieHeader() && authSession.hasPassword() && !authSession.isAuthBlocked()) {
      await authSession.ensureLoggedIn(Math.min(timeoutMs, 6_000));
    }
    const headers: Record<string, string> = {
      accept: 'application/json',
    };
    const lang = language ?? this.deps.resolveLanguageHeader?.();
    if (lang) headers['x-cortico-language'] = lang;
    const edgeToken = this.deps.getPairingToken?.();
    if (edgeToken) headers['x-coopanion-edge-token'] = edgeToken;
    const sessionCookie = authSession?.getCookieHeader() ?? null;
    if (sessionCookie) headers.cookie = sessionCookie;
    const payload = body !== undefined ? Buffer.from(JSON.stringify(body), 'utf8') : undefined;
    if (payload) {
      headers['content-type'] = 'application/json; charset=utf-8';
      headers['content-length'] = String(payload.byteLength);
    }

    const isHttps = url.protocol === 'https:';
    let tlsOpts: Record<string, unknown> = {};
    if (isHttps) {
      try {
        tlsOpts = buildStrictTlsOptions(this.deps.getTlsConfig?.());
      } catch (err) {
        return {
          ok: false,
          status: 502,
          body: { error: `TLS configuration error: ${err instanceof Error ? err.message : String(err)}` } as T,
        };
      }
    }
    const reqFn = isHttps ? httpsRequest : httpRequest;
    const agent = isHttps
      ? (Object.keys(tlsOpts).length > 0 ? undefined : this.httpsAgent)
      : this.httpAgent;

    const result = await new Promise<{
      ok: boolean;
      status: number;
      body: T;
      headers?: Record<string, string | string[] | undefined>;
      authRequired: boolean;
    }>((resolve) => {
      const req = reqFn(
        url,
        {
          method,
          headers,
          timeout: timeoutMs,
          ...(agent ? { agent } : {}),
          ...tlsOpts,
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () => {
            const status = res.statusCode ?? 502;
            const raw = Buffer.concat(chunks).toString('utf8');
            let parsed: unknown = raw;
            try {
              parsed = raw ? JSON.parse(raw) : {};
            } catch { /* non-JSON body */ }
            const authRequired = status === 401 && res.headers[CORTICO_AUTH_HEADER] !== undefined;
            resolve({
              ok: status >= 200 && status < 300,
              status,
              body: parsed as T,
              headers: res.headers,
              authRequired,
            });
          });
        },
      );
      req.on('timeout', () => {
        req.destroy(new Error(`Remote Core timed out after ${timeoutMs}ms`));
      });
      req.on('error', (err) => {
        resolve({
          ok: false,
          status: 502,
          body: { error: `Remote Core unreachable: ${err.message}` } as T,
          authRequired: false,
        });
      });
      if (payload) req.write(payload);
      req.end();
    });

    if (result.authRequired && authSession) {
      authSession.markAuthRequired();
      if (!retriedAuth && authSession.hasPassword()) {
        const loggedIn = await authSession.ensureLoggedIn(Math.min(timeoutMs, 6_000));
        if (loggedIn) {
          return this.fetchJson<T>(method, path, body, language, timeoutMs, true);
        }
      }
      this.deps.onAuthBlocked?.();
    }

    return { ok: result.ok, status: result.status, body: result.body, headers: result.headers };
  }

  async proxyHttp(
    req: IncomingMessage,
    res: ServerResponse,
    pathAndQuery: string,
    options: { streaming?: boolean; timeoutMs?: number } = {},
    retriedAuth = false,
  ): Promise<void> {
    const base = this.deps.getRemoteCoreUrl();
    if (!base) {
      sendJson(res, 503, { error: 'Remote Core URL not configured.' });
      return;
    }
    const url = resolveSafeRemoteUrl(pathAndQuery, base);
    if (!url) {
      sendJson(res, 400, { error: 'Invalid proxy path' });
      return;
    }
    const authSession = this.deps.authSession;
    if (authSession && !authSession.getCookieHeader() && authSession.hasPassword() && !authSession.isAuthBlocked()) {
      await authSession.ensureLoggedIn(6_000);
    }
    const headers: Record<string, string | string[] | undefined> = { ...req.headers };
    delete headers.host;
    delete headers.authorization;
    delete headers['x-coopanion-edge-token'];
    const edgeToken = this.deps.getPairingToken?.();
    if (edgeToken) headers['x-coopanion-edge-token'] = edgeToken;
    if (headers.origin !== undefined) {
      headers.origin = normalizeProxyOrigin(headers.origin, req.headers.host, url);
    }
    const mergedCookie = mergeCookieHeader(headers.cookie, authSession?.getCookieHeader() ?? null);
    if (mergedCookie) {
      headers.cookie = mergedCookie;
    }

    const isHttps = url.protocol === 'https:';
    let tlsOpts: Record<string, unknown> = {};
    if (isHttps) {
      try {
        tlsOpts = buildStrictTlsOptions(this.deps.getTlsConfig?.());
      } catch (err) {
        sendJson(res, 502, { error: `TLS configuration error: ${err instanceof Error ? err.message : String(err)}` });
        return;
      }
    }
    const reqFn = isHttps ? httpsRequest : httpRequest;
    const agent = options.streaming
      ? undefined
      : isHttps
        ? (Object.keys(tlsOpts).length > 0 ? undefined : this.httpsAgent)
        : this.httpAgent;
    const reqTimeout = options.streaming ? undefined : (options.timeoutMs ?? REMOTE_FETCH_TIMEOUT_MS);
    const methodUpper = (req.method || 'GET').toUpperCase();
    const canRetryOn401 = !retriedAuth && (methodUpper === 'GET' || methodUpper === 'HEAD');

    const outcome = await new Promise<'done' | 'retry-auth'>((resolve) => {
      let settled = false;
      const finish = (val: 'done' | 'retry-auth') => {
        if (settled) return;
        settled = true;
        resolve(val);
      };

      const upstream = reqFn(
        url,
        {
          method: req.method,
          headers,
          ...(agent ? { agent } : {}),
          ...(reqTimeout ? { timeout: reqTimeout } : {}),
          ...tlsOpts,
        },
        (upRes) => {
          const isAuthChallenge = upRes.statusCode === 401 && upRes.headers[CORTICO_AUTH_HEADER] !== undefined;
          if (isAuthChallenge && authSession) {
            authSession.markAuthRequired();
            if (canRetryOn401 && authSession.hasPassword()) {
              upRes.resume();
              finish('retry-auth');
              return;
            }
            this.deps.onAuthBlocked?.();
          }
          const outHeaders: Record<string, string | string[] | undefined> = { ...upRes.headers };
          if (isAuthChallenge) {
            delete outHeaders[CORTICO_AUTH_HEADER];
          }
          if (this.deps.stripUpstreamSetCookie) {
            delete outHeaders['set-cookie'];
          }
          if (options.streaming) {
            outHeaders['x-accel-buffering'] = 'no';
            outHeaders['cache-control'] = 'no-cache, no-transform';
          }
          res.writeHead(upRes.statusCode ?? 502, outHeaders);
          if (options.streaming) {
            res.flushHeaders();
          }
          upRes.pipe(res);
          upRes.on('end', () => finish('done'));
          upRes.on('close', () => finish('done'));
          upRes.on('error', () => {
            if (!res.writableEnded) res.end();
            finish('done');
          });
        },
      );
      if (reqTimeout) {
        upstream.on('timeout', () => {
          upstream.destroy(new Error(`Remote Core timed out after ${reqTimeout}ms`));
        });
      }
      res.on('close', () => {
        if (!res.writableEnded) {
          upstream.destroy();
        }
        finish('done');
      });
      upstream.on('error', (err) => {
        if (!res.headersSent) {
          sendJson(res, 502, { error: `Remote Core proxy error: ${err.message}` });
        } else if (!res.writableEnded) {
          res.end();
        }
        finish('done');
      });
      if (methodUpper === 'GET' || methodUpper === 'HEAD') {
        upstream.end();
      } else {
        req.pipe(upstream);
      }
    });

    if (outcome === 'retry-auth' && authSession) {
      const loggedIn = await authSession.ensureLoggedIn(6_000);
      if (loggedIn && !res.headersSent && !res.writableEnded) {
        await this.proxyHttp(req, res, pathAndQuery, options, true);
        return;
      }
      this.deps.onAuthBlocked?.();
      if (!res.headersSent && !res.writableEnded) {
        sendJson(res, 401, { error: authSession.getStatus().error || '远端 WebUI 需要密码登录' });
      }
    }
  }

  proxyUpgrade(
    req: IncomingMessage,
    clientSocket: Duplex,
    head: Buffer,
    rawUrl: string,
  ): void {
    const base = this.deps.getRemoteCoreUrl();
    if (!base) {
      clientSocket.end('HTTP/1.1 503 Service Unavailable\r\n\r\n');
      return;
    }
    const target = resolveSafeRemoteUrl(rawUrl, base);
    if (!target) {
      clientSocket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
      return;
    }
    const isHttps = target.protocol === 'https:';
    const port = Number(target.port || (isHttps ? 443 : 80));
    let tlsOpts: Record<string, unknown> = {};
    if (isHttps) {
      try {
        tlsOpts = buildStrictTlsOptions(this.deps.getTlsConfig?.());
      } catch {
        clientSocket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
        return;
      }
    }

    const authSession = this.deps.authSession;
    const connectUpstream = () => {
      if (clientSocket.destroyed) return;
      if (authSession?.isAuthBlocked()) {
        clientSocket.end('HTTP/1.1 401 Unauthorized\r\n\r\n');
        return;
      }
      const onConnect = (upSocket: Duplex) => {
        const sessionCookie = authSession?.getCookieHeader() ?? null;
        let raw = `${req.method || 'GET'} ${target.pathname}${target.search} HTTP/${req.httpVersion || '1.1'}\r\n`;
        let existingCookie: string | undefined;
        for (let i = 0; i < req.rawHeaders.length; i += 2) {
          const k = req.rawHeaders[i]!;
          let v = req.rawHeaders[i + 1] ?? '';
          const lower = k.toLowerCase();
          if (lower === 'host') v = target.host;
          else if (lower === 'origin') {
            const normalized = normalizeProxyOrigin(v, req.headers.host, target);
            v = typeof normalized === 'string' ? normalized : v;
          } else if (lower === 'cookie') {
            existingCookie = existingCookie ? `${existingCookie}; ${v}` : v;
            continue;
          }
          raw += `${k}: ${v}\r\n`;
        }
        const mergedCookie = mergeCookieHeader(existingCookie, sessionCookie);
        if (mergedCookie) {
          raw += `Cookie: ${mergedCookie}\r\n`;
        }
        raw += '\r\n';
        upSocket.write(raw);
        if (head && head.length > 0) upSocket.write(head);
        upSocket.pipe(clientSocket);
        clientSocket.pipe(upSocket);
      };

      const upSocket: Duplex = isHttps
        ? tlsConnect({ host: target.hostname, port, servername: target.hostname, ...tlsOpts }, () => onConnect(upSocket))
        : netConnect({ host: target.hostname, port }, () => onConnect(upSocket));

      upSocket.on('error', () => {
        if (!clientSocket.destroyed) clientSocket.destroy();
      });
      clientSocket.on('error', () => {
        if (!upSocket.destroyed) upSocket.destroy();
      });
    };

    if (authSession && !authSession.getCookieHeader() && authSession.hasPassword() && !authSession.isAuthBlocked()) {
      void authSession.ensureLoggedIn(6_000).then(() => connectUpstream());
    } else {
      connectUpstream();
    }
  }
}

// ---------------------------------------------------------------------------
// 一次性短调用辅助函数（内部复用 RemoteCoreClient，替代旧 remote-http.ts）
// ---------------------------------------------------------------------------

type RemoteCoreStateSlice = Pick<PersistedEdgeState, 'remoteCoreUrl' | 'pinnedSha256' | 'caPath'> & {
  pairingToken?: string;
};

async function requestRemoteCoreJson<T>(
  state: RemoteCoreStateSlice,
  method: 'GET' | 'POST',
  pathAndQuery: string,
  body: Record<string, unknown> | undefined,
  timeoutMs: number,
  authSession?: RemoteWebUiAuthSession,
): Promise<T | null> {
  if (!state.remoteCoreUrl) return null;
  const client = new RemoteCoreClient(
    {
      getRemoteCoreUrl: () => state.remoteCoreUrl,
      getTlsConfig: () =>
        state.pinnedSha256 || state.caPath
          ? { pinnedSha256: state.pinnedSha256, caPath: state.caPath }
          : undefined,
      getPairingToken: () => state.pairingToken?.trim() || null,
      authSession,
    },
    { keepAlive: false },
  );
  try {
    const res = await client.fetchJson<T>(method, pathAndQuery, body, undefined, timeoutMs);
    if (!res.ok) return null;
    if (typeof res.body === 'string') {
      try {
        return JSON.parse(res.body) as T;
      } catch {
        return null;
      }
    }
    return res.body;
  } catch {
    return null;
  } finally {
    client.destroy();
  }
}

export async function fetchRemoteCoreJson<T>(
  state: RemoteCoreStateSlice,
  pathAndQuery: string,
  timeoutMs = 6_000,
  authSession?: RemoteWebUiAuthSession,
): Promise<T | null> {
  return requestRemoteCoreJson<T>(state, 'GET', pathAndQuery, undefined, timeoutMs, authSession);
}

export async function postRemoteCoreJson<T>(
  state: RemoteCoreStateSlice,
  pathAndQuery: string,
  body: Record<string, unknown>,
  timeoutMs = 8_000,
  authSession?: RemoteWebUiAuthSession,
): Promise<T | null> {
  return requestRemoteCoreJson<T>(state, 'POST', pathAndQuery, body, timeoutMs, authSession);
}

export async function fetchRecentDevicePetEvents(
  state: Pick<PersistedEdgeState, 'remoteCoreUrl' | 'pinnedSha256' | 'caPath'>,
  authSession?: RemoteWebUiAuthSession,
): Promise<EventEnvelope[]> {
  const parsed = await fetchRemoteCoreJson<{ events?: EventEnvelope[] }>(
    state,
    '/api/events?source=desktop-pet&limit=200&archive=1',
    8_000,
    authSession,
  );
  if (!parsed || !Array.isArray(parsed.events) || parsed.events.length === 0) return [];
  return parsed.events;
}

export interface RemoteStatusSnapshot {
  modelReady: boolean;
  displayName: string | null;
  petUid: string | null;
}

export async function fetchRemoteStatus(
  state: Pick<PersistedEdgeState, 'remoteCoreUrl' | 'pinnedSha256' | 'caPath'>,
  authSession?: RemoteWebUiAuthSession,
): Promise<RemoteStatusSnapshot> {
  const parsed = await fetchRemoteCoreJson<{
    modelConnection?: { ready?: boolean; connected?: boolean } | null;
    displayName?: unknown;
    botName?: unknown;
    name?: unknown;
    petUid?: unknown;
  }>(
    state,
    '/api/status',
    6_000,
    authSession,
  );
  const modelReady = parsed?.modelConnection?.ready === true || parsed?.modelConnection?.connected === true;
  const displayName =
    (typeof parsed?.displayName === 'string' && parsed.displayName.trim())
    || (typeof parsed?.botName === 'string' && parsed.botName.trim())
    || (typeof parsed?.name === 'string' && parsed.name.trim())
    || null;
  const petUid = typeof parsed?.petUid === 'string' && parsed.petUid.trim() ? parsed.petUid.trim() : null;
  return { modelReady, displayName, petUid };
}

export async function fetchRemoteBotDisplayName(
  state: Pick<PersistedEdgeState, 'remoteCoreUrl' | 'pinnedSha256' | 'caPath'>,
  authSession?: RemoteWebUiAuthSession,
): Promise<string | null> {
  const status = await fetchRemoteStatus(state, authSession);
  return status.displayName;
}

export async function checkRemoteModelReady(
  state: Pick<PersistedEdgeState, 'remoteCoreUrl' | 'pinnedSha256' | 'caPath'>,
  authSession?: RemoteWebUiAuthSession,
): Promise<boolean> {
  const status = await fetchRemoteStatus(state, authSession);
  return status.modelReady;
}

export async function triggerRemoteSelfUpdate(
  state: RemoteCoreStateSlice,
  targetTag: string,
  authSession?: RemoteWebUiAuthSession,
): Promise<{ ok: boolean; status?: string; targetTag?: string; serverVersion?: string; error?: string } | null> {
  return postRemoteCoreJson(
    state,
    '/api/webui/providers/world%3Aremote-hub/panels/diagnostics/triggerUpdate',
    { args: [targetTag] },
    10_000,
    authSession,
  );
}
