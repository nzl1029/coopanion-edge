import { createHash } from 'node:crypto';
import type {
  BlobInput,
  BlobRef,
  DeferredEventSpec,
  EventEnvelope,
  EventOrigin,
  EventStoreReader,
  LLMUsage,
  Logger,
  ModelFacts,
  PushOptions,
  ToolDef,
  ToolOutcome,
  TriggerMode,
  World,
  WorldHost,
} from '../../../../vendor/cortico/src/core/types.ts';
import { WalOutbox } from './outbox.ts';
import type { PeerChannel, ScopedPeerChannel } from '../transport/peer-channel.ts';
import type { PetFxHost, ScopedPetFxApi } from '../fx/pet-fx-host.ts';
import {
  BLOB_INLINE_THRESHOLD_BYTES,
  inferToolConcurrency,
  toolDefToWire,
  type EdgeRunPhase,
  type EdgeToHubMessage,
  type HubToEdgeMessage,
  type OutputTapChunk,
  type WireBlobAttachment,
  type WireEventEnvelope,
  type WireWorldDescriptor,
} from './protocol.ts';

export interface BlobTransport {
  upload(bytes: Uint8Array, mime: string, name?: string): Promise<string>;
  download(handle: string): Promise<{ bytes: Uint8Array; mime: string } | null>;
}

export interface ProxyWorldHostOptions {
  deviceId: string;
  outbox: WalOutbox;
  sendToHub: (msg: EdgeToHubMessage) => boolean;
  isConnected: () => boolean;
  getSessionEpoch: () => number;
  blobTransport?: BlobTransport;
  maxConcurrentTools?: number;
  log?: Logger;
  onOfflineInteraction?: (worldId: string, eventType: string, hintText: string) => void;
  /** 可选：拦截无需上云的本机被动回声事件（如云端同步触发的 `desktop-pet.figure`）。 */
  shouldSuppressUpload?: (worldId: string, eventType: string, meta?: Record<string, unknown>) => boolean;
  onLocalEventPushed?: (worldId: string, eventType: string, envelope?: EventEnvelope) => void;
  onLocalToolCompleted?: (worldId: string, toolName: string) => void;
  onOutputTap?: (chunk: OutputTapChunk) => void;
  onRunPhase?: (phase: EdgeRunPhase) => void;
  /** 收到其他设备的桌宠对话静默同步事件时回调（仅写对话页，不弹气泡）。 */
  onChatSync?: (event: EventEnvelope, sourceAlias: string) => void;
  /** 可选统一双通道传输底座（自动按 `world:<id>` 命名空间隔离注入给本机 World 插件）。 */
  peerChannel?: PeerChannel;
  /** 可选统一桌宠特效与常驻场景隔离宿主（自动按 `world:<id>` 命名空间注入 `host.petFx`）。 */
  petFxHost?: PetFxHost;
}

interface ActiveToolExecution {
  callId: string;
  sessionEpoch: number;
  deadlineMs: number;
  worldId: string;
  toolName: string;
  interruptible: boolean;
  exclusive: boolean;
  controller: AbortController;
}

interface DeferredRegistration {
  worldId: string;
  spec: Pick<DeferredEventSpec, 'type' | 'senderKey' | 'meta' | 'tags' | 'render'> & { origin?: EventOrigin };
}

const NOOP_LOGGER: Logger = {
  trace() {},
  debug() {},
  info() {},
  warn() {},
  error() {},
  emit() {},
  child() {
    return this;
  },
};

const MAX_RECENT_EVENTS = 500;
export const LOCAL_BLOB_HANDLE_RE = /^edge-local:[a-f0-9]{64}$/;

/**
 * 无状态的 Edge WorldHost 实现（零 WakeBus / 零 EventStore / 零 MainLoop）。
 *
 * - 事件直接推给枢纽，并由 WAL Outbox 保证不丢。
 * - 大于等于 64KB 的 blob 走 HTTP POST /edge/blobs，小于 64KB 的直接内联 base64。
 * - 支持 1ms 同步的本地硬件打断（`triggerLocalInterrupt`）。
 * - `exclusive` 工具（CUA / 改变状态）进 FIFO 互斥队列串行执行，
 *   `concurrent` 工具（读取 / 快照）可并行，上限 `maxConcurrentTools`（默认 4）。
 * - 跨重连丢弃过期/旧纪元的 `tool.outcome`（按 `sessionEpoch` 与 `deadlineMs`）。
 */
export class ProxyWorldHost {
  readonly deviceId: string;
  readonly outbox: WalOutbox;
  readonly log: Logger;
  private readonly opts: ProxyWorldHostOptions;
  private readonly maxConcurrentTools: number;

