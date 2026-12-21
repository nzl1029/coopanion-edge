import { randomUUID } from 'node:crypto';
import type {
  OutputTap,
  RunPhase,
  ToolDef,
  World,
  WorldHost,
  WorldWebUiDecl,
} from 'cortico/core/types.ts';
import type { Language } from 'cortico/core/language.ts';
import type { WorldDefinition, WorldSection } from 'cortico/world.ts';
import {
  DEFAULT_RECONNECT_GRACE_MS,
  DEFAULT_TOOL_RECONNECT_WAIT_MS,
  EDGE_PROTOCOL_VERSION,
  RENDER_REQ_TIMEOUT_MS,
  type EdgeToHubMessage,
  type OutputTapChunk,
  type WireEventEnvelope,
  type WireLanEndpoint,
  type WireTransitionManifestEntry,
  type WireWorldDescriptor,
} from '../../coopanion-edge/src/core/protocol.ts';
import {
  RemoteHubEdgeGateway,
  type EdgeDeviceSocket,
  type PairingRecord,
} from './edge-gateway.ts';
import {
  HubSelfUpdater,
  type HubSelfUpdateTriggerResult,
  type RemoteUpdateStatus,
} from './hub/self-update.ts';
import { HubPeerRelay } from './hub/peer-relay.ts';
import {
  HubStateStore,
  REMOTE_HUB_CACHE_SCHEMA_VERSION,
  sanitizeDeviceAlias,
} from './hub/state-store.ts';
import { HubPetOrchestrator } from './hub/pet-orchestrator.ts';
import { HubToolRouter } from './hub/tool-router.ts';
import {
  CALLER_EDGE_TOKEN_HEADER,
  attachCallerEdgeTokenMiddleware,
  buildRemoteHubWebUi,
  getCallerEdgeToken,
  runWithCallerEdgeToken,
} from './hub/webui-routes.ts';

export {
  CALLER_EDGE_TOKEN_HEADER,
  REMOTE_HUB_CACHE_SCHEMA_VERSION,
  attachCallerEdgeTokenMiddleware,
  getCallerEdgeToken,
  runWithCallerEdgeToken,
  sanitizeDeviceAlias,
};
export type { RemoteUpdateStatus, HubSelfUpdateTriggerResult };

export type OutputRoutingMode = 'follow-input' | 'primary-device' | 'broadcast-all';
export type PetPresenceMode = 'all' | 'single';

export interface RemoteHubConfig extends WorldSection {
  edgeHost: string;
  edgePort: number;
  reconnectGraceMs: number;
  toolReconnectWaitMs: number;
  toolTimeoutMs: number;
  outputRouting: OutputRoutingMode;
  primaryDeviceId?: string;
  petPresenceMode?: PetPresenceMode;
  activePetDeviceId?: string;
  /** 活跃设备断线后触发桌宠自动迁移与离线事件通知的防抖时长（毫秒，默认 3000）。 */
  disconnectFailoverMs?: number;
}

export interface RemoteDeviceState {
  deviceId: string;
  requestedAlias: string;
  assignedAlias: string;
  platform: string;
  status: 'online' | 'grace-offline';
  sessionEpoch: number;
  connectedAt: string;
  disconnectedAt?: string;
  graceTimer?: ReturnType<typeof setTimeout>;
  disconnectNotifyTimer?: ReturnType<typeof setTimeout>;
  socket: EdgeDeviceSocket | null;
  worlds: WireWorldDescriptor[];
  packIds: string[];
  transitionManifest?: WireTransitionManifestEntry[];
  lanEndpoints?: WireLanEndpoint[];
}

interface PendingRenderReq {
  reqId: string;
  timer: ReturnType<typeof setTimeout>;
  resolve: (envelope: WireEventEnvelope | null) => void;
}

export interface RemoteHubOptions {
  dataDir?: string;
  config?: Partial<RemoteHubConfig>;
  /** 当生效的设备/工具前缀发生变化、Core 需要重载前缀时触发。 */
  onReloadPrefix?: () => Promise<void> | void;
  /** 可选：大模型探针回调，用于 `diag.ping` 的三段式测量。 */
  measureLlmLatencyMs?: () => Promise<number | undefined>;
  /** 可选：为 `logs` WebUI 面板提供远端 Core 日志行。 */
  readCoreLogs?: (tailLines?: number) => string[];
  /** 可选：宿主侧持久化回调（由 `WorldContext.persist` 接入）。 */
  persistConfig?: (patch: Partial<RemoteHubConfig>) => void;
  /** 显式开关：是否允许经已鉴权的管理端触发按 Release 标签自更新（默认读取 `COOPANION_REMOTE_SELF_UPDATE=1`）。 */
  selfUpdateEnabled?: boolean;
  /** 可选：覆盖远端版本号（默认从仓库根 `package.json` 读取）。 */
  serverVersion?: string;
  /** 可选：测试或自定义部署注入的自更新执行器。 */
  runSelfUpdate?: (targetTag: string, statusFile: string) => Promise<{ ok: boolean; error?: string }>;
  /** 可选：测试或自定义部署注入的重启钩子。 */
  requestRestart?: () => void;
  /** 可选：动态读取当前桌宠用户展示名（用于 `server.welcome` 下发最新名字，不受挂载快照滞后影响）。 */
  getDisplayName?: () => string | undefined;
}

/** 高频变动、绝不允许进入 System Prefix `ENV_PROMPT.md` 的键。 */
const HIGH_FREQ_ENV_KEYS = new Set([
  'mouseX',
  'mouseY',
  'cursorX',
  'cursorY',
  'activeWindowTitle',
  'focusedWindow',
  'timestamp',
  'uptimeSec',
]);

/** 与 `cortico/core/template.ts` 完全一致的占位符语法：`{{name}}` 或 `{{name | 缺省文案}}`。 */
const ENV_TEMPLATE_PLACEHOLDER_RE = /\{\{\s*([\w.]+)\s*(?:\|([^}]*))?\}\}/g;
const STANDALONE_PLACEHOLDER_LINE_RE = /^\{\{\s*([\w.]+)\s*(?:\|([^}]*))?\}\}$/;

interface WorldPromptDeviceEntry {
  alias: string;
  platform: string;
  envVars: Record<string, string>;
}

/**
 * 渲染单个 `worldId` 的聚合提示词段落：
 * - 所有设备渲染值一致的占位符直接填入唯一正文，不重复出现在设备列表；
 * - 不同设备值有差异的占位符：独占一行时移除整行，嵌入句中时替换为 `（见下方各设备）`，各设备非空值下沉至对应设备行；
 * - 未被模板引用的剩余 `envVars` 同样归入各设备行；
 * - 若所有设备均无任何需要展示的差异/剩余 `envVars`，则输出紧凑单行 `运行设备：...`。
 */
