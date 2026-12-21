import type { ServerResponse } from 'node:http';
import { hostname } from 'node:os';
import { EDGE_SETUP_PANEL_CSS, EDGE_SETUP_PANEL_JS } from './edge-setup-panel.ts';
import {
  normalizePetFxEasterEgg,
  normalizePetFxJsTofu,
  normalizePetFxMode,
  type PersistedEdgeState,
  type PetFxMode,
  type WorldInstallTarget,
} from '../core/edge-state.ts';
import type { PendingJsReview } from '../fx/fx-sync.ts';
import type { EdgeIpcBridge } from '../core/ipc-bridge.ts';
import type { RemoteWebUiAuthStatus } from './remote-auth.ts';
import type { EdgeConnectionDiagnostics } from '../core/ws-client.ts';

export interface EdgeSetupPayload {
  remoteCoreUrl?: string;
  hubWsUrl?: string;
  hubHttpUrl?: string;
  deviceAlias?: string;
  pairingToken?: string;
  remoteWebUiPassword?: string;
  pinnedSha256?: string;
  caPath?: string;
  worldInstallTarget?: WorldInstallTarget;
}

export interface EdgeAdvancedPayload {
  petFxMode?: PetFxMode;
  petFxEasterEgg?: boolean;
  petFxJsTofu?: boolean;
}

export interface EdgeLanPeerView {
  deviceId: string;
  deviceAlias?: string;
  direction: 'inbound' | 'outbound';
  ip: string;
  port: number;
  connectedAt: number;
  lastRttMs: number | null;
}

export interface EdgeLanDiagnostics {
  enabled: boolean;
  localEndpoints: Array<{ ip: string; port: number }>;
  peers: EdgeLanPeerView[];
}

export interface EdgeSetupPanelDeps {
  state: PersistedEdgeState;
  ipcBridge: EdgeIpcBridge;
  getDiagnostics: () => EdgeConnectionDiagnostics;
  getRemoteAuthStatus?: () => RemoteWebUiAuthStatus;
  getLanStatus?: () => EdgeLanDiagnostics;
  pingLanPeers?: () => Promise<EdgeLanDiagnostics>;
  readRecentLogs: (tail: number) => string[];
  saveSetup: (payload: EdgeSetupPayload) => Promise<void>;
  saveAdvanced?: (payload: EdgeAdvancedPayload) => Promise<void>;
  listPendingFxReviews?: () => PendingJsReview[];
  approvePendingFxReview?: (reviewId: string, trustDeviceMinutes?: number) => boolean;
  rejectPendingFxReview?: (reviewId: string) => boolean;
  scheduleOfflineGuideCheck: (delayMs?: number) => void;
}

export function applyEdgeSetupPayload(state: PersistedEdgeState, payload: EdgeSetupPayload): void {
  const asString = (v: unknown): string | undefined => (typeof v === 'string' ? v.trim() : undefined);
  const validateUrl = (raw: string | undefined, allowedProtocols: readonly string[], field: string): string | undefined => {
    if (raw === undefined) return undefined;
    if (!raw) return '';
    let parsed: URL;
    try {
      parsed = new URL(raw);
    } catch {
      throw new Error(`Invalid URL for ${field}`);
    }
    if (!allowedProtocols.includes(parsed.protocol)) {
      throw new Error(`Unsupported protocol for ${field}: ${parsed.protocol}`);
    }
    return raw;
  };

  const remoteCoreUrl = validateUrl(asString(payload.remoteCoreUrl), ['http:', 'https:'], 'remoteCoreUrl');
  const hubWsUrl = validateUrl(asString(payload.hubWsUrl), ['ws:', 'wss:'], 'hubWsUrl');
  const hubHttpUrl = validateUrl(asString(payload.hubHttpUrl), ['http:', 'https:'], 'hubHttpUrl');
  const deviceAlias = asString(payload.deviceAlias);
  const pairingToken = asString(payload.pairingToken);
  const remoteWebUiPassword = typeof payload.remoteWebUiPassword === 'string' ? payload.remoteWebUiPassword : undefined;
  const pinnedSha256 = asString(payload.pinnedSha256);
  const caPath = asString(payload.caPath);

  if (remoteCoreUrl !== undefined) state.remoteCoreUrl = remoteCoreUrl;
  if (hubWsUrl !== undefined) state.hubWsUrl = hubWsUrl;
  if (hubHttpUrl !== undefined) state.hubHttpUrl = hubHttpUrl;
  if (deviceAlias !== undefined) state.deviceAlias = deviceAlias || hostname();
  if (pairingToken !== undefined) state.pairingToken = pairingToken;
  if (remoteWebUiPassword !== undefined) state.remoteWebUiPassword = remoteWebUiPassword;
  if (pinnedSha256 !== undefined) state.pinnedSha256 = pinnedSha256 || undefined;
  if (caPath !== undefined) state.caPath = caPath || undefined;
  if (payload.worldInstallTarget !== undefined) {
    if (payload.worldInstallTarget === 'ask' || payload.worldInstallTarget === 'local' || payload.worldInstallTarget === 'remote') {
      state.worldInstallTarget = payload.worldInstallTarget;
    } else {
      throw new Error('Invalid worldInstallTarget');
    }
  }
}

