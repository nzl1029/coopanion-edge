import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { FxSyncService } from './fx-sync.ts';
import type { PeerChannel, PeerSignalEvent, ScopedPeerChannel } from '../transport/peer-channel.ts';
import type { PetFxHost, SceneEventEnvelope, SceneRecord } from './pet-fx-host.ts';

export interface SceneSyncServiceOptions {
  deviceId: string;
  dataDir: string;
  peerChannel: PeerChannel;
  petFxHost: PetFxHost;
  fxSync?: FxSyncService;
  /** 查询当前活跃桌宠所在设备 ID（用于解析 `placement: 'follow-pet' | 'pin-active-pet'`）。 */
  getActivePetDeviceId?: () => string | null;
  onLog?: (line: string) => void;
}

interface PersistedSceneCache {
  version: 1;
  scenes: SceneRecord[];
}

/**
 * 跨端常驻场景同步服务（`scene_sync`，运行在 `PeerChannel.scope('scene_sync')` P1 通道）：
 * - 统一驱动三正交配置中的 `placement` / `anchor` / `keepWindowAlive` 与跨端 `emitSceneEvent` 路由；
 * - 仅由 `ownerDeviceId` 单调递增 `rev` 并下发，接收端丢弃过期 `rev` 防倒灌；
 * - 即使目标设备无桌宠、未开透明窗口，仍在后台接收状态并落盘 `scenes-cache.json` 只读缓存，支持离线展示与重连对齐；
 * - 收到引用 `_ephemeral/<sha256>` 的远端场景时自动按需补拉缺失动态图。
 */
export class SceneSyncService {
  private readonly opts: SceneSyncServiceOptions;
  private readonly channel: ScopedPeerChannel;
  private readonly cachePath: string;
  private readonly unsubs: Array<() => void> = [];
  private readonly pinnedPlacementDevice = new Map<string, string>();
  private started = false;

  constructor(opts: SceneSyncServiceOptions) {
    this.opts = opts;
    this.channel = opts.peerChannel.scope('scene_sync');
    this.cachePath = join(opts.dataDir, 'scenes-cache.json');
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.loadCacheIntoHost();
    this.unsubs.push(
      this.channel.onSignal((ev) => {
        void this.handleSignal(ev);
      }),
      this.channel.onPeerPresence((ev) => {
        if (ev.event === 'online') {
          void this.syncOwnedScenesToPeer(ev.peer.deviceId);
        }
      }),
    );
  }

  stop(): void {
    this.started = false;
    for (const u of this.unsubs) {
      try { u(); } catch { /* ignore */ }
    }
    this.unsubs.length = 0;
  }

  /** 由 `PetFxHost.onSceneMutated` 调用：根据 `placement` 将本机变更同步至目标对端（P1）。 */
  async handleLocalMutation(
    op: 'upsert' | 'patch' | 'remove' | 'clear',
    payload: { ownerId: string; scene?: SceneRecord; sceneId?: string },
  ): Promise<void> {
    this.saveCacheFromHost();
    if (op === 'clear') {
      await this.channel.broadcastSignal('scene_clear', { ownerId: payload.ownerId, ownerDeviceId: this.opts.deviceId }, { priority: 1 });
      return;
    }
    if (op === 'remove' && payload.sceneId) {
      this.pinnedPlacementDevice.delete(payload.sceneId);
      await this.channel.broadcastSignal(
        'scene_remove',
        { sceneId: payload.sceneId, ownerId: payload.ownerId, ownerDeviceId: this.opts.deviceId },
        { priority: 1 },
      );
      return;
    }
    const scene = payload.scene;
    if (!scene) return;
    const targets = await this.resolveTargetDevices(scene);
    if (targets.length === 0) return;
    await this.channel.broadcastSignal(
      'scene_upsert',
      { scene },
      { targetDeviceIds: targets, priority: 1 },
    );
  }

  /** 将发往远端归属场景的 `SceneEventEnvelope` 经 P1 通道路由至 `targetDeviceId`。 */
  async forwardSceneEvent(env: SceneEventEnvelope, targetDeviceId: string): Promise<boolean> {
    const res = await this.channel.sendSignal(targetDeviceId, 'scene_event', { env }, { priority: 1 });
    return res.ok;
  }

  /** 将本机归属且命中该对端 `placement` 的常驻场景全量对齐给刚上线的对端。 */
  async syncOwnedScenesToPeer(peerDeviceId: string): Promise<void> {
    for (const scene of this.opts.petFxHost.getAllScenes()) {
      if (scene.ownerDeviceId !== this.opts.deviceId) continue;
      if (!this.shouldDeliverToDevice(scene, peerDeviceId)) continue;
      await this.channel.sendSignal(peerDeviceId, 'scene_upsert', { scene }, { priority: 1 });
    }
  }

