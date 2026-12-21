import { randomUUID } from 'node:crypto';
import type { WorldHost } from 'cortico/core/types.ts';
import type {
  EdgeToHubMessage,
  WireFxChoreographyStep,
  WireTransitionManifestEntry,
} from '../../../coopanion-edge/src/core/protocol.ts';
import type { PetPresenceMode, RemoteDeviceState, RemoteHubConfig } from '../world.ts';

export interface HubPetOrchestratorContext {
  cfg: RemoteHubConfig;
  getDevices: () => Map<string, RemoteDeviceState>;
  getHost: () => WorldHost | null;
  getLastInputDeviceId: () => string | null;
  setLastInputDeviceId: (deviceId: string) => void;
  persistConfig?: (patch: Partial<RemoteHubConfig>) => void;
}

/**
 * 远端枢纽桌宠存在态与跨端特效编排控制器：
 * - 统一管理 `pet.presence` / `fx.choreography` 往返 ACK；
 * - 维护 `single` / `all` 存在态对账、断线自动迁移（Failover）与跨设备 `movePetToDevice` 编排。
 */
export class HubPetOrchestrator {
  private readonly ctx: HubPetOrchestratorContext;
  private petTransferInFlight = false;
  private pendingPresenceReconcile = false;
  private readonly pendingOfflineDeferred = new Set<string>();
  /** 最近一次模型已知的桌宠所在设备 ID（用于延迟渲染幂等去重与折返蒸发）。 */
  private lastReportedPetDeviceId: string | undefined;

  private readonly pendingChoreographyAcks = new Map<
    string,
    {
      timer: ReturnType<typeof setTimeout>;
      resolve: (res: {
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
      }) => void;
    }
  >();

  private readonly pendingPresenceAcks = new Map<
    string,
    {
      timer: ReturnType<typeof setTimeout>;
      resolve: (res: {
        ok: boolean;
        x?: number;
        y?: number;
        effectId?: string;
        error?: string;
      }) => void;
    }
  >();

  constructor(ctx: HubPetOrchestratorContext) {
    this.ctx = ctx;
  }

  stop(): void {
    for (const pending of this.pendingChoreographyAcks.values()) {
      clearTimeout(pending.timer);
      pending.resolve({ ok: false, error: 'Remote Hub is stopping.' });
    }
    this.pendingChoreographyAcks.clear();
    for (const pending of this.pendingPresenceAcks.values()) {
      clearTimeout(pending.timer);
      pending.resolve({ ok: false, error: 'Remote Hub is stopping.' });
    }
    this.pendingPresenceAcks.clear();
    this.pendingOfflineDeferred.clear();
    this.lastReportedPetDeviceId = undefined;
  }

  handleChoreographyAck(msg: Extract<EdgeToHubMessage, { type: 'fx.choreography_ack' }>): void {
    const pending = this.pendingChoreographyAcks.get(msg.requestId);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pendingChoreographyAcks.delete(msg.requestId);
    pending.resolve({
      ok: msg.ok,
      ...(msg.runId ? { runId: msg.runId } : {}),
      ...(typeof msg.effectId === 'string' && msg.effectId ? { effectId: msg.effectId } : {}),
      ...(msg.syncMode === 'parallel' || msg.syncMode === 'serial' ? { syncMode: msg.syncMode } : {}),
      ...(typeof msg.durationMs === 'number' ? { durationMs: msg.durationMs } : {}),
      ...(typeof msg.prepareTimeoutMs === 'number' ? { prepareTimeoutMs: msg.prepareTimeoutMs } : {}),
      ...(typeof msg.x === 'number' ? { x: msg.x } : {}),
      ...(typeof msg.y === 'number' ? { y: msg.y } : {}),
      ...(Array.isArray(msg.readyDeviceIds) ? { readyDeviceIds: msg.readyDeviceIds } : {}),
      ...(Array.isArray(msg.lanSyncedDeviceIds) ? { lanSyncedDeviceIds: msg.lanSyncedDeviceIds } : {}),
      ...(Array.isArray(msg.cloudFallbackDeviceIds) ? { cloudFallbackDeviceIds: msg.cloudFallbackDeviceIds } : {}),
      ...(msg.error ? { error: msg.error } : {}),
    });
  }