export function renderWorldPromptSection(
  worldId: string,
  staticPrompt: string,
  entries: readonly WorldPromptDeviceEntry[],
): string {
  const referencedKeys = new Set<string>();
  const differingValues = new Map<string, string[]>();

  const resolveForEntries = (
    name: string,
    fallback: string | undefined,
  ): { declared: boolean; unanimous: boolean; value: string; perDevice: string[] } => {
    let anyDeclared = false;
    const fallbackText = fallback === undefined ? '' : fallback.trim();
    const perDevice = entries.map((e) => {
      if (!Object.prototype.hasOwnProperty.call(e.envVars, name)) return '';
      anyDeclared = true;
      const raw = e.envVars[name] ?? '';
      return raw !== '' ? raw : fallbackText;
    });
    if (!anyDeclared) {
      return { declared: false, unanimous: true, value: '', perDevice };
    }
    referencedKeys.add(name);
    const first = perDevice[0] ?? '';
    const unanimous = perDevice.every((v) => v === first);
    if (!unanimous && !differingValues.has(name)) {
      differingValues.set(name, perDevice);
    }
    return { declared: true, unanimous, value: first, perDevice };
  };

  let renderedBody = '';
  if (staticPrompt) {
    const outLines: string[] = [];
    for (const rawLine of staticPrompt.replace(/\r\n/g, '\n').split('\n')) {
      const standalone = STANDALONE_PLACEHOLDER_LINE_RE.exec(rawLine.trim());
      if (standalone) {
        const [, name, fallback] = standalone;
        const resolved = resolveForEntries(name, fallback);
        if (!resolved.declared) {
          outLines.push(rawLine);
        } else if (resolved.unanimous) {
          if (resolved.value !== '') outLines.push(resolved.value);
        }
        // 差异键独占一行：整行移除，真实值下沉至下方各设备行
        continue;
      }
      const replaced = rawLine.replace(ENV_TEMPLATE_PLACEHOLDER_RE, (whole, name: string, fallback?: string) => {
        const resolved = resolveForEntries(name, fallback);
        if (!resolved.declared) return whole;
        return resolved.unanimous ? resolved.value : '（见下方各设备）';
      });
      outLines.push(replaced);
    }
    renderedBody = outLines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  }

  // 组装每台设备需展示的差异键 + 未引用剩余键
  const deviceDisplayVars = entries.map((e, idx) => {
    const vars: Array<[string, string]> = [];
    for (const [k, vals] of differingValues.entries()) {
      const v = (vals[idx] ?? '').trim();
      if (v) vars.push([k, v]);
    }
    for (const [k, raw] of Object.entries(e.envVars)) {
      if (referencedKeys.has(k)) continue;
      const v = raw.trim();
      if (v) vars.push([k, v]);
    }
    return vars;
  });

  const hasAnyDeviceVars = deviceDisplayVars.some((vars) => vars.length > 0);
  const parts: string[] = [];
  if (renderedBody) parts.push(renderedBody);

  if (!hasAnyDeviceVars) {
    const compactList = entries.map((e) => `${e.alias}（${e.platform}）`).join('、');
    parts.push(`运行设备：${compactList}`);
  } else {
    const envLines = entries.map((e, idx) => {
      const inlineParts: string[] = [];
      const multilineParts: string[] = [];
      for (const [k, trimmed] of deviceDisplayVars[idx]) {
        if (trimmed.includes('\n') || trimmed.length > 120) {
          multilineParts.push(`  - ${k}:\n${trimmed.split('\n').map((line) => `    ${line}`).join('\n')}`);
        } else {
          inlineParts.push(`${k}: ${trimmed}`);
        }
      }
      const header = `- **[${e.alias}]**（${e.platform}）${inlineParts.length > 0 ? `：${inlineParts.join(', ')}` : ''}`;
      return multilineParts.length > 0 ? `${header}\n${multilineParts.join('\n')}` : header;
    });
    parts.push(`### 运行设备（${worldId}）\n${envLines.join('\n')}`);
  }

  return parts.join('\n\n');
}

export function defaultRemoteHubConfig(): RemoteHubConfig {
  return {
    enabled: false,
    edgeHost: '127.0.0.1',
    edgePort: 7789,
    reconnectGraceMs: DEFAULT_RECONNECT_GRACE_MS,
    toolReconnectWaitMs: DEFAULT_TOOL_RECONNECT_WAIT_MS,
    toolTimeoutMs: 60_000,
    outputRouting: 'follow-input',
    petPresenceMode: 'all',
  };
}

/**
 * 多端远端枢纽 World（`cortico-world-remote-hub`）。
 *
 * 以标准 Cortico `World` 扩展的形式挂载在远端 Core 上，同时在内部托管一个
 * 独立的边缘网关（HTTP/WS + `/edge/blobs`），以 `DevicePairingToken` 认证。
 */
export class RemoteHubWorld implements World {
  readonly id = 'remote-hub';
  readonly gateway: RemoteHubEdgeGateway;

  private readonly cfg: RemoteHubConfig;
  private readonly opts: RemoteHubOptions;
  private readonly stateStore: HubStateStore;
  private readonly selfUpdater: HubSelfUpdater;
  private readonly peerRelay: HubPeerRelay;
  private readonly petOrchestrator: HubPetOrchestrator;
  private readonly toolRouter: HubToolRouter;

  private host: WorldHost | null = null;
  private epochCounter = 0;

  private readonly devices = new Map<string, RemoteDeviceState>();
  /** 幂等与游标查找表，键为 `${deviceId}:${seq}`。 */
  private readonly processedSeqToCursor = new Map<string, number>();
  /** 进行中的 `event.push` promise，键为 `${deviceId}:${seq}`，用于并发重放去重。 */
  private readonly inFlightSeqs = new Map<string, Promise<number>>();
  private readonly pendingRenderReqs = new Map<string, PendingRenderReq>();
  /** 已登记待消费的边缘 `event.defer` 去重集合（按 `${deviceId}:${worldId}:${eventType}`）。 */
  private readonly pendingEdgeDeferred = new Set<string>();

  /** 记录最近一批入站事件由哪台设备触发（供 `follow-input` 使用）。 */
  private lastInputDeviceId: string | null = null;
  /** 记录当前这一轮大模型是否已显式对某台设备调用了发言工具。 */
  private explicitSpeechDeviceInRound: string | null = null;
  private lastPrefixSignature = '';
  private chatHistoryScannedCursor = 0;
  /** 最近一次已投递给 Core 的 `desktop-pet.figure` 装扮键，用于跨端与重开窗回声的云端权威去重。 */
  private lastDeliveredFigureKey: string | null = null;

