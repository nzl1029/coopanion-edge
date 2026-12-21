import { createHash } from 'node:crypto';
import type {
  EventOrigin,
  EventTag,
  RunPhase,
  ToolDef,
  ToolTag,
  TriggerMode,
} from 'cortico/core/types.ts';

export const EDGE_PROTOCOL_VERSION = 4;

export const HEARTBEAT_INTERVAL_MS = 10_000;
export const HEARTBEAT_TIMEOUT_MS = 25_000;
export const BLOB_INLINE_THRESHOLD_BYTES = 64 * 1024;
export const BLOB_MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
export const BLOB_MAX_VIDEO_UPLOAD_BYTES = 100 * 1024 * 1024;
export const BLOB_PENDING_TTL_MS = 10 * 60_000;
export const RENDER_REQ_TIMEOUT_MS = 300;
export const DEFAULT_RECONNECT_GRACE_MS = 90_000;
export const DEFAULT_TOOL_RECONNECT_WAIT_MS = 5_000;
export const RECONNECT_BACKOFF_STEPS_MS = [1_000, 2_000, 4_000, 8_000, 16_000, 30_000] as const;

export type ToolConcurrencyClass = 'exclusive' | 'concurrent';

export interface WireBlobAttachment {
  /** POST /edge/blobs 返回的远端句柄；使用内联 base64（小于 64KB）时省略。 */
  handle?: string;
  /** 体积小于 64KB 时直接内联的 base64 字节。 */
  base64?: string;
  mime: string;
  name?: string;
  fallbackText: string;
}

export interface WireEventEnvelope {
  type: string;
  ts: string;
  source: string;
  origin: EventOrigin;
  text: string;
  senderKey?: string;
  tags?: readonly EventTag[];
  meta?: Record<string, unknown>;
  blobs?: WireBlobAttachment[];
  ephemeral?: true;
  deliver?: boolean;
}

export interface WireToolDescriptor {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  tags: readonly ToolTag[];
  schemaHash: string;
  endsTurn?: boolean;
  barrierAfter?: boolean;
  streamsOutput?: boolean;
  interruptible?: boolean;
  concurrency?: ToolConcurrencyClass;
}

export interface WireWorldDescriptor {
  worldId: string;
  label: string;
  version?: string;
  tools: WireToolDescriptor[];
  staticEnvPrompt?: string;
  envVars?: Record<string, string>;
  preflightError?: string | null;
}

export interface WireToolOutcome {
  text: string;
  blobs?: WireBlobAttachment[];
  failed?: true;
}

export interface OutputTapChunk {
  kind: 'text_delta' | 'tool_start' | 'tool_end' | 'round_end';
  text?: string;
  toolName?: string;
  callId?: string;
  explicitTargetDeviceId?: string;
  /** 随本次输出片段下发的、已授权给该设备的 blob 句柄。 */
  blobHandles?: string[];
}

export type EdgeRunPhase = RunPhase | { state: 'offline'; running: readonly string[]; enteredAt: string };

/** 特效依赖的渲染后端能力声明（缺省为 `'2d'`）。 */
export type TransitionRenderer = '2d' | 'webgl' | 'webgl2' | 'webgpu';

/** 单文件传送特效元信息（随 client.hello / capabilities_update 上报给 Hub）。 */
export interface WireTransitionManifestEntry {
  id: string;
  weight: number;
  scenes?: Array<'perch' | 'transfer'>;
  syncMode?: 'serial' | 'parallel';
  durationMs?: number;
  /** 预热态自毁兜底超时（毫秒）；未指定时按 max(10000, durationMs + 10000) 计算。 */
  prepareTimeoutMs?: number;
  /** 特效依赖的渲染形式（默认 `'2d'`）。 */
  renderer?: TransitionRenderer;
  /** 本机不支持 `renderer` 或运行期创建上下文失败时的降级特效 ID（支持单个或按优先级排列的数组；支持 `weight: 0` 的专用降级特效）。 */
  fallbackEffectId?: string | string[];
  /** 本机是否可播放该特效（原生支持 `renderer` 或存在本机可用的 `fallbackEffectId` 均为 `true`）。 */
  supported?: boolean;
  /** 是否为稀有彩蛋特效（关闭彩蛋开关时仅跳过随机抽选，仍允许手动指定/预览）。 */
  easterEgg?: boolean;
}

