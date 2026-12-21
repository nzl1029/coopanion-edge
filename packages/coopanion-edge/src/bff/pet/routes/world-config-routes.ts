import type { IncomingMessage, ServerResponse } from 'node:http';
import { mergeWorldConfig, splitWorldConfig } from '../../../core/config-split.ts';
import { EDGE_LANGUAGE_OPTIONS } from '../../../core/edge-state.ts';
import { FAST_BOOT_TIMEOUT_MS } from '../../http/remote-client.ts';
import { readJsonBody, safeDecodeURIComponent, sendJson } from '../../http/security.ts';
import type { PetRouteContext } from '../types.ts';

async function handleGetConfig(
  ctx: PetRouteContext,
  req: IncomingMessage,
  res: ServerResponse,
  search: string,
): Promise<void> {
  const offline = ctx.isKnownOffline();
  const remoteRes = offline
    ? { ok: false, status: 503, body: { error: 'Remote Hub not connected yet' } }
    : await ctx.remoteClient.fetchJson('GET', `/api/config${search}`, undefined, ctx.resolveLanguageHeader(req), FAST_BOOT_TIMEOUT_MS);
  const hasLocalGroups = Boolean(ctx.opts.getLocalCompanionConfig || ctx.opts.getLocalConfigGroups);
  if (!remoteRes.ok && !offline && !hasLocalGroups) {
    sendJson(res, remoteRes.status, remoteRes.body);
    return;
  }
  const data = (
    remoteRes.ok && remoteRes.body && typeof remoteRes.body === 'object'
      ? { ...(remoteRes.body as Record<string, unknown>) }
      : { worlds: {}, groups: [], degraded: true }
  ) as Record<string, unknown>;
  const worlds = (data.worlds && typeof data.worlds === 'object' ? { ...(data.worlds as Record<string, unknown>) } : {}) as Record<string, unknown>;

  for (const localWorld of ctx.opts.listLocalWorlds()) {
    const remoteShared = (worlds[localWorld.id] && typeof worlds[localWorld.id] === 'object'
      ? worlds[localWorld.id]
      : {}) as Record<string, unknown>;
    worlds[localWorld.id] = mergeWorldConfig(
      localWorld.id,
      remoteShared,
      localWorld.localConfig,
      ctx.opts.getDeclaredSharedFields?.(localWorld.id),
    );
  }
  data.worlds = worlds;

  if (Array.isArray(data.groups) && ctx.opts.getLocalCompanionConfig) {
    const groups = [...(data.groups as Array<Record<string, unknown>>)];
    const hasCompanion = groups.some((entry) => {
      const g = entry?.group as { id?: unknown } | undefined;
      return g?.id === 'companion';
    });
    if (!hasCompanion) {
      const values = ctx.opts.getLocalCompanionConfig();
      groups.push({
        group: {
          id: 'companion',
          owner: 'persona',
          schema: {
            type: 'object',
            title: 'Coopanion',
            properties: {
              language: {
                type: 'string',
                title: '语言',
                enum: EDGE_LANGUAGE_OPTIONS.map((o) => o.value),
                'x-options': 'coopanion.language',
                'x-hot': true,
              },
              'companion.telemetry': { type: 'boolean', title: '使用统计' },
              'companion.autoUpdate': { type: 'boolean', title: '自动更新', 'x-hot': true },
              'companion.contextRing': { type: 'boolean', title: '上下文用量指示', 'x-hot': true },
            },
          },
        },
        values,
      });
    }
    if (ctx.opts.getLocalConfigGroups) {
      const localGroups = ctx.opts.getLocalConfigGroups();
      const localIds = new Set(
        localGroups
          .map((entry) => (entry?.group as { id?: unknown } | undefined)?.id)
          .filter((id): id is string => typeof id === 'string'),
      );
      const filtered = groups.filter((entry) => {
        const id = (entry?.group as { id?: unknown } | undefined)?.id;
        return typeof id !== 'string' || !localIds.has(id);
      });
      groups.splice(0, groups.length, ...filtered, ...localGroups);
    }
    data.groups = groups;
  }

  sendJson(res, 200, data);
}

async function handlePostConfigGroup(
  ctx: PetRouteContext,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const body = await readJsonBody(req);
  const group = typeof body.group === 'string' ? body.group : '';
  const values = body.values && typeof body.values === 'object' && !Array.isArray(body.values)
    ? (body.values as Record<string, unknown>)
    : null;
  if (group === 'companion' && values && ctx.opts.saveLocalCompanionConfig) {
    await ctx.opts.saveLocalCompanionConfig(values);
    sendJson(res, 200, { ok: true, result: 'companion', hot: true });
    return;
  }
  if (group && values && ctx.opts.saveLocalConfigGroup) {
    const handled = await ctx.opts.saveLocalConfigGroup(group, values);
    if (handled) {
      sendJson(res, 200, { ok: true, result: group, hot: true });
      return;
    }
  }
  const remoteRes = await ctx.remoteClient.fetchJson('POST', '/api/config', body, ctx.resolveLanguageHeader(req));
  sendJson(res, remoteRes.status, remoteRes.body);
}