  constructor(opts: RemoteHubOptions = {}) {
    this.opts = opts;
    this.cfg = { ...defaultRemoteHubConfig(), ...(opts.config ?? {}) };
    this.stateStore = new HubStateStore({
      dataDir: opts.dataDir,
      getDevices: () => this.devices,
    });
    this.selfUpdater = new HubSelfUpdater({
      dataDir: opts.dataDir,
      selfUpdateEnabled: opts.selfUpdateEnabled,
      serverVersion: opts.serverVersion,
      runSelfUpdate: opts.runSelfUpdate,
      requestRestart: opts.requestRestart,
      onBeforeRestart: () => this.stateStore.saveColdStartCache(),
    });
    this.peerRelay = new HubPeerRelay(() => this.devices);
    this.petOrchestrator = new HubPetOrchestrator({
      cfg: this.cfg,
      getDevices: () => this.devices,
      getHost: () => this.host,
      getLastInputDeviceId: () => this.lastInputDeviceId,
      setLastInputDeviceId: (deviceId) => {
        this.lastInputDeviceId = deviceId;
      },
      persistConfig: opts.persistConfig,
    });

    this.gateway = new RemoteHubEdgeGateway({
      host: this.cfg.edgeHost,
      port: this.cfg.edgePort,
      validatePairingToken: (token) => this.stateStore.getPairingToken(token),
      getActiveSessionEpoch: (deviceId) => {
        const dev = this.devices.get(deviceId);
        return dev?.status === 'online' ? dev.sessionEpoch : 0;
      },
      resolveCoreBlob: (handle) => this.host?.blob(handle) ?? null,
      authorizeChatHistoryBlob: (deviceId, handle) => this.authorizeChatHistoryBlob(deviceId, handle),
      onSocketConnected: () => {},
      onSocketMessage: (socket, msg) => this.handleEdgeMessage(socket, msg),
      onSocketClosed: (socket) => this.handleSocketClosed(socket),
    });

    this.toolRouter = new HubToolRouter({
      cfg: this.cfg,
      gateway: this.gateway,
      getDevices: () => this.devices,
      onExplicitSpeechDevice: (deviceId) => {
        this.explicitSpeechDeviceInRound = deviceId;
      },
      movePetToDevice: (target, moveOpts) =>
        this.petOrchestrator.movePetToDevice(target, { ...moveOpts, triggerSource: 'tool' }),
    });
  }

  async start(host: WorldHost): Promise<void> {
    this.host = host;
    await this.gateway.start();
    // P1-3：为冷启动缓存里每台 `grace-offline` 设备重新挂上宽限期到期定时器
    for (const dev of this.devices.values()) {
      if (dev.status === 'grace-offline' && !dev.graceTimer) {
        this.scheduleGraceExpiry(dev);
      }
    }
    this.lastPrefixSignature = this.toolRouter.computePrefixSignature();
    const persistedSkin = (
      this.getSharedWorldConfigs()['desktop-pet'] as { skin?: Record<string, unknown> } | undefined
    )?.skin;
    if (persistedSkin && typeof persistedSkin === 'object') {
      const fig = typeof persistedSkin.figure === 'string' ? persistedSkin.figure.trim() : '';
      const scheme = typeof persistedSkin.scheme === 'string' ? persistedSkin.scheme.trim() : '';
      if (fig) {
        this.lastDeliveredFigureKey = fig === 'coo' ? 'coo' : `${fig}:${scheme}`;
      }
    }
  }

  async stop(): Promise<void> {
    for (const dev of this.devices.values()) {
      if (dev.graceTimer) {
        clearTimeout(dev.graceTimer);
        dev.graceTimer = undefined;
      }
      if (dev.disconnectNotifyTimer) {
        clearTimeout(dev.disconnectNotifyTimer);
        dev.disconnectNotifyTimer = undefined;
      }
    }
    this.toolRouter.stop();
    for (const pending of this.pendingRenderReqs.values()) {
      clearTimeout(pending.timer);
      pending.resolve(null);
    }
    this.pendingRenderReqs.clear();
    this.petOrchestrator.stop();
    this.peerRelay.stop();
    await this.gateway.stop();
    this.host = null;
  }

  /* ---------- 配对令牌与共享配置管理（委派至 HubStateStore） ---------- */

  issuePairingToken(label: string, deviceId?: string): PairingRecord {
    return this.stateStore.issuePairingToken(label, deviceId);
  }

  getAdminTokensPath(): string {
    return this.stateStore.getAdminTokensPath();
  }

  loadAdminTokens(): Set<string> {
    return this.stateStore.loadAdminTokens();
  }

  hasRevokePermission(callerToken: string | undefined = getCallerEdgeToken()): boolean {
    return this.stateStore.hasRevokePermission(callerToken);
  }

  revokePairingToken(tokenOrId: string): boolean {
    return this.stateStore.revokePairingToken(tokenOrId, (deviceId) => {
      this.peerRelay.revokeDeviceSessionKeys(deviceId, 'pairing_revoked');
      const dev = this.devices.get(deviceId);
      dev?.socket?.close(4001, 'pairing_revoked');
    });
  }

  deleteRevokedPairingToken(tokenOrId: string): boolean {
    return this.stateStore.deleteRevokedPairingToken(tokenOrId);
  }

  listPairingTokens(): Array<Omit<PairingRecord, 'token'> & { id: string; tokenPreview: string }> {
    return this.stateStore.listPairingTokens();
  }

  setSharedWorldConfig(
    worldId: string,
    sharedConfig: Record<string, unknown>,
    expectedRevision?: number,
    sourceDeviceId?: string,
  ): { ok: boolean; revision: number; conflict?: boolean } {
    return this.stateStore.setSharedWorldConfig(worldId, sharedConfig, expectedRevision, sourceDeviceId);
  }

  getSharedWorldConfigs(): Record<string, Record<string, unknown>> {
    return this.stateStore.getSharedWorldConfigs();
  }

  listDevices(): Array<{
    deviceId: string;
    assignedAlias: string;
    platform: string;
    status: 'online' | 'grace-offline';
    sessionEpoch: number;
    worldCount: number;
    packCount: number;
  }> {
    return [...this.devices.values()].map((d) => ({
      deviceId: d.deviceId,
      assignedAlias: d.assignedAlias,
      platform: d.platform,
      status: d.status,
      sessionEpoch: d.sessionEpoch,
      worldCount: d.worlds.length,
      packCount: d.packIds.length,
    }));
  }

  getSchemaWarnings(): readonly string[] {
    return this.toolRouter.getSchemaWarnings();
  }

  setOutputRouting(mode: OutputRoutingMode, primaryDeviceId?: string): { outputRouting: OutputRoutingMode; primaryDeviceId: string } {
    if (mode !== 'follow-input' && mode !== 'primary-device' && mode !== 'broadcast-all') {
      throw new Error(`Invalid outputRouting mode: ${String(mode)}`);
    }
    this.cfg.outputRouting = mode;
    this.cfg.primaryDeviceId = mode === 'primary-device' && primaryDeviceId ? primaryDeviceId : undefined;
    try {
      this.opts.persistConfig?.({
        outputRouting: this.cfg.outputRouting,
        primaryDeviceId: this.cfg.primaryDeviceId ?? '',
      });
    } catch { /* ignore if host persist unavailable */ }
    return { outputRouting: this.cfg.outputRouting, primaryDeviceId: this.cfg.primaryDeviceId ?? '' };
  }