  private readonly worlds = new Map<string, { world: World; label: string; staticEnvPrompt?: string; preflightError?: string | null }>();
  private readonly recentEvents: EventEnvelope[] = [];
  private localCursor = 0;
  private readonly seqToLocalCursor = new Map<number, number>();
  private readonly localCursorToSeq = new Map<number, number>();
  private readonly syncedRemoteCursors = new Set<number>();
  private readonly storeReader: EventStoreReader = {
    get: (cursor) => this.recentEvents.find((ev) => ev.cursor === cursor),
    latestCursor: () => (this.recentEvents.length > 0 ? this.recentEvents[this.recentEvents.length - 1].cursor : 0),
    range: (q) => {
      let list = this.recentEvents;
      if (q.source !== undefined) list = list.filter((ev) => ev.source === q.source);
      if (q.senderKey !== undefined) list = list.filter((ev) => ev.senderKey === q.senderKey);
      if (q.origin !== undefined) list = list.filter((ev) => ev.origin === q.origin);
      if (q.fromCursor !== undefined) list = list.filter((ev) => ev.cursor >= q.fromCursor!);
      if (q.toCursor !== undefined) list = list.filter((ev) => ev.cursor <= q.toCursor!);
      if (q.limit !== undefined && q.limit >= 0 && list.length > q.limit) {
        return list.slice(list.length - q.limit);
      }
      return [...list];
    },
    around: (cursor, before, after) => {
      const idx = this.recentEvents.findIndex((ev) => ev.cursor === cursor);
      if (idx < 0) return [];
      const start = Math.max(0, idx - Math.max(0, before));
      const end = Math.min(this.recentEvents.length, idx + Math.max(0, after) + 1);
      return this.recentEvents.slice(start, end);
    },
    grep: (q) => {
      const needle = q.keyword.toLowerCase();
      const hits: Array<{ hitCursor: number; events: EventEnvelope[] }> = [];
      for (let i = 0; i < this.recentEvents.length; i++) {
        const ev = this.recentEvents[i];
        if (q.source !== undefined && ev.source !== q.source) continue;
        if (q.senderKey !== undefined && ev.senderKey !== q.senderKey) continue;
        if (q.origin !== undefined && ev.origin !== q.origin) continue;
        if (ev.text.toLowerCase().includes(needle)) {
          const start = Math.max(0, i - Math.max(0, q.context));
          const end = Math.min(this.recentEvents.length, i + Math.max(0, q.context) + 1);
          hits.push({ hitCursor: ev.cursor, events: this.recentEvents.slice(start, end) });
          if (q.limit !== undefined && hits.length >= q.limit) break;
        }
      }
      return hits;
    },
  };
  private readonly blobCache = new Map<string, { bytes: Uint8Array; mime: string }>();
  private blobCacheBytes = 0;
  private readonly maxBlobCacheEntries = 64;
  private readonly maxBlobCacheBytes = 64 * 1024 * 1024;
  private readonly deferredRegistry = new Map<string, DeferredRegistration>();

  /** 正在执行的工具调用，按 callId 索引。 */
  private readonly activeTools = new Map<string, ActiveToolExecution>();
  /** 本机独占（CUA / 改变状态）工具的 FIFO promise 链尾。 */
  private exclusiveTail: Promise<void> = Promise.resolve();
  /** 当前正在运行的并发读取/快照工具数量。 */
  private concurrentRunning = 0;
  private readonly concurrentWaiters: Array<() => void> = [];

  private currentPhase: EdgeRunPhase = {
    state: 'offline',
    running: [],
    enteredAt: new Date().toISOString(),
  };

  constructor(opts: ProxyWorldHostOptions) {
    this.deviceId = opts.deviceId;
    this.outbox = opts.outbox;
    this.opts = opts;
    this.maxConcurrentTools = opts.maxConcurrentTools ?? 4;
    this.log = opts.log ?? NOOP_LOGGER;
  }

  /** 注册一个本机 World 实例，并用限定作用域的 `WorldHost` 启动它。 */
  async mountWorld(
    world: World,
    meta: { label?: string; staticEnvPrompt?: string; preflightError?: string | null } = {},
  ): Promise<WorldHost> {
    const label = meta.label ?? world.id;
    this.worlds.set(world.id, {
      world,
      label,
      staticEnvPrompt: meta.staticEnvPrompt,
      preflightError: meta.preflightError ?? null,
    });
    const scopedHost = this.createWorldHost(world.id);
    await world.start(scopedHost);
    if (!this.opts.isConnected()) {
      this.notifyOfflinePhase();
    }
    return scopedHost;
  }

  async unmountWorld(worldId: string): Promise<void> {
    const entry = this.worlds.get(worldId);
    if (!entry) return;
    this.worlds.delete(worldId);
    await entry.world.stop();
  }

  getMountedWorld(worldId: string): World | undefined {
    return this.worlds.get(worldId)?.world;
  }

  listMountedWorlds(): Array<{ id: string; label: string; preflightError: string | null }> {
    return [...this.worlds.entries()].map(([id, e]) => ({
      id,
      label: e.label,
      preflightError: e.preflightError ?? null,
    }));
  }

