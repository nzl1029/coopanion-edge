import type { IncomingMessage, ServerResponse } from 'node:http';
import { readJsonBody, safeDecodeURIComponent, sendJson } from '../../http/security.ts';
import type { PetRouteContext } from '../types.ts';

/**
 * 本机面板 RPC 调用与本机诊断路由：
 * - `GET|POST /api/webui/providers/:pageId/panels/:panelId/:panelMethod`
 * - `GET /edge/diag`
 */
export async function tryHandleLocalPanelRoutes(
  ctx: PetRouteContext,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  method: string,
): Promise<boolean> {
  const pathname = url.pathname;

  const panelMatch = pathname.match(/^\/api\/webui\/providers\/([^/]+)\/panels\/([^/]+)\/([^/]+)$/);
  if (panelMatch && (method === 'GET' || method === 'POST') && ctx.opts.invokeLocalPanel) {
    const pageId = safeDecodeURIComponent(panelMatch[1]);
    const panelId = safeDecodeURIComponent(panelMatch[2]);
    const panelMethod = safeDecodeURIComponent(panelMatch[3]);
    if (pageId === null || panelId === null || panelMethod === null) {
      sendJson(res, 400, { error: 'Invalid URI encoding in route parameter' });
      return true;
    }
    const worldId = pageId.startsWith('world:') ? pageId.slice('world:'.length) : '';
    const isLocalWorldPage =
      pageId === 'world:edge-setup' ||
      (worldId !== '' &&
        (ctx.opts.listLocalWorlds().some((w) => w.id === worldId) ||
          ctx.opts.isKnownLocalWorld?.(worldId) === true));
    if (isLocalWorldPage) {
      let args: unknown[] = [];
      if (method === 'POST') {
        const body = await readJsonBody(req);
        if (Array.isArray(body.args)) args = body.args;
      } else {
        const rawArgs = url.searchParams.get('args');
        if (rawArgs) {
          try {
            const parsed = JSON.parse(rawArgs);
            if (Array.isArray(parsed)) args = parsed;
          } catch { /* ignore */ }
        }
      }
      const localRes = await ctx.opts.invokeLocalPanel(pageId, panelId, panelMethod, args);
      if (localRes.handled) {
        sendJson(res, localRes.status ?? 200, localRes.body ?? {});
        return true;
      }
      sendJson(res, 409, {
        ok: false,
        error: `本地 World (${worldId || pageId}) 当前未启用或未挂载，请先在扩展管理中启用并重试`,
      });
      return true;
    }
  }

  if (pathname === '/edge/diag' && method === 'GET') {
    const logs = ctx.readLogs(200);
    sendJson(res, 200, {
      ok: true,
      edgeConnection: ctx.opts.getDiagnostics(),
      localWorlds: ctx.opts.listLocalWorlds().map((w) => ({
        id: w.id,
        label: w.label,
        enabled: w.enabled,
        preflightError: w.preflightError ?? null,
      })),
      logs,
    });
    return true;
  }

  return false;
}