  setPetPresenceMode(
    mode: PetPresenceMode,
    activeDeviceId?: string,
  ): { petPresenceMode: PetPresenceMode; activePetDeviceId: string } {
    return this.petOrchestrator.setPetPresenceMode(mode, activeDeviceId);
  }

  async movePetToDevice(
    targetDevice: string,
    opts: {
      targetX?: number;
      targetY?: number;
      effectId?: string;
      transferTimeoutMs?: number;
      triggerSource?: 'tool' | 'panel' | 'internal';
    } = {},
  ): Promise<{ ok: boolean; text: string; effectId?: string }> {
    return this.petOrchestrator.movePetToDevice(targetDevice, opts);
  }

  /* ---------- Cortico World 契约：tools() 与 envPromptVars() ---------- */

  tools(): ToolDef[] {
    return this.toolRouter.tools();
  }

  envPromptVars(): Record<string, string> | null {
    if (this.devices.size === 0) return null;

    const worldsById = new Map<
      string,
      { staticPrompt: string; entries: Array<{ alias: string; platform: string; envVars: Record<string, string> }> }
    >();

    for (const dev of this.devices.values()) {
      for (const w of dev.worlds) {
        let bucket = worldsById.get(w.worldId);
        if (!bucket) {
          bucket = { staticPrompt: w.staticEnvPrompt ?? '', entries: [] };
          worldsById.set(w.worldId, bucket);
        } else if (!bucket.staticPrompt && w.staticEnvPrompt) {
          bucket.staticPrompt = w.staticEnvPrompt;
        }
        const filteredVars: Record<string, string> = {};
        for (const [k, v] of Object.entries(w.envVars ?? {})) {
          if (!HIGH_FREQ_ENV_KEYS.has(k)) filteredVars[k] = v;
        }
        bucket.entries.push({ alias: dev.assignedAlias, platform: dev.platform, envVars: filteredVars });
      }
    }

    const sections: string[] = [];
    for (const [worldId, bucket] of worldsById.entries()) {
      sections.push(renderWorldPromptSection(worldId, bucket.staticPrompt, bucket.entries));
    }

    if (this.devices.size >= 2) {
      const allDeviceLabels = [...this.devices.values()]
        .map((d) => `${d.assignedAlias}（${d.platform}）`)
        .join('、');
      sections.push(
        `[多设备调度规范] 当前已连接设备：${allDeviceLabels}。每条入站事件与工具回执均带有 \`[Device: <设备别名>]\` 前缀标明来源设备；当扩展运行在多台设备（工具参数包含 \`device\`）时，调用工具必须通过 \`device\` 参数明确指定目标设备。\`pet_say\`、\`pet_ask\` 的对话内容会自动同步至所有在线设备的对话记录，\`device\` 仅指定目标设备的气泡展示。需要在不同设备间跨屏游走时，可调用 \`pet_move_to_device\`。`,
      );
    }

    sections.push(
      '[设备动态上下线说明] 边缘设备可能随时上线或下线，系统提示词与工具列表不会因设备变化自动重建；工具执行时以实时在线设备状态为准。若单设备变为多设备，未传 device 参数将收到多设备提示，按提示补充 device 参数即可；若多设备变为单设备，指定已下线设备将被拒绝。可随时调用 list_edge_devices 查看当前实时在线设备。',
    );

    return { 'remoteHub.summary': sections.join('\n\n---\n\n') };
  }

  /* ---------- 多端 outputTap() 与 onRunPhase() ---------- */

  outputTap(): OutputTap | undefined {
    if (this.devices.size === 0) return undefined;
    return {
      externalizes: () => false,
      onEvent: (ev) => {
        if (ev.type === 'response.output_text.delta' && typeof ev.delta === 'string') {
          this.routeOutputTap({ kind: 'text_delta', text: ev.delta });
        } else if (ev.type === 'response.output_item.added' && ev.item?.type === 'function_call') {
          this.routeOutputTap({
            kind: 'tool_start',
            toolName: ev.item.name,
            callId: ev.item.call_id,
          });
        } else if (ev.type === 'response.output_item.done' && ev.item?.type === 'function_call') {
          this.routeOutputTap({
            kind: 'tool_end',
            toolName: ev.item.name,
            callId: ev.item.call_id,
          });
        }
      },
      onRoundEnd: () => {
        this.routeOutputTap({ kind: 'round_end' });
        this.explicitSpeechDeviceInRound = null;
      },
    };
  }

  onRunPhase(phase: RunPhase): void {
    for (const dev of this.devices.values()) {
      if (dev.status === 'online' && dev.socket) {
        dev.socket.send({
          type: 'run.phase',
          targetDeviceId: dev.deviceId,
          phase,
        });
      }
    }
  }

  onTurnEnded(): void {
    this.explicitSpeechDeviceInRound = null;
    for (const dev of this.devices.values()) {
      if (dev.status === 'online' && dev.socket) {
        dev.socket.send({ type: 'turn.end' });
      }
    }
  }

  async requestDeferredRender(
    deviceId: string,
    worldId: string,
    eventType: string,
    timeoutMs = Math.max(RENDER_REQ_TIMEOUT_MS, 1_500),
  ): Promise<WireEventEnvelope | null> {
    const dev = this.devices.get(deviceId);
    if (!dev || dev.status !== 'online' || !dev.socket) return null;
    const reqId = randomUUID().slice(0, 12);
    const deadlineMs = Date.now() + timeoutMs;

    return new Promise<WireEventEnvelope | null>((resolve) => {
      const timer = setTimeout(() => {
        this.pendingRenderReqs.delete(reqId);
        resolve(null);
      }, timeoutMs);
      timer.unref?.();
      this.pendingRenderReqs.set(reqId, { reqId, timer, resolve });
      const sent = dev.socket!.send({
        type: 'event.render_req',
        reqId,
        sessionEpoch: dev.sessionEpoch,
        worldId,
        eventType,
        deadlineMs,
      });
      if (!sent) {
        clearTimeout(timer);
        this.pendingRenderReqs.delete(reqId);
        resolve(null);
      }
    });
  }

  /* ---------- WebUI 声明（委派至 hub/webui-routes.ts） ---------- */

