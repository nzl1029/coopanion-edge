import type { IncomingMessage, ServerResponse } from 'node:http';
import { FAST_BOOT_TIMEOUT_MS } from '../../http/remote-client.ts';
import { sendJson } from '../../http/security.ts';
import type { PetRouteContext } from '../types.ts';

async function handleWebUiManifest(
  ctx: PetRouteContext,
  req: IncomingMessage,
  res: ServerResponse,
  search: string,
): Promise<void> {
  const localProviders = (await ctx.opts.getLocalManifestProviders?.()) ?? [];
  if (ctx.isKnownOffline()) {
    ctx.opts.onDegradedBoot?.();
    sendJson(res, 200, {
      protocolVersion: 1,
      providers: localProviders,
      framework: { capabilities: ctx.getLocalCapabilities() },
      degraded: true,
      remoteError: 'Remote Hub not connected yet',
    });
    return;
  }
  const remoteRes = await ctx.remoteClient.fetchJson(
    'GET',
    `/api/webui/manifest${search}`,
    undefined,
    ctx.resolveLanguageHeader(req),
    FAST_BOOT_TIMEOUT_MS,
  );
  if (!remoteRes.ok || !remoteRes.body || typeof remoteRes.body !== 'object') {
    ctx.opts.onDegradedBoot?.();
    const refreshedLocalProviders = (await ctx.opts.getLocalManifestProviders?.()) ?? localProviders;
    sendJson(res, 200, {
      protocolVersion: 1,
      providers: refreshedLocalProviders,
      framework: { capabilities: ctx.getLocalCapabilities() },
      degraded: true,
      remoteError:
        remoteRes.body && typeof remoteRes.body === 'object' && 'error' in remoteRes.body
          ? String((remoteRes.body as { error?: unknown }).error ?? '')
          : `HTTP ${remoteRes.status}`,
    });
    return;
  }
  const manifest = { ...(remoteRes.body as Record<string, unknown>) };
  const remoteProviders = Array.isArray(manifest.providers)
    ? (manifest.providers as Array<Record<string, unknown>>)
    : [];
  const localIds = new Set(localProviders.map((p) => String(p.id ?? '')));
  manifest.providers = [...localProviders, ...remoteProviders.filter((p) => !localIds.has(String(p.id ?? '')))];
  const remoteFramework =
    manifest.framework && typeof manifest.framework === 'object' && !Array.isArray(manifest.framework)
      ? (manifest.framework as Record<string, unknown>)
      : {};
  manifest.framework = {
    ...remoteFramework,
    capabilities: ctx.mergeCapabilities(remoteFramework.capabilities),
  };
  sendJson(res, 200, manifest);
}

async function handleWebUiLamps(
  ctx: PetRouteContext,
  req: IncomingMessage,
  res: ServerResponse,
  search: string,
): Promise<void> {
  const remoteRes = ctx.isKnownOffline()
    ? { ok: false, status: 503, body: null }
    : await ctx.remoteClient.fetchJson(
        'GET',
        `/api/webui/lamps${search}`,
        undefined,
        ctx.resolveLanguageHeader(req),
        FAST_BOOT_TIMEOUT_MS,
      );
  const payload =
    remoteRes.ok && remoteRes.body && typeof remoteRes.body === 'object'
      ? { ...(remoteRes.body as Record<string, unknown>) }
      : ({ lamps: {} } as Record<string, unknown>);
  const lampsByPage =
    payload.lamps && typeof payload.lamps === 'object' && !Array.isArray(payload.lamps)
      ? { ...(payload.lamps as Record<string, unknown>) }
      : ({} as Record<string, unknown>);
  for (const w of ctx.opts.listLocalWorlds()) {
    if (w.lamps) lampsByPage[`world:${w.id}`] = w.lamps;
  }
  payload.lamps = lampsByPage;
  sendJson(res, 200, payload);
}

/**
 * Fast-Boot 与降级兜底路由：manifest / lamps / capabilities / theme / status。
 */
export async function tryHandleBootRoutes(
  ctx: PetRouteContext,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  method: string,
): Promise<boolean> {
  if (method !== 'GET') return false;
  const pathname = url.pathname;

  if (pathname === '/api/webui/manifest') {
    await handleWebUiManifest(ctx, req, res, url.search);
    return true;
  }
  if (pathname === '/api/webui/lamps') {
    await handleWebUiLamps(ctx, req, res, url.search);
    return true;
  }
  if (pathname === '/api/capabilities') {
    if (ctx.isKnownOffline()) {
      ctx.opts.onDegradedBoot?.();
      sendJson(res, 200, { capabilities: ctx.getLocalCapabilities() });
      return true;
    }
    const remoteRes = await ctx.remoteClient.fetchJson(
      'GET',
      `/api/capabilities${url.search}`,
      undefined,
      ctx.resolveLanguageHeader(req),
      FAST_BOOT_TIMEOUT_MS,
    );
    if (!remoteRes.ok || !remoteRes.body || typeof remoteRes.body !== 'object') {
      ctx.opts.onDegradedBoot?.();
      sendJson(res, 200, { capabilities: ctx.getLocalCapabilities() });
      return true;
    }
    const bodyObj = remoteRes.body as Record<string, unknown>;
    sendJson(res, 200, {
      ...bodyObj,
      capabilities: ctx.mergeCapabilities(bodyObj.capabilities),
    });
    return true;
  }
  if (pathname === '/api/theme') {
    if (ctx.isKnownOffline()) {
      sendJson(res, 200, {});
      return true;
    }
    const remoteRes = await ctx.remoteClient.fetchJson(
      'GET',
      `/api/theme${url.search}`,
      undefined,
      ctx.resolveLanguageHeader(req),
      FAST_BOOT_TIMEOUT_MS,
    );
    if (!remoteRes.ok || !remoteRes.body || typeof remoteRes.body !== 'object') {
      sendJson(res, 200, {});
      return true;
    }
    sendJson(res, 200, remoteRes.body);
    return true;
  }
  if (pathname === '/api/status') {
    const degradedStatus = {
      displayName: 'Coopanion Edge',
      loop: { paused: true },
      modelConnection: null,
      degraded: true,
    };
    if (ctx.isKnownOffline()) {
      ctx.opts.onDegradedBoot?.();
      sendJson(res, 200, degradedStatus);
      return true;
    }
    const remoteRes = await ctx.remoteClient.fetchJson(
      'GET',
      `/api/status${url.search}`,
      undefined,
      ctx.resolveLanguageHeader(req),
      FAST_BOOT_TIMEOUT_MS,
    );
    if (!remoteRes.ok || !remoteRes.body || typeof remoteRes.body !== 'object') {
      ctx.opts.onDegradedBoot?.();
      sendJson(res, 200, degradedStatus);
      return true;
    }
    sendJson(res, 200, remoteRes.body);
    return true;
  }

  return false;
}
