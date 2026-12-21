import { randomUUID } from 'node:crypto';
import type { PeerChannel, ScopedPeerChannel } from '../transport/peer-channel.ts';
import { sanitizeFxParams, type FxParams, type WireFxChoreographyStep } from '../core/protocol.ts';

/** 唯一跨端演出同步服务命名空间。 */
export const FX_SYNC_PLAY_SERVICE = 'fx_sync_play';

const SIGNAL_PREPARE = 'fx.prepare';
const SIGNAL_READY = 'fx.ready';
const SIGNAL_GO = 'fx.go';
const SIGNAL_CANCEL = 'fx.cancel';

export type FxChoreographyStep = WireFxChoreographyStep;

export interface FxChoreographySpec {
  runId?: string;
  /** 公共特效 ID（单步可覆盖）。 */
  effectId?: string;
  /** 默认单步时长（ms，单步可覆盖）。 */
  durationMs?: number;
  /** 公共参数（与单步 params 浅合并）。 */
  params?: FxParams;
  /** 因果保护安全余量（ms，默认 20）。 */
  guardMs?: number;
  /** 全员 `fx.prepare` → `fx.ready` 屏障最大等待时长（ms，默认 800；设为 0 跳过预加载屏障）。 */
  prepareTimeoutMs?: number;
  /** 为 `true` 时要求所有参与设备都在 `fx.ready` 屏障中就绪，否则取消本次编排并返回 `ok: false`。 */
  requireAllReady?: boolean;
  /** 为 `true` 时等待本机步骤（`onLocalPlay`）播放完成后再返回（默认 `false`）。 */
  waitForLocalCompletion?: boolean;
  steps: FxChoreographyStep[];
}

export interface FxChoreographyResult {
  ok: boolean;
  runId: string;
  leadMs: number;
  readyDeviceIds: string[];
  failedDeviceIds?: string[];
  lanSyncedDeviceIds: string[];
  cloudFallbackDeviceIds: string[];
  measuredHalfRttMs: Record<string, number>;
  error?: string;
}

export interface LocalFxSyncPlayRequest {
  runId: string;
  effectId: string;
  durationMs?: number;
  phase?: 'in' | 'out' | 'perch';
  ensureWindow?: boolean;
  presenceAfter?: 'present' | 'absent';
  params?: Record<string, unknown>;
  startAfterMs: number;
}

export interface LocalFxSyncPrepareRequest {
  runId: string;
  effectId: string;
  durationMs?: number;
  phase?: 'in' | 'out' | 'perch';
  ensureWindow?: boolean;
  presenceAfter?: 'present' | 'absent';
  params?: Record<string, unknown>;
  timeoutMs?: number;
}

interface PendingReadyBarrier {
  expected: Set<string>;
  responded: Set<string>;
  ready: Set<string>;
  failed: Set<string>;
  resolve: () => void;
  timer: ReturnType<typeof setTimeout>;
}

export interface FxSyncCoordinatorOptions {
  deviceId?: string;
  peerChannel?: PeerChannel;
  onLog?: (line: string) => void;
  onLocalPrepare?: (req: LocalFxSyncPrepareRequest) => Promise<boolean> | boolean;
  onLocalPlay?: (req: LocalFxSyncPlayRequest) => Promise<void> | void;
  onLocalCancel?: (runId: string) => void;
}

/**
 * 统一跨端演出同步协调器（单轨核心）：
 * - 统一消费 `PeerChannel.scope('fx_sync_play')`；
 * - 承载全部多端同步演出与跨设备桌宠传送编排（`playChoreography`：全员 `fx.prepare` → `fx.ready` 屏障 → LAN 建连与 RTT 测算 → 带每设备独立 `offsetMs` 的 P0 `fx.go`，LAN 不可达时自动降级云端）。
 */
export class FxSyncCoordinator {
  private readonly localDeviceId: string;
  private readonly peerChannel?: PeerChannel;
  private readonly channel?: ScopedPeerChannel;
  private readonly onLog?: (line: string) => void;
  private readonly onLocalPrepare?: FxSyncCoordinatorOptions['onLocalPrepare'];
  private readonly onLocalPlay?: FxSyncCoordinatorOptions['onLocalPlay'];
  private readonly onLocalCancel?: FxSyncCoordinatorOptions['onLocalCancel'];