  webUi(_language?: Language): WorldWebUiDecl {
    return buildRemoteHubWebUi({
      dataDir: this.opts.dataDir,
      cfg: this.cfg,
      getGatewayPort: () => this.gateway.getPort(),
      getPendingBlobCount: () => this.gateway.getPendingBlobCount(),
      getDevices: () => this.devices,
      listDevices: () => this.listDevices(),
      listPairingTokens: () => this.listPairingTokens(),
      getSchemaWarnings: () => this.getSchemaWarnings(),
      hasRevokePermission: () => this.hasRevokePermission(),
      getAdminTokensPath: () => this.getAdminTokensPath(),
      setOutputRouting: (mode, primaryId) => this.setOutputRouting(mode, primaryId),
      setPetPresenceMode: (mode, activeId) => this.setPetPresenceMode(mode, activeId),
      movePetToDevice: (target, moveOpts) =>
        this.movePetToDevice(target, { ...moveOpts, triggerSource: 'panel' }),
      issuePairingToken: (label) => this.issuePairingToken(label),
      revokePairingToken: (tokenOrId) => this.revokePairingToken(tokenOrId),
      deleteRevokedPairingToken: (tokenOrId) => this.deleteRevokedPairingToken(tokenOrId),
      measureLlmLatencyMs: this.opts.measureLlmLatencyMs,
      getUpdateStatus: () => this.getUpdateStatus(),
      triggerSelfUpdate: (rawTag) => this.triggerSelfUpdate(rawTag),
      readCoreLogs: this.opts.readCoreLogs,
    });
  }

  /* ---------- 内部消息处理与分发 ---------- */

  private async handleEdgeMessage(socket: EdgeDeviceSocket, msg: EdgeToHubMessage): Promise<void> {
    switch (msg.type) {
      case 'client.hello': {
        this.handleClientHello(socket, msg);
        return;
      }

      case 'client.capabilities_update': {
        if (!socket.deviceId) return;
        const dev = this.devices.get(socket.deviceId);
        if (!dev || dev.sessionEpoch !== msg.sessionEpoch) return;
        dev.worlds = msg.worlds;
        dev.packIds = msg.packIds;
        if (msg.transitionManifest) dev.transitionManifest = msg.transitionManifest;
        if (msg.lanEndpoints) dev.lanEndpoints = msg.lanEndpoints;
        this.stateStore.saveColdStartCache();
        await this.maybeReloadPrefix();
        return;
      }

      case 'event.push': {
        if (!socket.deviceId || msg.deviceId !== socket.deviceId) {
          socket.send({ type: 'server.error', code: 'DEVICE_MISMATCH', message: 'event.push deviceId mismatch' });
          return;
        }
        await this.handleEventPush(socket, msg);
        return;
      }

      case 'event.defer': {
        if (!socket.deviceId || msg.deviceId !== socket.deviceId) return;
        this.handleEventDefer(socket, msg);
        return;
      }

      case 'event.withdraw': {
        if (!socket.deviceId || msg.deviceId !== socket.deviceId) return;
        const key = `${socket.deviceId}:${msg.targetSeq}`;
        const cursor = this.processedSeqToCursor.get(key);
        if (cursor !== undefined) {
          await this.host?.withdrawPending?.(cursor);
        }
        return;
      }

      case 'event.promote': {
        if (!socket.deviceId || msg.deviceId !== socket.deviceId) return;
        const key = `${socket.deviceId}:${msg.targetSeq}`;
        const cursor = this.processedSeqToCursor.get(key);
        if (cursor !== undefined) {
          await this.host?.promotePending?.(cursor, msg.trigger);
        }
        return;
      }

      case 'event.render_res': {
        const pending = this.pendingRenderReqs.get(msg.reqId);
        if (pending) {
          clearTimeout(pending.timer);
          this.pendingRenderReqs.delete(msg.reqId);
          pending.resolve(msg.envelope ?? null);
        }
        return;
      }

      case 'tool.outcome': {
        this.toolRouter.handleToolOutcome(socket, msg);
        return;
      }

      case 'config.push': {
        if (!socket.deviceId) return;
        if (msg.worldId && msg.sharedConfig && typeof msg.sharedConfig === 'object') {
          const expectedRev =
            typeof msg.expectedRevision === 'number' && Number.isFinite(msg.expectedRevision)
              ? msg.expectedRevision
              : undefined;
          const res = this.setSharedWorldConfig(msg.worldId, msg.sharedConfig, expectedRev, socket.deviceId);
          if (res.conflict) {
            const current = this.stateStore.getSharedWorldConfigEntry(msg.worldId);
            socket.send({
              type: 'config.sync',
              worldId: msg.worldId,
              sharedConfig: current?.config ?? {},
              revision: res.revision,
              reason: 'conflict',
            });
          }
        }
        return;
      }

      case 'fx.choreography_ack': {
        this.petOrchestrator.handleChoreographyAck(msg);
        return;
      }

      case 'pet.presence_ack': {
        this.petOrchestrator.handlePresenceAck(msg);
        return;
      }

      case 'diag.ping': {
        const t1 = Date.now();
        const llmLatencyMs = await this.opts.measureLlmLatencyMs?.();
        const t2 = Date.now();
        socket.send({
          type: 'diag.pong',
          traceId: msg.traceId,
          t0: msg.t0,
          t1,
          t2,
          ...(llmLatencyMs !== undefined ? { llmLatencyMs } : {}),
        });
        return;
      }

      case 'peer.list_req':
      case 'peer.lan_session_req':
      case 'peer.relay_signal':
      case 'peer.relay_chunk':
      case 'peer.relay_abort':
      case 'peer.relay_ack': {
        this.peerRelay.handleMessage(socket, msg);
        return;
      }

      default:
        return;
    }
  }