/** 边缘设备局域网私网监听端点（RFC1918 私网地址）。 */
export interface WireLanEndpoint {
  ip: string;
  port: number;
}

/** Hub 为多设备局域网同步签发的单个对端会话密钥票据。 */
export interface WireLanSyncPeerTicket {
  deviceId: string;
  alias?: string;
  endpoints: WireLanEndpoint[];
  keyId: string;
  sessionKeyBase64: string;
  expiresAt: number;
  cloudHalfRttMs?: number;
}

/** 跨端特效/传送 `params` 信令载荷最大字节数（16KB，对齐常驻场景事件总线门禁）。 */
export const MAX_FX_PARAMS_BYTES = 16 * 1024;

/** 通用特效与传送自定义参数包：常用坐标键提供类型提示，其余键对插件与特效脚本完全开放。 */
export interface FxParams {
  x?: number;
  y?: number;
  [key: string]: unknown;
}

/** 校验并清洗外部传入的 `FxParams`：仅接受 plain object、剔除原型污染键、限制序列化体积 <= 16KB。 */
export function sanitizeFxParams(raw: unknown, maxBytes = MAX_FX_PARAMS_BYTES): FxParams | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const proto = Object.getPrototypeOf(raw);
  if (proto !== Object.prototype && proto !== null) return undefined;
  const cleaned: Record<string, unknown> = {};
  let hasKeys = false;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    if (v === undefined) continue;
    if (typeof v === 'number' && !Number.isFinite(v)) continue;
    cleaned[k] = v;
    hasKeys = true;
  }
  if (!hasKeys) return undefined;
  try {
    const json = JSON.stringify(cleaned);
    if (!json || Buffer.byteLength(json, 'utf8') > maxBytes) return undefined;
  } catch {
    return undefined;
  }
  return cleaned as FxParams;
}

/**
 * 安全拼接远端基础地址与相对路径，保留 baseUrl 中的 `/p/<petId>` 等子路径前缀。
 * 绝不使用会覆盖子路径前缀的 `new URL('/api/...', baseUrl)`；同时禁止协议相对路径与跨源逃逸。
 */
export function joinRemoteUrl(baseUrl: string, relPath: string): URL {
  const trimmedBase = baseUrl.trim();
  const base = new URL(trimmedBase);
  const rawRel = relPath.trim();
  if (rawRel.startsWith('//') || rawRel.startsWith('/\\') || /^[a-zA-Z][a-zA-Z\d+.-]*:/.test(rawRel)) {
    throw new Error(`Unsafe relative remote path: ${relPath}`);
  }
  const normalizedBasePath = base.pathname.replace(/\/+$/, '');
  const normalizedRel = rawRel.startsWith('/') ? rawRel : `/${rawRel}`;
  const combined = new URL(`${normalizedBasePath}${normalizedRel}`, base.origin);
  if (combined.origin !== base.origin) {
    throw new Error(`Remote path escaped base origin: ${relPath}`);
  }
  if (normalizedBasePath && !combined.pathname.startsWith(normalizedBasePath)) {
    throw new Error(`Remote path escaped base prefix: ${relPath}`);
  }
  return combined;
}

/** 多端同步演出编排单步定义（随 `fx.choreography` 下发，也由 `FxSyncCoordinator` 内部复用）。 */
export interface WireFxChoreographyStep {
  deviceId: string;
  /** 目标桌宠 ID（多宠模式可选；省略时由本机回退至默认主宠）。 */
  petId?: string;
  /** 相对公共起跑线 `T0` 的偏移毫秒数（`0` = 齐播，`>0` = 无缝接力偏移）。 */
  offsetMs: number;
  effectId?: string;
  durationMs?: number;
  /** 特效阶段（可选：如 `'out'` / `'in'` / `'perch'`；省略则为普通特效）。 */
  phase?: 'in' | 'out' | 'perch';
  /** 当本机无桌宠或透明叠加层窗口关闭时，是否强制拉起透明窗口渲染该特效（`phase: 'in'` 保持开窗，普通特效播完自动收窗）。 */
  ensureWindow?: boolean;
  /** 本步播放完成后的桌宠存在态终态（`'present'` = 留在桌面 / `'absent'` = 隐藏关窗）。 */
  presenceAfter?: 'present' | 'absent';
  params?: FxParams;
}

/* ---------- 边缘（本地）→ 枢纽（远端）报文 ---------- */