  private readonly readyBarriers = new Map<string, PendingReadyBarrier>();
  private unsubSignal: (() => void) | null = null;

  constructor(opts: FxSyncCoordinatorOptions = {}) {
    this.localDeviceId = opts.deviceId ?? '';
    this.peerChannel = opts.peerChannel;
    this.onLog = opts.onLog;
    this.onLocalPrepare = opts.onLocalPrepare;
    this.onLocalPlay = opts.onLocalPlay;
    this.onLocalCancel = opts.onLocalCancel;

    if (opts.peerChannel) {
      this.channel = opts.peerChannel.scope(FX_SYNC_PLAY_SERVICE);
      this.unsubSignal = this.channel.onSignal((ev) => {
        this.handleIncomingSignal(ev.fromDeviceId, ev.signalType, ev.payload, ev.via === 'lan');
      });
    }
  }

  /**
   * 通用多端演出编排（支持任意 N 台设备齐播 `offsetMs=0` 或无缝接力 `offsetMs=0/800/1400`）：
   * 1. 全员并发 `fx.prepare` → 等待全员 `fx.ready` 屏障（带超时兜底）；
   * 2. 测算各远端设备 `halfRttMs`，计算统一公共起跑线 `leadMs = maxHalfRtt + guardMs`；
   * 3. 按 `(leadMs - halfRttMs) + step.offsetMs` 并发发射 `fx.go`（LAN P0 优先，自动降级云端）并调度本机起播。
   */
  async playChoreography(spec: FxChoreographySpec): Promise<FxChoreographyResult> {
    const runId = spec.runId?.trim() || `fxrun_${randomUUID().slice(0, 10)}`;
    const steps = Array.isArray(spec.steps) ? spec.steps.filter((s) => s && typeof s.deviceId === 'string' && s.deviceId) : [];
    const guardMs = Math.max(0, Math.min(500, Number(spec.guardMs ?? 20) || 20));
    const prepareTimeoutMs = Math.max(0, Math.min(15_000, Number(spec.prepareTimeoutMs ?? 800)));

    if (steps.length === 0) {
      return {
        ok: false,
        runId,
        leadMs: guardMs,
        readyDeviceIds: [],
        lanSyncedDeviceIds: [],
        cloudFallbackDeviceIds: [],
        measuredHalfRttMs: {},
        error: 'No choreography steps provided',
      };
    }

    const remoteSteps = steps.filter((s) => s.deviceId !== this.localDeviceId);
    const localSteps = steps.filter((s) => s.deviceId === this.localDeviceId);
    const remoteDeviceIds = [...new Set(remoteSteps.map((s) => s.deviceId))];
    const readyDeviceIds = new Set<string>();
    const failedDeviceIds = new Set<string>();

    // 阶段 1：并发全员 fx.prepare + 等待全员 fx.ready 屏障
    if (prepareTimeoutMs > 0) {
      let barrierPromise: Promise<void> | null = null;
      if (remoteDeviceIds.length > 0 && this.channel) {
        barrierPromise = new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            this.readyBarriers.delete(runId);
            resolve();
          }, prepareTimeoutMs);
          timer.unref?.();
          this.readyBarriers.set(runId, {
            expected: new Set(remoteDeviceIds),
            responded: new Set<string>(),
            ready: readyDeviceIds,
            failed: failedDeviceIds,
            resolve,
            timer,
          });
        });
        await Promise.all(
          remoteSteps.map(async (step) => {
            const effectId = step.effectId || spec.effectId || '';
            const params = sanitizeFxParams({ ...(spec.params ?? {}), ...(step.params ?? {}) });
            await this.channel!.sendSignal(step.deviceId, SIGNAL_PREPARE, {
              runId,
              effectId,
              durationMs: step.durationMs ?? spec.durationMs,
              ...(step.phase ? { phase: step.phase } : {}),
              ...(step.ensureWindow ? { ensureWindow: true } : {}),
              ...(step.presenceAfter ? { presenceAfter: step.presenceAfter } : {}),
              ...(params ? { params } : {}),
              timeoutMs: prepareTimeoutMs,
            }, { priority: 0 }).catch(() => {});
          }),
        );
      }

      if (localSteps.length > 0) {
        let localOk = true;
        for (const step of localSteps) {
          const effectId = step.effectId || spec.effectId || '';
          const params = sanitizeFxParams({ ...(spec.params ?? {}), ...(step.params ?? {}) });
          if (this.onLocalPrepare) {
            try {
              const ok = await this.onLocalPrepare({
                runId,
                effectId,
                durationMs: step.durationMs ?? spec.durationMs,
                ...(step.phase ? { phase: step.phase } : {}),
                ...(step.ensureWindow ? { ensureWindow: true } : {}),
                ...(step.presenceAfter ? { presenceAfter: step.presenceAfter } : {}),
                ...(params ? { params } : {}),
                timeoutMs: prepareTimeoutMs,
              });
              if (ok === false) localOk = false;
            } catch {
              localOk = false;
            }
          }
        }
        if (this.localDeviceId) {
          if (localOk) readyDeviceIds.add(this.localDeviceId);
          else failedDeviceIds.add(this.localDeviceId);
        }
      }

      if (barrierPromise) await barrierPromise;

      if (spec.requireAllReady) {
        const missingRemote = remoteDeviceIds.filter((id) => !readyDeviceIds.has(id));
        const localFailed = localSteps.length > 0 && this.localDeviceId ? failedDeviceIds.has(this.localDeviceId) : false;
        if (missingRemote.length > 0 || localFailed) {
          this.cancelRun(runId, remoteDeviceIds);
          const error =
            missingRemote.length > 0
              ? `Choreography prepare failed or timed out on peer(s): ${missingRemote.join(', ')}`
              : 'Local choreography prepare failed';
          this.onLog?.(`[fx-sync] choreography aborted run=${runId}: ${error}`);
          return {
            ok: false,
            runId,
            leadMs: guardMs,
            readyDeviceIds: [...readyDeviceIds],
            failedDeviceIds: [...new Set([...failedDeviceIds, ...missingRemote])],
            lanSyncedDeviceIds: [],
            cloudFallbackDeviceIds: [],
            measuredHalfRttMs: {},
            error,
          };
        }
      }
    }

    // 阶段 2：并行测量各远端参与设备的 LAN halfRttMs
    const measuredHalfRttMs: Record<string, number> = {};
    const lanAvailable = new Set<string>();
    if (this.peerChannel && remoteDeviceIds.length > 0) {
      await Promise.all(
        remoteDeviceIds.map(async (devId) => {
          const lanReady = await this.peerChannel!.tryEnsureLan(devId).catch(() => false);
          if (!lanReady) return;
          const halfRtt = await this.peerChannel!.measurePeerHalfRttMs(devId, 200).catch(() => 0);
          measuredHalfRttMs[devId] = halfRtt;
          lanAvailable.add(devId);
        }),
      );
    }

    let maxHalfRtt = 0;
    for (const rtt of Object.values(measuredHalfRttMs)) {
      if (rtt > maxHalfRtt) maxHalfRtt = rtt;
    }
    const leadMs = Math.round(maxHalfRtt + guardMs);

    // 阶段 3：统一发枪（每个设备精确获得 (leadMs - halfRtt) + offsetMs）
    const lanSyncedDeviceIds: string[] = [];
    const cloudFallbackDeviceIds: string[] = [];

    for (const step of remoteSteps) {
      const effectId = step.effectId || spec.effectId || '';
      const durationMs = step.durationMs ?? spec.durationMs;
      const params = sanitizeFxParams({ ...(spec.params ?? {}), ...(step.params ?? {}) });
      const halfRtt = measuredHalfRttMs[step.deviceId] ?? 0;
      const delayMs = Math.max(0, Math.round((leadMs - halfRtt) + Math.max(0, Number(step.offsetMs) || 0)));
      const payload = {
        runId,
        delayMs,
        effectId,
        durationMs,
        ...(step.phase ? { phase: step.phase } : {}),
        ...(step.ensureWindow ? { ensureWindow: true } : {}),
        ...(step.presenceAfter ? { presenceAfter: step.presenceAfter } : {}),
        ...(params ? { params } : {}),
      };

      let sentViaLan = false;
      if (lanAvailable.has(step.deviceId) && this.peerChannel) {
        sentViaLan = this.peerChannel.sendLanSignalImmediate(
          step.deviceId,
          FX_SYNC_PLAY_SERVICE,
          SIGNAL_GO,
          payload,
          0,
        );
      }
      if (sentViaLan) {
        lanSyncedDeviceIds.push(step.deviceId);
      } else if (this.channel) {
        cloudFallbackDeviceIds.push(step.deviceId);
        void this.channel.sendSignal(step.deviceId, SIGNAL_GO, payload, { priority: 0 }).catch(() => {});
      }
    }

    const localPromises: Array<Promise<void>> = [];
    // 同设备包含 out + in 多阶段自传时按顺序串行执行，避免同一 tick 并发下发 teleport-out 与 teleport-in 互相覆盖 startDelayTimer
    const isSerialLocalPhasePair =
      localSteps.length > 1 &&
      localSteps.some((s) => s.phase === 'out') &&
      localSteps.some((s) => s.phase === 'in');

    if (isSerialLocalPhasePair && this.onLocalPlay) {
      const serialTask = (async () => {
        const sorted = [...localSteps].sort((a, b) => (Number(a.offsetMs) || 0) - (Number(b.offsetMs) || 0));
        const t0 = Date.now();
        for (let i = 0; i < sorted.length; i++) {
          const step = sorted[i]!;
          const effectId = step.effectId || spec.effectId || '';
          const durationMs = step.durationMs ?? spec.durationMs;
          const params = sanitizeFxParams({ ...(spec.params ?? {}), ...(step.params ?? {}) });
          const targetStartMs = Math.max(0, Math.round(leadMs + Math.max(0, Number(step.offsetMs) || 0)));
          const startAfterMs = i === 0 ? targetStartMs : Math.max(0, targetStartMs - (Date.now() - t0));
          await Promise.resolve(
            this.onLocalPlay!({
              runId,
              effectId,
              durationMs,
              ...(step.phase ? { phase: step.phase } : {}),
              ...(step.ensureWindow ? { ensureWindow: true } : {}),
              ...(step.presenceAfter ? { presenceAfter: step.presenceAfter } : {}),
              params,
              startAfterMs,
            }),
          ).catch(() => {});
        }
      })();
      localPromises.push(serialTask);
    } else {
      for (const step of localSteps) {
        const effectId = step.effectId || spec.effectId || '';
        const durationMs = step.durationMs ?? spec.durationMs;
        const params = sanitizeFxParams({ ...(spec.params ?? {}), ...(step.params ?? {}) });
        const startAfterMs = Math.max(0, Math.round(leadMs + Math.max(0, Number(step.offsetMs) || 0)));
        if (this.onLocalPlay) {
          const p = Promise.resolve(
            this.onLocalPlay({
              runId,
              effectId,
              durationMs,
              ...(step.phase ? { phase: step.phase } : {}),
              ...(step.ensureWindow ? { ensureWindow: true } : {}),
              ...(step.presenceAfter ? { presenceAfter: step.presenceAfter } : {}),
              params,
              startAfterMs,
            }),
          ).catch(() => {});
          localPromises.push(p);
        }
      }
    }

    if (spec.waitForLocalCompletion && localPromises.length > 0) {
      await Promise.all(localPromises);
    }

    this.onLog?.(
      `[fx-sync] choreography run=${runId} steps=${steps.length} lead=${leadMs}ms lan=[${lanSyncedDeviceIds.join(',')}] cloud=[${cloudFallbackDeviceIds.join(',')}]`,
    );

    return {
      ok: true,
      runId,
      leadMs,
      readyDeviceIds: [...readyDeviceIds],
      ...(failedDeviceIds.size > 0 ? { failedDeviceIds: [...failedDeviceIds] } : {}),
      lanSyncedDeviceIds,
      cloudFallbackDeviceIds,
      measuredHalfRttMs,
    };
  }

  /** 取消一次多端同步演出并广播 `fx.cancel`。 */
  cancelRun(runId: string, peerDeviceIds?: string[]): void {
    if (!runId) return;
    const barrier = this.readyBarriers.get(runId);
    if (barrier) {
      clearTimeout(barrier.timer);
      this.readyBarriers.delete(runId);
      barrier.resolve();
    }
    this.onLocalCancel?.(runId);
    if (this.channel && Array.isArray(peerDeviceIds)) {
      for (const devId of peerDeviceIds) {
        if (!devId || devId === this.localDeviceId) continue;
        void this.channel.sendSignal(devId, SIGNAL_CANCEL, { runId }, { priority: 0 }).catch(() => {});
      }
    }
  }

  dispose(): void {
    this.unsubSignal?.();
    this.unsubSignal = null;
    for (const [id, b] of this.readyBarriers.entries()) {
      clearTimeout(b.timer);
      b.resolve();
      this.readyBarriers.delete(id);
    }
  }

  private handleIncomingSignal(fromDeviceId: string, signalType: string, payload: unknown, viaLan: boolean): void {
    if (!payload || typeof payload !== 'object') return;
    const rec = payload as Record<string, unknown>;
    const runId = typeof rec.runId === 'string' && rec.runId ? rec.runId : '';
    if (!runId) return;

    const parsePhase = (v: unknown): 'in' | 'out' | 'perch' | undefined =>
      v === 'in' || v === 'out' || v === 'perch' ? v : undefined;
    const parsePresenceAfter = (v: unknown): 'present' | 'absent' | undefined =>
      v === 'present' || v === 'absent' ? v : undefined;

    if (signalType === SIGNAL_PREPARE) {
      const effectId = typeof rec.effectId === 'string' ? rec.effectId : '';
      const durationMs = typeof rec.durationMs === 'number' && Number.isFinite(rec.durationMs) ? rec.durationMs : undefined;
      const phase = parsePhase(rec.phase);
      const ensureWindow = rec.ensureWindow === true;
      const presenceAfter = parsePresenceAfter(rec.presenceAfter);
      const timeoutMs = typeof rec.timeoutMs === 'number' && Number.isFinite(rec.timeoutMs) ? rec.timeoutMs : undefined;
      const params = sanitizeFxParams(rec.params);
      void (async () => {
        let ok = true;
        if (this.onLocalPrepare) {
          try {
            ok = (await this.onLocalPrepare({
              runId,
              effectId,
              durationMs,
              ...(phase ? { phase } : {}),
              ...(ensureWindow ? { ensureWindow: true } : {}),
              ...(presenceAfter ? { presenceAfter } : {}),
              ...(timeoutMs !== undefined ? { timeoutMs } : {}),
              params,
            })) !== false;
          } catch {
            ok = false;
          }
        }
        if (this.channel && fromDeviceId) {
          await this.channel.sendSignal(fromDeviceId, SIGNAL_READY, {
            runId,
            deviceId: this.localDeviceId,
            ok,
          }, { priority: 0 }).catch(() => {});
        }
      })();
      return;
    }

    if (signalType === SIGNAL_READY) {
      const barrier = this.readyBarriers.get(runId);
      if (!barrier) return;
      const devId = typeof rec.deviceId === 'string' && rec.deviceId ? rec.deviceId : fromDeviceId;
      barrier.responded.add(devId);
      if (rec.ok !== false) {
        barrier.ready.add(devId);
      } else {
        barrier.failed.add(devId);
      }
      let allResponded = true;
      for (const exp of barrier.expected) {
        if (!barrier.responded.has(exp)) {
          allResponded = false;
          break;
        }
      }
      if (allResponded) {
        clearTimeout(barrier.timer);
        this.readyBarriers.delete(runId);
        barrier.resolve();
      }
      return;
    }

    if (signalType === SIGNAL_GO) {
      const delayMs = typeof rec.delayMs === 'number' && Number.isFinite(rec.delayMs) ? Math.max(0, rec.delayMs) : 0;
      const effectId = typeof rec.effectId === 'string' && rec.effectId ? rec.effectId : '';
      const phase = parsePhase(rec.phase);
      const ensureWindow = rec.ensureWindow === true;
      const presenceAfter = parsePresenceAfter(rec.presenceAfter);
      if ((effectId || phase) && this.onLocalPlay) {
        const durationMs = typeof rec.durationMs === 'number' && Number.isFinite(rec.durationMs) ? rec.durationMs : undefined;
        const params = sanitizeFxParams(rec.params);
        this.onLog?.(`[fx-sync] <- fx.go choreography run=${runId} effect=${effectId || '(default)'} phase=${phase ?? 'fx'} viaLan=${viaLan} delay=${delayMs}ms`);
        void Promise.resolve(
          this.onLocalPlay({
            runId,
            effectId,
            durationMs,
            ...(phase ? { phase } : {}),
            ...(ensureWindow ? { ensureWindow: true } : {}),
            ...(presenceAfter ? { presenceAfter } : {}),
            params,
            startAfterMs: delayMs,
          }),
        ).catch(() => {});
      }
      return;
    }

    if (signalType === SIGNAL_CANCEL) {
      this.onLocalCancel?.(runId);
    }
  }
}