  private handleClientHello(socket: EdgeDeviceSocket, msg: Extract<EdgeToHubMessage, { type: 'client.hello' }>): void {
    // P1-1：校验 hello 里的令牌与 WS 升级时的配对记录一致
    const pairing = socket.pairing;
    if (!pairing || pairing.revoked || pairing.token !== msg.pairingToken) {
      socket.send({ type: 'server.error', code: 'UNAUTHORIZED', message: 'Invalid or mismatched pairingToken' });
      socket.close(4001, 'unauthorized');
      return;
    }

    // 显式校验协议版本，不兼容时立即报错并关闭，避免静默退化
    if (msg.protocolVersion !== EDGE_PROTOCOL_VERSION) {
      socket.send({
        type: 'server.error',
        code: 'PROTOCOL_UNSUPPORTED',
        message: `Unsupported protocolVersion=${String(msg.protocolVersion)}, hub requires ${EDGE_PROTOCOL_VERSION}`,
      });
      socket.close(4003, 'protocol_unsupported');
      return;
    }

    // P1-1：防止已绑定的令牌冒充其他 deviceId
    if (pairing.deviceId && pairing.deviceId !== msg.deviceId) {
      socket.send({ type: 'server.error', code: 'DEVICE_MISMATCH', message: 'deviceId does not match pairing record' });
      socket.close(4001, 'device_mismatch');
      return;
    }

    // P1-1：防止未绑定的令牌抢占已被其他配对令牌占用的 deviceId
    if (!pairing.deviceId) {
      if (this.stateStore.hasOtherActiveBinding(pairing.token, msg.deviceId)) {
        socket.send({ type: 'server.error', code: 'DEVICE_OWNED', message: 'deviceId is already bound to another pairing token' });
        socket.close(4001, 'device_owned');
        return;
      }
      pairing.deviceId = msg.deviceId;
    }

    const sessionEpoch = ++this.epochCounter;
    socket.deviceId = msg.deviceId;
    socket.sessionEpoch = sessionEpoch;

    const existing = this.devices.get(msg.deviceId);
    if (existing?.graceTimer) {
      clearTimeout(existing.graceTimer);
      existing.graceTimer = undefined;
    }
    if (existing?.disconnectNotifyTimer) {
      clearTimeout(existing.disconnectNotifyTimer);
      existing.disconnectNotifyTimer = undefined;
    }
    if (existing) {
      if (existing.sessionEpoch > 0) {
        this.gateway.revokeSessionAuthorizations(existing.deviceId, existing.sessionEpoch);
        this.toolRouter.abortSessionToolCalls(
          existing.deviceId,
          existing.sessionEpoch,
          existing.assignedAlias,
          '目标设备已重新建立连接，旧会话工具调用已中止。',
        );
      }
      const oldSocket = existing.socket;
      existing.socket = null;
      existing.status = 'grace-offline';
      if (oldSocket && oldSocket.socketId !== socket.socketId) {
        oldSocket.close(4002, 'replaced_by_reconnect');
      }
    }

    const cleanAlias = sanitizeDeviceAlias(msg.deviceAlias);
    const assignedAlias = existing?.assignedAlias ?? this.allocateUniqueAlias(cleanAlias, msg.deviceId);

    const nextState: RemoteDeviceState = {
      deviceId: msg.deviceId,
      requestedAlias: cleanAlias,
      assignedAlias,
      platform: msg.platform ?? 'unknown',
      status: 'online',
      sessionEpoch,
      connectedAt: new Date().toISOString(),
      socket,
      worlds: msg.worlds,
      packIds: msg.packIds,
      ...(msg.transitionManifest ? { transitionManifest: msg.transitionManifest } : {}),
      ...(msg.lanEndpoints ? { lanEndpoints: msg.lanEndpoints } : {}),
    };

    this.devices.set(msg.deviceId, nextState);
    this.stateStore.saveColdStartCache();

    const petMode = this.cfg.petPresenceMode ?? 'all';
    const postWelcomeTransfer = this.petOrchestrator.resolvePostWelcomePresence(msg.deviceId);

    const liveDisplayName = this.opts.getDisplayName?.()?.trim() || '';
    const petUid = this.stateStore.getPetUid();

    socket.send({
      type: 'server.welcome',
      protocolVersion: EDGE_PROTOCOL_VERSION,
      sessionEpoch,
      assignedAlias,
      reconnectGraceMs: this.cfg.reconnectGraceMs,
      blobEndpoint: '/edge/blobs',
      sharedConfigs: this.getSharedWorldConfigs(),
      sharedConfigRevisions: this.stateStore.getSharedWorldConfigRevisions(),
      serverVersion: this.selfUpdater.getServerVersion(),
      selfUpdateEnabled: this.isSelfUpdateEnabled(),
      updateInProgress: this.selfUpdater.isInProgress(),
      petPresenceMode: petMode,
      activePetDeviceId: this.cfg.activePetDeviceId ?? '',
      ...(petUid ? { petUid } : {}),
      ...(liveDisplayName ? { displayName: liveDisplayName } : {}),
    });

    this.toolRouter.notifyDeviceReconnected(msg.deviceId);

    if (postWelcomeTransfer) {
      void this.petOrchestrator.sendPetPresence(
        nextState,
        postWelcomeTransfer === 'show' ? { visible: true, withEffect: true } : { visible: false },
        5_000,
      );
    }

    void this.maybeReloadPrefix();

    // 通知其余在线设备有新对端上线，便于 fx_sync 等内网/双通道服务自动增量同步
    const peerInfo = {
      deviceId: nextState.deviceId,
      alias: nextState.assignedAlias,
      platform: nextState.platform,
      ...(nextState.lanEndpoints && nextState.lanEndpoints.length > 0 ? { lanEndpoints: nextState.lanEndpoints } : {}),
    };
    for (const other of this.devices.values()) {
      if (other.deviceId !== nextState.deviceId && other.status === 'online' && other.socket) {
        other.socket.send({ type: 'peer.presence', event: 'online', peer: peerInfo });
      }
    }
  }

  private handleSocketClosed(socket: EdgeDeviceSocket): void {
    if (!socket.deviceId) return;
    const dev = this.devices.get(socket.deviceId);
    if (!dev || dev.socket?.socketId !== socket.socketId) return;

    this.gateway.revokeSessionAuthorizations(dev.deviceId, dev.sessionEpoch);
    for (const k of [...this.pendingEdgeDeferred]) {
      if (k.startsWith(`${dev.deviceId}:`)) this.pendingEdgeDeferred.delete(k);
    }

    this.toolRouter.abortSessionToolCalls(
      dev.deviceId,
      dev.sessionEpoch,
      dev.assignedAlias,
      '目标设备在工具执行中途断线，已中止等待。',
    );

    dev.status = 'grace-offline';
    dev.disconnectedAt = new Date().toISOString();
    dev.socket = null;
    const offlinePeer = {
      deviceId: dev.deviceId,
      alias: dev.assignedAlias,
      platform: dev.platform,
      ...(dev.lanEndpoints && dev.lanEndpoints.length > 0 ? { lanEndpoints: dev.lanEndpoints } : {}),
    };
    for (const other of this.devices.values()) {
      if (other.deviceId !== dev.deviceId && other.status === 'online' && other.socket) {
        other.socket.send({ type: 'peer.presence', event: 'offline', peer: offlinePeer });
      }
    }
    this.petOrchestrator.scheduleDisconnectFailover(dev);
    this.scheduleGraceExpiry(dev);
  }

  private scheduleGraceExpiry(dev: RemoteDeviceState): void {
    if (dev.graceTimer) clearTimeout(dev.graceTimer);
    dev.graceTimer = setTimeout(() => {
      if (dev.status === 'grace-offline') {
        this.devices.delete(dev.deviceId);
        this.stateStore.saveColdStartCache();
        this.petOrchestrator.onGraceExpired(dev);
        void this.maybeReloadPrefix();
      }
    }, this.cfg.reconnectGraceMs);
    dev.graceTimer.unref?.();
  }

