import { sanitizeFxParams, type FxParams, type WireFxChoreographyStep } from '../core/protocol.ts';
import type { PeerChannel } from '../transport/peer-channel.ts';
import type { PetFxPlayOptions, PetTransitionController } from './pet-transition.ts';
import {
  FxSyncCoordinator,
  type FxChoreographyResult,
  type FxChoreographySpec,
  type LocalFxSyncPlayRequest,
  type LocalFxSyncPrepareRequest,
} from './fx-sync-coordinator.ts';

export interface FxChoreographyCommand {
  mode?: 'run' | 'select' | 'cancel';
  runId?: string;
  effectId?: string;
  peerEffectIds?: string[];
  durationMs?: number;
  params?: FxParams;
  guardMs?: number;
  prepareTimeoutMs?: number;
  requireAllReady?: boolean;
  steps?: WireFxChoreographyStep[];
}

export interface FxChoreographyOutcome {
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

/** `PetFxHost` 与桌宠窗口宿主之间的最小解耦适配器（避免 `fx/` 反向依赖 `DesktopPetHost`）。 */
export interface PetWindowAdapter {
  isWindowOpen: () => boolean;
  getStandX: () => number | null;
  preparePetEntryWindow: (opts: {
    runId: string;
    effectId?: string;
    durationMs?: number;
    params?: FxParams;
    timeoutMs?: number;
  }) => Promise<boolean>;
  cancelPreparedEntryWindow: (runId?: string) => void;
  acquireTemporaryOverlay: (runId: string, durationMs?: number) => Promise<boolean>;
  releaseTemporaryOverlay: (runId: string) => Promise<void>;
  beginPetExit: (leaveAfter: boolean) => number;
  completePetExit: (seq: number) => Promise<void>;
  summonPetForChoreography: (opts: {
    runId: string;
    effectId?: string;
    durationMs?: number;
    startDelayMs?: number;
    params?: FxParams;
  }) => Promise<void>;
}

export interface SceneRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export type ScenePlacement =
  | 'self'
  | 'follow-pet'
  | 'pin-active-pet'
  | 'all'
  | { deviceId: string };

export type SceneAnchor = 'viewport' | 'pet-follow' | 'pet-pin';

export type SceneVisibility = 'ghost' | 'solid' | 'semantic';

export interface SceneCadence {
  mode: '0hz' | 'interval' | 'fps';
  intervalMs?: number;
  fps?: number;
}

export interface SceneLayout {
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  offsetX?: number;
  offsetY?: number;
}

export interface SceneSpec {
  sceneId: string;
  effectId: string;
  renderer?: '2d' | 'webgl2';
  layer?: 'front' | 'behind' | 'dual';
  zIndex?: number;
  placement?: ScenePlacement;
  anchor?: SceneAnchor;
  pinnedPos?: { x: number; y: number };
  keepWindowAlive?: boolean;
  layout?: SceneLayout;
  cadence?: SceneCadence;
  bleed?: number;
  asWindow?: boolean;
  visibility?: SceneVisibility;
  collider?: SceneRect | SceneRect[];
  kind?: string;
  label?: string;
  tags?: string[];
  state?: Record<string, unknown>;
  assets?: Record<string, string>;
}

export interface SceneRecord extends SceneSpec {
  ownerId: string;
  ownerDeviceId: string;
  rev: number;
  updatedAt: number;
  placement: ScenePlacement;
  anchor: SceneAnchor;
  keepWindowAlive: boolean;
  visibility: SceneVisibility;
}

export interface PublicSceneSolid {
  sceneId: string;
  collider: SceneRect | SceneRect[];
  visibility: 'solid';
}

export interface PublicSceneSemantic {
  sceneId: string;
  collider: SceneRect | SceneRect[];
  visibility: 'semantic';
  ownerId: string;
  ownerDeviceId: string;
  kind?: string;
  label?: string;
  tags?: string[];
}

export type PublicSceneSummary = PublicSceneSolid | PublicSceneSemantic;

export interface PetStateSnapshot {
  deviceId: string;
  present: boolean;
  x: number;
  y: number;
  offsetX: number;
  offsetY: number;
  controllerOwnerId: string | null;
}

export type PetLifecycleEventType = 'stopped' | 'moved' | 'interrupted';

export interface PetLifecycleEvent {
  type: PetLifecycleEventType;
  x: number;
  y: number;
  ts: number;
  reason?: string;
}

export interface SceneEventEnvelope {
  sceneId: string;
  type: string;
  payload: unknown;
  fromOwnerId: string;
  fromDeviceId: string;
  ts: number;
}

export interface EmitSceneEventResult {
  ok: boolean;
  code?: 'NOT_FOUND' | 'GHOST_SCENE' | 'PAYLOAD_TOO_LARGE' | 'INVALID_PAYLOAD';
  error?: string;
}

export interface ScopedPetFxApi {
  readonly ownerId: string;
  play: (opts: PetFxPlayOptions) => Promise<{ ok: boolean; id: string }>;
  playChoreography: (spec: FxChoreographySpec) => Promise<FxChoreographyResult>;
  stop: (runId: string) => boolean;
  listEffects: () => string[];
  upsertScene: (spec: SceneSpec) => SceneRecord;
  patchScene: (sceneId: string, patch: Partial<Omit<SceneSpec, 'sceneId'>>) => SceneRecord | null;
  removeScene: (sceneId: string) => boolean;
  clear: () => number;
  listScenes: () => PublicSceneSummary[];
  getPetState: () => PetStateSnapshot;
  setPetOffset: (dx: number, dy: number) => boolean;
  tryAcquirePetControl: (ttlMs?: number) => boolean;
  releasePetControl: () => boolean;
  onPetEvent: (type: PetLifecycleEventType, handler: (ev: PetLifecycleEvent) => void) => () => void;
  emitSceneEvent: (sceneId: string, type: string, payload?: unknown) => EmitSceneEventResult;
  onSceneEvent: (handler: (ev: SceneEventEnvelope) => void) => () => void;
}

export interface PetFxHostOptions {
  deviceId: string;
  transition?: PetTransitionController;
  peerChannel?: PeerChannel;
  windowAdapter?: PetWindowAdapter;
  onLog?: (line: string) => void;
  dispatchToRenderer?: (cmd: Record<string, unknown>) => void;
  playEffect?: (opts: PetFxPlayOptions) => Promise<{ ok: boolean; id: string }>;
  playChoreography?: (spec: FxChoreographySpec) => Promise<FxChoreographyResult>;
  stopEffect?: (runId: string) => boolean;
  listEffects?: () => string[];
  onSceneMutated?: (op: 'upsert' | 'patch' | 'remove' | 'clear', payload: { ownerId: string; scene?: SceneRecord; sceneId?: string }) => void;
  onRemoteSceneEvent?: (ev: SceneEventEnvelope, targetDeviceId: string) => void;
  onKeepWindowAliveChanged?: (keepAlive: boolean) => void;
  onPetOffsetChanged?: (dx: number, dy: number) => void;
}

const MAX_SCENE_EVENT_BYTES = 16 * 1024;

function defaultColliderFor(spec: SceneSpec): SceneRect {
  const layout = spec.layout ?? {};
  return {
    x: Number(layout.x ?? 0),
    y: Number(layout.y ?? 0),
    w: Math.max(1, Number(layout.width ?? 120)),
    h: Math.max(1, Number(layout.height ?? 120)),
  };
}

/**
 * 边缘端常驻场景表与插件隔离宿主（`PetFxHost`）：
 * - 为每个本地 World 插件提供强制隔离的 `petFx.scope('world:' + def.id)`；
 * - 统一维护三档可见性（`ghost` / `solid` / `semantic`）与空间碰撞体 `collider`；
 * - 提供克制的桌宠交互原语（`getPetState` / `setPetOffset` / `tryAcquirePetControl` / 非连续 `onPetEvent`）；
 * - 提供无 Schema 透明场景事件总线（`emitSceneEvent` / `onSceneEvent`，单包 `<= 16KB`，拒绝 `ghost`）。
 */
export class PetFxHost {
  private readonly opts: PetFxHostOptions;
  private readonly transition?: PetTransitionController;
  private readonly fxSyncCoordinator: FxSyncCoordinator | null;
  private windowAdapter: PetWindowAdapter | null;
  private readonly activeTempOverlayRuns = new Set<string>();
  private readonly scenes = new Map<string, SceneRecord>();
  private readonly activeEffectsByOwner = new Map<string, Set<string>>();
  private readonly effectOwners = new Map<string, string>();
  private readonly petEventListeners = new Map<PetLifecycleEventType, Set<(ev: PetLifecycleEvent) => void>>();
  private readonly sceneEventListeners = new Map<string, Set<(ev: SceneEventEnvelope) => void>>();
  private petPresent = true;
  private petX = 0.5;
  private petY = 0.5;
  private petOffsetX = 0;
  private petOffsetY = 0;
  private controlOwnerId: string | null = null;
  private controlExpiresAt = 0;
  private lastKeepWindowAlive = false;

