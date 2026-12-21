import { AsyncLocalStorage } from 'node:async_hooks';
import { closeSync, existsSync, fstatSync, openSync, readSync } from 'node:fs';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { WorldWebUiDecl } from 'cortico/core/types.ts';
import type { PairingRecord } from '../edge-gateway.ts';
import type { HubSelfUpdateTriggerResult, RemoteUpdateStatus } from './self-update.ts';
import type { OutputRoutingMode, PetPresenceMode, RemoteDeviceState, RemoteHubConfig } from '../world.ts';

/** Edge BFF 转发至远端 Core WebUI 时携带的本机固定配对令牌请求头，用于校验令牌吊销权限。 */
export const CALLER_EDGE_TOKEN_HEADER = 'x-coopanion-edge-token';

const callerEdgeTokenStorage = new AsyncLocalStorage<string | undefined>();

export function runWithCallerEdgeToken<T>(token: string | undefined, fn: () => T): T {
  const clean = typeof token === 'string' && token.trim() ? token.trim() : undefined;
  return callerEdgeTokenStorage.run(clean, fn);
}

export function getCallerEdgeToken(): string | undefined {
  return callerEdgeTokenStorage.getStore();
}

/**
 * 零侵入挂接到 Cortico WebApp `http.Server` 的中间件：
 * 将每个 HTTP 请求的 `x-coopanion-edge-token` 注入 `AsyncLocalStorage`，
 * 供 `RemoteHubWorld` 在 `invoke('devices', ...)` 中严格校验吊销白名单（防代理绕过）。
 */
export function attachCallerEdgeTokenMiddleware(httpServer: Server | null | undefined): boolean {
  if (!httpServer || typeof httpServer.listeners !== 'function') return false;
  const tag = '__coopanionCallerTokenWrapped';
  if ((httpServer as unknown as Record<string, unknown>)[tag]) return true;
  const existing = httpServer.listeners('request').slice();
  httpServer.removeAllListeners('request');
  httpServer.on('request', (req: IncomingMessage, res: ServerResponse) => {
    const raw = req.headers[CALLER_EDGE_TOKEN_HEADER];
    const token = Array.isArray(raw) ? raw[0] : raw;
    runWithCallerEdgeToken(typeof token === 'string' ? token : undefined, () => {
      for (const fn of existing) {
        (fn as (r: IncomingMessage, s: ServerResponse) => void).call(httpServer, req, res);
      }
    });
  });
  (httpServer as unknown as Record<string, unknown>)[tag] = true;
  return true;
}

const REMOTE_HUB_ENV_PROMPT_FILE = fileURLToPath(new URL('../ENV_PROMPT.md', import.meta.url));

function resolveCoreLogFile(dataDir?: string): string | null {
  const candidates: string[] = [];
  for (const envKey of ['COOPANION_CORE_LOG', 'COOPANION_LOG_FILE', 'CORTICO_LOG_FILE'] as const) {
    const val = process.env[envKey]?.trim();
    if (val) candidates.push(val);
  }
  if (dataDir) {
    candidates.push(join(dataDir, 'logs', 'core.log'));
    candidates.push(join(dataDir, 'core.log'));
    let cur = dataDir;
    for (let i = 0; i < 4; i++) {
      const parent = dirname(cur);
      if (parent === cur) break;
      candidates.push(join(parent, 'logs', 'core.log'));
      cur = parent;
    }
  }
  if (process.platform === 'linux') {
    candidates.push('/var/log/coopanion-core.log');
  }
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  return null;
}