  private handleEventDefer(
    socket: EdgeDeviceSocket,
    msg: Extract<EdgeToHubMessage, { type: 'event.defer' }>,
  ): void {
    const deviceId = socket.deviceId!;
    const key = `${deviceId}:${msg.worldId}:${msg.eventType}`;
    if (this.pendingEdgeDeferred.has(key)) return;
    this.pendingEdgeDeferred.add(key);

    const dev = this.devices.get(deviceId);
    const fallbackAlias = dev?.assignedAlias ?? deviceId;
    this.host?.pushDeferred(
      {
        type: msg.eventType,
        origin: msg.origin ?? 'external',
        ...(msg.senderKey ? { senderKey: msg.senderKey } : {}),
        ...(msg.tags ? { tags: msg.tags } : {}),
        meta: {
          ...(msg.meta ?? {}),
          deviceId,
          deviceAlias: fallbackAlias,
          worldId: msg.worldId,
        },
        render: async () => {
          this.pendingEdgeDeferred.delete(key);
          const env = await this.requestDeferredRender(deviceId, msg.worldId, msg.eventType);
          if (!env) return null;
          const liveAlias = this.devices.get(deviceId)?.assignedAlias ?? fallbackAlias;
          const rawText = env.text ?? '';
          const text = rawText && !rawText.startsWith('[Device: ') ? `[Device: ${liveAlias}] ${rawText}` : rawText;
          const blobs = this.toolRouter.resolveWireBlobs(env.blobs, deviceId);
          return blobs.length > 0 ? { text, blobs } : text;
        },
      },
      { trigger: msg.trigger },
    );
  }

  /** 提取 `desktop-pet.figure` 的语言无关装扮去重键（仅 `kind === 'failed'` 绝不拦截；纯词表通知回落到当前共享形象）。 */
  private resolveFigureDedupKey(meta?: Record<string, unknown>): string | null {
    const fig = meta?.figure as { kind?: unknown; name?: { id?: unknown } } | undefined;
    if (fig?.kind === 'failed') return null;
    const sharedSkin = (
      this.getSharedWorldConfigs()['desktop-pet'] as { skin?: Record<string, unknown> } | undefined
    )?.skin;
    const sharedFigure = typeof sharedSkin?.figure === 'string' ? sharedSkin.figure.trim() : '';
    const sharedScheme = typeof sharedSkin?.scheme === 'string' ? sharedSkin.scheme.trim() : '';
    const figureId =
      typeof fig?.name?.id === 'string' && fig.name.id.trim()
        ? fig.name.id.trim()
        : sharedFigure;
    if (!figureId) return null;
    if (figureId === 'coo') return 'coo';
    const scheme = sharedFigure === figureId ? sharedScheme : '';
    return `${figureId}:${scheme}`;
  }

  private async handleEventPush(socket: EdgeDeviceSocket, msg: Extract<EdgeToHubMessage, { type: 'event.push' }>): Promise<void> {
    const deviceId = socket.deviceId!;
    const key = `${deviceId}:${msg.seq}`;
    const existingCursor = this.processedSeqToCursor.get(key);
    if (existingCursor !== undefined) {
      socket.send({ type: 'event.ack', ackSeq: msg.seq, assignedCursor: existingCursor });
      return;
    }

    const inFlight = this.inFlightSeqs.get(key);
    if (inFlight) {
      const assignedCursor = await inFlight;
      socket.send({ type: 'event.ack', ackSeq: msg.seq, assignedCursor });
      return;
    }

    const pushPromise = (async (): Promise<number> => {
      const figureDedupKey =
        msg.envelope.type === 'desktop-pet.figure'
          ? this.resolveFigureDedupKey(msg.envelope.meta)
          : null;
      if (figureDedupKey && figureDedupKey === this.lastDeliveredFigureKey) {
        this.processedSeqToCursor.set(key, 0);
        return 0;
      }

      this.lastInputDeviceId = deviceId;
      const blobs = await this.toolRouter.resolveWireBlobsForEvent(msg.envelope.blobs, deviceId, {
        compressForDisplay: msg.envelope.type === 'desktop-pet.self',
      });
      const dev = this.devices.get(deviceId);
      const alias = dev?.assignedAlias ?? deviceId;
      const rawText = msg.envelope.text ?? '';
      const taggedText =
        rawText && !rawText.startsWith('[Device: ')
          ? `[Device: ${alias}] ${rawText}`
          : rawText;

      const pushed = await this.host?.pushEvent(
        {
          type: msg.envelope.type,
          ts: msg.envelope.ts,
          source: msg.envelope.source,
          origin: msg.envelope.origin,
          text: taggedText,
          ...(msg.envelope.senderKey ? { senderKey: msg.envelope.senderKey } : {}),
          ...(msg.envelope.tags ? { tags: msg.envelope.tags } : {}),
          ...(msg.envelope.ephemeral ? { ephemeral: true } : {}),
          meta: {
            ...(msg.envelope.meta ?? {}),
            deviceId,
            deviceAlias: alias,
            edgeSeq: msg.seq,
          },
          ...(blobs.length > 0 ? { blobs } : {}),
        },
        {
          deliver: msg.envelope.deliver ?? true,
          trigger: msg.trigger,
        },
      );

      const assignedCursor = pushed?.cursor ?? 0;
      if (figureDedupKey) {
        this.lastDeliveredFigureKey = figureDedupKey;
      }
      this.processedSeqToCursor.set(key, assignedCursor);
      if (this.processedSeqToCursor.size > 10_000) {
        const oldestKey = this.processedSeqToCursor.keys().next().value;
        if (oldestKey) this.processedSeqToCursor.delete(oldestKey);
      }

      // 将桌宠对话事件静默同步到其余在线设备的对话页（不弹气泡、不发声）
      const CHAT_SYNC_TYPES = new Set([
        'desktop-pet.message',
        'desktop-pet.speech',
        'desktop-pet.answer',
        'desktop-pet.touch',
        'desktop-pet.figure',
        'desktop-pet.self',
      ]);
      if (msg.envelope.source === 'desktop-pet' && CHAT_SYNC_TYPES.has(msg.envelope.type)) {
        const isLocalOnlyMedia = msg.envelope.meta?.localOnlyMedia === true;
        const syncBlobs = isLocalOnlyMedia
          ? []
          : (pushed?.blobs ?? [])
              .filter((b) => typeof b.handle === 'string' && b.handle.length > 0 && b.mime.startsWith('image/'))
              .map((b) => ({
                handle: b.handle,
                mime: b.mime,
                ...(b.name ? { name: b.name } : {}),
              }));
        for (const b of syncBlobs) {
          this.gateway.recordChatImageHandle(b.handle);
        }
        const syncPayload = {
          type: 'chat.sync' as const,
          sourceDeviceId: deviceId,
          sourceAlias: alias,
          event: {
            cursor: assignedCursor || msg.seq,
            type: msg.envelope.type,
            source: msg.envelope.source,
            ts: msg.envelope.ts || new Date().toISOString(),
            text: rawText,
            meta: {
              ...(msg.envelope.meta ?? {}),
              deviceId,
              deviceAlias: alias,
            },
            ...(syncBlobs.length > 0 ? { blobs: syncBlobs } : {}),
          },
        };
        for (const peer of this.devices.values()) {
          if (peer.deviceId === deviceId || peer.status !== 'online' || !peer.socket) continue;
          for (const b of syncBlobs) {
            this.gateway.authorizeHandleForSession(peer.deviceId, peer.sessionEpoch, b.handle);
          }
          peer.socket.send(syncPayload);
        }
      }
      return assignedCursor;
    })();

    this.inFlightSeqs.set(key, pushPromise);
    try {
      const assignedCursor = await pushPromise;
      socket.send({ type: 'event.ack', ackSeq: msg.seq, assignedCursor });
    } finally {
      if (this.inFlightSeqs.get(key) === pushPromise) {
        this.inFlightSeqs.delete(key);
      }
    }
  }