export interface WirePeerInfo {
  deviceId: string;
  alias: string;
  platform: string;
  lanEndpoints?: WireLanEndpoint[];
}

export type EdgeToHubMessage =
  | {
      type: 'client.hello';
      protocolVersion: number;
      deviceId: string;
      deviceAlias: string;
      pairingToken: string;
      platform?: string;
      worlds: WireWorldDescriptor[];
      packIds: string[];
      transitionManifest?: WireTransitionManifestEntry[];
      lanEndpoints?: WireLanEndpoint[];
    }
  | {
      type: 'client.capabilities_update';
      sessionEpoch: number;
      worlds: WireWorldDescriptor[];
      packIds: string[];
      envVars?: Record<string, Record<string, string>>;
      transitionManifest?: WireTransitionManifestEntry[];
      lanEndpoints?: WireLanEndpoint[];
    }
  | {
      type: 'event.push';
      deviceId: string;
      seq: number;
      envelope: WireEventEnvelope;
      trigger: TriggerMode;
    }
  | {
      type: 'event.defer';
      deviceId: string;
      worldId: string;
      eventType: string;
      origin?: EventOrigin;
      senderKey?: string;
      meta?: Record<string, unknown>;
      tags?: readonly EventTag[];
      trigger: TriggerMode;
    }
  | {
      type: 'event.withdraw';
      deviceId: string;
      seq: number;
      targetSeq: number;
    }
  | {
      type: 'event.promote';
      deviceId: string;
      seq: number;
      targetSeq: number;
      trigger: 'flush' | 'preempt' | 'interrupt';
    }
  | {
      type: 'event.render_res';
      reqId: string;
      sessionEpoch: number;
      envelope: WireEventEnvelope | null;
    }
  | {
      type: 'tool.outcome';
      callId: string;
      sessionEpoch: number;
      outcome: WireToolOutcome;
    }
  | {
      type: 'config.push';
      worldId: string;
      sharedConfig: Record<string, unknown>;
      /** 乐观锁：客户端已知的云端共享配置 revision（冲突时由 Hub 回发 `config.sync(reason='conflict')`）。 */
      expectedRevision?: number;
    }
  | {
      type: 'fx.choreography_ack';
      requestId: string;
      ok: boolean;
      runId?: string;
      effectId?: string;
      syncMode?: 'serial' | 'parallel';
      durationMs?: number;
      prepareTimeoutMs?: number;
      x?: number;
      y?: number;
      readyDeviceIds?: string[];
      lanSyncedDeviceIds?: string[];
      cloudFallbackDeviceIds?: string[];
      error?: string;
    }
  | {
      type: 'pet.presence_ack';
      requestId: string;
      ok: boolean;
      x?: number;
      y?: number;
      effectId?: string;
      error?: string;
    }
  | {
      type: 'peer.list_req';
      requestId: string;
    }
  | {
      type: 'peer.lan_session_req';
      requestId: string;
      targetDeviceId: string;
    }
  | {
      type: 'peer.relay_signal';
      targetDeviceId: string;
      service: string;
      signalType: string;
      payload: unknown;
    }
  | {
      type: 'peer.relay_chunk';
      targetDeviceId: string;
      transferId: string;
      service: string;
      meta?: Record<string, unknown>;
      chunkIndex: number;
      totalChunks: number;
      totalBytes: number;
      dataBase64: string;
    }
  | {
      type: 'peer.relay_abort';
      targetDeviceId: string;
      transferId: string;
      service: string;
      reason: string;
    }
  | {
      type: 'peer.relay_ack';
      targetDeviceId: string;
      transferId: string;
      service: string;
    }
  | {
      type: 'ws.ping';
      ts: number;
    }
  | {
      type: 'ws.pong';
      ts: number;
    }
  | {
      type: 'diag.ping';
      traceId: string;
      t0: number;
    }
  | {
      type: 'diag.pong';
      traceId: string;
      t0: number;
      t1: number;
      t2: number;
      llmLatencyMs?: number;
    };

/* ---------- 枢纽（远端）→ 边缘（本地）报文 ---------- */