export function readCoreLogsFallback(dataDir: string | undefined, tailLines = 100): string[] {
  const file = resolveCoreLogFile(dataDir);
  if (!file) return [];
  const MAX_BYTES = 256 * 1024;
  let fd: number | null = null;
  try {
    fd = openSync(file, 'r');
    const { size } = fstatSync(fd);
    if (size <= 0) return [];
    const start = Math.max(0, size - MAX_BYTES);
    const length = size - start;
    const buf = Buffer.allocUnsafe(length);
    const bytesRead = readSync(fd, buf, 0, length, start);
    const text = buf.subarray(0, bytesRead).toString('utf8');
    const lines = text.split(/\r?\n/);
    if (start > 0 && lines.length > 0) lines.shift();
    if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
    return lines.slice(-tailLines);
  } catch {
    return [];
  } finally {
    if (fd !== null) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
}

export interface HubWebUiContext {
  dataDir?: string;
  cfg: RemoteHubConfig;
  getGatewayPort: () => number;
  getPendingBlobCount: () => number;
  getDevices: () => Map<string, RemoteDeviceState>;
  listDevices: () => Array<{
    deviceId: string;
    assignedAlias: string;
    platform: string;
    status: 'online' | 'grace-offline';
    sessionEpoch: number;
    worldCount: number;
    packCount: number;
  }>;
  listPairingTokens: () => Array<Omit<PairingRecord, 'token'> & { id: string; tokenPreview: string }>;
  getSchemaWarnings: () => readonly string[];
  hasRevokePermission: () => boolean;
  getAdminTokensPath: () => string;
  setOutputRouting: (mode: OutputRoutingMode, primaryDeviceId?: string) => { outputRouting: OutputRoutingMode; primaryDeviceId: string };
  setPetPresenceMode: (mode: PetPresenceMode, activeDeviceId?: string) => { petPresenceMode: PetPresenceMode; activePetDeviceId: string };
  movePetToDevice: (target: string, opts?: { effectId?: string }) => Promise<{ ok: boolean; text: string; effectId?: string }>;
  issuePairingToken: (label: string) => PairingRecord;
  revokePairingToken: (tokenOrId: string) => boolean;
  deleteRevokedPairingToken: (tokenOrId: string) => boolean;
  measureLlmLatencyMs?: () => Promise<number | undefined>;
  getUpdateStatus: () => RemoteUpdateStatus;
  triggerSelfUpdate: (rawTag: string) => HubSelfUpdateTriggerResult;
  readCoreLogs?: (tailLines?: number) => string[];
}

export function buildRemoteHubWebUi(ctx: HubWebUiContext): WorldWebUiDecl {
  const onlineCount = [...ctx.getDevices().values()].filter((d) => d.status === 'online').length;
  const schemaWarnings = ctx.getSchemaWarnings();

  return {
    label: '多端聚合枢纽',
    lamps: [
      {
        label: '边缘网关',
        state: ctx.getGatewayPort() > 0 ? 'online' : 'offline',
        hint: `Port ${ctx.getGatewayPort()}`,
      },
      {
        label: '在线设备',
        state: onlineCount > 0 ? 'online' : 'offline',
        hint: `${onlineCount} 台在线`,
      },
    ],
    badges: [
      { label: '在线设备', value: onlineCount, tone: onlineCount > 0 ? 'on' : 'off' },
      { label: 'Schema 告警', value: schemaWarnings.length, tone: schemaWarnings.length > 0 ? 'off' : 'plain' },
    ],
    panels: [
      { id: 'devices', title: '设备与配对管理', getMethods: ['list'] },
      { id: 'diagnostics', title: '三段式链路诊断', getMethods: ['summary', 'getUpdateStatus'] },
      { id: 'logs', title: '双端日志与导出', getMethods: ['tail'] },
    ],
    promptDocs: [
      {
        key: 'worlds.remote-hub.envPrompt',
        title: '多端聚合枢纽 · 环境提示词',
        description: '由已连接的边缘设备（如桌宠）聚合生成的环境与交互规范提示词。',
        path: REMOTE_HUB_ENV_PROMPT_FILE,
        role: 'envPrompt',
        vars: [
          {
            name: 'remoteHub.summary',
            description: '已接入边缘设备的环境提示词与在线状态汇总',
            multiline: true,
          },
        ],
      },
    ],
    invoke: async (panel, method, args) => {
      if (panel === 'devices') {
        if (method === 'list') {
          type EffectSummary = {
            id: string;
            syncMode?: string;
            renderer?: string;
            fallbackEffectId?: string | string[];
          };
          const deviceEffects: Record<string, EffectSummary[]> = {};
          const onlineMaps: Array<Map<string, EffectSummary>> = [];
          for (const dev of ctx.getDevices().values()) {
            if (dev.status !== 'online' || !dev.transitionManifest) continue;
            const perDev = new Map<string, EffectSummary>();
            for (const entry of dev.transitionManifest) {
              if (entry.supported === false) continue;
              if (entry.scenes && entry.scenes.length > 0 && !entry.scenes.includes('transfer')) continue;
              if (!perDev.has(entry.id)) {
                perDev.set(entry.id, {
                  id: entry.id,
                  ...(entry.syncMode ? { syncMode: entry.syncMode } : {}),
                  ...(entry.renderer ? { renderer: entry.renderer } : {}),
                  ...(entry.fallbackEffectId ? { fallbackEffectId: entry.fallbackEffectId } : {}),
                });
              }
            }
            deviceEffects[dev.deviceId] = [...perDev.values()];
            onlineMaps.push(perDev);
          }
          const availableEffects: EffectSummary[] = [];
          if (onlineMaps.length > 0) {
            for (const [id, meta] of onlineMaps[0].entries()) {
              if (onlineMaps.every((m) => m.has(id))) {
                availableEffects.push(meta);
              }
            }
          }
          return {
            devices: ctx.listDevices(),
            tokens: ctx.listPairingTokens(),
            warnings: ctx.getSchemaWarnings(),
            outputRouting: ctx.cfg.outputRouting,
            primaryDeviceId: ctx.cfg.primaryDeviceId ?? '',
            petPresenceMode: ctx.cfg.petPresenceMode ?? 'all',
            activePetDeviceId: ctx.cfg.activePetDeviceId ?? '',
            availableEffects,
            deviceEffects,
            canRevoke: ctx.hasRevokePermission(),
            adminTokensFile: ctx.getAdminTokensPath(),
          };
        }
        if (method === 'setRouting') {
          const mode = String(args[0] ?? 'follow-input') as OutputRoutingMode;
          const primaryId = typeof args[1] === 'string' ? args[1].trim() : '';
          return { ok: true, ...ctx.setOutputRouting(mode, primaryId || undefined) };
        }
        if (method === 'setPetPresenceMode') {
          const mode = String(args[0] ?? 'all') as PetPresenceMode;
          const activeId = typeof args[1] === 'string' ? args[1].trim() : '';
          return { ok: true, ...ctx.setPetPresenceMode(mode, activeId || undefined) };
        }
        if (method === 'movePetToDevice') {
          const target = String(args[0] ?? '').trim();
          let effectId: string | undefined;
          if (args[1] && typeof args[1] === 'object') {
            const opt = args[1] as { effectId?: unknown };
            if (typeof opt.effectId === 'string' && opt.effectId.trim()) effectId = opt.effectId.trim();
          } else if (typeof args[2] === 'string' && args[2].trim()) {
            effectId = args[2].trim();
          } else if (typeof args[1] === 'string' && args[1].trim()) {
            effectId = args[1].trim();
          }
          return await ctx.movePetToDevice(target, { ...(effectId ? { effectId } : {}) });
        }
        if (method === 'issueToken') {
          if (!ctx.hasRevokePermission()) {
            throw new Error('当前令牌无签发权限（请手动将管理员固定令牌写入远端 remote-hub-admin-tokens.json）');
          }
          const label = String(args[0] ?? 'New Edge Device');
          return ctx.issuePairingToken(label);
        }
        if (method === 'revokeToken') {
          if (!ctx.hasRevokePermission()) {
            throw new Error('当前令牌无吊销权限（请手动将管理员固定令牌写入远端 remote-hub-admin-tokens.json）');
          }
          return { ok: ctx.revokePairingToken(String(args[0] ?? '')) };
        }
        if (method === 'deleteToken') {
          if (!ctx.hasRevokePermission()) {
            throw new Error('当前令牌无删除权限（请手动将管理员固定令牌写入远端 remote-hub-admin-tokens.json）');
          }
          return { ok: ctx.deleteRevokedPairingToken(String(args[0] ?? '')) };
        }
      }
      if (panel === 'diagnostics' && method === 'summary') {
        const llmLatencyMs = await ctx.measureLlmLatencyMs?.();
        return {
          gatewayPort: ctx.getGatewayPort(),
          devices: ctx.listDevices(),
          pendingBlobs: ctx.getPendingBlobCount(),
          llmLatencyMs: llmLatencyMs ?? null,
          schemaWarnings: ctx.getSchemaWarnings(),
          updateStatus: ctx.getUpdateStatus(),
        };
      }
      if (panel === 'diagnostics' && method === 'getUpdateStatus') {
        return ctx.getUpdateStatus();
      }
      if (panel === 'diagnostics' && method === 'triggerUpdate') {
        if (!ctx.hasRevokePermission()) {
          throw new Error('当前令牌无触发更新权限（请手动将管理员固定令牌写入远端 remote-hub-admin-tokens.json）');
        }
        return ctx.triggerSelfUpdate(String(args[0] ?? ''));
      }
      if (panel === 'logs' && method === 'tail') {
        const rawLimit = Number(args[0] ?? 100);
        const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(1000, Math.floor(rawLimit))) : 100;
        return {
          coreLogs: ctx.readCoreLogs ? ctx.readCoreLogs(limit) : readCoreLogsFallback(ctx.dataDir, limit),
          devices: ctx.listDevices().map((d) => ({ deviceId: d.deviceId, alias: d.assignedAlias, status: d.status })),
        };
      }
      return { error: `Unknown panel/method: ${panel}.${method}` };
    },
  };
}
