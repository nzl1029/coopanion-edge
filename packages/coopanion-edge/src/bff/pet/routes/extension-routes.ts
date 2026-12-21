import type { IncomingMessage, ServerResponse } from 'node:http';
import type { InstallChoice } from '../../bff.ts';
import { FAST_BOOT_TIMEOUT_MS } from '../../http/remote-client.ts';
import { readJsonBody, safeDecodeURIComponent, sendJson } from '../../http/security.ts';
import type { PetRouteContext } from '../types.ts';

const EDGE_BUILTIN_WORLD_IDS = ['desktop-pet'];

const LOCAL_MARKET_PATHS = new Set([
  '/api/extensions/search',
  '/api/extensions/package',
  '/api/extensions/registry',
  '/api/extensions/index-base',
  '/api/extensions/github',
  '/api/extensions/github/login',
  '/api/extensions/github/logout',
  '/api/extensions/vote',
  '/api/extensions/comments',
  '/api/extensions/check',
]);

/**
 * 解析 `remote:<pkg>`、`<pkg>@remote`、`<pkg> #remote` 这类语法糖（3.2.3 节）。
 */
export function parseInstallSpecModifier(rawSpec: string): { spec: string; forceRemote: boolean } {
  const trimmed = rawSpec.trim();
  if (/^remote:/i.test(trimmed)) {
    return { spec: trimmed.slice('remote:'.length).trim(), forceRemote: true };
  }
  if (/\s+#remote$/i.test(trimmed)) {
    return { spec: trimmed.replace(/\s+#remote$/i, '').trim(), forceRemote: true };
  }
  if (/@remote$/i.test(trimmed)) {
    return { spec: trimmed.slice(0, -'@remote'.length).trim(), forceRemote: true };
  }
  return { spec: trimmed, forceRemote: false };
}

async function handleAggregatedExtensions(
  ctx: PetRouteContext,
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
): Promise<void> {
  const offline = ctx.isKnownOffline();
  const remoteRes = offline
    ? { ok: false, status: 503, body: null }
    : await ctx.remoteClient.fetchJson('GET', pathname, undefined, ctx.resolveLanguageHeader(req), FAST_BOOT_TIMEOUT_MS);

  const degraded = !remoteRes.ok;
  const bodyObj =
    remoteRes.ok && remoteRes.body && typeof remoteRes.body === 'object' && !Array.isArray(remoteRes.body)
      ? (remoteRes.body as Record<string, unknown>)
      : null;

  if (pathname === '/api/worlds' && (degraded || (bodyObj && Array.isArray(bodyObj.worlds)))) {
    const taggedRemote = Array.isArray(bodyObj?.worlds)
      ? (bodyObj.worlds as Array<Record<string, unknown>>).map((item) => ({ ...item }))
      : [];
    const taggedLocal = ctx.opts.listLocalWorlds().map((w) => ({
      id: w.id,
      status: w.enabled ? 'active' : 'inactive',
      label: w.label.startsWith('[') ? w.label : `[本机] ${w.label}`,
      declared: false,
      visible: true,
      tools: w.tools ?? [],
      ...(w.lamps && w.lamps.length > 0 ? { lamps: w.lamps } : {}),
      ...(w.badges && w.badges.length > 0 ? { badges: w.badges } : {}),
      preflightError: w.preflightError ?? null,
    }));
    sendJson(res, 200, { ...(bodyObj ?? {}), ...(degraded ? { degraded: true } : {}), worlds: [...taggedLocal, ...taggedRemote] });
    return;
  }

  if (pathname === '/api/extensions' && (degraded || (bodyObj && Array.isArray(bodyObj.extensions)))) {
    const taggedRemote = Array.isArray(bodyObj?.extensions)
      ? (bodyObj.extensions as Array<Record<string, unknown>>).map((item) => ({ ...item }))
      : [];
    const localExtRecords = ctx.opts.listLocalExtensions?.() ?? [];
    const coveredWorldIds = new Set(
      localExtRecords.map((e) => (typeof e.worldId === 'string' ? e.worldId : '')).filter(Boolean),
    );
    const taggedLocalWorlds = ctx.opts
      .listLocalWorlds()
      .filter((w) => !coveredWorldIds.has(w.id))
      .map((w) => {
        const builtin = EDGE_BUILTIN_WORLD_IDS.includes(w.id);
        return {
          name: w.id,
          spec: builtin ? 'builtin' : 'local-edge',
          version: 'edge',
          installedVersion: 'edge',
          webUiClient: false,
          loaded: true,
          kind: 'world',
          worldId: w.id,
          label: w.label.startsWith('[') ? w.label : `[本机] ${w.label}`,
          state: 'loaded',
          enabled: w.enabled,
          preflightError: w.preflightError ?? null,
          ...(builtin ? { builtin: true } : {}),
        };
      });
    sendJson(res, 200, {
      ...(bodyObj ?? {}),
      ...(degraded ? { degraded: true } : {}),
      platform: process.platform,
      extensions: [...localExtRecords, ...taggedLocalWorlds, ...taggedRemote],
    });
    return;
  }

  const remoteList: Array<Record<string, unknown>> = Array.isArray(remoteRes.body)
    ? (remoteRes.body as Array<Record<string, unknown>>)
    : Array.isArray(bodyObj?.items)
      ? (bodyObj.items as Array<Record<string, unknown>>)
      : [];

  const taggedRemote = remoteList.map((item) => ({
    ...item,
    label: typeof item.label === 'string' && !item.label.startsWith('[') ? `[远端] ${item.label}` : item.label,
    location: 'remote',
  }));

  const taggedLocal = ctx.opts.listLocalWorlds().map((w) => ({
    id: w.id,
    label: w.label.startsWith('[') ? w.label : `[本机] ${w.label}`,
    kind: 'world',
    enabled: w.enabled,
    location: 'local',
    preflightError: w.preflightError ?? null,
  }));

  const merged = [...taggedLocal, ...taggedRemote];
  if (Array.isArray(remoteRes.body)) {
    sendJson(res, 200, merged);
  } else {
    sendJson(res, 200, { items: merged, edgeConnection: ctx.opts.getDiagnostics() });
  }
}

async function handleExtensionInstall(
  ctx: PetRouteContext,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const body = await readJsonBody(req);
  const rawPath = typeof body.path === 'string' ? body.path.trim() : '';
  const rawVersion = typeof body.version === 'string' ? body.version.trim() : undefined;

  if (rawPath) {
    const installed = await ctx.opts.installLocalWorld(rawPath, { path: rawPath });
    sendJson(res, installed.ok ? 200 : 400, { ...installed, target: 'local', spec: rawPath });
    return;
  }

  const rawSpec = String(body.spec ?? body.package ?? body.name ?? '').trim();
  if (!rawSpec) {
    sendJson(res, 400, { error: 'Missing package spec' });
    return;
  }

  const { spec, forceRemote } = parseInstallSpecModifier(rawSpec);
  const meta = await ctx.opts.resolveExtensionMeta(spec);

  if (forceRemote || meta.kind === 'provider' || meta.kind === 'bot') {
    const remoteRes = await ctx.remoteClient.fetchJson(
      'POST',
      '/api/extensions/install',
      { ...body, name: body.name ?? spec, spec },
      ctx.resolveLanguageHeader(req),
    );
    sendJson(res, remoteRes.status, {
      ...(typeof remoteRes.body === 'object' && remoteRes.body ? remoteRes.body : {}),
      target: 'remote',
      spec,
    });
    return;
  }

  let target: InstallChoice = 'local';
  const pref = ctx.opts.getWorldInstallTarget();

  if (pref === 'remote') {
    target = 'remote';
  } else if (pref === 'local') {
    target = 'local';
  } else if (ctx.opts.confirmWorldInstall) {
    const answer = await ctx.opts.confirmWorldInstall(meta);
    if (answer === null) {
      target = 'local';
    } else {
      target = answer.choice;
      if (answer.remember && (answer.choice === 'local' || answer.choice === 'remote')) {
        ctx.opts.setWorldInstallTarget(answer.choice);
      }
    }
  }

  if (target === 'cancel') {
    sendJson(res, 200, { ok: false, cancelled: true, spec });
    return;
  }

  if (target === 'remote') {
    const remoteRes = await ctx.remoteClient.fetchJson(
      'POST',
      '/api/extensions/install',
      { ...body, name: body.name ?? spec, spec },
      ctx.resolveLanguageHeader(req),
    );
    sendJson(res, remoteRes.status, {
      ...(typeof remoteRes.body === 'object' && remoteRes.body ? remoteRes.body : {}),
      target: 'remote',
      spec,
    });
    return;
  }

  const installed = await ctx.opts.installLocalWorld(spec, { version: rawVersion });
  sendJson(res, installed.ok ? 200 : 400, { ...installed, target: 'local', spec });
}

/**
 * 扩展聚合、安装/卸载门禁、本机扩展市场与路径选择器路由。
 */
export async function tryHandleExtensionRoutes(
  ctx: PetRouteContext,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  method: string,
): Promise<boolean> {
  const pathname = url.pathname;

  if ((pathname === '/api/worlds' || pathname === '/api/extensions') && method === 'GET') {
    await handleAggregatedExtensions(ctx, req, res, pathname);
    return true;
  }

  if (pathname === '/api/extensions/updates' && method === 'GET') {
    if (!ctx.isKnownOffline()) {
      const remoteRes = await ctx.remoteClient.fetchJson(
        'GET',
        '/api/extensions/updates',
        undefined,
        ctx.resolveLanguageHeader(req),
        FAST_BOOT_TIMEOUT_MS,
      );
      if (remoteRes.ok && remoteRes.body && typeof remoteRes.body === 'object') {
        sendJson(res, 200, remoteRes.body);
        return true;
      }
    }
    sendJson(res, 200, { updates: [] });
    return true;
  }

  if (pathname === '/api/extensions/install' && method === 'POST') {
    await handleExtensionInstall(ctx, req, res);
    return true;
  }

  if (pathname === '/api/extensions/uninstall' && method === 'POST') {
    const body = await readJsonBody(req);
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    if (!name) {
      sendJson(res, 400, { error: 'Missing package name' });
      return true;
    }
    const isLocal =
      ctx.opts.listLocalWorlds().some((w) => w.id === name) ||
      (ctx.opts.listLocalExtensions?.().some((e) => e.name === name || e.worldId === name) ?? false);
    if (isLocal) {
      const ok = await ctx.opts.uninstallLocalWorld(name);
      sendJson(res, ok ? 200 : 404, { ok, result: name, restartRequired: true, location: 'local' });
      return true;
    }
    const remoteRes = await ctx.remoteClient.fetchJson('POST', '/api/extensions/uninstall', body, ctx.resolveLanguageHeader(req));
    sendJson(res, remoteRes.status, remoteRes.body);
    return true;
  }

  if (LOCAL_MARKET_PATHS.has(pathname) && ctx.opts.handleLocalMarketRequest) {
    const marketBody = method === 'POST' ? await readJsonBody(req) : undefined;
    const lang = ctx.resolveLanguageHeader(req) ?? 'zh';
    const marketRes = await ctx.opts.handleLocalMarketRequest(method, pathname, url.searchParams, marketBody, lang);
    if (marketRes.handled) {
      sendJson(res, marketRes.status ?? 200, marketRes.body ?? {});
      return true;
    }
    if (method === 'POST') {
      const remoteRes = await ctx.remoteClient.fetchJson('POST', url.pathname + url.search, marketBody, lang);
      sendJson(res, remoteRes.status, remoteRes.body);
      return true;
    }
  }

  if (pathname === '/api/path-picker' && method === 'POST' && ctx.opts.pickLocalPath) {
    const body = await readJsonBody(req);
    try {
      const picked = await ctx.opts.pickLocalPath(body);
      sendJson(res, 200, { path: picked });
    } catch (err) {
      sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
    return true;
  }

  const uninstallMatch = pathname.match(/^\/api\/extensions\/([^/]+)$/);
  if (uninstallMatch && method === 'DELETE') {
    const extId = safeDecodeURIComponent(uninstallMatch[1]);
    if (extId === null) {
      sendJson(res, 400, { error: 'Invalid URI encoding in route parameter' });
      return true;
    }
    const isLocal = ctx.opts.listLocalWorlds().some((w) => w.id === extId);
    if (isLocal) {
      const ok = await ctx.opts.uninstallLocalWorld(extId);
      sendJson(res, ok ? 200 : 404, { ok, id: extId, location: 'local' });
      return true;
    }
    await ctx.remoteClient.proxyHttp(req, res, url.pathname + url.search);
    return true;
  }

  return false;
}
