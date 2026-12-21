import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  utimesSync,
  watch,
  writeFileSync,
  type FSWatcher,
} from 'node:fs';
import { dirname, join } from 'node:path';
import type { PeerBlobEvent, PeerChannel, PeerSignalEvent, ScopedPeerChannel } from '../transport/peer-channel.ts';

export type FxSyncKind = 'transitions' | 'effects' | 'assets';

export interface FxSyncManifestItem {
  kind: FxSyncKind;
  name: string;
  sha256: string;
  size: number;
  mtimeMs: number;
}

export interface FxSyncTombstone {
  kind: FxSyncKind;
  name: string;
  deletedAtMs: number;
}

interface FxSyncPersistedState {
  known: Record<string, { sha256: string; mtimeMs: number }>;
  tombstones: Record<string, number>;
  /** 本地已拒绝的 TOFU 可执行 `.js` 版本（key -> sha256），仅本机生效、不传播墓碑。 */
  rejectedJs?: Record<string, string>;
}

export interface PendingJsReview {
  reviewId: string;
  fromDeviceId: string;
  fromDeviceName?: string;
  kind: 'transitions' | 'effects';
  name: string;
  sha256: string;
  size: number;
  mtimeMs: number;
  via: 'lan' | 'cloud';
  receivedAt: number;
}

interface PendingJsReviewInternal extends PendingJsReview {
  bytes: Uint8Array;
}

export interface FxSyncServiceOptions {
  dataDir: string;
  peerChannel: PeerChannel;
  /** 可选接收上限覆写（默认使用 `PeerChannel` 安全兜底：LAN 10MB / 云端 2MB）。 */
  maxLanBytes?: number;
  maxCloudBytes?: number;
  /** 删除墓碑保留时长（毫秒），默认 30 天。 */
  tombstoneTtlMs?: number;
  /** 是否对新收到或 SHA-256 变更的可执行 `.js` 启用 TOFU 接收端确认（默认 true）。 */
  requireJsTofu?: boolean;
  /** 待确认 `.js` 入暂存区时回调（供 UI 弹窗展示 SHA-256 及「30 分钟内信任该设备」勾选框）。 */
  onPendingJsReview?: (review: PendingJsReview) => void;
  /** `_ephemeral/` 动态图缓存文件数上限（默认 64）。 */
  ephemeralMaxFiles?: number;
  /** `_ephemeral/` 动态图缓存总字节上限（默认 50MB）。 */
  ephemeralMaxBytes?: number;
  /** 同步落盘或删除特效文件后的回调（用于刷新清单并上报 Hub）。 */
  onFilesUpdated?: (files: Array<{ kind: FxSyncKind; name: string; via: 'lan' | 'cloud'; deleted?: boolean }>) => void;
  onLog?: (line: string) => void;
}