  handlePresenceAck(msg: Extract<EdgeToHubMessage, { type: 'pet.presence_ack' }>): void {
    const pending = this.pendingPresenceAcks.get(msg.requestId);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pendingPresenceAcks.delete(msg.requestId);
    pending.resolve({
      ok: msg.ok,
      ...(typeof msg.x === 'number' ? { x: msg.x } : {}),
      ...(typeof msg.y === 'number' ? { y: msg.y } : {}),
      ...(typeof msg.effectId === 'string' && msg.effectId ? { effectId: msg.effectId } : {}),
      ...(msg.error ? { error: msg.error } : {}),
    });
  }

  sendPetPresence(
    dev: RemoteDeviceState,
    payload: {
      visible: boolean;
      withEffect?: boolean;
      effectId?: string;
      targetX?: number;
      targetY?: number;
      durationMs?: number;
    },
    timeoutMs = 5_000,
  ): Promise<{
    ok: boolean;
    x?: number;
    y?: number;
    effectId?: string;
    error?: string;
  }> {
    if (dev.status !== 'online' || !dev.socket) {
      return Promise.resolve({ ok: false, error: `Device ${dev.assignedAlias} is offline` });
    }
    const requestId = `pres_${randomUUID().slice(0, 10)}`;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pendingPresenceAcks.delete(requestId);
        resolve({ ok: false, error: `Presence(${payload.visible ? 'show' : 'hide'}) on ${dev.assignedAlias} timed out` });
      }, timeoutMs);
      this.pendingPresenceAcks.set(requestId, { timer, resolve });
      dev.socket!.send({
        type: 'pet.presence',
        requestId,
        ...payload,
      });
    });
  }

  sendFxChoreography(
    dev: RemoteDeviceState,
    payload: {
      mode?: 'run' | 'select' | 'cancel';
      runId?: string;
      effectId?: string;
      peerEffectIds?: string[];
      durationMs?: number;
      params?: Record<string, unknown>;
      guardMs?: number;
      prepareTimeoutMs?: number;
      requireAllReady?: boolean;
      steps?: WireFxChoreographyStep[];
    },
    timeoutMs = 15_000,
  ): Promise<{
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
  }> {
    if (dev.status !== 'online' || !dev.socket) {
      return Promise.resolve({ ok: false, error: `Device ${dev.assignedAlias} is offline` });
    }
    const requestId = `choreo_${randomUUID().slice(0, 10)}`;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pendingChoreographyAcks.delete(requestId);
        resolve({ ok: false, error: `Choreography(${payload.mode ?? 'run'}) on ${dev.assignedAlias} timed out` });
      }, timeoutMs);
      this.pendingChoreographyAcks.set(requestId, { timer, resolve });
      dev.socket!.send({
        type: 'fx.choreography',
        requestId,
        ...payload,
      });
    });
  }

  /** 计算新上线设备在 `server.welcome` 后需要同步的桌宠可见态。 */
  resolvePostWelcomePresence(deviceId: string): 'show' | 'hide' | null {
    const petMode = this.ctx.cfg.petPresenceMode ?? 'all';
    if (petMode !== 'single') return null;
    if (this.petTransferInFlight) {
      this.pendingPresenceReconcile = true;
      return this.ctx.cfg.activePetDeviceId !== deviceId ? 'hide' : null;
    }
    const currentActive = this.ctx.cfg.activePetDeviceId
      ? this.ctx.getDevices().get(this.ctx.cfg.activePetDeviceId)
      : null;
    if (!currentActive || currentActive.status !== 'online') {
      this.ctx.cfg.activePetDeviceId = deviceId;
      return 'show';
    }
    return currentActive.deviceId !== deviceId ? 'hide' : 'show';
  }

  onGraceExpired(dev: RemoteDeviceState): void {
    if (this.ctx.cfg.petPresenceMode !== 'single' || this.ctx.cfg.activePetDeviceId !== dev.deviceId) return;
    if (this.petTransferInFlight) {
      this.pendingPresenceReconcile = true;
      return;
    }
    const fallback = [...this.ctx.getDevices().values()].find((d) => d.status === 'online' && d.socket);
    this.ctx.cfg.activePetDeviceId = fallback?.deviceId;
    if (fallback) {
      void this.sendPetPresence(fallback, { visible: true, withEffect: true }, 5_000);
    }
  }

  scheduleDisconnectFailover(dev: RemoteDeviceState): void {
    if (dev.disconnectNotifyTimer) clearTimeout(dev.disconnectNotifyTimer);
    const delayMs = Math.max(0, Math.min(this.ctx.cfg.reconnectGraceMs, this.ctx.cfg.disconnectFailoverMs ?? 3_000));
    dev.disconnectNotifyTimer = setTimeout(() => {
      dev.disconnectNotifyTimer = undefined;
      if (dev.status !== 'grace-offline') return;

      let failover: RemoteDeviceState | undefined;
      if (this.ctx.cfg.petPresenceMode === 'single' && this.ctx.cfg.activePetDeviceId === dev.deviceId) {
        if (this.petTransferInFlight) {
          this.pendingPresenceReconcile = true;
        } else {
          failover = [...this.ctx.getDevices().values()].find(
            (d) => d.status === 'online' && d.socket && d.deviceId !== dev.deviceId,
          );
          if (failover) {
            this.ctx.cfg.activePetDeviceId = failover.deviceId;
            try {
              this.ctx.persistConfig?.({
                petPresenceMode: this.ctx.cfg.petPresenceMode,
                activePetDeviceId: failover.deviceId,
              });
            } catch { /* ignore */ }
            void this.sendPetPresence(failover, { visible: true, withEffect: true }, 8_000).then((res) => {
              if (!res.ok && failover && failover.status === 'online' && failover.socket) {
                void this.sendPetPresence(failover, { visible: true, withEffect: false }, 5_000);
              }
            });
          }
        }
      }

      if (this.pendingOfflineDeferred.has(dev.deviceId)) return;
      this.pendingOfflineDeferred.add(dev.deviceId);
      const targetDeviceId = dev.deviceId;
      const fallbackAlias = dev.assignedAlias;
      const didFailover = Boolean(failover);
      this.ctx.getHost()?.pushDeferred(
        {
          type: 'remote_hub.device_offline',
          origin: 'internal',
          senderKey: `device:${targetDeviceId}`,
          meta: {
            deviceId: targetDeviceId,
            deviceAlias: fallbackAlias,
            ...(failover ? { failoverDeviceId: failover.deviceId, failoverDeviceAlias: failover.assignedAlias } : {}),
          },
          render: () => {
            this.pendingOfflineDeferred.delete(targetDeviceId);
            const devices = this.ctx.getDevices();
            const current = devices.get(targetDeviceId);
            const activeId = this.ctx.cfg.activePetDeviceId;
            const activeDev = activeId ? devices.get(activeId) : undefined;
            const activeElsewhere =
              activeDev && activeDev.status === 'online' && activeDev.deviceId !== targetDeviceId ? activeDev : undefined;

            if (current && current.status === 'online') {
              if (didFailover && activeElsewhere) {
                this.lastReportedPetDeviceId = activeElsewhere.deviceId;
                return `[Device: ${current.assignedAlias}] 设备曾短时断线并已重连，桌宠当前位于在线设备「${activeElsewhere.assignedAlias}」。`;
              }
              return null;
            }

            const alias = current?.assignedAlias ?? fallbackAlias;
            if (didFailover && activeElsewhere) {
              this.lastReportedPetDeviceId = activeElsewhere.deviceId;
              return `[Device: ${alias}] 设备已掉线，桌宠已自动唤醒至在线设备「${activeElsewhere.assignedAlias}」。`;
            }
            return `[Device: ${alias}] 设备已掉线。`;
          },
        },
        { trigger: 'piggyback' },
      );
    }, delayMs);
    dev.disconnectNotifyTimer.unref?.();
  }

  /** 切换多端桌宠显示模式（`all` 多端共存 / `single` 仅显示一只），并即时同步在线设备显隐。 */
  setPetPresenceMode(
    mode: PetPresenceMode,
    activeDeviceId?: string,
  ): { petPresenceMode: PetPresenceMode; activePetDeviceId: string } {
    if (mode !== 'all' && mode !== 'single') {
      throw new Error(`Invalid petPresenceMode: ${String(mode)}`);
    }
    this.ctx.cfg.petPresenceMode = mode;
    const online = [...this.ctx.getDevices().values()].filter((d) => d.status === 'online' && d.socket);
    const lastInput = this.ctx.getLastInputDeviceId();
    if (mode === 'single') {
      const chosen =
        (activeDeviceId && online.find((d) => d.deviceId === activeDeviceId || d.assignedAlias === activeDeviceId)) ||
        (this.ctx.cfg.activePetDeviceId && online.find((d) => d.deviceId === this.ctx.cfg.activePetDeviceId)) ||
        (lastInput && online.find((d) => d.deviceId === lastInput)) ||
        online[0];
      this.ctx.cfg.activePetDeviceId = chosen?.deviceId;
      for (const dev of online) {
        if (chosen && dev.deviceId === chosen.deviceId) {
          void this.sendPetPresence(dev, { visible: true, withEffect: true }, 5_000);
        } else {
          void this.sendPetPresence(dev, { visible: false }, 5_000);
        }
      }
    } else {
      for (const dev of online) {
        void this.sendPetPresence(dev, { visible: true, withEffect: true }, 5_000);
      }
    }
    try {
      this.ctx.persistConfig?.({
        petPresenceMode: this.ctx.cfg.petPresenceMode,
        activePetDeviceId: this.ctx.cfg.activePetDeviceId ?? '',
      });
    } catch { /* ignore */ }
    return {
      petPresenceMode: this.ctx.cfg.petPresenceMode,
      activePetDeviceId: this.ctx.cfg.activePetDeviceId ?? '',
    };
  }

  /** 让桌宠通过传送特效离开当前活跃设备并抵达目标设备；目标设备无响应时自动返回源设备。 */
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
    if (this.petTransferInFlight) {
      return { ok: false, text: '当前已有桌宠传送正在进行中，请稍候再试。' };
    }
    const prevActiveId = this.ctx.cfg.activePetDeviceId;
    if (this.lastReportedPetDeviceId === undefined && prevActiveId) {
      this.lastReportedPetDeviceId = prevActiveId;
    }
    this.petTransferInFlight = true;
    try {
      const res = await this.executeMovePetToDevice(targetDevice, opts);
      if (res.ok && this.ctx.cfg.petPresenceMode === 'single') {
        const nextActiveId = this.ctx.cfg.activePetDeviceId;
        if (opts.triggerSource === 'tool') {
          if (nextActiveId) this.lastReportedPetDeviceId = nextActiveId;
        } else if (opts.triggerSource === 'panel' && nextActiveId && nextActiveId !== prevActiveId) {
          this.scheduleManualPetMoveDeferred(prevActiveId, nextActiveId);
        }
      }
      return res;
    } finally {
      this.petTransferInFlight = false;
      if (this.pendingPresenceReconcile) {
        this.pendingPresenceReconcile = false;
        this.reconcilePetPresence();
      }
    }
  }

  /**
   * 面板手动跨端传送成功后登记 `piggyback` 延迟渲染项：
   * - 不主动唤醒模型，随下一轮对话消费；
   * - 不使用入队布尔锁（避免隐藏 World 丢弃导致锁死），完全靠 `render()` 内对比 `lastReportedPetDeviceId` 幂等去重与折返蒸发。
   */
  private scheduleManualPetMoveDeferred(fromDeviceId: string | undefined, toDeviceId: string): void {
    const host = this.ctx.getHost();
    if (!host) return;
    host.pushDeferred(
      {
        type: 'remote_hub.pet_moved',
        origin: 'internal',
        senderKey: `device:${toDeviceId}`,
        meta: {
          ...(fromDeviceId ? { fromDeviceId } : {}),
          toDeviceId,
          trigger: 'panel',
        },
        render: () => {
          if (this.ctx.cfg.petPresenceMode !== 'single') return null;
          const activeId = this.ctx.cfg.activePetDeviceId;
          if (!activeId || activeId === this.lastReportedPetDeviceId) return null;
          const devices = this.ctx.getDevices();
          const activeDev = devices.get(activeId);
          if (!activeDev || activeDev.status !== 'online') return null;
          const prevId = this.lastReportedPetDeviceId;
          this.lastReportedPetDeviceId = activeId;
          const prevAlias = prevId ? (devices.get(prevId)?.assignedAlias ?? prevId) : undefined;
          if (prevAlias && prevId !== activeId) {
            return `[Device: ${activeDev.assignedAlias}] 用户已手动将桌宠从「${prevAlias}」移至「${activeDev.assignedAlias}」。`;
          }
          return `[Device: ${activeDev.assignedAlias}] 用户已手动将桌宠移至「${activeDev.assignedAlias}」。`;
        },
      },
      { trigger: 'piggyback' },
    );
  }

  private pickPairedTransferEffect(
    source: RemoteDeviceState | undefined,
    target: RemoteDeviceState,
    explicitEffectId?: string,
  ): WireTransitionManifestEntry | null {
    const targetList = target.transitionManifest;
    if (!targetList || targetList.length === 0) return null;
    const isTransferScene = (e: WireTransitionManifestEntry) =>
      e.supported !== false && (!e.scenes || e.scenes.length === 0 || e.scenes.includes('transfer'));
    const targetMap = new Map(targetList.filter(isTransferScene).map((e) => [e.id, e]));
    let pool: WireTransitionManifestEntry[];
    if (source) {
      const sourceList = source.transitionManifest;
      if (!sourceList || sourceList.length === 0) return null;
      pool = sourceList.filter((e) => isTransferScene(e) && targetMap.has(e.id));
    } else {
      pool = [...targetMap.values()];
    }
    if (pool.length === 0) return null;
    if (explicitEffectId && explicitEffectId.trim()) {
      return pool.find((e) => e.id === explicitEffectId.trim()) ?? null;
    }
    const weighted = pool.filter((e) => (Number(e.weight) || 0) > 0);
    if (weighted.length === 0) return null;
    const total = weighted.reduce((s, e) => s + (Number(e.weight) || 0), 0);
    let r = Math.random() * total;
    for (const item of weighted) {
      r -= Number(item.weight) || 0;
      if (r <= 0) return item;
    }
    return weighted[weighted.length - 1];
  }

  private reconcilePetPresence(): void {
    if (this.ctx.cfg.petPresenceMode !== 'single' || this.petTransferInFlight) return;
    const online = [...this.ctx.getDevices().values()].filter((d) => d.status === 'online' && d.socket);
    if (online.length === 0) {
      this.ctx.cfg.activePetDeviceId = undefined;
      return;
    }
    const current = this.ctx.cfg.activePetDeviceId
      ? online.find((d) => d.deviceId === this.ctx.cfg.activePetDeviceId)
      : undefined;
    const chosen = current ?? online[0];
    const changed = this.ctx.cfg.activePetDeviceId !== chosen.deviceId;
    this.ctx.cfg.activePetDeviceId = chosen.deviceId;
    if (changed) {
      try {
        this.ctx.persistConfig?.({
          petPresenceMode: this.ctx.cfg.petPresenceMode,
          activePetDeviceId: chosen.deviceId,
        });
      } catch { /* ignore */ }
    }
    for (const dev of online) {
      if (dev.deviceId === chosen.deviceId) {
        if (changed) void this.sendPetPresence(dev, { visible: true, withEffect: true }, 5_000);
      } else {
        void this.sendPetPresence(dev, { visible: false }, 5_000);
      }
    }
  }

  private async executeMovePetToDevice(
    targetDevice: string,
    opts: { targetX?: number; targetY?: number; effectId?: string; transferTimeoutMs?: number } = {},
  ): Promise<{ ok: boolean; text: string; effectId?: string }> {
    const online = [...this.ctx.getDevices().values()].filter((d) => d.status === 'online' && d.socket);
    const target = online.find((d) => d.assignedAlias === targetDevice || d.deviceId === targetDevice);
    if (!target) {
      const names = online.map((d) => d.assignedAlias).join('、') || '无';
      return { ok: false, text: `目标设备「${targetDevice}」当前不在线（当前在线设备：${names}）。` };
    }

    const lastInput = this.ctx.getLastInputDeviceId();
    const isSameDevice =
      Boolean(this.ctx.cfg.activePetDeviceId && this.ctx.cfg.activePetDeviceId === target.deviceId) ||
      online.length === 1;
    const source = isSameDevice
      ? target
      : (this.ctx.cfg.activePetDeviceId &&
          online.find((d) => d.deviceId === this.ctx.cfg.activePetDeviceId && d.deviceId !== target.deviceId)) ||
        (lastInput && online.find((d) => d.deviceId === lastInput && d.deviceId !== target.deviceId)) ||
        online.find((d) => d.deviceId !== target.deviceId);

    const runId = `tx_${randomUUID().slice(0, 10)}`;
    let picked: WireTransitionManifestEntry | null = null;
    const targetTransferIds = target.transitionManifest
      ?.filter((e) => e.supported !== false && (!e.scenes || e.scenes.length === 0 || e.scenes.includes('transfer')))
      .map((e) => e.id);
    if (source && targetTransferIds && targetTransferIds.length > 0) {
      const selRes = await this.sendFxChoreography(
        source,
        {
          mode: 'select',
          peerEffectIds: targetTransferIds,
          runId,
          ...(opts.effectId ? { effectId: opts.effectId } : {}),
        },
        2_000,
      );
      if (selRes.ok && selRes.effectId) {
        const targetMeta = target.transitionManifest?.find((e) => e.id === selRes.effectId);
        picked = {
          id: selRes.effectId,
          weight: targetMeta?.weight ?? 0,
          syncMode: selRes.syncMode ?? targetMeta?.syncMode,
          durationMs: selRes.durationMs ?? targetMeta?.durationMs,
          prepareTimeoutMs: selRes.prepareTimeoutMs ?? targetMeta?.prepareTimeoutMs,
        };
      }
    }
    if (!picked) {
      picked = this.pickPairedTransferEffect(source, target, opts.effectId);
    }
    const effectDurationMs = picked?.durationMs;
    const timeoutMs = Math.max(
      opts.transferTimeoutMs ?? 15_000,
      typeof effectDurationMs === 'number' ? effectDurationMs + 12_000 : 15_000,
    );
    const pairedEffectId: string | undefined = picked?.id ?? opts.effectId;
    const targetParams: Record<string, unknown> = {
      ...(typeof opts.targetX === 'number' ? { x: opts.targetX } : {}),
      ...(typeof opts.targetY === 'number' ? { y: opts.targetY } : {}),
    };

    let execRes: { ok: boolean; effectId?: string; error?: string };

    if (!source) {
      execRes = await this.sendPetPresence(
        target,
        {
          visible: true,
          withEffect: true,
          ...(typeof opts.targetX === 'number' ? { targetX: opts.targetX } : {}),
          ...(typeof opts.targetY === 'number' ? { targetY: opts.targetY } : {}),
          ...(pairedEffectId ? { effectId: pairedEffectId } : {}),
          ...(typeof effectDurationMs === 'number' ? { durationMs: effectDurationMs } : {}),
        },
        timeoutMs,
      );
    } else if (source.deviceId === target.deviceId) {
      execRes = await this.sendFxChoreography(
        target,
        {
          mode: 'run',
          runId,
          ...(pairedEffectId ? { effectId: pairedEffectId } : {}),
          ...(typeof effectDurationMs === 'number' ? { durationMs: effectDurationMs } : {}),
          prepareTimeoutMs: 2_500,
          steps: [
            { deviceId: target.deviceId, offsetMs: 0, phase: 'out' },
            {
              deviceId: target.deviceId,
              offsetMs: effectDurationMs ?? 500,
              phase: 'in',
              presenceAfter: 'present',
              ...(Object.keys(targetParams).length > 0 ? { params: targetParams } : {}),
            },
          ],
        },
        timeoutMs,
      );
    } else {
      const isParallel = picked?.syncMode === 'parallel';
      const inOffsetMs = isParallel ? 0 : (effectDurationMs ?? 500);
      const prepareTimeoutMs = Math.max(
        4_000,
        Math.min(12_000, picked?.prepareTimeoutMs ?? (typeof effectDurationMs === 'number' ? effectDurationMs + 4_000 : 5_000)),
      );
      execRes = await this.sendFxChoreography(
        source,
        {
          mode: 'run',
          runId,
          ...(pairedEffectId ? { effectId: pairedEffectId } : {}),
          ...(typeof effectDurationMs === 'number' ? { durationMs: effectDurationMs } : {}),
          guardMs: 20,
          prepareTimeoutMs,
          requireAllReady: true,
          steps: [
            { deviceId: source.deviceId, offsetMs: 0, phase: 'out', presenceAfter: 'absent' },
            {
              deviceId: target.deviceId,
              offsetMs: inOffsetMs,
              phase: 'in',
              ensureWindow: true,
              presenceAfter: 'present',
              ...(Object.keys(targetParams).length > 0 ? { params: targetParams } : {}),
            },
          ],
        },
        timeoutMs,
      );
    }

    if (!execRes.ok) {
      const errMsg = execRes.error ?? '未知错误';
      const isSourceFailure =
        errMsg.startsWith('Choreography(') ||
        errMsg.includes('Local choreography prepare failed');

      if (source && source.deviceId !== target.deviceId && isSourceFailure) {
        // 源设备自身编排超时/后台节流未响应：尝试直接向目标设备发送入场指令，避免息屏源机锁死桌宠
        const fallbackRes = await this.sendPetPresence(
          target,
          {
            visible: true,
            withEffect: true,
            ...(typeof opts.targetX === 'number' ? { targetX: opts.targetX } : {}),
            ...(typeof opts.targetY === 'number' ? { targetY: opts.targetY } : {}),
            ...(pairedEffectId ? { effectId: pairedEffectId } : {}),
            ...(typeof effectDurationMs === 'number' ? { durationMs: effectDurationMs } : {}),
          },
          Math.max(8_000, timeoutMs),
        );
        if (fallbackRes.ok) {
          this.ctx.cfg.activePetDeviceId = target.deviceId;
          this.ctx.setLastInputDeviceId(target.deviceId);
          if (this.ctx.cfg.petPresenceMode === 'single') {
            for (const other of online) {
              if (other.deviceId !== target.deviceId) {
                void this.sendPetPresence(other, { visible: false }, 3_000);
              }
            }
          }
          try {
            this.ctx.persistConfig?.({
              petPresenceMode: this.ctx.cfg.petPresenceMode,
              activePetDeviceId: target.deviceId,
            });
          } catch { /* ignore */ }
          return {
            ok: true,
            ...(pairedEffectId ? { effectId: pairedEffectId } : {}),
            text: `[Device: ${target.assignedAlias}] 源设备「${source.assignedAlias}」未响应编排（${errMsg}），已直接将桌宠切至「${target.assignedAlias}」。`,
          };
        }
        return {
          ok: false,
          text: `[Device: ${source.assignedAlias}] 源设备「${source.assignedAlias}」未响应编排（${errMsg}），且直接拉起到「${target.assignedAlias}」失败（${fallbackRes.error ?? '未知错误'}）。`,
        };
      }

      if (source && source.deviceId !== target.deviceId && source.status === 'online' && source.socket) {
        await this.sendPetPresence(source, { visible: true, withEffect: false }, 3_000);
        this.ctx.cfg.activePetDeviceId = source.deviceId;
        this.ctx.setLastInputDeviceId(source.deviceId);
        return {
          ok: false,
          text: `[Device: ${source.assignedAlias}] 目标设备「${target.assignedAlias}」无响应（${errMsg}），桌宠已保留在「${source.assignedAlias}」。`,
        };
      }
      return { ok: false, text: `[Device: ${target.assignedAlias}] 桌宠入场失败：${errMsg}` };
    }

    this.ctx.cfg.activePetDeviceId = target.deviceId;
    this.ctx.setLastInputDeviceId(target.deviceId);
    if (this.ctx.cfg.petPresenceMode === 'single') {
      for (const other of online) {
        if (other.deviceId !== target.deviceId && other.deviceId !== source?.deviceId) {
          void this.sendPetPresence(other, { visible: false }, 3_000);
        }
      }
    }
    try {
      this.ctx.persistConfig?.({ activePetDeviceId: target.deviceId });
    } catch { /* ignore */ }

    const fxSuffix = pairedEffectId ? `（特效：${pairedEffectId}）` : '';
    return {
      ok: true,
      ...(pairedEffectId ? { effectId: pairedEffectId } : {}),
      text:
        source && source.deviceId === target.deviceId
          ? `[Device: ${target.assignedAlias}] 桌宠已在本机「${target.assignedAlias}」完成传送演示${fxSuffix}。`
          : source
            ? `[Device: ${target.assignedAlias}] 桌宠已从「${source.assignedAlias}」传送抵达「${target.assignedAlias}」${fxSuffix}。`
            : `[Device: ${target.assignedAlias}] 桌宠已传送抵达「${target.assignedAlias}」${fxSuffix}。`,
    };
  }
}