async function handleSplitWriteGlobalConfig(
  ctx: PetRouteContext,
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
): Promise<void> {
  const body = await readJsonBody(req);
  const localIds = new Set(ctx.opts.listLocalWorlds().map((w) => w.id));
  const remotePayload: Record<string, unknown> = { ...body };
  const localSaved: string[] = [];

  if (body.worlds && typeof body.worlds === 'object') {
    const nextRemoteWorlds: Record<string, unknown> = {};
    for (const [worldId, worldPatch] of Object.entries(body.worlds as Record<string, unknown>)) {
      if (localIds.has(worldId) && worldPatch && typeof worldPatch === 'object') {
        const split = splitWorldConfig(
          worldId,
          worldPatch as Record<string, unknown>,
          ctx.opts.getDeclaredSharedFields?.(worldId),
        );
        if (split.hasLocal) {
          await ctx.opts.saveLocalWorldConfig(worldId, split.localPatch);
          localSaved.push(worldId);
        }
        if (split.hasShared) {
          nextRemoteWorlds[worldId] = split.sharedPatch;
          ctx.opts.onPushSharedConfig?.(worldId, split.sharedPatch);
        }
      } else {
        nextRemoteWorlds[worldId] = worldPatch;
      }
    }
    if (Object.keys(nextRemoteWorlds).length > 0) {
      remotePayload.worlds = nextRemoteWorlds;
    } else {
      delete remotePayload.worlds;
    }
  }

  const remainingKeys = Object.keys(remotePayload).filter((k) => k !== 'revision');
  if (remainingKeys.length === 0) {
    sendJson(res, 200, { ok: true, localSaved, remoteUpdated: false });
    return;
  }

  const remoteRes = await ctx.remoteClient.fetchJson(method, '/api/config', remotePayload);
  sendJson(res, remoteRes.status, {
    ...(typeof remoteRes.body === 'object' && remoteRes.body ? remoteRes.body : { body: remoteRes.body }),
    localSaved,
    remoteUpdated: remoteRes.ok,
  });
}

async function handleSplitWriteWorldConfig(
  ctx: PetRouteContext,
  req: IncomingMessage,
  res: ServerResponse,
  worldId: string,
  method: string,
): Promise<void> {
  const body = await readJsonBody(req);
  const isLocal = ctx.opts.listLocalWorlds().some((w) => w.id === worldId);
  if (!isLocal) {
    const remoteRes = await ctx.remoteClient.fetchJson(method, `/api/worlds/${encodeURIComponent(worldId)}/config`, body);
    sendJson(res, remoteRes.status, remoteRes.body);
    return;
  }

  const split = splitWorldConfig(worldId, body, ctx.opts.getDeclaredSharedFields?.(worldId));
  if (split.hasLocal) {
    await ctx.opts.saveLocalWorldConfig(worldId, split.localPatch);
  }
  if (!split.hasShared) {
    sendJson(res, 200, { ok: true, worldId, localSaved: true, remoteUpdated: false });
    return;
  }
  ctx.opts.onPushSharedConfig?.(worldId, split.sharedPatch);
  const remoteRes = await ctx.remoteClient.fetchJson(
    method,
    `/api/worlds/${encodeURIComponent(worldId)}/config`,
    split.sharedPatch,
  );
  sendJson(res, remoteRes.status, {
    ...(typeof remoteRes.body === 'object' && remoteRes.body ? remoteRes.body : {}),
    localSaved: split.hasLocal,
    remoteUpdated: remoteRes.ok,
  });
}

/**
 * World 生命周期、布局与 Split-Write / Merge-Read 配置路由。
 */
