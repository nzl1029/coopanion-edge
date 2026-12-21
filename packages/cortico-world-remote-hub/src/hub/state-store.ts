import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { WireWorldDescriptor } from '../../../coopanion-edge/src/core/protocol.ts';
import type { PairingRecord } from '../edge-gateway.ts';
import type { RemoteDeviceState } from '../world.ts';

export const REMOTE_HUB_CACHE_SCHEMA_VERSION = 1;

interface ColdStartCache {
  schemaVersion?: number;
  savedAt: string;
  /** 跟随远端数据目录迁移的不可变桌宠实体 UID（与服务器地址/展示名解耦）。 */
  petUid?: string;
  devices: Array<{
    deviceId: string;
    assignedAlias: string;
    platform: string;
    worlds: WireWorldDescriptor[];
    packIds: string[];
  }>;
  pairingTokens?: PairingRecord[];
  sharedConfigs?: Record<string, { config: Record<string, unknown>; revision: number }>;
}

/** 清洗客户端上报的 deviceAlias，防止提示词注入与控制字符污染。 */
export function sanitizeDeviceAlias(raw: string): string {
  const cleaned = raw
    .replace(/[\r\n\t\x00-\x1f\x7f[\]<>`]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 32);
  return cleaned || 'EdgeDevice';
}

export interface HubStateStoreOptions {
  dataDir?: string;
  getDevices: () => Map<string, RemoteDeviceState>;
}

/**
 * 远端枢纽持久化与令牌状态存储：
 * - 统一管理配对令牌、管理员白名单（Fail-Closed）、共享配置与 `remote-hub-cache.json` 冷启动缓存。
 */
export class HubStateStore {
  private readonly dataDir?: string;
  private readonly cachePath?: string;
  private readonly getDevices: () => Map<string, RemoteDeviceState>;

  private readonly pairingTokens = new Map<string, PairingRecord>();
  private readonly sharedConfigs = new Map<string, { config: Record<string, unknown>; revision: number }>();
  private petUid = '';

  constructor(opts: HubStateStoreOptions) {
    this.dataDir = opts.dataDir;
    this.getDevices = opts.getDevices;
    let loadedPetUid = '';
    if (opts.dataDir) {
      this.cachePath = join(opts.dataDir, 'remote-hub-cache.json');
      this.loadColdStartCache();
      loadedPetUid = this.petUid;
    }
    const envUid = (process.env.COOPANION_PET_UID ?? '').trim();
    if (envUid) {
      this.petUid = envUid;
    } else if (!this.petUid) {
      this.petUid = `pet_${randomBytes(6).toString('hex')}`;
    }
    if (this.cachePath && this.petUid !== loadedPetUid) {
      this.saveColdStartCache();
    }
  }

  getPetUid(): string {
    return this.petUid;
  }

  getPairingToken(token: string): PairingRecord | null {
    return this.pairingTokens.get(token) ?? null;
  }

  hasOtherActiveBinding(excludeToken: string, deviceId: string): boolean {
    for (const other of this.pairingTokens.values()) {
      if (!other.revoked && other.token !== excludeToken && other.deviceId === deviceId) {
        return true;
      }
    }
    return false;
  }

  issuePairingToken(label: string, deviceId?: string): PairingRecord {
    const id = `tok_${randomBytes(6).toString('hex')}`;
    const token = `cpk_${randomBytes(24).toString('hex')}`;
    const record: PairingRecord = {
      id,
      token,
      ...(deviceId ? { deviceId } : {}),
      label: sanitizeDeviceAlias(label),
      createdAt: new Date().toISOString(),
      revoked: false,
    };
    this.pairingTokens.set(token, record);
    this.saveColdStartCache();
    return record;
  }

  /**
   * 固定管理员令牌配置文件路径（仅允许运维人员手动编辑，Hub 绝不提供写入接口）。
   * 支持 `{ "adminTokens": ["cpk_..."] }` 或顶层 JSON 字符串数组 `["cpk_..."]`。
   */
  getAdminTokensPath(): string {
    return this.dataDir ? join(this.dataDir, 'remote-hub-admin-tokens.json') : '';
  }

  /** 只读加载手动配置的固定管理员令牌白名单；文件不存在或解析失败时返回空集合（Fail-Closed）。 */
  loadAdminTokens(): Set<string> {
    const out = new Set<string>();
    const filePath = this.getAdminTokensPath();
    if (!filePath || !existsSync(filePath)) return out;
    try {
      const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as unknown;
      const list = Array.isArray(parsed)
        ? parsed
        : parsed && typeof parsed === 'object' && Array.isArray((parsed as { adminTokens?: unknown }).adminTokens)
          ? (parsed as { adminTokens: unknown[] }).adminTokens
          : [];
      for (const item of list) {
        if (typeof item === 'string' && item.trim()) {
          out.add(item.trim());
        }
      }
    } catch {
      // 配置文件损坏时默认拒绝一切吊销操作
    }
    return out;
  }

  hasRevokePermission(callerToken: string | undefined): boolean {
    if (!callerToken || !callerToken.trim()) return false;
    return this.loadAdminTokens().has(callerToken.trim());
  }

  revokePairingToken(tokenOrId: string, onRevokedDevice?: (deviceId: string) => void): boolean {
    let rec = this.pairingTokens.get(tokenOrId);
    if (!rec) {
      for (const candidate of this.pairingTokens.values()) {
        if (candidate.id === tokenOrId) {
          rec = candidate;
          break;
        }
      }
    }
    if (!rec) return false;
    rec.revoked = true;
    this.saveColdStartCache();
    if (rec.deviceId) {
      onRevokedDevice?.(rec.deviceId);
    }
    return true;
  }

  /** 永久删除一条已吊销的配对令牌记录（未吊销的必须先吊销）。 */
  deleteRevokedPairingToken(tokenOrId: string): boolean {
    let targetKey: string | null = null;
    const direct = this.pairingTokens.get(tokenOrId);
    if (direct) {
      if (!direct.revoked) return false;
      targetKey = tokenOrId;
    } else {
      for (const [key, candidate] of this.pairingTokens.entries()) {
        if (candidate.id === tokenOrId) {
          if (!candidate.revoked) return false;
          targetKey = key;
          break;
        }
      }
    }
    if (!targetKey) return false;
    this.pairingTokens.delete(targetKey);
    this.saveColdStartCache();
    return true;
  }

  listPairingTokens(): Array<Omit<PairingRecord, 'token'> & { id: string; tokenPreview: string }> {
    return [...this.pairingTokens.values()].map((r) => ({
      id: r.id ?? (r.id = `tok_${randomBytes(6).toString('hex')}`),
      deviceId: r.deviceId,
      label: r.label,
      createdAt: r.createdAt,
      revoked: r.revoked,
      tokenPreview: `${r.token.slice(0, 8)}...${r.token.slice(-4)}`,
    }));
  }

  /** 更新某个 World 的云端 `shared` 配置，并向所有在线设备广播 `config.sync`。 */
  setSharedWorldConfig(
    worldId: string,
    sharedConfig: Record<string, unknown>,
    expectedRevision?: number,
    sourceDeviceId?: string,
  ): { ok: boolean; revision: number; conflict?: boolean } {
    const current = this.sharedConfigs.get(worldId);
    const curRev = current?.revision ?? 0;
    if (expectedRevision !== undefined && expectedRevision !== curRev) {
      return { ok: false, revision: curRev, conflict: true };
    }
    const nextRev = curRev + 1;
    const merged = { ...(current?.config ?? {}), ...sharedConfig };
    this.sharedConfigs.set(worldId, { config: merged, revision: nextRev });
    this.saveColdStartCache();

    for (const dev of this.getDevices().values()) {
      if (dev.status === 'online' && dev.socket) {
        if (sourceDeviceId && dev.deviceId === sourceDeviceId) continue;
        dev.socket.send({
          type: 'config.sync',
          worldId,
          sharedConfig: merged,
          revision: nextRev,
          ...(sourceDeviceId ? { sourceDeviceId } : {}),
        });
      }
    }
    return { ok: true, revision: nextRev };
  }

  getSharedWorldConfigs(): Record<string, Record<string, unknown>> {
    const out: Record<string, Record<string, unknown>> = {};
    for (const [id, entry] of this.sharedConfigs.entries()) {
      out[id] = { ...entry.config };
    }
    return out;
  }

  getSharedWorldConfigRevisions(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const [id, entry] of this.sharedConfigs.entries()) {
      out[id] = entry.revision;
    }
    return out;
  }

  getSharedWorldConfigEntry(worldId: string): { config: Record<string, unknown>; revision: number } | undefined {
    const entry = this.sharedConfigs.get(worldId);
    return entry ? { config: { ...entry.config }, revision: entry.revision } : undefined;
  }

  private archiveIncompatibleCache(reason: string, oldVersion?: unknown): void {
    if (!this.cachePath || !existsSync(this.cachePath)) return;
    const tag = typeof oldVersion === 'number' && Number.isFinite(oldVersion) ? `v${oldVersion}` : 'legacy';
    const backupPath = `${this.cachePath}.${tag}.bak`;
    try {
      renameSync(this.cachePath, backupPath);
      console.warn(`[remote-hub:warn] archived incompatible remote-hub-cache.json (${reason}) -> ${backupPath}`);
    } catch (err) {
      console.warn(
        `[remote-hub:warn] failed to archive incompatible remote-hub-cache.json (${reason}): ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  loadColdStartCache(): void {
    if (!this.cachePath || !existsSync(this.cachePath)) return;
    const devices = this.getDevices();
    try {
      const parsed = JSON.parse(readFileSync(this.cachePath, 'utf8')) as ColdStartCache;
      if (parsed.schemaVersion !== REMOTE_HUB_CACHE_SCHEMA_VERSION) {
        this.archiveIncompatibleCache(
          `schemaVersion=${String(parsed.schemaVersion)}, expected=${REMOTE_HUB_CACHE_SCHEMA_VERSION}`,
          parsed.schemaVersion,
        );
        return;
      }
      if (typeof parsed.petUid === 'string' && parsed.petUid.trim()) {
        this.petUid = parsed.petUid.trim();
      }
      // P1-2：恢复已落盘的配对令牌，使 Core 重启后边缘设备能干净地重连
      for (const tok of parsed.pairingTokens ?? []) {
        if (tok && typeof tok.token === 'string') {
          if (!tok.id) tok.id = `tok_${randomBytes(6).toString('hex')}`;
          this.pairingTokens.set(tok.token, tok);
        }
      }
      // P0-4：跨远端 Core 重启恢复已落盘的共享 World 配置
      if (parsed.sharedConfigs && typeof parsed.sharedConfigs === 'object') {
        for (const [worldId, entry] of Object.entries(parsed.sharedConfigs)) {
          if (
            entry &&
            typeof entry === 'object' &&
            entry.config &&
            typeof entry.config === 'object' &&
            typeof entry.revision === 'number'
          ) {
            this.sharedConfigs.set(worldId, {
              config: { ...entry.config },
              revision: entry.revision,
            });
          }
        }
      }
      for (const d of parsed.devices ?? []) {
        devices.set(d.deviceId, {
          deviceId: d.deviceId,
          requestedAlias: d.assignedAlias,
          assignedAlias: d.assignedAlias,
          platform: d.platform,
          status: 'grace-offline',
          sessionEpoch: 0,
          connectedAt: parsed.savedAt,
          disconnectedAt: parsed.savedAt,
          socket: null,
          worlds: d.worlds,
          packIds: d.packIds,
        });
      }
    } catch (err) {
      this.archiveIncompatibleCache(`invalid JSON: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  saveColdStartCache(): void {
    if (!this.cachePath) return;
    mkdirSync(dirname(this.cachePath), { recursive: true });
    const sharedConfigs: Record<string, { config: Record<string, unknown>; revision: number }> = {};
    for (const [worldId, entry] of this.sharedConfigs.entries()) {
      sharedConfigs[worldId] = { config: { ...entry.config }, revision: entry.revision };
    }
    const cache: ColdStartCache = {
      schemaVersion: REMOTE_HUB_CACHE_SCHEMA_VERSION,
      savedAt: new Date().toISOString(),
      ...(this.petUid ? { petUid: this.petUid } : {}),
      devices: [...this.getDevices().values()].map((d) => ({
        deviceId: d.deviceId,
        assignedAlias: d.assignedAlias,
        platform: d.platform,
        worlds: d.worlds,
        packIds: d.packIds,
      })),
      pairingTokens: [...this.pairingTokens.values()],
      sharedConfigs,
    };
    const tmp = `${this.cachePath}.tmp`;
    writeFileSync(tmp, JSON.stringify(cache, null, 2), { encoding: 'utf8', mode: 0o600 });
    renameSync(tmp, this.cachePath);
  }
}