export function buildEdgeSetupManifestProvider(
  state: Pick<PersistedEdgeState, 'hubWsUrl'>,
  wsConnected: boolean,
  remoteAuth?: RemoteWebUiAuthStatus,
): Record<string, unknown> {
  const authBlocked = Boolean(remoteAuth?.required && !remoteAuth.authenticated);
  return {
    id: 'world:edge-setup',
    kind: 'world',
    label: '远端连接',
    availability: 'active',
    lamps: [
      {
        label: '远端网关',
        state: authBlocked ? 'warn' : wsConnected ? 'online' : 'offline',
        hint: authBlocked ? (remoteAuth?.error || '远端 WebUI 需要密码') : (state.hubWsUrl || '未配置'),
      },
    ],
    badges: [
      {
        label: '连接状态',
        value: authBlocked ? '需要密码' : wsConnected ? '已连接' : '未连接',
        tone: authBlocked ? 'warn' : wsConnected ? 'on' : 'off',
      },
    ],
    panels: [
      { id: 'connection', title: '连接与诊断', getMethods: ['state'] },
      { id: 'advanced', title: '高级设置', getMethods: ['state'] },
    ],
    configGroups: [],
    declared: true,
    agentVisible: false,
    prefixDrifted: false,
    client: {
      js: '/assets/edge-local/edge-setup/webui.js',
      css: '/assets/edge-local/edge-setup/webui.css',
    },
  };
}

export function serveEdgeSetupAsset(pathname: string, res: ServerResponse): boolean {
  if (pathname === '/assets/edge-local/edge-setup/webui.js') {
    res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-cache' });
    res.end(EDGE_SETUP_PANEL_JS);
    return true;
  }
  if (pathname === '/assets/edge-local/edge-setup/webui.css') {
    res.writeHead(200, { 'content-type': 'text/css; charset=utf-8', 'cache-control': 'no-cache' });
    res.end(EDGE_SETUP_PANEL_CSS);
    return true;
  }
  return false;
}