export type HubToEdgeMessage =
  | {
      type: 'server.welcome';
      protocolVersion: number;
      sessionEpoch: number;
      assignedAlias: string;
      reconnectGraceMs: number;
      blobEndpoint: string;
      sharedConfigs: Record<string, Record<string, unknown>>;
      /** 各 World 当前云端共享配置 revision，供客户端同步 `lastConfigRevisions` 与乐观锁校验。 */
      sharedConfigRevisions?: Record<string, number>;
      /** 远端服务器当前版本号（来自仓库根 `package.json`）。 */
      serverVersion?: string;
      /** 远端是否通过 `COOPANION_REMOTE_SELF_UPDATE=1` 开启了按 Release 标签自更新。 */
      selfUpdateEnabled?: boolean;
      /** 远端当前是否正在执行更新/构建/重启。 */
      updateInProgress?: boolean;
      /** 远端当前桌宠多端显示模式（`'single'` 单宠 / `'all'` 多端同显）。 */
      petPresenceMode?: 'single' | 'all';
      /** 单桌宠模式下当前归属设备 ID（边缘端凭此在首帧 `server.welcome` 确定性决定是否开窗）。 */
      activePetDeviceId?: string;
      /** 云端桌宠持久化不可变实体 UID（跟随远端数据目录迁移，与服务器 URL/展示名解耦）。 */
      petUid?: string;
      /** 云端桌宠当前用户展示名（动态读取自 `core.displayName` / `agy-host config.botName`）。 */
      displayName?: string;
    }
  | {
      type: 'event.ack';
      ackSeq: number;
      assignedCursor: number;
    }
  | {
      type: 'event.render_req';
      reqId: string;
      sessionEpoch: number;
      worldId: string;
      eventType: string;
      deadlineMs: number;
    }
  | {
      type: 'config.sync';
      worldId: string;
      sharedConfig: Record<string, unknown>;
      revision: number;
      /** 触发本次同步的源设备 ID，发送方据此避免回环。 */
      sourceDeviceId?: string;
      /** `'conflict'` 表示 `config.push` 命中乐观锁冲突，Hub 单播权威状态供客户端收敛。 */
      reason?: 'push' | 'conflict';
    }
  | {
      type: 'fx.choreography';
      requestId: string;
      /** `'run'` = 执行多端同步编排（默认）；`'select'` = 仅由 Leader 本地选定匹配特效；`'cancel'` = 取消进行中的编排。 */
      mode?: 'run' | 'select' | 'cancel';
      runId?: string;
      effectId?: string;
      /** `mode: 'select'` 时对端可用特效清单（用于 Leader 本地形象/冷却交集抽选）。 */
      peerEffectIds?: string[];
      durationMs?: number;
      params?: Record<string, unknown>;
      guardMs?: number;
      prepareTimeoutMs?: number;
      requireAllReady?: boolean;
      steps?: WireFxChoreographyStep[];
    }
  | {
      type: 'pet.presence';
      requestId: string;
      visible: boolean;
      withEffect?: boolean;
      effectId?: string;
      targetX?: number;
      targetY?: number;
      durationMs?: number;
    }
  | {
      type: 'chat.sync';
      sourceDeviceId: string;
      sourceAlias: string;
      event: {
        cursor: number;
        type: string;
        source: string;
        ts: string;
        text: string;
        meta?: Record<string, unknown>;
        blobs?: Array<{ handle: string; mime: string; name?: string }>;
      };
    }
  | {
      type: 'turn.end';
    }
  | {
      type: 'tool.invoke';
      callId: string;
      sessionEpoch: number;
      deadlineMs: number;
      worldId: string;
      toolName: string;
      args: Record<string, unknown>;
      /** 本次调用期间为该设备授权的可选 blob 句柄。 */
      blobHandles?: string[];
    }
  | {
      type: 'tool.abort';
      callId: string;
      reason: string;
    }
  | {
      type: 'output.tap';
      targetDeviceId: string;
      chunk: OutputTapChunk;
    }
  | {
      type: 'run.phase';
      targetDeviceId: string;
      phase: EdgeRunPhase;
    }
  | {
      type: 'config.push';
      worldId: string;
      sharedConfig: Record<string, unknown>;
    }
  | {
      type: 'ws.ping';
      ts: number;
    }
  | {
      type: 'ws.pong';
      ts: number;
    }
  | {
      type: 'diag.ping';
      traceId: string;
      t0: number;
    }
  | {
      type: 'diag.pong';
      traceId: string;
      t0: number;
      t1: number;
      t2: number;
      llmLatencyMs?: number;
    }
  | {
      type: 'peer.list_res';
      requestId: string;
      peers: WirePeerInfo[];
    }
  | {
      type: 'peer.lan_session_res';
      requestId: string;
      ok: boolean;
      sessionId?: string;
      peer?: WireLanSyncPeerTicket;
      error?: string;
    }
  | {
      type: 'peer.lan_ticket';
      sessionId: string;
      keyId: string;
      sessionKeyBase64: string;
      expiresAt: number;
      leaderDeviceId: string;
    }
  | {
      type: 'peer.key_revoke';
      deviceId?: string;
      keyId?: string;
      reason?: string;
    }
  | {
      type: 'peer.relay_signal';
      fromDeviceId: string;
      service: string;
      signalType: string;
      payload: unknown;
    }
  | {
      type: 'peer.relay_chunk';
      fromDeviceId: string;
      transferId: string;
      service: string;
      meta?: Record<string, unknown>;
      chunkIndex: number;
      totalChunks: number;
      totalBytes: number;
      dataBase64: string;
    }
  | {
      type: 'peer.relay_abort';
      fromDeviceId: string;
      transferId: string;
      service: string;
      reason: string;
    }
  | {
      type: 'peer.relay_ack';
      fromDeviceId: string;
      transferId: string;
      service: string;
    }
  | {
      type: 'peer.presence';
      event: 'online' | 'offline';
      peer: WirePeerInfo;
    }
  | {
      type: 'server.error';
      code: string;
      message: string;
    };