  constructor(opts: PetFxHostOptions) {
    this.opts = opts;
    this.transition = opts.transition;
    this.windowAdapter = opts.windowAdapter ?? null;
    this.fxSyncCoordinator = opts.peerChannel
      ? new FxSyncCoordinator({
          deviceId: opts.deviceId,
          peerChannel: opts.peerChannel,
          onLog: opts.onLog,
          onLocalPrepare: (req) => this.handleLocalChoreographyPrepare(req),
          onLocalPlay: (req) => this.handleLocalChoreographyPlay(req),
          onLocalCancel: (runId) => this.handleLocalChoreographyCancel(runId),
        })
      : null;
  }

  setWindowAdapter(adapter: PetWindowAdapter | null): void {
    this.windowAdapter = adapter;
  }

  dispose(): void {
    this.fxSyncCoordinator?.dispose();
    this.activeTempOverlayRuns.clear();
  }

  private dispatchRenderer(cmd: Record<string, unknown>): void {
    if (this.opts.dispatchToRenderer) {
      this.opts.dispatchToRenderer(cmd);
    } else {
      this.transition?.dispatchFx(cmd);
    }
  }

  scope(ownerId: string): ScopedPetFxApi {
    const cleanOwner = ownerId.trim() || 'local';
    return {
      ownerId: cleanOwner,
      play: (opts) => this.playEffectForOwner(cleanOwner, opts),
      playChoreography: (spec) => this.playChoreographyForOwner(cleanOwner, spec),
      stop: (runId) => this.stopEffectForOwner(cleanOwner, runId),
      listEffects: () => this.opts.listEffects?.() ?? this.transition?.listEffectIds() ?? [],
      upsertScene: (spec) => this.upsertSceneForOwner(cleanOwner, spec),
      patchScene: (sceneId, patch) => this.patchSceneForOwner(cleanOwner, sceneId, patch),
      removeScene: (sceneId) => this.removeSceneForOwner(cleanOwner, sceneId),
      clear: () => this.cleanupOwner(cleanOwner),
      listScenes: () => this.listScenes(),
      getPetState: () => this.getPetState(),
      setPetOffset: (dx, dy) => this.setPetOffset(cleanOwner, dx, dy),
      tryAcquirePetControl: (ttlMs) => this.tryAcquirePetControl(cleanOwner, ttlMs),
      releasePetControl: () => this.releasePetControl(cleanOwner),
      onPetEvent: (type, handler) => this.onPetEvent(type, handler),
      emitSceneEvent: (sceneId, type, payload) => this.emitSceneEvent(cleanOwner, sceneId, type, payload),
      onSceneEvent: (handler) => this.onSceneEvent(cleanOwner, handler),
    };
  }