  private routeOutputTap(chunk: OutputTapChunk): void {
    const onlineDevices = [...this.devices.values()].filter((d) => d.status === 'online' && d.socket);
    if (onlineDevices.length === 0) return;

    const sendWithAuth = (dev: RemoteDeviceState, payload: OutputTapChunk) => {
      if (payload.blobHandles) {
        for (const h of payload.blobHandles) {
          this.gateway.authorizeHandleForSession(dev.deviceId, dev.sessionEpoch, h);
        }
      }
      dev.socket!.send({ type: 'output.tap', targetDeviceId: dev.deviceId, chunk: payload });
    };

    if (this.explicitSpeechDeviceInRound && chunk.kind === 'text_delta') {
      const target = onlineDevices.find((d) => d.deviceId === this.explicitSpeechDeviceInRound);
      if (target) sendWithAuth(target, { ...chunk, explicitTargetDeviceId: target.deviceId });
      return;
    }

    if (this.cfg.outputRouting === 'broadcast-all') {
      for (const dev of onlineDevices) sendWithAuth(dev, chunk);
      return;
    }

    if (this.cfg.outputRouting === 'primary-device' && this.cfg.primaryDeviceId) {
      const primary = onlineDevices.find((d) => d.deviceId === this.cfg.primaryDeviceId) ?? onlineDevices[0];
      sendWithAuth(primary, chunk);
      return;
    }

    const active = onlineDevices.find((d) => d.deviceId === this.lastInputDeviceId) ?? onlineDevices[0];
    sendWithAuth(active, chunk);
  }

  private allocateUniqueAlias(requested: string, deviceId: string): string {
    const base = sanitizeDeviceAlias(requested);
    const used = new Set(
      [...this.devices.values()].filter((d) => d.deviceId !== deviceId).map((d) => d.assignedAlias),
    );
    if (!used.has(base)) return base;
    let i = 2;
    while (used.has(`${base}-${i}`)) i++;
    return `${base}-${i}`;
  }

  private authorizeChatHistoryBlob(deviceId: string, handle: string): boolean {
    const dev = this.devices.get(deviceId);
    if (!dev || dev.status !== 'online') return false;
    if (!dev.worlds.some((w) => w.worldId === 'desktop-pet')) return false;

    // 1) 当前进程已登记的聊天图片句柄（O(1) 命中）
    if (this.gateway.hasChatImageHandle(handle)) return true;

    const store = this.host?.store;
    if (!store) return false;

    const isChatImageEvent = (ev: { type?: string; ts?: string; meta?: Record<string, unknown>; blobs?: ReadonlyArray<{ handle?: string; mime?: string }> } | undefined): boolean => {
      if (!ev) return false;
      if (ev.type !== 'desktop-pet.self' && ev.type !== 'desktop-pet.message') return false;
      if (ev.meta?.localOnlyMedia === true && ev.meta.deviceId !== deviceId) return false;
      const matched = ev.blobs?.find(
        (b) => b.handle === handle && typeof b.mime === 'string' && b.mime.split(';')[0].trim().toLowerCase().startsWith('image/'),
      );
      if (!matched) return false;
      if (ev.meta?.localOnlyMedia === true) return true;
      const parsedTs = ev.ts ? Date.parse(ev.ts) : NaN;
      this.gateway.recordChatImageHandle(handle, Number.isFinite(parsedTs) ? parsedTs : Date.now());
      return true;
    };

    // 2) `log:<cursor>[:idx]` 精确回查单条历史事件（支持重启后拉取任意历史聊天图，并保留原事件时间戳用于 30 天 410 判定）
    const logMatch = /^log:(\d+)(?::|$)/.exec(handle);
    if (logMatch && typeof store.get === 'function') {
      const ev = store.get(Number(logMatch[1]));
      if (isChatImageEvent(ev)) return true;
    }

    // 3) 增量扫描最近的 desktop-pet 历史事件，兼容非 `log:<cursor>` 句柄
    if (typeof store.range === 'function' && typeof store.latestCursor === 'function') {
      const latest = store.latestCursor();
      if (latest > this.chatHistoryScannedCursor) {
        const events = store.range({
          fromCursor: this.chatHistoryScannedCursor + 1,
          source: 'desktop-pet',
          limit: 500,
        });
        for (const ev of events) {
          if (ev.type !== 'desktop-pet.self' && ev.type !== 'desktop-pet.message') continue;
          if ((ev.meta as Record<string, unknown> | undefined)?.localOnlyMedia === true) continue;
          const parsedTs = ev.ts ? Date.parse(ev.ts) : NaN;
          const tsMs = Number.isFinite(parsedTs) ? parsedTs : Date.now();
          for (const b of ev.blobs ?? []) {
            if (b.handle && typeof b.mime === 'string' && b.mime.split(';')[0].trim().toLowerCase().startsWith('image/')) {
              this.gateway.recordChatImageHandle(b.handle, tsMs);
            }
          }
        }
        this.chatHistoryScannedCursor = latest;
        if (this.gateway.hasChatImageHandle(handle)) return true;
      }
    }

    return false;
  }

  private async maybeReloadPrefix(): Promise<void> {
    const nextSig = this.toolRouter.computePrefixSignature();
    if (nextSig === this.lastPrefixSignature) return;
    this.lastPrefixSignature = nextSig;
    await this.opts.onReloadPrefix?.();
  }

  /* ---------- 按 Release 标签自更新（已拆出至 hub/self-update.ts） ---------- */

  isSelfUpdateEnabled(): boolean {
    return this.selfUpdater.isSelfUpdateEnabled();
  }

  getUpdateStatus(): RemoteUpdateStatus {
    return this.selfUpdater.getUpdateStatus();
  }

  getPetUid(): string {
    return this.stateStore.getPetUid();
  }

  triggerSelfUpdate(rawTag: string): HubSelfUpdateTriggerResult {
    return this.selfUpdater.triggerSelfUpdate(rawTag);
  }
}

export const REMOTE_HUB_WORLD_DEFINITION: WorldDefinition<RemoteHubConfig> = {
  id: 'remote-hub',
  label: '多端聚合枢纽',
  defaults: () => defaultRemoteHubConfig(),
  create: (ctx) =>
    new RemoteHubWorld({
      dataDir: ctx.dataDir,
      config: ctx.cfg,
      persistConfig: (patch) => ctx.persist(patch),
      getDisplayName: () => ctx.botName,
    }),
};