  /** 构造供 `client.hello` 或 `client.capabilities_update` 使用的完整 `WireWorldDescriptor[]` 快照。 */
  async collectWorldDescriptors(): Promise<WireWorldDescriptor[]> {
    const descriptors: WireWorldDescriptor[] = [];
    for (const [worldId, entry] of this.worlds.entries()) {
      const tools = entry.world.tools().map(toolDefToWire);
      let envVars: Record<string, string> | undefined;
      try {
        const raw = await entry.world.envPromptVars();
        if (raw) envVars = raw;
      } catch (err) {
        this.log.warn(`envPromptVars failed for local world ${worldId}`, err);
      }
      descriptors.push({
        worldId,
        label: entry.label,
        tools,
        ...(entry.staticEnvPrompt ? { staticEnvPrompt: entry.staticEnvPrompt } : {}),
        ...(envVars && Object.keys(envVars).length > 0 ? { envVars } : {}),
        ...(entry.preflightError ? { preflightError: entry.preflightError } : {}),
      });
    }
    return descriptors;
  }

  /** 为指定本机 `worldId` 创建标准的 `WorldHost`。 */
  createWorldHost(worldId: string): WorldHost {
    const modelFacts: ModelFacts = {
      model: () => 'remote-core',
      accepts: (mime) => mime.startsWith('image/') || mime.startsWith('audio/'),
      contextWindow: () => undefined,
    };

    const host: WorldHost = {
      pushEvent: async (e, opts?: PushOptions): Promise<EventEnvelope> => {
        const origin: EventOrigin = e.origin ?? 'external';
        const trigger: TriggerMode = opts?.trigger ?? (origin === 'internal' ? 'flush' : 'debounce');
        const deliver = opts?.deliver ?? true;
        const ts = e.ts || new Date().toISOString();

        const localBlobs = this.stageLocalBlobs(e.blobs);
        const wireBlobs = await this.serializeBlobs(e.blobs);
        const wireEnvelope: WireEventEnvelope = {
          type: e.type,
          ts,
          source: e.source || worldId,
          origin,
          text: e.text,
          ...(e.senderKey ? { senderKey: e.senderKey } : {}),
          ...(e.tags ? { tags: e.tags } : {}),
          ...(e.meta ? { meta: e.meta } : {}),
          ...(wireBlobs.length > 0 ? { blobs: wireBlobs } : {}),
          ...(e.ephemeral ? { ephemeral: true } : {}),
          deliver,
        };

        // 面向用户交互事件的离线降级反馈
        if (!this.opts.isConnected() && origin === 'external') {
          this.opts.onOfflineInteraction?.(
            worldId,
            e.type,
            '当前未连接到远端大脑，请点击托盘检查网络或配对设置',
          );
        }

        if (this.opts.shouldSuppressUpload?.(worldId, e.type, wireEnvelope.meta)) {
          const cursor = this.allocateLocalCursor();
          const suppressed: EventEnvelope = {
            cursor,
            type: wireEnvelope.type,
            ts: wireEnvelope.ts,
            source: wireEnvelope.source,
            origin: wireEnvelope.origin,
            text: wireEnvelope.text,
            ...(wireEnvelope.senderKey ? { senderKey: wireEnvelope.senderKey } : {}),
            ...(wireEnvelope.tags ? { tags: wireEnvelope.tags } : {}),
            ...(wireEnvelope.meta ? { meta: wireEnvelope.meta } : {}),
            ...(localBlobs.length > 0 ? { blobs: localBlobs } : {}),
            ...(wireEnvelope.ephemeral ? { ephemeral: true } : {}),
            contextDelivery: 'archive-only',
          };
          this.opts.onLocalEventPushed?.(worldId, e.type, suppressed);
          return suppressed;
        }

        const outboxEntry = this.outbox.enqueue(this.deviceId, wireEnvelope, trigger);

        // 零处理直发（不经过本地 WakeBus）
        if (this.opts.isConnected()) {
          this.opts.sendToHub({
            type: 'event.push',
            deviceId: this.deviceId,
            seq: outboxEntry.seq,
            envelope: wireEnvelope,
            trigger,
          });
        }
        // 本地存储与对话页游标与网络去重序号（outboxEntry.seq）完全解耦，防止与 chat.sync 撞车覆写消息
        const cursor = this.allocateLocalCursor();
        this.trackSeqCursor(outboxEntry.seq, cursor);

        const envelope: EventEnvelope = {
          cursor,
          type: wireEnvelope.type,
          ts: wireEnvelope.ts,
          source: wireEnvelope.source,
          origin: wireEnvelope.origin,
          text: wireEnvelope.text,
          ...(wireEnvelope.senderKey ? { senderKey: wireEnvelope.senderKey } : {}),
          ...(wireEnvelope.tags ? { tags: wireEnvelope.tags } : {}),
          ...(wireEnvelope.meta ? { meta: wireEnvelope.meta } : {}),
          ...(localBlobs.length > 0 ? { blobs: localBlobs } : {}),
          ...(wireEnvelope.ephemeral ? { ephemeral: true } : {}),
          contextDelivery: deliver ? 'deliver' : 'archive-only',
        };
        this.recentEvents.push(envelope);
        if (this.recentEvents.length > MAX_RECENT_EVENTS) {
          this.recentEvents.splice(0, this.recentEvents.length - MAX_RECENT_EVENTS);
        }
        this.opts.onLocalEventPushed?.(worldId, e.type, envelope);
        return envelope;
      },

      pushDeferred: (e, opts) => {
        // 登记为可被远端按需拉取的 `event.render_req` 目标
        this.deferredRegistry.set(`${worldId}:${e.type}`, { worldId, spec: e });
        const trigger: TriggerMode = opts?.trigger ?? 'debounce';
        // 在线时通知云端 Hub 登记真延迟渲染占位，由 Hub 主循环消费边界发 `event.render_req` 现场求值
        if (this.opts.isConnected()) {
          this.opts.sendToHub({
            type: 'event.defer',
            deviceId: this.deviceId,
            worldId,
            eventType: e.type,
            ...(e.origin ? { origin: e.origin } : {}),
            ...(e.senderKey ? { senderKey: e.senderKey } : {}),
            ...(e.meta ? { meta: e.meta } : {}),
            ...(e.tags ? { tags: e.tags } : {}),
            trigger,
          });
          return;
        }
        // 离线时 `piggyback` 直接跳过；非 piggyback 按需立即求值进入本地 WAL Outbox
        if (trigger === 'piggyback') return;
        void Promise.resolve(e.render())
          .then((rendered) => {
            if (rendered === null) return;
            const payload = typeof rendered === 'string' ? { text: rendered } : rendered;
            return host.pushEvent(
              {
                type: e.type,
                source: worldId,
                origin: e.origin ?? 'external',
                ts: new Date().toISOString(),
                text: payload.text,
                ...(e.senderKey ? { senderKey: e.senderKey } : {}),
                ...(e.meta ? { meta: e.meta } : {}),
                ...(e.tags ? { tags: e.tags } : {}),
                ...(payload.blobs ? { blobs: payload.blobs } : {}),
              },
              { trigger },
            );
          })
          .catch((err) => {
            this.log.warn(`pushDeferred render failed for ${worldId}:${e.type}`, err);
          });
      },

      store: this.storeReader,

      drainPendingEvents: async () => [],

      withdrawPending: async (cursor: number): Promise<boolean> => {
        const targetSeq = this.localCursorToSeq.get(cursor) ?? this.outbox.resolveSeqForCursor(cursor);
        const seq = this.outbox.allocateSeq();
        this.outbox.remove(targetSeq);
        return this.opts.sendToHub({
          type: 'event.withdraw',
          deviceId: this.deviceId,
          seq,
          targetSeq,
        });
      },

      promotePending: async (cursor: number, trigger: 'flush' | 'preempt' | 'interrupt'): Promise<boolean> => {
        const targetSeq = this.localCursorToSeq.get(cursor) ?? this.outbox.resolveSeqForCursor(cursor);
        const seq = this.outbox.allocateSeq();
        return this.opts.sendToHub({
          type: 'event.promote',
          deviceId: this.deviceId,
          seq,
          targetSeq,
          trigger,
        });
      },

      modelFacts,

      blob: (handle: string) => {
        const cached = this.blobCache.get(handle);
        if (cached) return cached;
        // 若有传输通道，则为后续读取触发后台预取
        if (this.opts.blobTransport) {
          void this.opts.blobTransport.download(handle).then((res) => {
            if (res) this.putBlobCache(handle, res);
          }).catch(() => {});
        }
        return null;
      },

      reportUsage: (_usage: LLMUsage) => {
        // 无状态边缘宿主不维护本地用量账本
      },

      log: this.log.child(`edge:${worldId}`),
    };

    if (this.opts.peerChannel) {
      (host as WorldHost & { peerChannel?: ScopedPeerChannel }).peerChannel = this.opts.peerChannel.scope(`world:${worldId}`);
    }
    if (this.opts.petFxHost) {
      (host as WorldHost & { petFx?: ScopedPetFxApi }).petFx = this.opts.petFxHost.scope(`world:${worldId}`);
    }

    return host;
  }