/** 键名排序的规范化 JSON 序列化，用于生成可复现的 schema 哈希。 */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(',')}}`;
}

/** 对工具参数 schema 与行为标志位计算可复现的 SHA-256 哈希。 */
export function computeToolSchemaHash(tool: Pick<ToolDef, 'name' | 'parameters' | 'endsTurn' | 'barrierAfter' | 'streamsOutput' | 'interruptible'>): string {
  const canonical = stableStringify({
    name: tool.name,
    parameters: tool.parameters,
    endsTurn: !!tool.endsTurn,
    barrierAfter: !!tool.barrierAfter,
    streamsOutput: !!tool.streamsOutput,
    interruptible: !!tool.interruptible,
  });
  return createHash('sha256').update(canonical).digest('hex').slice(0, 16);
}

/** 仅允许同步到正式发布的 `edge-v<semver>` Release 标签。 */
export const EDGE_RELEASE_TAG_RE = /^edge-v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

/**
 * 比较两个语义化版本号（支持 `0.2.28`、`v0.2.28`、`edge-v0.2.28`）。
 * 返回 `1` 表示 a > b，`-1` 表示 a < b，`0` 表示相等或不可比较。
 */
export function compareSemver(a: string | undefined, b: string | undefined): number {
  if (!a || !b) return 0;
  const parse = (raw: string): [number, number, number] | null => {
    const cleaned = raw.trim().replace(/^edge-/, '').replace(/^v/, '');
    const m = cleaned.match(/^(\d+)\.(\d+)\.(\d+)/);
    if (!m) return null;
    return [Number(m[1]), Number(m[2]), Number(m[3])];
  };
  const pa = parse(a);
  const pb = parse(b);
  if (!pa || !pb) return 0;
  for (let i = 0; i < 3; i += 1) {
    if (pa[i] !== pb[i]) return pa[i] > pb[i] ? 1 : -1;
  }
  return 0;
}

/** 判定工具属于独占（CUA / 改变物理状态）还是并发（读取 / 快照）。 */
export function inferToolConcurrency(tool: Pick<ToolDef, 'name' | 'tags'>): ToolConcurrencyClass {
  if (tool.name.startsWith('pet_cua_')) return 'exclusive';
  if (tool.tags.includes('act') || tool.tags.includes('write')) return 'exclusive';
  if (tool.tags.includes('read') || tool.tags.includes('snapshot')) return 'concurrent';
  return 'exclusive';
}

/** 把运行中的 ToolDef 转成可序列化的 WireToolDescriptor，保留全部控制标志位。 */
export function toolDefToWire(tool: ToolDef): WireToolDescriptor {
  return {
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
    tags: [...tool.tags],
    schemaHash: computeToolSchemaHash(tool),
    ...(tool.endsTurn ? { endsTurn: true } : {}),
    ...(tool.barrierAfter ? { barrierAfter: true } : {}),
    ...(tool.streamsOutput ? { streamsOutput: true } : {}),
    ...(tool.interruptible ? { interruptible: true } : {}),
    concurrency: inferToolConcurrency(tool),
  };
}