const VALID_KINDS: readonly FxSyncKind[] = ['transitions', 'effects', 'assets'];
const SAFE_JS_FILE_RE = /^[A-Za-z0-9._-]+\.js$/;
const SAFE_ASSET_SEG_RE = /^(?:_ephemeral|[A-Za-z0-9][A-Za-z0-9._-]*)$/;
const SAFE_PLUGIN_NS_RE = /^p_[A-Za-z0-9._-]+$/;
const SAFE_ASSET_EXT_RE = /\.(png|webp|jpg|jpeg|gif|svg|mp3|wav|ogg|m4a|webm|json|bin|glb|woff2)$/i;
const MAX_ASSET_DEPTH = 4;
const DEFAULT_TOMBSTONE_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export function isValidFxSyncFilename(kind: FxSyncKind, name: string): boolean {
  if (!name || name.includes('\\') || name.includes('..') || name.startsWith('/') || name.endsWith('/')) return false;
  if (kind === 'assets') {
    const parts = name.split('/');
    if (parts.length < 1 || parts.length > MAX_ASSET_DEPTH) return false;
    for (const seg of parts) {
      if (!SAFE_ASSET_SEG_RE.test(seg)) return false;
    }
    return SAFE_ASSET_EXT_RE.test(parts[parts.length - 1]);
  }
  if (name.includes('/')) {
    if (kind !== 'effects') return false;
    const parts = name.split('/');
    return parts.length === 2 && SAFE_PLUGIN_NS_RE.test(parts[0]) && SAFE_JS_FILE_RE.test(parts[1]);
  }
  return SAFE_JS_FILE_RE.test(name);
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/**
 * 特效文件多端自动同步服务（`fx_sync`，运行在 `PeerChannel` 双通道底座之上）：
 * - 监听 `${dataDir}/fx/{transitions,effects,sounds}` 自定义目录；
 * - 设备上线或本地新增/修改文件时，与在线对端交换轻量 SHA-256 清单并增量同步；
 * - 传输完全交由 `PeerChannel`：同局域网自动走 LAN 直连，跨网自动降级走服务器中转；
 * - 接收端校验文件名白名单 + SHA-256 一致性 + 原子落盘，避免半截文件与路径穿越。
 */
export class FxSyncService {
  private readonly opts: FxSyncServiceOptions;
  private readonly fxRootDir: string;
  private readonly statePath: string;
  private readonly tombstoneTtlMs: number;
  private readonly channel: ScopedPeerChannel;
  private readonly unsubs: Array<() => void> = [];
  private readonly watchers: FSWatcher[] = [];
  private readonly recentRemoteWrites = new Map<string, number>();
  private state: FxSyncPersistedState = { known: {}, tombstones: {}, rejectedJs: {} };
  private readonly pendingWatchAssets = new Set<string>();
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private started = false;
  private readonly pluginFxDirs = new Map<string, string>();
  private readonly pendingJsReviews = new Map<string, PendingJsReviewInternal>();
  /** 按来源设备绑定的内存态临时信任截止时间（绝不落盘，重启或到期自动失效）。 */
  private readonly deviceJsTrustUntil = new Map<string, number>();
  private readonly ephemeralDir: string;
  private readonly ephemeralMaxFiles: number;
  private readonly ephemeralMaxBytes: number;

  constructor(opts: FxSyncServiceOptions) {
    this.opts = opts;
    this.fxRootDir = join(opts.dataDir, 'fx');
    this.statePath = join(this.fxRootDir, '.fx-sync-state.json');
    this.tombstoneTtlMs = Math.max(60_000, opts.tombstoneTtlMs ?? DEFAULT_TOMBSTONE_TTL_MS);
    this.channel = opts.peerChannel.scope('fx_sync');
    this.ephemeralDir = join(this.fxRootDir, 'assets', '_ephemeral');
    this.ephemeralMaxFiles = Math.max(4, opts.ephemeralMaxFiles ?? 64);
    this.ephemeralMaxBytes = Math.max(1024 * 1024, opts.ephemeralMaxBytes ?? 50 * 1024 * 1024);
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    for (const kind of VALID_KINDS) {
      mkdirSync(join(this.fxRootDir, kind), { recursive: true });
    }
    this.loadState();
    // 启动时做一次初始快照，建立已知文件基线并检测离线期间的手动删除
    this.collectManifestAndTombstones();

    this.unsubs.push(
      this.channel.handleRequest('ephemeral_get', (req) => {
        const sha = typeof (req.payload as { sha256?: unknown })?.sha256 === 'string'
          ? String((req.payload as { sha256: string }).sha256).toLowerCase()
          : '';
        if (!/^[a-f0-9]{64}$/.test(sha)) return { found: false };
        const fp = this.getEphemeralAssetPath(sha);
        if (!fp || !existsSync(fp)) return { found: false };
        const bytes = readFileSync(fp);
        const ext = fp.split('.').pop() || 'png';
        return { found: true, ext, base64: bytes.toString('base64') };
      }),
      this.channel.onSignal((ev) => this.handleSignal(ev)),
      this.channel.onBlob((ev) => this.handleBlob(ev), {
        ...(typeof this.opts.maxLanBytes === 'number' ? { maxLanBytes: this.opts.maxLanBytes } : {}),
        ...(typeof this.opts.maxCloudBytes === 'number' ? { maxCloudBytes: this.opts.maxCloudBytes } : {}),
      }),
      this.channel.onPeerPresence((ev) => {
        if (ev.event === 'online') {
          void this.syncWithPeer(ev.peer.deviceId, true);
        }
      }),
    );

    this.startWatchers();
  }

  stop(): void {
    this.started = false;
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    this.pendingWatchAssets.clear();
    for (const w of this.watchers) {
      try { w.close(); } catch { /* ignore */ }
    }
    this.watchers.length = 0;
    for (const u of this.unsubs) {
      try { u(); } catch { /* ignore */ }
    }
    this.unsubs.length = 0;
  }

  private loadState(): void {
    if (!existsSync(this.statePath)) {
      this.state = { known: {}, tombstones: {}, rejectedJs: {} };
      return;
    }
    try {
      const raw = JSON.parse(readFileSync(this.statePath, 'utf8')) as Partial<FxSyncPersistedState>;
      const rejectedJs: Record<string, string> = {};
      if (raw.rejectedJs && typeof raw.rejectedJs === 'object') {
        for (const [k, v] of Object.entries(raw.rejectedJs)) {
          if (typeof v === 'string' && v.length > 0) rejectedJs[k] = v;
        }
      }
      this.state = {
        known: raw.known && typeof raw.known === 'object' ? { ...raw.known } : {},
        tombstones: raw.tombstones && typeof raw.tombstones === 'object' ? { ...raw.tombstones } : {},
        rejectedJs,
      };
    } catch {
      this.state = { known: {}, tombstones: {}, rejectedJs: {} };
    }
  }

  private saveState(): void {
    try {
      mkdirSync(this.fxRootDir, { recursive: true });
      const tmp = `${this.statePath}.tmp`;
      writeFileSync(tmp, JSON.stringify(this.state, null, 2), 'utf8');
      renameSync(tmp, this.statePath);
    } catch { /* ignore transient state save error */ }
  }

  private parseStateKey(key: string): { kind: FxSyncKind; name: string } | null {
    const slash = key.indexOf('/');
    if (slash <= 0) return null;
    const kind = key.slice(0, slash) as FxSyncKind;
    const name = key.slice(slash + 1);
    if (!VALID_KINDS.includes(kind) || !isValidFxSyncFilename(kind, name)) return null;
    return { kind, name };
  }

  /** 扫描本机自定义特效目录，生成 SHA-256 清单。 */
  collectManifest(): FxSyncManifestItem[] {
    return this.collectManifestAndTombstones().files;
  }

  private collectKindEntries(kind: FxSyncKind, baseDir: string): string[] {
    if (!existsSync(baseDir)) return [];
    if (kind !== 'assets') {
      try {
        return readdirSync(baseDir).sort().filter((n) => isValidFxSyncFilename(kind, n));
      } catch {
        return [];
      }
    }
    const out: string[] = [];
    const walk = (dir: string, prefix: string, depth: number) => {
      if (depth > MAX_ASSET_DEPTH) return;
      let entries: string[];
      try {
        entries = readdirSync(dir).sort();
      } catch {
        return;
      }
      for (const seg of entries) {
        if (!SAFE_ASSET_SEG_RE.test(seg)) continue;
        const full = join(dir, seg);
        const rel = prefix ? `${prefix}/${seg}` : seg;
        try {
          const st = statSync(full);
          if (st.isDirectory()) {
            if (depth < MAX_ASSET_DEPTH) walk(full, rel, depth + 1);
          } else if (st.isFile() && isValidFxSyncFilename('assets', rel)) {
            out.push(rel);
          }
        } catch { /* ignore unreadable entry */ }
      }
    };
    walk(baseDir, '', 1);
    return out;
  }

  /** 扫描目录并自动维护已知文件快照与删除墓碑（Tombstone）。 */
  collectManifestAndTombstones(): { files: FxSyncManifestItem[]; tombstones: FxSyncTombstone[] } {
    const now = Date.now();
    const files: FxSyncManifestItem[] = [];
    const seenKeys = new Set<string>();
    let dirty = false;

    for (const kind of VALID_KINDS) {
      const dir = join(this.fxRootDir, kind);
      const entries = this.collectKindEntries(kind, dir);
      for (const name of entries) {
        if (!isValidFxSyncFilename(kind, name)) continue;
        const fullPath = join(dir, ...name.split('/'));
        try {
          const st = statSync(fullPath);
          if (!st.isFile()) continue;
          const bytes = readFileSync(fullPath);
          const sha256 = sha256Hex(bytes);
          let mtimeMs = Math.round(st.mtimeMs);
          const key = `${kind}/${name}`;
          seenKeys.add(key);

          const prevKnown = this.state.known[key];
          const deletedAtMs = this.state.tombstones[key];
          if (typeof deletedAtMs === 'number') {
            if (mtimeMs >= deletedAtMs) {
              // 用户重新放入同名文件（mtimeMs >= deletedAtMs）时自动清除旧墓碑
              delete this.state.tombstones[key];
              dirty = true;
            } else if (!prevKnown) {
              // 本机曾删除过该文件（不在 known 且存在本机墓碑），但磁盘重新出现同名文件（常见于复制粘贴保留旧 mtime）：
              // 视为用户主动放回，刷新 mtime 超过墓碑并清除墓碑；离线设备因 prevKnown 存在或无本机墓碑不会误复活。
              const revivedMs = Math.max(now, deletedAtMs + 1);
              this.recentRemoteWrites.set(key, Date.now());
              try {
                utimesSync(fullPath, revivedMs / 1000, revivedMs / 1000);
              } catch { /* ignore utimes failure on restricted fs */ }
              mtimeMs = revivedMs;
              delete this.state.tombstones[key];
              dirty = true;
            }
          }
          files.push({ kind, name, sha256, size: st.size, mtimeMs });
          if (!prevKnown || prevKnown.sha256 !== sha256 || prevKnown.mtimeMs !== mtimeMs) {
            this.state.known[key] = { sha256, mtimeMs };
            if (this.state.rejectedJs && key in this.state.rejectedJs) delete this.state.rejectedJs[key];
            dirty = true;
          }
        } catch { /* ignore transient file read error */ }
      }
    }

    // 检测从目录中被手动删除的已知文件，自动记入删除墓碑
    for (const key of Object.keys(this.state.known)) {
      if (!seenKeys.has(key)) {
        delete this.state.known[key];
        this.state.tombstones[key] = Math.max(this.state.tombstones[key] ?? 0, now);
        dirty = true;
      }
    }

    // 清理过期墓碑并导出有效墓碑列表
    const tombstones: FxSyncTombstone[] = [];
    for (const [key, deletedAtMs] of Object.entries(this.state.tombstones)) {
      if (typeof deletedAtMs !== 'number' || !Number.isFinite(deletedAtMs) || now - deletedAtMs > this.tombstoneTtlMs) {
        delete this.state.tombstones[key];
        dirty = true;
        continue;
      }
      const parsed = this.parseStateKey(key);
      if (!parsed) {
        delete this.state.tombstones[key];
        dirty = true;
        continue;
      }
      tombstones.push({ kind: parsed.kind, name: parsed.name, deletedAtMs });
    }

    if (dirty) this.saveState();
    return { files, tombstones };
  }

  /** 向指定设备发送本机特效清单与删除墓碑，触发双向增量同步。 */
  async syncWithPeer(peerDeviceId: string, requestReply = true): Promise<void> {
    const { files, tombstones } = this.collectManifestAndTombstones();
    await this.channel.sendSignal(peerDeviceId, 'manifest', { files, tombstones, requestReply });
  }

  /** 与当前所有在线对端同步特效文件清单与删除墓碑。 */
  async syncWithAllPeers(requestReply = true): Promise<void> {
    const peers = await this.channel.listPeers();
    if (peers.length === 0) return;
    const { files, tombstones } = this.collectManifestAndTombstones();
    await Promise.all(
      peers.map((p) => this.channel.sendSignal(p.deviceId, 'manifest', { files, tombstones, requestReply }).catch(() => {})),
    );
  }

  private startWatchers(): void {
    for (const kind of VALID_KINDS) {
      const dir = join(this.fxRootDir, kind);
      const onWatchEvent = (_eventType: string, rawName: string | Buffer | null) => {
        const name = typeof rawName === 'string' ? rawName.replace(/\\/g, '/') : '';
        if (name && !isValidFxSyncFilename(kind, name)) return;
        if (name) {
          const key = `${kind}/${name}`;
          const recent = this.recentRemoteWrites.get(key);
          if (recent && Date.now() - recent < 2_500) {
            return;
          }
        }
        if (kind === 'assets' && name) {
          this.pendingWatchAssets.add(name);
        }
        if (this.debounceTimer) clearTimeout(this.debounceTimer);
        this.debounceTimer = setTimeout(() => {
          this.debounceTimer = null;
          if (this.pendingWatchAssets.size > 0) {
            const batch = [...this.pendingWatchAssets].map((assetName) => ({
              kind: 'assets' as const,
              name: assetName,
              via: 'lan' as const,
            }));
            this.pendingWatchAssets.clear();
            this.opts.onFilesUpdated?.(batch);
          }
          void this.syncWithAllPeers(false);
        }, 500);
        this.debounceTimer.unref?.();
      };
      try {
        const watcher = kind === 'assets'
          ? watch(dir, { recursive: true }, onWatchEvent)
          : watch(dir, onWatchEvent);
        this.watchers.push(watcher);
      } catch {
        try {
          this.watchers.push(watch(dir, onWatchEvent));
        } catch { /* ignore watch unavailable on some filesystems */ }
      }
    }
  }

  private async handleSignal(ev: PeerSignalEvent): Promise<void> {
    if (ev.signalType === 'manifest' && ev.payload && typeof ev.payload === 'object') {
      const rec = ev.payload as { files?: unknown; tombstones?: unknown; requestReply?: unknown };
      const remoteFiles = Array.isArray(rec.files) ? (rec.files as FxSyncManifestItem[]) : [];
      const remoteTombstones = Array.isArray(rec.tombstones) ? (rec.tombstones as FxSyncTombstone[]) : [];

      let { files: localFiles, tombstones: localTombstones } = this.collectManifestAndTombstones();
      const localMap = new Map(localFiles.map((f) => [`${f.kind}/${f.name}`, f]));

      // 1) 先应用对端的删除墓碑（仅当删除时间晚于本机文件修改时间时删除，避免误删新建同名文件）
      const deletedLocally: Array<{ kind: FxSyncKind; name: string; via: 'lan' | 'cloud'; deleted: true }> = [];
      let stateDirty = false;
      for (const rt of remoteTombstones) {
        if (
          !rt ||
          !VALID_KINDS.includes(rt.kind) ||
          !isValidFxSyncFilename(rt.kind, rt.name) ||
          typeof rt.deletedAtMs !== 'number' ||
          !Number.isFinite(rt.deletedAtMs)
        ) {
          continue;
        }
        const key = `${rt.kind}/${rt.name}`;
        const lf = localMap.get(key);
        if (lf && lf.mtimeMs < rt.deletedAtMs) {
          const targetPath = join(this.fxRootDir, rt.kind, ...rt.name.split('/'));
          this.recentRemoteWrites.set(key, Date.now());
          try {
            if (existsSync(targetPath)) unlinkSync(targetPath);
          } catch { /* ignore */ }
          localMap.delete(key);
          delete this.state.known[key];
          this.state.tombstones[key] = Math.max(this.state.tombstones[key] ?? 0, rt.deletedAtMs);
          stateDirty = true;
          deletedLocally.push({ kind: rt.kind, name: rt.name, via: ev.via, deleted: true });
          this.opts.onLog?.(`[fx_sync] deleted ${key} per tombstone from ${ev.fromDeviceId} via=${ev.via}`);
        } else if (!lf) {
          // 即使本机已无该文件，也合并较新的墓碑以便向其他离线后上线的设备传播
          if ((this.state.tombstones[key] ?? 0) < rt.deletedAtMs) {
            this.state.tombstones[key] = rt.deletedAtMs;
            stateDirty = true;
          }
        }
      }
      if (stateDirty) {
        this.saveState();
        const refreshed = this.collectManifestAndTombstones();
        localFiles = refreshed.files;
        localTombstones = refreshed.tombstones;
      }
      if (deletedLocally.length > 0) {
        this.opts.onFilesUpdated?.(deletedLocally);
      }

      if (rec.requestReply === true) {
        await this.channel.sendSignal(ev.fromDeviceId, 'manifest', {
          files: localFiles,
          tombstones: localTombstones,
          requestReply: false,
        });
      }

      // 2) 增量拉取缺失或更新的文件（若本机存在更晚的墓碑则跳过，防止已删文件复活）
      const needed: Array<{ kind: FxSyncKind; name: string }> = [];
      for (const rf of remoteFiles) {
        if (!rf || !VALID_KINDS.includes(rf.kind) || !isValidFxSyncFilename(rf.kind, rf.name)) continue;
        const key = `${rf.kind}/${rf.name}`;
        const localTomb = this.state.tombstones[key];
        if (typeof localTomb === 'number' && localTomb > rf.mtimeMs) {
          continue;
        }
        if (
          (rf.kind === 'transitions' || rf.kind === 'effects') &&
          (this.state.rejectedJs?.[key] === rf.sha256 || this.hasPendingReview(key, rf.sha256))
        ) {
          continue;
        }
        const lf = localMap.get(key);
        if (!lf) {
          needed.push({ kind: rf.kind, name: rf.name });
        } else if (lf.sha256 !== rf.sha256 && rf.mtimeMs > lf.mtimeMs) {
          needed.push({ kind: rf.kind, name: rf.name });
        }
      }
      if (needed.length > 0) {
        await this.channel.sendSignal(ev.fromDeviceId, 'request', { items: needed });
      }
      return;
    }

    if (ev.signalType === 'plugin_purge' && ev.payload && typeof ev.payload === 'object') {
      const ns = typeof (ev.payload as { namespace?: unknown }).namespace === 'string'
        ? String((ev.payload as { namespace: string }).namespace)
        : '';
      if (SAFE_PLUGIN_NS_RE.test(ns)) {
        this.purgePluginNamespaceLocally(ns, ev.via);
      }
      return;
    }

    if (ev.signalType === 'request' && ev.payload && typeof ev.payload === 'object') {
      const rec = ev.payload as { items?: unknown };
      const items = Array.isArray(rec.items) ? (rec.items as Array<{ kind?: unknown; name?: unknown }>) : [];
      for (const item of items) {
        const kind = item.kind as FxSyncKind;
        const name = typeof item.name === 'string' ? item.name : '';
        if (!VALID_KINDS.includes(kind) || !isValidFxSyncFilename(kind, name)) continue;
        const fullPath = join(this.fxRootDir, kind, ...name.split('/'));
        if (!existsSync(fullPath)) continue;
        try {
          const st = statSync(fullPath);
          if (!st.isFile()) continue;
          const bytes = new Uint8Array(readFileSync(fullPath));
          const sha256 = sha256Hex(bytes);
          const res = await this.channel.sendBlob(
            ev.fromDeviceId,
            { kind, name, sha256, mtimeMs: Math.round(st.mtimeMs) },
            bytes,
          );
          if (res.ok) {
            this.opts.onLog?.(`[fx_sync] pushed ${kind}/${name} (${bytes.byteLength}B) to ${ev.fromDeviceId} via=${res.via}`);
          } else {
            this.opts.onLog?.(
              `[fx_sync:warn] failed to push ${kind}/${name} to ${ev.fromDeviceId}: ${res.code ?? res.error ?? 'unknown'}`,
            );
          }
        } catch (err) {
          this.opts.onLog?.(
            `[fx_sync:warn] read error for ${kind}/${name}: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    }
  }

  private async handleBlob(ev: PeerBlobEvent): Promise<void> {
    const kind = ev.meta.kind as FxSyncKind;
    const name = typeof ev.meta.name === 'string' ? ev.meta.name : '';
    const expectedSha = typeof ev.meta.sha256 === 'string' ? ev.meta.sha256.toLowerCase() : '';
    const mtimeMs = typeof ev.meta.mtimeMs === 'number' && Number.isFinite(ev.meta.mtimeMs) ? ev.meta.mtimeMs : Date.now();
    if (!VALID_KINDS.includes(kind) || !isValidFxSyncFilename(kind, name)) {
      this.opts.onLog?.(`[fx_sync:warn] rejected invalid file path: ${String(kind)}/${name}`);
      return;
    }

    const bytes = ev.readBytes();
    const actualSha = sha256Hex(bytes);
    if (expectedSha && actualSha !== expectedSha) {
      this.opts.onLog?.(`[fx_sync:warn] sha256 mismatch for ${kind}/${name} (expected=${expectedSha}, actual=${actualSha})`);
      return;
    }

    const targetPath = join(this.fxRootDir, kind, ...name.split('/'));
    const key = `${kind}/${name}`;

    // 可执行 .js 接收端 TOFU 确认（新增或 SHA-256 变更且不在 30 分钟内存信任窗口内 -> 入暂存区等待确认）
    if ((this.opts.requireJsTofu ?? true) && (kind === 'transitions' || kind === 'effects')) {
      if (this.state.rejectedJs?.[key] === actualSha) {
        this.opts.onLog?.(`[fx_sync] skipped rejected JS ${key} sha256=${actualSha.slice(0, 12)} from=${ev.fromDeviceId}`);
        return;
      }
      const existingSha = this.state.known[key]?.sha256;
      const changedOrNew = !existingSha || existingSha !== actualSha;
      if (changedOrNew && !this.isDeviceTrusted(ev.fromDeviceId)) {
        if (this.hasPendingReview(key, actualSha)) return;
        const reviewId = `tofu_${actualSha.slice(0, 12)}_${Date.now()}`;
        const review: PendingJsReviewInternal = {
          reviewId,
          fromDeviceId: ev.fromDeviceId,
          kind,
          name,
          sha256: actualSha,
          size: bytes.byteLength,
          mtimeMs,
          via: ev.via,
          receivedAt: Date.now(),
          bytes,
        };
        this.pendingJsReviews.set(reviewId, review);
        this.opts.onLog?.(`[fx_sync] staged JS for TOFU review=${reviewId} ${kind}/${name} sha256=${actualSha.slice(0, 12)} from=${ev.fromDeviceId}`);
        const { bytes: _omit, ...pubReview } = review;
        this.opts.onPendingJsReview?.(pubReview);
        return;
      }
    }

    mkdirSync(dirname(targetPath), { recursive: true });
    this.recentRemoteWrites.set(key, Date.now());

    const tmpPath = ev.consumeTempFile();
    try {
      try {
        renameSync(tmpPath, targetPath);
      } catch {
        // 跨文件系统时使用 copy + atomic rename
        const localTmp = `${targetPath}.${Date.now()}.tmp`;
        copyFileSync(tmpPath, localTmp);
        renameSync(localTmp, targetPath);
        try { unlinkSync(tmpPath); } catch { /* ignore */ }
      }
      const mtimeDate = new Date(mtimeMs);
      try {
        utimesSync(targetPath, mtimeDate, mtimeDate);
      } catch { /* ignore */ }
      this.state.known[key] = { sha256: actualSha, mtimeMs: Math.round(mtimeMs) };
      delete this.state.tombstones[key];
      this.saveState();
      this.opts.onLog?.(`[fx_sync] synced ${kind}/${name} (${bytes.byteLength}B) from ${ev.fromDeviceId} via=${ev.via}`);
      this.opts.onFilesUpdated?.([{ kind, name, via: ev.via }]);
    } catch (err) {
      try { if (existsSync(tmpPath)) unlinkSync(tmpPath); } catch { /* ignore */ }
      this.opts.onLog?.(
        `[fx_sync:warn] failed to persist ${kind}/${name}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /** 注册插件只读 `fx/{effects,assets}` 目录至 `p_<pluginId>` 命名空间，并同步落盘到托管目录。 */
  registerPluginFxDir(pluginId: string, fxDir: string): string {
    const ns = `p_${pluginId.replace(/[^A-Za-z0-9._-]/g, '_')}`;
    this.pluginFxDirs.set(ns, fxDir);
    for (const sub of ['effects', 'assets'] as const) {
      const srcDir = join(fxDir, sub);
      if (!existsSync(srcDir)) continue;
      const dstDir = join(this.fxRootDir, sub, ns);
      mkdirSync(dstDir, { recursive: true });
      for (const entry of readdirSync(srcDir, { withFileTypes: true })) {
        if (!entry.isFile()) continue;
        const rel = `${ns}/${entry.name}`;
        if (!isValidFxSyncFilename(sub, rel)) continue;
        const srcFile = join(srcDir, entry.name);
        const dstFile = join(dstDir, entry.name);
        try {
          copyFileSync(srcFile, dstFile);
        } catch { /* ignore */ }
      }
    }
    return ns;
  }

  /** 插件停用/卸载时回收其 `p_<pluginId>` 命名空间文件并广播通知对端清理缓存。 */
  async unregisterPluginFxDir(pluginId: string): Promise<void> {
    const ns = `p_${pluginId.replace(/[^A-Za-z0-9._-]/g, '_')}`;
    this.pluginFxDirs.delete(ns);
    this.purgePluginNamespaceLocally(ns, 'lan');
    try {
      await this.channel.broadcastSignal('plugin_purge', { namespace: ns }, { priority: 1 });
    } catch { /* ignore */ }
  }

  private purgePluginNamespaceLocally(ns: string, via: 'lan' | 'cloud'): void {
    const removed: Array<{ kind: FxSyncKind; name: string; via: 'lan' | 'cloud'; deleted: true }> = [];
    for (const sub of ['effects', 'assets'] as const) {
      const dir = join(this.fxRootDir, sub, ns);
      if (!existsSync(dir)) continue;
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (!entry.isFile()) continue;
        try {
          unlinkSync(join(dir, entry.name));
          const name = `${ns}/${entry.name}`;
          delete this.state.known[`${sub}/${name}`];
          removed.push({ kind: sub, name, via, deleted: true });
        } catch { /* ignore */ }
      }
    }
    if (removed.length > 0) {
      this.saveState();
      this.opts.onFilesUpdated?.(removed);
    }
  }

  /** 将动态生成图写入 `_ephemeral/<sha256>.<ext>` 并执行 LRU 淘汰。 */
  storeEphemeralAsset(bytes: Uint8Array, ext = 'png'): { sha256: string; relPath: string; fullPath: string } {
    const cleanExt = ext.replace(/[^a-zA-Z0-9]/g, '').toLowerCase() || 'png';
    const sha256 = sha256Hex(bytes);
    mkdirSync(this.ephemeralDir, { recursive: true });
    const filename = `${sha256}.${cleanExt}`;
    const fullPath = join(this.ephemeralDir, filename);
    if (!existsSync(fullPath)) {
      writeFileSync(fullPath, bytes);
    } else {
      const now = new Date();
      try { utimesSync(fullPath, now, now); } catch { /* ignore */ }
    }
    this.evictEphemeralLru();
    return { sha256, relPath: `_ephemeral/${filename}`, fullPath };
  }

  /** 查找本地 `_ephemeral/<sha256>.*` 动态图缓存路径并刷新 LRU mtime。 */
  getEphemeralAssetPath(sha256: string): string | null {
    const clean = sha256.toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(clean) || !existsSync(this.ephemeralDir)) return null;
    for (const entry of readdirSync(this.ephemeralDir)) {
      if (entry.startsWith(`${clean}.`)) {
        const fp = join(this.ephemeralDir, entry);
        const now = new Date();
        try { utimesSync(fp, now, now); } catch { /* ignore */ }
        return fp;
      }
    }
    return null;
  }

  /** 按需从远端设备补拉缺失的 `_ephemeral/<sha256>` 动态图并落盘本地 LRU 缓存。 */
  async pullEphemeralAsset(targetDeviceId: string, sha256: string): Promise<string | null> {
    const local = this.getEphemeralAssetPath(sha256);
    if (local) return local;
    const res = await this.channel.request<{ found?: boolean; ext?: string; base64?: string }>(
      targetDeviceId,
      'ephemeral_get',
      { sha256 },
      { priority: 2, timeoutMs: 8_000 },
    );
    if (!res.ok || !res.data?.found || typeof res.data.base64 !== 'string') return null;
    const bytes = new Uint8Array(Buffer.from(res.data.base64, 'base64'));
    if (sha256Hex(bytes) !== sha256.toLowerCase()) return null;
    return this.storeEphemeralAsset(bytes, res.data.ext || 'png').fullPath;
  }

  private evictEphemeralLru(): void {
    if (!existsSync(this.ephemeralDir)) return;
    const items: Array<{ path: string; size: number; mtimeMs: number }> = [];
    let totalBytes = 0;
    for (const name of readdirSync(this.ephemeralDir)) {
      const fp = join(this.ephemeralDir, name);
      try {
        const st = statSync(fp);
        if (!st.isFile()) continue;
        items.push({ path: fp, size: st.size, mtimeMs: st.mtimeMs });
        totalBytes += st.size;
      } catch { /* ignore */ }
    }
    items.sort((a, b) => a.mtimeMs - b.mtimeMs);
    while (items.length > this.ephemeralMaxFiles || totalBytes > this.ephemeralMaxBytes) {
      const victim = items.shift();
      if (!victim) break;
      try { unlinkSync(victim.path); } catch { /* ignore */ }
      totalBytes -= victim.size;
    }
  }

  /** 内存态临时信任某来源设备的 `.js` 更新（默认 30 分钟，绝不落盘，重启或到期自动失效）。 */
  trustDeviceForMinutes(deviceId: string, minutes = 30): number {
    const until = Date.now() + Math.max(1, minutes) * 60_000;
    this.deviceJsTrustUntil.set(deviceId, until);
    return until;
  }

  /** 随时撤销某来源设备的内存态 `.js` 临时信任窗口。 */
  revokeDeviceTrust(deviceId: string): void {
    this.deviceJsTrustUntil.delete(deviceId);
  }

  isDeviceTrusted(deviceId: string): boolean {
    const until = this.deviceJsTrustUntil.get(deviceId);
    if (!until) return false;
    if (Date.now() >= until) {
      this.deviceJsTrustUntil.delete(deviceId);
      return false;
    }
    return true;
  }

  setRequireJsTofu(enabled: boolean): void {
    this.opts.requireJsTofu = enabled;
  }

  private hasPendingReview(key: string, sha256: string): boolean {
    for (const review of this.pendingJsReviews.values()) {
      if (`${review.kind}/${review.name}` === key && review.sha256 === sha256) return true;
    }
    return false;
  }

  listPendingJsReviews(): PendingJsReview[] {
    return [...this.pendingJsReviews.values()].map(({ bytes: _omit, ...pub }) => pub);
  }

  private commitPendingJsReview(review: PendingJsReviewInternal): void {
    const targetPath = join(this.fxRootDir, review.kind, ...review.name.split('/'));
    mkdirSync(dirname(targetPath), { recursive: true });
    const key = `${review.kind}/${review.name}`;
    this.recentRemoteWrites.set(key, Date.now());
    const localTmp = `${targetPath}.${Date.now()}.tmp`;
    writeFileSync(localTmp, review.bytes);
    renameSync(localTmp, targetPath);
    const mtimeDate = new Date(review.mtimeMs);
    try { utimesSync(targetPath, mtimeDate, mtimeDate); } catch { /* ignore */ }
    this.state.known[key] = { sha256: review.sha256, mtimeMs: review.mtimeMs };
    delete this.state.tombstones[key];
    if (this.state.rejectedJs && key in this.state.rejectedJs) delete this.state.rejectedJs[key];
  }

  /** 确认暂存区中的 `.js` 特效脚本，原子落盘；若勾选信任该设备，则自动批量放行同设备其余待审脚本。 */
  approvePendingJs(reviewId: string, opts?: { trustDeviceMinutes?: number }): boolean {
    const review = this.pendingJsReviews.get(reviewId);
    if (!review) return false;
    this.pendingJsReviews.delete(reviewId);
    const updated: Array<{ kind: FxSyncKind; name: string; via: 'lan' | 'cloud' }> = [];
    this.commitPendingJsReview(review);
    updated.push({ kind: review.kind, name: review.name, via: review.via });
    if (opts?.trustDeviceMinutes && opts.trustDeviceMinutes > 0) {
      this.trustDeviceForMinutes(review.fromDeviceId, opts.trustDeviceMinutes);
      for (const [otherId, other] of [...this.pendingJsReviews.entries()]) {
        if (other.fromDeviceId === review.fromDeviceId) {
          this.pendingJsReviews.delete(otherId);
          this.commitPendingJsReview(other);
          updated.push({ kind: other.kind, name: other.name, via: other.via });
        }
      }
    }
    this.saveState();
    this.opts.onFilesUpdated?.(updated);
    return true;
  }

  /** 拒绝并丢弃暂存区中的 `.js` 特效脚本，持久化记录被拒 SHA-256 防止同版本再次拉取或重弹。 */
  rejectPendingJs(reviewId: string): boolean {
    const review = this.pendingJsReviews.get(reviewId);
    if (!review) return false;
    this.pendingJsReviews.delete(reviewId);
    const key = `${review.kind}/${review.name}`;
    for (const [otherId, other] of [...this.pendingJsReviews.entries()]) {
      if (`${other.kind}/${other.name}` === key && other.sha256 === review.sha256) {
        this.pendingJsReviews.delete(otherId);
      }
    }
    if (!this.state.rejectedJs) this.state.rejectedJs = {};
    this.state.rejectedJs[key] = review.sha256;
    this.saveState();
    this.opts.onLog?.(`[fx_sync] rejected JS ${key} sha256=${review.sha256.slice(0, 12)}`);
    return true;
  }
}