  /**
   * 1ms 本地硬件打断（3.1.2 节）：
   * 一旦检测到鼠标/键盘/说话键活动，立即同步中止本机所有 CUA 与可打断工具，
   * 随后异步上报 `interrupt` 事件。
   */
  triggerLocalInterrupt(reason = 'local_hardware_interlock'): { abortedCallIds: string[]; latencyMs: number } {
    const t0 = performance.now();
    const abortedCallIds: string[] = [];

    for (const exec of this.activeTools.values()) {
      if (exec.interruptible || exec.exclusive) {
        if (!exec.controller.signal.aborted) {
          exec.controller.abort(new Error(reason));
          abortedCallIds.push(exec.callId);
        }
      }
    }

    const latencyMs = performance.now() - t0;

    // 异步向远端枢纽上报打断事件
    const envelope: WireEventEnvelope = {
      type: 'edge.local_interrupt',
      ts: new Date().toISOString(),
      source: 'coopanion-edge',
      origin: 'external',
      text: `[本地物理硬件打断] ${reason}`,
      meta: { reason, abortedCallIds },
      deliver: true,
    };
    const entry = this.outbox.enqueue(this.deviceId, envelope, 'interrupt');
    if (this.opts.isConnected()) {
      this.opts.sendToHub({
        type: 'event.push',
        deviceId: this.deviceId,
        seq: entry.seq,
        envelope,
        trigger: 'interrupt',
      });
    }

    return { abortedCallIds, latencyMs };
  }