export async function tryHandleWorldConfigRoutes(
  ctx: PetRouteContext,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  method: string,
  layoutState: { value: Record<string, unknown> | null },
): Promise<boolean> {
  const pathname = url.pathname;

  if (pathname === '/api/worlds/layout' && (method === 'GET' || method === 'POST')) {
    const lang = ctx.resolveLanguageHeader(req);
    if (method === 'GET') {
      if (!ctx.isKnownOffline()) {
        const remoteRes = await ctx.remoteClient.fetchJson('GET', '/api/worlds/layout', undefined, lang, FAST_BOOT_TIMEOUT_MS);
        if (remoteRes.ok && remoteRes.body && typeof remoteRes.body === 'object') {
          sendJson(res, 200, remoteRes.body);
          return true;
        }
      }
      sendJson(res, 200, { layout: layoutState.value });
      return true;
    }
    const body = await readJsonBody(req);
    if (!ctx.isKnownOffline()) {
      const remoteRes = await ctx.remoteClient.fetchJson('POST', '/api/worlds/layout', body, lang, FAST_BOOT_TIMEOUT_MS);
      if (remoteRes.ok && remoteRes.body && typeof remoteRes.body === 'object') {
        sendJson(res, 200, remoteRes.body);
        return true;
      }
    }
    layoutState.value = body;
    sendJson(res, 200, { layout: layoutState.value });
    return true;
  }

  const enableMatch = pathname.match(/^\/api\/worlds\/([^/]+)\/(enable|disable)$/);
  if (enableMatch && method === 'POST') {
    const worldId = safeDecodeURIComponent(enableMatch[1]);
    if (worldId === null) {
      sendJson(res, 400, { error: 'Invalid URI encoding in route parameter' });
      return true;
    }
    const enable = enableMatch[2] === 'enable';
    const isLocal = ctx.opts.listLocalWorlds().some((w) => w.id === worldId);
    if (isLocal) {
      const ok = await ctx.opts.setLocalWorldEnabled(worldId, enable);
      sendJson(res, ok ? 200 : 404, { ok, worldId, enabled: enable, location: 'local' });
      return true;
    }
    await ctx.remoteClient.proxyHttp(req, res, url.pathname + url.search);
    return true;
  }

  if (
    (pathname === '/api/worlds/activation' || pathname === '/api/worlds/restart' || pathname === '/api/worlds/visibility') &&
    method === 'POST'
  ) {
    const body = (await readJsonBody(req)) as { id?: unknown; enabled?: unknown; visible?: unknown };
    const id = typeof body.id === 'string' ? body.id : '';
    const isLocal =
      Boolean(id) &&
      (ctx.opts.isKnownLocalWorld?.(id) || ctx.opts.listLocalWorlds().some((w) => w.id === id));
    if (isLocal) {
      if (pathname === '/api/worlds/activation') {
        if (typeof body.enabled !== 'boolean') {
          sendJson(res, 400, { error: 'enabled must be a boolean' });
          return true;
        }
        const ok = await ctx.opts.setLocalWorldEnabled(id, body.enabled);
        sendJson(res, ok ? 200 : 404, {
          ok,
          result: ok ? `本机 World「${id}」已${body.enabled ? '启用' : '停用'}` : `操作失败：${id}`,
        });
        return true;
      }
      if (pathname === '/api/worlds/restart') {
        const out = ctx.opts.restartLocalWorld
          ? await ctx.opts.restartLocalWorld(id)
          : { ok: false, result: 'Local world restart unavailable' };
        sendJson(res, out.ok ? 200 : 400, out);
        return true;
      }
      if (pathname === '/api/worlds/visibility') {
        if (typeof body.visible !== 'boolean') {
          sendJson(res, 400, { error: 'visible must be a boolean' });
          return true;
        }
        const ok = await ctx.opts.setLocalWorldEnabled(id, body.visible);
        sendJson(res, ok ? 200 : 400, {
          ok,
          result: ok ? `本机 World「${id}」已${body.visible ? '显示给 Agent' : '对 Agent 隐藏'}` : `操作失败：${id}`,
          hidden: body.visible ? [] : [id],
          drifted: [],
        });
        return true;
      }
    }
    const remoteRes = await ctx.remoteClient.fetchJson('POST', pathname + url.search, body);
    sendJson(res, remoteRes.status, remoteRes.body);
    return true;
  }

  if (pathname === '/api/config/options/coopanion.language' && method === 'GET') {
    sendJson(res, 200, { options: EDGE_LANGUAGE_OPTIONS });
    return true;
  }

  if (pathname === '/api/config' && method === 'GET') {
    await handleGetConfig(ctx, req, res, url.search);
    return true;
  }

  if (pathname === '/api/config' && method === 'POST') {
    await handlePostConfigGroup(ctx, req, res);
    return true;
  }

  if (pathname === '/api/config' && (method === 'PUT' || method === 'PATCH')) {
    await handleSplitWriteGlobalConfig(ctx, req, res, method);
    return true;
  }

  const worldCfgMatch = pathname.match(/^\/api\/worlds\/([^/]+)\/config$/);
  if (worldCfgMatch && (method === 'POST' || method === 'PUT' || method === 'PATCH')) {
    const worldId = safeDecodeURIComponent(worldCfgMatch[1]);
    if (worldId === null) {
      sendJson(res, 400, { error: 'Invalid URI encoding in route parameter' });
      return true;
    }
    await handleSplitWriteWorldConfig(ctx, req, res, worldId, method);
    return true;
  }

  return false;
}