  async playChoreographyForOwner(_ownerId: string, spec: FxChoreographySpec): Promise<FxChoreographyResult> {
    if (this.opts.playChoreography) {
      return this.opts.playChoreography(spec);
    }
    if (this.fxSyncCoordinator) {
      return this.fxSyncCoordinator.playChoreography(spec);
    }
    return {
      ok: false,
      runId: spec.runId ?? '',
      leadMs: 0,
      readyDeviceIds: [],
      lanSyncedDeviceIds: [],
      cloudFallbackDeviceIds: [],
      measuredHalfRttMs: {},
    };
  }

  async playEffectForOwner(ownerId: string, opts: PetFxPlayOptions): Promise<{ ok: boolean; id: string }> {
    const runId = typeof opts.id === 'string' && opts.id.trim() ? opts.id.trim() : `fx_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    let acquiredTempOverlay = false;
    if (
      opts.ensureWindow === true &&
      this.windowAdapter &&
      !this.windowAdapter.isWindowOpen() &&
      this.transition?.getFxMode() !== 'off'
    ) {
      acquiredTempOverlay = await this.windowAdapter.acquireTemporaryOverlay(runId, opts.durationMs);
    }
    try {
      const playOpts: PetFxPlayOptions = acquiredTempOverlay ? { ...opts, id: runId, wait: true } : { ...opts, id: runId };
      const res = this.opts.playEffect
        ? await this.opts.playEffect(playOpts)
        : this.transition
          ? await this.transition.playFx(playOpts)
          : { ok: false, id: '' };
      if (res.ok && res.id) {
        let set = this.activeEffectsByOwner.get(ownerId);
        if (!set) {
          set = new Set();
          this.activeEffectsByOwner.set(ownerId, set);
        }
        set.add(res.id);
        this.effectOwners.set(res.id, ownerId);
      }
      return res;
    } finally {
      if (acquiredTempOverlay && this.windowAdapter) {
        await this.windowAdapter.releaseTemporaryOverlay(runId);
      }
    }
  }

  stopEffectForOwner(ownerId: string, runId: string): boolean {
    const recordedOwner = this.effectOwners.get(runId);
    if (recordedOwner && recordedOwner !== ownerId) return false;
    this.effectOwners.delete(runId);
    this.activeEffectsByOwner.get(ownerId)?.delete(runId);
    if (this.opts.stopEffect) return this.opts.stopEffect(runId);
    this.dispatchRenderer({ op: 'stop', id: runId });
    return true;
  }

  /** 执行来自远端 Hub 的多端同步特效编排指令（`fx.choreography`）。 */
  async handleHubChoreography(cmd: FxChoreographyCommand): Promise<FxChoreographyOutcome> {
    try {
      const mode = cmd.mode ?? 'run';
      if (mode === 'select') {
        if (!this.transition) return { ok: false, error: 'fx transition controller unavailable' };
        const picked = await this.transition.selectEffect({
          peerEffectIds: cmd.peerEffectIds,
          effectId: cmd.effectId,
          runId: cmd.runId,
        });
        return {
          ok: true,
          ...(cmd.runId ? { runId: cmd.runId } : {}),
          ...(picked.effectId ? { effectId: picked.effectId } : {}),
          ...(picked.syncMode ? { syncMode: picked.syncMode } : {}),
          ...(typeof picked.durationMs === 'number' ? { durationMs: picked.durationMs } : {}),
          ...(typeof picked.prepareTimeoutMs === 'number' ? { prepareTimeoutMs: picked.prepareTimeoutMs } : {}),
        };
      }

      if (mode === 'cancel') {
        const peerIds = (cmd.steps ?? []).map((s) => s.deviceId).filter((id) => id && id !== this.opts.deviceId);
        if (cmd.runId) {
          this.fxSyncCoordinator?.cancelRun(cmd.runId, peerIds);
        }
        return { ok: true, ...(cmd.runId ? { runId: cmd.runId } : {}) };
      }

      if (!this.fxSyncCoordinator) {
        return { ok: false, error: 'fx sync coordinator unavailable' };
      }

      const rawStandX = this.windowAdapter?.getStandX();
      const localX =
        typeof rawStandX === 'number' && Number.isFinite(rawStandX)
          ? Math.max(0.08, Math.min(0.92, rawStandX))
          : undefined;
      const steps: WireFxChoreographyStep[] = (cmd.steps ?? []).map((step) => {
        if (step.phase === 'in' && typeof step.params?.x !== 'number' && localX !== undefined) {
          return { ...step, params: { ...(step.params ?? {}), x: localX } };
        }
        return step;
      });

      const res = await this.fxSyncCoordinator.playChoreography({
        runId: cmd.runId,
        effectId: cmd.effectId,
        durationMs: cmd.durationMs,
        params: cmd.params,
        guardMs: cmd.guardMs,
        prepareTimeoutMs: cmd.prepareTimeoutMs,
        requireAllReady: cmd.requireAllReady,
        waitForLocalCompletion: true,
        steps,
      });

      return {
        ok: res.ok,
        runId: res.runId,
        ...(cmd.effectId ? { effectId: cmd.effectId } : {}),
        ...(localX !== undefined ? { x: localX } : {}),
        readyDeviceIds: res.readyDeviceIds,
        lanSyncedDeviceIds: res.lanSyncedDeviceIds,
        cloudFallbackDeviceIds: res.cloudFallbackDeviceIds,
        ...(res.error ? { error: res.error } : {}),
      };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  private async handleLocalChoreographyPrepare(req: LocalFxSyncPrepareRequest): Promise<boolean> {
    if (this.transition?.getFxMode() === 'off') {
      return true;
    }
    if (req.ensureWindow) {
      if (!this.windowAdapter) return false;
      if (req.phase === 'in') {
        const safeParams = sanitizeFxParams(req.params);
        return await this.windowAdapter.preparePetEntryWindow({
          runId: req.runId,
          effectId: req.effectId || undefined,
          durationMs: req.durationMs,
          ...(safeParams ? { params: safeParams } : {}),
          timeoutMs: req.timeoutMs,
        });
      }
      if (!this.windowAdapter.isWindowOpen()) {
        const ok = await this.windowAdapter.acquireTemporaryOverlay(req.runId, req.durationMs);
        if (!ok) return false;
        this.activeTempOverlayRuns.add(req.runId);
      }
    }

    if (this.transition && this.transition.hasConnectedClient() && (req.phase || req.effectId)) {
      await this.transition.prepare({
        ...(req.phase ? { phase: req.phase } : {}),
        ...(req.effectId ? { effectId: req.effectId } : {}),
        ...(req.params ? { params: req.params } : {}),
        transferId: req.runId,
        timeoutMs: Math.min(2_000, Math.max(500, req.timeoutMs ?? 2_000)),
      });
    }
    return true;
  }

  private async handleLocalChoreographyPlay(req: LocalFxSyncPlayRequest): Promise<void> {
    if (req.phase === 'out') {
      const leaveAfter = req.presenceAfter === 'absent';
      const seq = this.windowAdapter?.beginPetExit(leaveAfter) ?? 0;
      if (this.transition?.hasConnectedClient()) {
        await this.transition.playTeleportOut({
          ...(req.effectId ? { effectId: req.effectId } : {}),
          ...(typeof req.durationMs === 'number' && req.durationMs > 0 ? { durationMs: req.durationMs } : {}),
          ...(req.startAfterMs > 0 ? { startDelayMs: req.startAfterMs } : {}),
          ...(req.params ? { params: req.params } : {}),
          transferId: req.runId,
        });
      }
      if (leaveAfter && this.windowAdapter) {
        await this.windowAdapter.completePetExit(seq);
      }
      return;
    }

    if (req.phase === 'in') {
      if (!this.windowAdapter) return;
      const safeParams = sanitizeFxParams(req.params);
      await this.windowAdapter.summonPetForChoreography({
        runId: req.runId,
        effectId: req.effectId || undefined,
        durationMs: req.durationMs,
        startDelayMs: req.startAfterMs,
        ...(safeParams ? { params: safeParams } : {}),
      });
      return;
    }

    let acquiredHere = false;
    const hadTemp = this.activeTempOverlayRuns.has(req.runId);
    if (
      req.ensureWindow &&
      !hadTemp &&
      this.windowAdapter &&
      !this.windowAdapter.isWindowOpen() &&
      this.transition?.getFxMode() !== 'off'
    ) {
      acquiredHere = await this.windowAdapter.acquireTemporaryOverlay(req.runId, req.durationMs);
      if (acquiredHere) this.activeTempOverlayRuns.add(req.runId);
    }
    try {
      if (!this.transition) return;
      if (!this.transition.hasConnectedClient()) return;
      await this.transition.playFx({
        id: req.runId,
        effectId: req.effectId,
        durationMs: req.durationMs,
        params: req.params,
        startAfterMs: req.startAfterMs,
        wait: hadTemp || acquiredHere,
      });
    } finally {
      if (this.activeTempOverlayRuns.delete(req.runId) && this.windowAdapter) {
        await this.windowAdapter.releaseTemporaryOverlay(req.runId);
      }
    }
  }

  private handleLocalChoreographyCancel(runId: string): void {
    this.windowAdapter?.cancelPreparedEntryWindow(runId);
    if (this.activeTempOverlayRuns.delete(runId) && this.windowAdapter) {
      void this.windowAdapter.releaseTemporaryOverlay(runId);
    }
    this.dispatchRenderer({ op: 'stop', id: runId });
  }

  upsertSceneForOwner(ownerId: string, spec: SceneSpec, opts?: { fromRemote?: boolean; ownerDeviceId?: string; rev?: number }): SceneRecord {
    const existing = this.scenes.get(spec.sceneId);
    if (existing && existing.ownerId !== ownerId && !opts?.fromRemote) {
      throw new Error(`Scene ${spec.sceneId} is owned by ${existing.ownerId}`);
    }
    const anchor: SceneAnchor = spec.anchor ?? existing?.anchor ?? 'viewport';
    const pinnedPos = anchor === 'pet-pin'
      ? (spec.pinnedPos ?? existing?.pinnedPos ?? { x: this.petX, y: this.petY })
      : spec.pinnedPos;
    const rec: SceneRecord = {
      ...spec,
      ownerId,
      ownerDeviceId: opts?.ownerDeviceId ?? existing?.ownerDeviceId ?? this.opts.deviceId,
      rev: typeof opts?.rev === 'number' ? opts.rev : ((existing?.rev ?? 0) + 1),
      updatedAt: Date.now(),
      placement: spec.placement ?? existing?.placement ?? 'self',
      anchor,
      ...(pinnedPos ? { pinnedPos } : {}),
      keepWindowAlive: Boolean(spec.keepWindowAlive ?? existing?.keepWindowAlive ?? false),
      visibility: spec.visibility ?? existing?.visibility ?? 'ghost',
    };
    this.scenes.set(rec.sceneId, rec);
    this.dispatchRenderer({ op: 'scene-upsert', scene: rec });
    if (!opts?.fromRemote) {
      this.opts.onSceneMutated?.('upsert', { ownerId, scene: rec });
    }
    this.checkKeepWindowAliveChange();
    return rec;
  }

  patchSceneForOwner(
    ownerId: string,
    sceneId: string,
    patch: Partial<Omit<SceneSpec, 'sceneId'>>,
    opts?: { fromRemote?: boolean; rev?: number },
  ): SceneRecord | null {
    const existing = this.scenes.get(sceneId);
    if (!existing) return null;
    if (existing.ownerId !== ownerId && !opts?.fromRemote) return null;
    const nextState = patch.state && existing.state
      ? { ...existing.state, ...patch.state }
      : (patch.state ?? existing.state);
    const nextLayout = patch.layout && existing.layout
      ? { ...existing.layout, ...patch.layout }
      : (patch.layout ?? existing.layout);
    const updated: SceneRecord = {
      ...existing,
      ...patch,
      sceneId: existing.sceneId,
      ownerId: existing.ownerId,
      ownerDeviceId: existing.ownerDeviceId,
      rev: typeof opts?.rev === 'number' ? opts.rev : (existing.rev + 1),
      updatedAt: Date.now(),
      ...(nextState ? { state: nextState } : {}),
      ...(nextLayout ? { layout: nextLayout } : {}),
    };
    this.scenes.set(sceneId, updated);
    this.dispatchRenderer({ op: 'scene-patch', sceneId, patch });
    if (!opts?.fromRemote) {
      this.opts.onSceneMutated?.('patch', { ownerId, scene: updated, sceneId });
    }
    this.checkKeepWindowAliveChange();
    return updated;
  }

  removeSceneForOwner(ownerId: string, sceneId: string, opts?: { fromRemote?: boolean }): boolean {
    const existing = this.scenes.get(sceneId);
    if (!existing) return false;
    if (existing.ownerId !== ownerId && !opts?.fromRemote) return false;
    this.scenes.delete(sceneId);
    this.dispatchRenderer({ op: 'scene-remove', sceneId });
    if (!opts?.fromRemote) {
      this.opts.onSceneMutated?.('remove', { ownerId, sceneId });
    }
    this.checkKeepWindowAliveChange();
    return true;
  }

  cleanupOwner(ownerId: string, opts?: { fromRemote?: boolean }): number {
    let count = 0;
    const fxSet = this.activeEffectsByOwner.get(ownerId);
    if (fxSet) {
      for (const runId of [...fxSet]) {
        this.effectOwners.delete(runId);
        if (this.opts.stopEffect) this.opts.stopEffect(runId);
        else this.dispatchRenderer({ op: 'stop', id: runId });
      }
      this.activeEffectsByOwner.delete(ownerId);
    }
    for (const [id, rec] of [...this.scenes.entries()]) {
      if (rec.ownerId === ownerId) {
        this.scenes.delete(id);
        count += 1;
      }
    }
    if (this.controlOwnerId === ownerId) {
      this.controlOwnerId = null;
      this.controlExpiresAt = 0;
    }
    this.sceneEventListeners.delete(ownerId);
    if (count > 0) {
      this.dispatchRenderer({ op: 'scene-clear', ownerId });
      if (!opts?.fromRemote) {
        this.opts.onSceneMutated?.('clear', { ownerId });
      }
      this.checkKeepWindowAliveChange();
    }
    return count;
  }

  getScene(sceneId: string): SceneRecord | undefined {
    return this.scenes.get(sceneId);
  }

  getAllScenes(): SceneRecord[] {
    return [...this.scenes.values()];
  }

  hasKeepWindowAliveScenes(): boolean {
    for (const s of this.scenes.values()) {
      if (s.keepWindowAlive) return true;
    }
    return false;
  }

  /** 三档可见性过滤：`ghost` 隐身，`solid` 仅暴露匿名占位，`semantic` 暴露完整语义元数据。 */
  listScenes(): PublicSceneSummary[] {
    const out: PublicSceneSummary[] = [];
    for (const s of this.scenes.values()) {
      if (s.visibility === 'ghost') continue;
      const collider = s.collider ?? defaultColliderFor(s);
      if (s.visibility === 'solid') {
        out.push({ sceneId: s.sceneId, collider, visibility: 'solid' });
      } else {
        out.push({
          sceneId: s.sceneId,
          collider,
          visibility: 'semantic',
          ownerId: s.ownerId,
          ownerDeviceId: s.ownerDeviceId,
          ...(s.kind ? { kind: s.kind } : {}),
          ...(s.label ? { label: s.label } : {}),
          ...(s.tags ? { tags: [...s.tags] } : {}),
        });
      }
    }
    return out;
  }

  updatePetPresence(present: boolean, pos?: { x?: number; y?: number }): void {
    this.petPresent = present;
    if (pos) {
      if (typeof pos.x === 'number' && Number.isFinite(pos.x)) this.petX = pos.x;
      if (typeof pos.y === 'number' && Number.isFinite(pos.y)) this.petY = pos.y;
    }
  }

  notifyPetLifecycleEvent(type: PetLifecycleEventType, info?: { x?: number; y?: number; reason?: string }): void {
    if (typeof info?.x === 'number' && Number.isFinite(info.x)) this.petX = info.x;
    if (typeof info?.y === 'number' && Number.isFinite(info.y)) this.petY = info.y;
    if (type === 'interrupted' && this.controlOwnerId) {
      this.controlOwnerId = null;
      this.controlExpiresAt = 0;
    }
    const ev: PetLifecycleEvent = {
      type,
      x: this.petX,
      y: this.petY,
      ts: Date.now(),
      ...(info?.reason ? { reason: info.reason } : {}),
    };
    const set = this.petEventListeners.get(type);
    if (!set) return;
    for (const fn of set) {
      try { fn(ev); } catch { /* ignore */ }
    }
  }

  getPetState(): PetStateSnapshot {
    this.expireControlLock();
    return {
      deviceId: this.opts.deviceId,
      present: this.petPresent,
      x: this.petX,
      y: this.petY,
      offsetX: this.petOffsetX,
      offsetY: this.petOffsetY,
      controllerOwnerId: this.controlOwnerId,
    };
  }

  setPetOffset(ownerId: string, dx: number, dy: number): boolean {
    this.expireControlLock();
    if (this.controlOwnerId && this.controlOwnerId !== ownerId) return false;
    this.petOffsetX = Number.isFinite(dx) ? dx : 0;
    this.petOffsetY = Number.isFinite(dy) ? dy : 0;
    this.dispatchRenderer({ op: 'pet-offset', dx: this.petOffsetX, dy: this.petOffsetY });
    this.opts.onPetOffsetChanged?.(this.petOffsetX, this.petOffsetY);
    return true;
  }

  tryAcquirePetControl(ownerId: string, ttlMs = 10_000): boolean {
    this.expireControlLock();
    if (this.controlOwnerId && this.controlOwnerId !== ownerId) return false;
    this.controlOwnerId = ownerId;
    this.controlExpiresAt = Date.now() + Math.max(500, Math.min(60_000, ttlMs));
    return true;
  }

  releasePetControl(ownerId: string): boolean {
    if (this.controlOwnerId !== ownerId) return false;
    this.controlOwnerId = null;
    this.controlExpiresAt = 0;
    return true;
  }

  onPetEvent(type: PetLifecycleEventType, handler: (ev: PetLifecycleEvent) => void): () => void {
    let set = this.petEventListeners.get(type);
    if (!set) {
      set = new Set();
      this.petEventListeners.set(type, set);
    }
    set.add(handler);
    return () => {
      set?.delete(handler);
    };
  }

  onSceneEvent(ownerId: string, handler: (ev: SceneEventEnvelope) => void): () => void {
    let set = this.sceneEventListeners.get(ownerId);
    if (!set) {
      set = new Set();
      this.sceneEventListeners.set(ownerId, set);
    }
    set.add(handler);
    return () => {
      set?.delete(handler);
    };
  }

  /** 无 Schema 透明事件路由：单包 `<= 16KB`，拒绝 `ghost` 场景，跨端自动转交给 `SceneSyncService`。 */
  emitSceneEvent(fromOwnerId: string, sceneId: string, type: string, payload?: unknown): EmitSceneEventResult {
    const target = this.scenes.get(sceneId);
    if (!target) {
      return { ok: false, code: 'NOT_FOUND', error: `Scene ${sceneId} not found` };
    }
    if (target.visibility === 'ghost') {
      return { ok: false, code: 'GHOST_SCENE', error: `Scene ${sceneId} has visibility=ghost` };
    }
    let serialized = '';
    try {
      serialized = JSON.stringify(payload ?? null);
    } catch {
      return { ok: false, code: 'INVALID_PAYLOAD', error: 'Scene event payload must be JSON-serializable' };
    }
    if (Buffer.byteLength(serialized, 'utf8') > MAX_SCENE_EVENT_BYTES) {
      return { ok: false, code: 'PAYLOAD_TOO_LARGE', error: `Scene event payload exceeds ${MAX_SCENE_EVENT_BYTES} bytes` };
    }
    const env: SceneEventEnvelope = {
      sceneId,
      type,
      payload: JSON.parse(serialized),
      fromOwnerId,
      fromDeviceId: this.opts.deviceId,
      ts: Date.now(),
    };
    if (target.ownerDeviceId !== this.opts.deviceId && this.opts.onRemoteSceneEvent) {
      this.opts.onRemoteSceneEvent(env, target.ownerDeviceId);
      return { ok: true };
    }
    this.deliverSceneEventLocally(target.ownerId, env);
    return { ok: true };
  }

  /** 接收来自远端设备转发的场景事件并投递给本机场景归属插件。 */
  deliverRemoteSceneEvent(env: SceneEventEnvelope): boolean {
    const target = this.scenes.get(env.sceneId);
    if (!target || target.visibility === 'ghost') return false;
    this.deliverSceneEventLocally(target.ownerId, env);
    return true;
  }

  private deliverSceneEventLocally(targetOwnerId: string, env: SceneEventEnvelope): void {
    const set = this.sceneEventListeners.get(targetOwnerId);
    if (!set) return;
    for (const fn of set) {
      try { fn(env); } catch { /* ignore */ }
    }
  }

  private expireControlLock(): void {
    if (this.controlOwnerId && Date.now() >= this.controlExpiresAt) {
      this.controlOwnerId = null;
      this.controlExpiresAt = 0;
    }
  }

  private checkKeepWindowAliveChange(): void {
    const next = this.hasKeepWindowAliveScenes();
    if (next !== this.lastKeepWindowAlive) {
      this.lastKeepWindowAlive = next;
      this.opts.onKeepWindowAliveChanged?.(next);
    }
  }
}