  private async resolveTargetDevices(scene: SceneRecord): Promise<string[]> {
    const p = scene.placement;
    if (p === 'self') return [];
    if (typeof p === 'object' && p.deviceId) {
      return p.deviceId === this.opts.deviceId ? [] : [p.deviceId];
    }
    if (p === 'pin-active-pet') {
      let pinned = this.pinnedPlacementDevice.get(scene.sceneId);
      if (!pinned) {
        pinned = this.opts.getActivePetDeviceId?.() ?? this.opts.deviceId;
        this.pinnedPlacementDevice.set(scene.sceneId, pinned);
      }
      return pinned === this.opts.deviceId ? [] : [pinned];
    }
    if (p === 'follow-pet') {
      const active = this.opts.getActivePetDeviceId?.();
      return active && active !== this.opts.deviceId ? [active] : [];
    }
    // 'all': 广播给全部在线对端
    const peers = await this.channel.listPeers();
    return peers.map((peer) => peer.deviceId).filter((id) => id !== this.opts.deviceId);
  }

  private shouldDeliverToDevice(scene: SceneRecord, peerDeviceId: string): boolean {
    const p = scene.placement;
    if (p === 'self') return false;
    if (p === 'all') return true;
    if (typeof p === 'object') return p.deviceId === peerDeviceId;
    if (p === 'pin-active-pet') {
      const pinned = this.pinnedPlacementDevice.get(scene.sceneId) ?? this.opts.getActivePetDeviceId?.();
      return pinned === peerDeviceId;
    }
    if (p === 'follow-pet') {
      return this.opts.getActivePetDeviceId?.() === peerDeviceId;
    }
    return false;
  }

  private async handleSignal(ev: PeerSignalEvent): Promise<void> {
    if (!ev.payload || typeof ev.payload !== 'object') return;
    if (ev.signalType === 'scene_upsert') {
      const scene = (ev.payload as { scene?: SceneRecord }).scene;
      if (!scene || typeof scene.sceneId !== 'string' || !scene.sceneId) return;
      // 仅接受来自场景归属设备的更高单调 rev，防止旧包倒灌
      if (scene.ownerDeviceId !== ev.fromDeviceId) return;
      const existing = this.opts.petFxHost.getScene(scene.sceneId);
      if (existing && existing.ownerDeviceId === scene.ownerDeviceId && scene.rev <= existing.rev) {
        return;
      }
      await this.pullMissingEphemeralAssets(ev.fromDeviceId, scene);
      this.opts.petFxHost.upsertSceneForOwner(scene.ownerId, scene, {
        fromRemote: true,
        ownerDeviceId: scene.ownerDeviceId,
        rev: scene.rev,
      });
      this.saveCacheFromHost();
      return;
    }

    if (ev.signalType === 'scene_remove') {
      const rec = ev.payload as { sceneId?: string; ownerId?: string; ownerDeviceId?: string };
      if (!rec.sceneId || rec.ownerDeviceId !== ev.fromDeviceId) return;
      const existing = this.opts.petFxHost.getScene(rec.sceneId);
      if (!existing || existing.ownerDeviceId !== ev.fromDeviceId) return;
      this.opts.petFxHost.removeSceneForOwner(existing.ownerId, rec.sceneId, { fromRemote: true });
      this.saveCacheFromHost();
      return;
    }

    if (ev.signalType === 'scene_clear') {
      const rec = ev.payload as { ownerId?: string; ownerDeviceId?: string };
      if (!rec.ownerId || rec.ownerDeviceId !== ev.fromDeviceId) return;
      for (const s of this.opts.petFxHost.getAllScenes()) {
        if (s.ownerId === rec.ownerId && s.ownerDeviceId === ev.fromDeviceId) {
          this.opts.petFxHost.removeSceneForOwner(s.ownerId, s.sceneId, { fromRemote: true });
        }
      }
      this.saveCacheFromHost();
      return;
    }

    if (ev.signalType === 'scene_event') {
      const env = (ev.payload as { env?: SceneEventEnvelope }).env;
      if (!env || typeof env.sceneId !== 'string' || typeof env.type !== 'string') return;
      this.opts.petFxHost.deliverRemoteSceneEvent(env);
    }
  }

  private async pullMissingEphemeralAssets(fromDeviceId: string, scene: SceneRecord): Promise<void> {
    if (!this.opts.fxSync || !scene.assets) return;
    for (const val of Object.values(scene.assets)) {
      if (typeof val !== 'string') continue;
      const m = val.match(/_ephemeral\/([a-f0-9]{64})/i);
      if (m && m[1]) {
        try {
          await this.opts.fxSync.pullEphemeralAsset(fromDeviceId, m[1]);
        } catch { /* ignore */ }
      }
    }
  }

  private loadCacheIntoHost(): void {
    if (!existsSync(this.cachePath)) return;
    try {
      const raw = JSON.parse(readFileSync(this.cachePath, 'utf8')) as PersistedSceneCache;
      if (!raw || raw.version !== 1 || !Array.isArray(raw.scenes)) return;
      for (const s of raw.scenes) {
        if (!s || typeof s.sceneId !== 'string' || !s.sceneId) continue;
        this.opts.petFxHost.upsertSceneForOwner(s.ownerId, s, {
          fromRemote: true,
          ownerDeviceId: s.ownerDeviceId,
          rev: s.rev,
        });
      }
    } catch { /* ignore corrupted cache */ }
  }

  private saveCacheFromHost(): void {
    try {
      mkdirSync(dirname(this.cachePath), { recursive: true });
      const data: PersistedSceneCache = { version: 1, scenes: this.opts.petFxHost.getAllScenes() };
      const tmp = `${this.cachePath}.tmp`;
      writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
      renameSync(tmp, this.cachePath);
    } catch { /* ignore */ }
  }
}