export async function invokeEdgeSetupPanel(
  method: string,
  args: unknown[],
  deps: EdgeSetupPanelDeps,
): Promise<{ handled: boolean; status: number; body: unknown }> {
  const { state } = deps;
  if (method === 'state') {
    return {
      handled: true,
      status: 200,
      body: {
        setup: {
          remoteCoreUrl: state.remoteCoreUrl,
          hubWsUrl: state.hubWsUrl,
          pinnedSha256: state.pinnedSha256 ?? '',
          caPath: state.caPath ?? '',
          worldInstallTarget: state.worldInstallTarget,
          petFxMode: normalizePetFxMode(state.petFxMode),
          petFxEasterEgg: normalizePetFxEasterEgg(state.petFxEasterEgg),
          petFxJsTofu: normalizePetFxJsTofu(state.petFxJsTofu),
        },
        pendingFxReviews: deps.listPendingFxReviews?.() ?? [],
        deviceId: state.deviceId,
        deviceAlias: state.deviceAlias,
        hasPairingToken: Boolean(state.pairingToken),
        hasWebUiPassword: Boolean(state.remoteWebUiPassword),
        remoteAuth: deps.getRemoteAuthStatus?.() ?? { required: false, authenticated: false, error: null },
        diag: deps.getDiagnostics(),
        lan: deps.getLanStatus?.() ?? { enabled: false, localEndpoints: [], peers: [] },
        logs: deps.readRecentLogs(80),
      },
    };
  }
  if (method === 'pingLan') {
    const lan = deps.pingLanPeers
      ? await deps.pingLanPeers()
      : (deps.getLanStatus?.() ?? { enabled: false, localEndpoints: [], peers: [] });
    return { handled: true, status: 200, body: { ok: true, lan } };
  }
  if (method === 'saveAdvanced') {
    try {
      const payload = (args[0] && typeof args[0] === 'object' ? args[0] : {}) as EdgeAdvancedPayload;
      if (payload.petFxMode !== undefined && payload.petFxMode !== 'off' && payload.petFxMode !== '2d' && payload.petFxMode !== 'full') {
        throw new Error('Invalid petFxMode');
      }
      if (payload.petFxEasterEgg !== undefined && typeof payload.petFxEasterEgg !== 'boolean') {
        throw new Error('Invalid petFxEasterEgg');
      }
      if (payload.petFxJsTofu !== undefined && typeof payload.petFxJsTofu !== 'boolean') {
        throw new Error('Invalid petFxJsTofu');
      }
      if (deps.saveAdvanced) {
        await deps.saveAdvanced(payload);
      } else {
        if (payload.petFxMode !== undefined) state.petFxMode = payload.petFxMode;
        if (payload.petFxEasterEgg !== undefined) state.petFxEasterEgg = payload.petFxEasterEgg;
        if (payload.petFxJsTofu !== undefined) state.petFxJsTofu = payload.petFxJsTofu;
      }
      return {
        handled: true,
        status: 200,
        body: {
          ok: true,
          petFxMode: normalizePetFxMode(state.petFxMode),
          petFxEasterEgg: normalizePetFxEasterEgg(state.petFxEasterEgg),
          petFxJsTofu: normalizePetFxJsTofu(state.petFxJsTofu),
        },
      };
    } catch (err) {
      return { handled: true, status: 400, body: { error: err instanceof Error ? err.message : String(err) } };
    }
  }
  if (method === 'approvePendingFxReview') {
    const req = (args[0] && typeof args[0] === 'object' ? args[0] : {}) as { reviewId?: unknown; trustDeviceMinutes?: unknown };
    const reviewId = typeof req.reviewId === 'string' ? req.reviewId.trim() : '';
    const trustMinutes = typeof req.trustDeviceMinutes === 'number' && req.trustDeviceMinutes > 0 ? req.trustDeviceMinutes : 0;
    const ok = reviewId ? (deps.approvePendingFxReview?.(reviewId, trustMinutes) ?? false) : false;
    return { handled: true, status: 200, body: { ok, pendingFxReviews: deps.listPendingFxReviews?.() ?? [] } };
  }
  if (method === 'rejectPendingFxReview') {
    const req = (args[0] && typeof args[0] === 'object' ? args[0] : {}) as { reviewId?: unknown };
    const reviewId = typeof req.reviewId === 'string' ? req.reviewId.trim() : '';
    const ok = reviewId ? (deps.rejectPendingFxReview?.(reviewId) ?? false) : false;
    return { handled: true, status: 200, body: { ok, pendingFxReviews: deps.listPendingFxReviews?.() ?? [] } };
  }
  if (method === 'save') {
    try {
      const payload = (args[0] && typeof args[0] === 'object' ? args[0] : {}) as EdgeSetupPayload;
      await deps.saveSetup(payload);
      deps.scheduleOfflineGuideCheck(3_500);
      return { handled: true, status: 200, body: { ok: true } };
    } catch (err) {
      return { handled: true, status: 400, body: { error: err instanceof Error ? err.message : String(err) } };
    }
  }
  if (method === 'pickCa') {
    if (typeof process.send !== 'function') {
      return { handled: true, status: 200, body: { path: null } };
    }
    const currentPath = typeof args[0] === 'string' && args[0] ? args[0] : undefined;
    const picked = await deps.ipcBridge.request<string>('edge:pick-path', {
      kind: 'file',
      title: '选择 CA 证书文件',
      extensions: ['pem', 'crt', 'cer'],
      ...(currentPath ? { currentPath } : {}),
    });
    return { handled: true, status: 200, body: { path: picked ?? null } };
  }
  return { handled: true, status: 404, body: { error: `Unknown edge-setup method: ${method}` } };
}