  private allocateLocalCursor(minCursor?: number): number {
    const next = Math.max(
      this.localCursor + 1,
      typeof minCursor === 'number' && Number.isFinite(minCursor) ? minCursor : 0,
    );
    this.localCursor = next;
    return next;
  }

  private trackSeqCursor(seq: number, localCursor: number): void {
    this.seqToLocalCursor.set(seq, localCursor);
    this.localCursorToSeq.set(localCursor, seq);
    if (this.seqToLocalCursor.size > 5_000) {
      const oldestSeq = this.seqToLocalCursor.keys().next().value;
      if (oldestSeq !== undefined) {
        const oldCur = this.seqToLocalCursor.get(oldestSeq);
        this.seqToLocalCursor.delete(oldestSeq);
        if (oldCur !== undefined) this.localCursorToSeq.delete(oldCur);
      }
    }
  }

  private rememberSyncedRemoteCursor(remoteCursor: number): void {
    if (remoteCursor <= 0) return;
    this.syncedRemoteCursors.add(remoteCursor);
    if (this.syncedRemoteCursors.size > 2_000) {
      const oldest = this.syncedRemoteCursors.values().next().value;
      if (oldest !== undefined) this.syncedRemoteCursors.delete(oldest);
    }
  }

  /** 从远端 Core 的 `/api/events` 回填内存中的近期事件，使聊天历史在 Edge 重启后仍在。 */
  hydrateRecentEvents(events: readonly EventEnvelope[]): void {
    if (!Array.isArray(events) || events.length === 0) return;
    const byCursor = new Map<number, EventEnvelope>();
    const hydratedLocalCursors = new Set<number>();
    for (const ev of events) {
      if (!ev || typeof ev.cursor !== 'number') continue;
      const meta = ev.meta as Record<string, unknown> | undefined;
      let normalized: EventEnvelope = ev;
      if (meta?.localOnlyMedia === true && meta.deviceId !== this.deviceId) {
        const rawText = typeof meta.text === 'string'
          ? meta.text
          : (ev.text ?? '').replace(/^\[Device:\s*[^\]]+\]\s*/, '');
        const trimmed = rawText.trim();
        const isPureVoicePlaceholder = ev.type === 'desktop-pet.speech' && (trimmed === '' || trimmed === '[语音]');
        if (!trimmed || isPureVoicePlaceholder) {
          this.rememberSyncedRemoteCursor(ev.cursor);
          continue;
        }
        const { blobs: _droppedBlobs, ...rest } = ev;
        normalized = rest;
      }
      byCursor.set(normalized.cursor, normalized);
      this.rememberSyncedRemoteCursor(normalized.cursor);
      const edgeSeq = meta?.edgeSeq;
      if (typeof edgeSeq === 'number') {
        const localCur = this.seqToLocalCursor.get(edgeSeq);
        if (localCur !== undefined) hydratedLocalCursors.add(localCur);
      }
    }
    for (const ev of this.recentEvents) {
      if (hydratedLocalCursors.has(ev.cursor)) continue;
      byCursor.set(ev.cursor, ev);
    }
    const merged = [...byCursor.values()].sort((a, b) => a.cursor - b.cursor);
    this.recentEvents.splice(0, this.recentEvents.length, ...merged.slice(-MAX_RECENT_EVENTS));
    const maxCursor = this.recentEvents.length > 0 ? this.recentEvents[this.recentEvents.length - 1].cursor : 0;
    if (maxCursor > this.localCursor) this.localCursor = maxCursor;
  }

  /** 把本机宿主标记为离线，并向已挂载的 World 注入合成的 `offline` 阶段。 */
  notifyOfflinePhase(): void {
    const phase: EdgeRunPhase = {
      state: 'offline',
      running: [],
      enteredAt: new Date().toISOString(),
    };
    this.currentPhase = phase;
    this.opts.onRunPhase?.(phase);
  }

  getCurrentPhase(): EdgeRunPhase {
    return this.currentPhase;
  }

  getActiveToolCount(): number {
    return this.activeTools.size;
  }

  /** 处理枢纽 → 边缘、路由到 `ProxyWorldHost` 的入站消息。 */
  async handleHubMessage(msg: HubToEdgeMessage): Promise<void> {
    switch (msg.type) {
      case 'event.ack': {
        this.outbox.ack(msg.ackSeq, msg.assignedCursor);
        if (typeof msg.assignedCursor === 'number' && msg.assignedCursor > this.localCursor) {
          this.localCursor = msg.assignedCursor;
        }
        const localCursor = this.seqToLocalCursor.get(msg.ackSeq);
        const settled = localCursor !== undefined
          ? this.recentEvents.find((ev) => ev.cursor === localCursor)
          : this.recentEvents.find((ev) => ev.cursor === msg.ackSeq);
        if (settled) {
          const entry = this.worlds.get(settled.source);
          entry?.world.onEventsSettled?.([settled], 'delivered');
        }
        return;
      }

      case 'event.render_req': {
        await this.handleRenderReq(msg);
        return;
      }

      case 'tool.invoke': {
        // 执行工具前先预取所有已授权的 blob 句柄
        if (msg.blobHandles && msg.blobHandles.length > 0 && this.opts.blobTransport) {
          await Promise.all(
            msg.blobHandles.map(async (h) => {
              const data = await this.opts.blobTransport!.download(h).catch(() => null);
              if (data) this.putBlobCache(h, data);
            }),
          );
        }
        void this.executeToolInvoke(msg);
        return;
      }

      case 'tool.abort': {
        const active = this.activeTools.get(msg.callId);
        if (active && !active.controller.signal.aborted) {
          active.controller.abort(new Error(msg.reason || 'remote_abort'));
        }
        return;
      }

      case 'output.tap': {
        if (msg.targetDeviceId === this.deviceId) {
          this.opts.onOutputTap?.(msg.chunk);
        }
        return;
      }

      case 'run.phase': {
        if (msg.targetDeviceId === this.deviceId) {
          this.currentPhase = msg.phase;
          this.opts.onRunPhase?.(msg.phase);
          if (msg.phase.state !== 'offline') {
            for (const entry of this.worlds.values()) {
              entry.world.onRunPhase?.(msg.phase);
            }
          }
        }
        return;
      }

      case 'chat.sync': {
        if (msg.sourceDeviceId === this.deviceId) return;
        if (msg.event.cursor > 0 && this.syncedRemoteCursors.has(msg.event.cursor)) return;
        this.rememberSyncedRemoteCursor(msg.event.cursor);
        const cursor = this.allocateLocalCursor(msg.event.cursor);
        const synced: EventEnvelope = {
          cursor,
          type: msg.event.type,
          ts: msg.event.ts,
          source: msg.event.source,
          origin: 'external',
          text: msg.event.text,
          ...(msg.event.meta ? { meta: msg.event.meta } : {}),
          ...(msg.event.blobs && msg.event.blobs.length > 0
            ? {
                blobs: msg.event.blobs.map((b) => ({
                  handle: b.handle,
                  mime: b.mime,
                  ...(b.name ? { name: b.name } : {}),
                  fallbackText: b.name ? `[图片: ${b.name}]` : '[图片]',
                })),
              }
            : {}),
          contextDelivery: 'archive-only',
        };
        this.recentEvents.push(synced);
        if (this.recentEvents.length > MAX_RECENT_EVENTS) {
          this.recentEvents.splice(0, this.recentEvents.length - MAX_RECENT_EVENTS);
        }
        this.opts.onChatSync?.(synced, msg.sourceAlias);
        return;
      }

      case 'turn.end': {
        for (const entry of this.worlds.values()) {
          entry.world.onTurnEnded?.();
        }
        return;
      }

      default:
        return;
    }
  }

  private async handleRenderReq(msg: Extract<HubToEdgeMessage, { type: 'event.render_req' }>): Promise<void> {
    const reg = this.deferredRegistry.get(`${msg.worldId}:${msg.eventType}`);
    if (!reg) {
      this.opts.sendToHub({
        type: 'event.render_res',
        reqId: msg.reqId,
        sessionEpoch: msg.sessionEpoch,
        envelope: null,
      });
      return;
    }
    const remainingMs = Math.max(10, msg.deadlineMs - Date.now());
    try {
      const rendered = await Promise.race([
        Promise.resolve(reg.spec.render()),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), remainingMs)),
      ]);
      if (rendered === null) {
        this.opts.sendToHub({
          type: 'event.render_res',
          reqId: msg.reqId,
          sessionEpoch: msg.sessionEpoch,
          envelope: null,
        });
        return;
      }
      const payload = typeof rendered === 'string' ? { text: rendered } : rendered;
      const blobs = await this.serializeBlobs(payload.blobs);
      this.opts.sendToHub({
        type: 'event.render_res',
        reqId: msg.reqId,
        sessionEpoch: msg.sessionEpoch,
        envelope: {
          type: msg.eventType,
          ts: new Date().toISOString(),
          source: msg.worldId,
          origin: reg.spec.origin ?? 'external',
          text: payload.text,
          ...(reg.spec.senderKey ? { senderKey: reg.spec.senderKey } : {}),
          ...(reg.spec.meta ? { meta: reg.spec.meta } : {}),
          ...(reg.spec.tags ? { tags: reg.spec.tags } : {}),
          ...(blobs.length > 0 ? { blobs } : {}),
          deliver: true,
        },
      });
    } catch {
      this.opts.sendToHub({
        type: 'event.render_res',
        reqId: msg.reqId,
        sessionEpoch: msg.sessionEpoch,
        envelope: null,
      });
    }
  }

  private async executeToolInvoke(msg: Extract<HubToEdgeMessage, { type: 'tool.invoke' }>): Promise<void> {
    const worldEntry = this.worlds.get(msg.worldId);
    const toolDef = worldEntry?.world.tools().find((t) => t.name === msg.toolName);

    if (!worldEntry || !toolDef) {
      this.sendOutcomeIfFresh(msg.callId, msg.sessionEpoch, msg.deadlineMs, {
        text: `Local tool ${msg.worldId}.${msg.toolName} is not mounted on this device.`,
        failed: true,
      });
      return;
    }

    const concurrency = inferToolConcurrency(toolDef);
    const exclusive = concurrency === 'exclusive';
    const controller = new AbortController();

    const exec: ActiveToolExecution = {
      callId: msg.callId,
      sessionEpoch: msg.sessionEpoch,
      deadlineMs: msg.deadlineMs,
      worldId: msg.worldId,
      toolName: msg.toolName,
      interruptible: !!toolDef.interruptible,
      exclusive,
      controller,
    };
    this.activeTools.set(msg.callId, exec);

    const runBody = async (): Promise<void> => {
      // P2-6：按本地 deadlineMs 强制超时，避免卡死的处理函数长期占住 exclusiveTail
      const remainingMs = Math.max(1, msg.deadlineMs - Date.now());
      const deadlineTimer = setTimeout(() => {
        if (!controller.signal.aborted) {
          controller.abort(new Error('deadline_exceeded'));
        }
      }, remainingMs);
      deadlineTimer.unref?.();

      let onAbort: (() => void) | undefined;
      try {
        if (controller.signal.aborted) {
          this.sendOutcomeIfFresh(msg.callId, msg.sessionEpoch, msg.deadlineMs, {
            text: `Tool ${msg.toolName} aborted before start.`,
            failed: true,
          });
          return;
        }
        const abortPromise = new Promise<never>((_, reject) => {
          onAbort = () => {
            const reason = controller.signal.reason;
            reject(reason instanceof Error ? reason : new Error(String(reason ?? 'aborted')));
          };
          if (controller.signal.aborted) {
            onAbort();
          } else {
            controller.signal.addEventListener('abort', onAbort, { once: true });
          }
        });
        // 同步接口 `host.blob(handle)` 依赖本地缓存：调用工具前先并发预取本次授权的 blobHandles
        if (msg.blobHandles && msg.blobHandles.length > 0 && this.opts.blobTransport) {
          const missing = msg.blobHandles.filter((h) => !this.blobCache.has(h));
          if (missing.length > 0) {
            const prefetchPromise = Promise.all(
              missing.map(async (h) => {
                try {
                  const res = await this.opts.blobTransport!.download(h);
                  if (res) this.putBlobCache(h, res);
                } catch {
                  // 单个句柄预取失败交由工具自行报错（如 imageMissing）
                }
              }),
            );
            prefetchPromise.catch(() => {});
            await Promise.race([prefetchPromise, abortPromise]);
          }
        }
        const handlerPromise = Promise.resolve().then(() =>
          toolDef.handler(msg.args, {
            role: 'main',
            log: this.log.child(`tool:${msg.toolName}`),
            callId: msg.callId,
            signal: controller.signal,
          }),
        );
        handlerPromise.catch(() => {});
        const raw = await Promise.race([handlerPromise, abortPromise]);
        const outcome: ToolOutcome = typeof raw === 'string' ? { text: raw } : raw;
        const wireBlobs = await this.serializeBlobs(outcome.blobs);
        this.sendOutcomeIfFresh(msg.callId, msg.sessionEpoch, msg.deadlineMs, {
          text: outcome.text,
          ...(wireBlobs.length > 0 ? { blobs: wireBlobs } : {}),
          ...(outcome.failed ? { failed: true } : {}),
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this.sendOutcomeIfFresh(msg.callId, msg.sessionEpoch, msg.deadlineMs, {
          text: controller.signal.aborted ? `[已中止] ${message}` : `Tool execution error: ${message}`,
          failed: true,
        });
      } finally {
        if (onAbort) {
          controller.signal.removeEventListener('abort', onAbort);
        }
        clearTimeout(deadlineTimer);
        this.activeTools.delete(msg.callId);
        this.opts.onLocalToolCompleted?.(msg.worldId, msg.toolName);
      }
    };

    if (exclusive) {
      // 本机独占 / CUA 工具严格按 FIFO 串行
      const next = this.exclusiveTail.then(runBody, runBody);
      this.exclusiveTail = next.catch(() => {});
      await next;
    } else {
      // 并行执行，上限为 maxConcurrentTools（默认 4）
      await this.acquireConcurrentSlot();
      try {
        await runBody();
      } finally {
        this.releaseConcurrentSlot();
      }
    }
  }

  private async acquireConcurrentSlot(): Promise<void> {
    if (this.concurrentRunning < this.maxConcurrentTools) {
      this.concurrentRunning++;
      return;
    }
    await new Promise<void>((resolve) => {
      this.concurrentWaiters.push(() => {
        this.concurrentRunning++;
        resolve();
      });
    });
  }

  private releaseConcurrentSlot(): void {
    this.concurrentRunning = Math.max(0, this.concurrentRunning - 1);
    const next = this.concurrentWaiters.shift();
    if (next) next();
  }

  /** 丢弃已过期或旧纪元的回执，避免污染新会话。 */
  private sendOutcomeIfFresh(
    callId: string,
    sessionEpoch: number,
    deadlineMs: number,
    outcome: { text: string; blobs?: WireBlobAttachment[]; failed?: true },
  ): void {
    const currentEpoch = this.opts.getSessionEpoch();
    if (currentEpoch !== sessionEpoch) {
      this.log.info(`Dropping stale tool.outcome for ${callId} (epoch ${sessionEpoch} != ${currentEpoch})`);
      return;
    }
    if (Date.now() > deadlineMs) {
      this.log.info(`Dropping expired tool.outcome for ${callId} (past deadlineMs)`);
      return;
    }
    this.opts.sendToHub({
      type: 'tool.outcome',
      callId,
      sessionEpoch,
      outcome,
    });
  }

  /** 读取本机暂存的本地事件附件（`edge-local:<sha256>`），并刷新 LRU 顺序。 */
  getLocalBlob(handle: string): { bytes: Uint8Array; mime: string } | null {
    if (!LOCAL_BLOB_HANDLE_RE.test(handle)) return null;
    const entry = this.blobCache.get(handle);
    if (!entry) return null;
    this.blobCache.delete(handle);
    this.blobCache.set(handle, entry);
    return entry;
  }

  /** 将本地事件附件按内容 SHA-256 写入既有 blobCache，生成供聊天页即时渲染的本地 BlobRef。 */
  private stageLocalBlobs(blobs?: BlobInput[]): BlobRef[] {
    if (!blobs || blobs.length === 0) return [];
    const refs: BlobRef[] = [];
    for (const b of blobs) {
      if ('handle' in b && typeof b.handle === 'string') {
        const cached = this.blobCache.get(b.handle);
        refs.push({
          handle: b.handle,
          mime: cached?.mime ?? 'application/octet-stream',
          fallbackText: b.fallbackText,
        });
        continue;
      }
      if ('bytes' in b && b.bytes instanceof Uint8Array) {
        const sha256 = createHash('sha256').update(b.bytes).digest('hex');
        const handle = `edge-local:${sha256}`;
        this.putBlobCache(handle, { bytes: b.bytes, mime: b.mime });
        refs.push({
          handle,
          mime: b.mime,
          ...(b.name ? { name: b.name } : {}),
          fallbackText: b.fallbackText,
        });
      }
    }
    return refs;
  }

  private putBlobCache(handle: string, entry: { bytes: Uint8Array; mime: string }): void {
    const existing = this.blobCache.get(handle);
    if (existing) {
      this.blobCacheBytes = Math.max(0, this.blobCacheBytes - existing.bytes.byteLength);
      this.blobCache.delete(handle);
    }
    this.blobCache.set(handle, entry);
    this.blobCacheBytes += entry.bytes.byteLength;
    while (
      (this.blobCache.size > this.maxBlobCacheEntries || this.blobCacheBytes > this.maxBlobCacheBytes) &&
      this.blobCache.size > 1
    ) {
      const oldestKey = this.blobCache.keys().next().value;
      if (!oldestKey) break;
      const oldest = this.blobCache.get(oldestKey)!;
      this.blobCache.delete(oldestKey);
      this.blobCacheBytes = Math.max(0, this.blobCacheBytes - oldest.bytes.byteLength);
    }
  }

  private async serializeBlobs(blobs?: BlobInput[]): Promise<WireBlobAttachment[]> {
    if (!blobs || blobs.length === 0) return [];
    const MAX_INLINE_FALLBACK_BYTES = 2 * 1024 * 1024;
    const result: WireBlobAttachment[] = [];
    for (const b of blobs) {
      if ('handle' in b && typeof b.handle === 'string') {
        result.push({
          handle: b.handle,
          mime: 'application/octet-stream',
          fallbackText: b.fallbackText,
        });
        continue;
      }
      if ('bytes' in b && b.bytes instanceof Uint8Array) {
        if (b.bytes.byteLength >= BLOB_INLINE_THRESHOLD_BYTES && this.opts.blobTransport && this.opts.isConnected()) {
          try {
            const handle = await this.opts.blobTransport.upload(b.bytes, b.mime, b.name);
            result.push({
              handle,
              mime: b.mime,
              ...(b.name ? { name: b.name } : {}),
              fallbackText: b.fallbackText,
            });
            continue;
          } catch (err) {
            // P1-5：blob 上传失败（离线 / 415）时绝不丢弃 WAL 事件，降级处理即可
            this.log.warn(`Blob HTTP upload failed, falling back to inline/text: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
        if (b.bytes.byteLength <= MAX_INLINE_FALLBACK_BYTES) {
          result.push({
            base64: Buffer.from(b.bytes).toString('base64'),
            mime: b.mime,
            ...(b.name ? { name: b.name } : {}),
            fallbackText: b.fallbackText,
          });
        } else {
          result.push({
            mime: b.mime,
            ...(b.name ? { name: b.name } : {}),
            fallbackText: `${b.fallbackText} [attachment omitted: offline upload unavailable]`,
          });
        }
      }
    }
    return result;
  }
}
