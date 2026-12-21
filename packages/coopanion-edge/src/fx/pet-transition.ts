import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync, watch, type FSWatcher } from 'node:fs';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sanitizeFxParams, type FxParams, type TransitionRenderer, type WireTransitionManifestEntry } from '../core/protocol.ts';
import type { PetFxMode } from '../core/edge-state.ts';
import {
  createDefaultScreenSnapProvider,
  type ScreenSnapProvider,
  type ScreenSnapRect,
} from './screen-snap.ts';

export interface PetAppearanceInfo {
  figure: string;
  look: Record<string, unknown>;
  soundEnabled?: boolean;
  soundVolume?: number;
  hideFromCapture?: boolean;
}

export interface TransitionAckResult {
  x?: number;
  y?: number;
  effectId?: string;
  durationMs?: number;
  syncMode?: 'serial' | 'parallel';
  prepareTimeoutMs?: number;
}

export interface HotScriptChange {
  kind: 'transitions' | 'effects';
  op: 'upsert' | 'remove';
  file: string;
  version: number;
}

export interface PetFxPlayOptions {
  effectId?: string;
  preset?: string;
  op?: 'preset' | 'particles' | 'sticker' | 'custom' | 'transform';
  id?: string;
  x?: number;
  y?: number;
  anchor?: 'head' | 'center' | 'feet' | 'around';
  offsetX?: number;
  offsetY?: number;
  durationMs?: number;
  startAfterMs?: number;
  params?: FxParams;
  wait?: boolean;
  /** 当本机无桌宠或透明叠加层窗口关闭时，是否临时拉起透明窗口渲染该特效，播完后自动收窗。 */
  ensureWindow?: boolean;
  [key: string]: unknown;
}

export interface TransitionPlayCommand {
  id?: string;
  action: 'teleport-out' | 'teleport-in' | 'prepare' | 'cancel-prepare' | 'select-effect' | 'preview' | 'reset' | 'fx' | 'reload-scripts' | 'invalidate-assets' | 'set-config';
  easterEggEnabled?: boolean;
  hideFromCapture?: boolean;
  effectId?: string;
  peerEffectIds?: string[];
  transferId?: string;
  phase?: 'in' | 'out' | 'perch';
  waitLanded?: boolean;
  mode?: 'out' | 'in' | 'both';
  appearance?: { figure: string; look: Record<string, unknown> };
  audio?: { enabled: boolean; volume: number };
  x?: number;
  y?: number;
  fromX?: number;
  fromY?: number;
  toX?: number;
  toY?: number;
  durationMs?: number;
  gapMs?: number;
  inMs?: number;
  startDelayMs?: number;
  alreadyPrepared?: boolean;
  params?: FxParams;
  timeoutMs?: number;
  cmd?: Record<string, unknown>;
  changes?: HotScriptChange[];
  files?: string[];
}

const BUILTIN_WEB_DIR = fileURLToPath(new URL('../../web', import.meta.url));
const SAFE_JS_FILE = /^[A-Za-z0-9._-]+\.js$/;
const SAFE_ASSET_SEG = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const SAFE_ASSET_EXT = /\.([A-Za-z0-9]+)$/;
const ASSET_MIME: Record<string, string> = {
  png: 'image/png',
  webp: 'image/webp',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  svg: 'image/svg+xml; charset=utf-8',
  mp3: 'audio/mpeg',
  ogg: 'audio/ogg',
  wav: 'audio/wav',
  webm: 'audio/webm',
  m4a: 'audio/mp4',
  json: 'application/json; charset=utf-8',
  bin: 'application/octet-stream',
  glb: 'model/gltf-binary',
  woff2: 'font/woff2',
};
const MAX_ASSET_DEPTH = 4;

const VALID_RENDERERS = new Set<TransitionRenderer>(['2d', 'webgl', 'webgl2', 'webgpu']);

function normalizeRenderer(raw: unknown): TransitionRenderer | undefined {
  if (typeof raw !== 'string') return undefined;
  const v = raw.trim().toLowerCase() as TransitionRenderer;
  return VALID_RENDERERS.has(v) ? v : undefined;
}

function normalizeFallbackIds(raw: unknown): string | string[] | undefined {
  if (typeof raw === 'string') {
    const v = raw.trim();
    return v ? v : undefined;
  }
  if (Array.isArray(raw)) {
    const list = raw
      .map((item) => (typeof item === 'string' ? item.trim() : ''))
      .filter(Boolean);
    return list.length > 0 ? list : undefined;
  }
  return undefined;
}

function extractMetaFields(block: string): Partial<WireTransitionManifestEntry> {
  const weightMatch = block.match(/\bweight\s*:\s*(\d+(?:\.\d+)?)/);
  const scenesMatch = block.match(/\bscenes\s*:\s*\[([^\]]*)\]/);
  const syncModeMatch = block.match(/\bsyncMode\s*:\s*['"](serial|parallel)['"]/);
  const durationMatch = block.match(/\bdurationMs\s*:\s*(\d+)/);
  const prepareTimeoutMatch = block.match(/\bprepareTimeoutMs\s*:\s*(\d+)/);
  const rendererMatch = block.match(/\brenderer\s*:\s*['"](2d|webgl|webgl2|webgpu)['"]/i);
  const fbArrMatch = block.match(/\bfallbackEffectId\s*:\s*\[([^\]]*)\]/);
  const fbStrMatch = fbArrMatch ? null : block.match(/\bfallbackEffectId\s*:\s*['"]([A-Za-z0-9._-]+)['"]/);
  const easterEggMatch = block.match(/\beasterEgg\s*:\s*(true|false)\b/);
  const scenes: Array<'perch' | 'transfer'> = [];
  if (scenesMatch) {
    if (/['"]perch['"]/.test(scenesMatch[1])) scenes.push('perch');
    if (/['"]transfer['"]/.test(scenesMatch[1])) scenes.push('transfer');
  }
  let fallbackEffectId: string | string[] | undefined;
  if (fbArrMatch) {
    const ids = [...fbArrMatch[1].matchAll(/['"]([A-Za-z0-9._-]+)['"]/g)].map((m) => m[1]);
    if (ids.length > 0) fallbackEffectId = ids;
  } else if (fbStrMatch) {
    fallbackEffectId = fbStrMatch[1];
  }
  const renderer = rendererMatch ? normalizeRenderer(rendererMatch[1]) : undefined;
  return {
    ...(weightMatch ? { weight: Number(weightMatch[1]) } : {}),
    ...(scenes.length > 0 ? { scenes } : {}),
    ...(syncModeMatch ? { syncMode: syncModeMatch[1] as 'serial' | 'parallel' } : {}),
    ...(durationMatch ? { durationMs: Number(durationMatch[1]) } : {}),
    ...(prepareTimeoutMatch ? { prepareTimeoutMs: Number(prepareTimeoutMatch[1]) } : {}),
    ...(renderer ? { renderer } : {}),
    ...(fallbackEffectId ? { fallbackEffectId } : {}),
    ...(easterEggMatch ? { easterEgg: easterEggMatch[1] === 'true' } : {}),
  };
}

/** 从单文件传送特效源码静态提取全部注册元信息（支持单文件多变体注册与 `...COMMON_SPEC` 展开）。 */
export function parseStaticTransitionMetas(source: string): WireTransitionManifestEntry[] {
  const regRe = /__coopanionRegisterTransition\s*\(/g;
  const indices: number[] = [];
  let m: RegExpExecArray | null;
  while ((m = regRe.exec(source)) !== null) {
    indices.push(m.index);
  }
  if (indices.length === 0) return [];

  // 若文件内定义了公共规格对象（如 `const COMMON_SPEC = { ... }`），提前提取供展开继承
  const sharedSpecs = new Map<string, Partial<WireTransitionManifestEntry>>();
  const specRe = /(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*\{([\s\S]*?)\};/g;
  while ((m = specRe.exec(source)) !== null) {
    const fields = extractMetaFields(m[2]);
    if (Object.keys(fields).length > 0) {
      sharedSpecs.set(m[1], fields);
    }
  }

  const results: WireTransitionManifestEntry[] = [];
  for (let i = 0; i < indices.length; i += 1) {
    const start = indices[i];
    const end = i + 1 < indices.length ? indices[i + 1] : source.length;
    const slice = source.slice(start, end);
    const idMatch = slice.match(/\bid\s*:\s*['"]([A-Za-z0-9._-]+)['"]/);
    if (!idMatch) continue;
    let base: Partial<WireTransitionManifestEntry> = {};
    const spreadMatch = slice.match(/\.\.\.([A-Za-z_$][A-Za-z0-9_$]*)/);
    if (spreadMatch && sharedSpecs.has(spreadMatch[1])) {
      base = { ...sharedSpecs.get(spreadMatch[1]) };
    }
    const own = extractMetaFields(slice);
    const merged = { ...base, ...own };
    results.push({
      id: idMatch[1],
      weight: typeof merged.weight === 'number' ? merged.weight : 10,
      ...(merged.scenes && merged.scenes.length > 0 ? { scenes: merged.scenes } : {}),
      ...(merged.syncMode ? { syncMode: merged.syncMode } : {}),
      ...(typeof merged.durationMs === 'number' ? { durationMs: merged.durationMs } : {}),
      ...(typeof merged.prepareTimeoutMs === 'number' ? { prepareTimeoutMs: merged.prepareTimeoutMs } : {}),
      ...(merged.renderer ? { renderer: merged.renderer } : {}),
      ...(merged.fallbackEffectId ? { fallbackEffectId: merged.fallbackEffectId } : {}),
      ...(merged.easterEgg === true ? { easterEgg: true } : {}),
    });
  }
  return results;
}

/**
 * 零侵入挂接到 `desktop-pet` 内置 `http.Server` 的传送与视觉特效控制器。
 *
 * - 自动扫描内置 `web/transitions/*.js`、`web/effects/*.js` 及可选用户目录 `<dataDir>/fx/{transitions,effects}/*.js`；
 * - 仅在 `/pet` HTML 末尾注入同源 `<script defer>`（满足上游 `PAGE_CSP`），**不拦截/修改任何上游 `/web/*.js`**；
 * - 若上游内部结构变化导致无法获取 `http.Server`，自动静默降级（所有动画立即返回）。
 */
export class PetTransitionController {
  private readonly clients = new Set<ServerResponse>();
  private readonly screenSnapToken = randomUUID().replace(/-/g, '');
  private screenSnapProvider: ScreenSnapProvider = createDefaultScreenSnapProvider();
  private clientEpoch = 0;
  private fxMode: PetFxMode = 'full';
  private easterEggEnabled = true;
  private readonly pendingAcks = new Map<
    string,
    { resolve: (res: TransitionAckResult) => void; timer: ReturnType<typeof setTimeout> }
  >();
  private readonly userFxDir: string | null;
  private readonly extraFxDirs = new Set<string>();
  private attachedServer: Server | null = null;
  private listener: ((req: IncomingMessage, res: ServerResponse) => void) | null = null;
  private prehideNextLoad = false;
  private runtimeManifest: WireTransitionManifestEntry[] | null = null;
  private onManifestChangeCb: ((manifest: WireTransitionManifestEntry[]) => void) | null = null;
  private onActRequestCb: ((actions: string[]) => void | Promise<void>) | null = null;
  private onClientConnectCb: (() => void) | null = null;
  private getAppearanceCb: (() => PetAppearanceInfo) | null = null;
  private scriptSignatures = new Map<string, string>();
  private readonly dirWatchers: FSWatcher[] = [];
  private hotSyncTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(dataDir?: string) {
    this.userFxDir = dataDir ? join(dataDir, 'fx') : null;
    this.scriptSignatures = this.snapshotScriptSignatures();
  }

  onManifestChange(cb: (manifest: WireTransitionManifestEntry[]) => void): void {
    this.onManifestChangeCb = cb;
  }

  /** 外部落盘新特效文件后清除内存清单缓存、向已连接页面推送实时注入并重新上报。 */
  invalidateManifest(): void {
    this.runtimeManifest = null;
    this.syncHotScripts();
    this.onManifestChangeCb?.(this.getTransitionManifest());
  }

  private snapshotScriptSignatures(): Map<string, string> {
    const snap = new Map<string, string>();
    for (const kind of ['transitions', 'effects'] as const) {
      for (const item of this.listPluginScripts(kind)) {
        try {
          const st = statSync(item.filePath);
          snap.set(`${kind}/${item.name}`, `${item.filePath}|${Math.trunc(st.mtimeMs)}|${st.size}`);
        } catch {
          snap.set(`${kind}/${item.name}`, `${item.filePath}|0|0`);
        }
      }
    }
    return snap;
  }

  /** 比对当前脚本目录快照并向所有已连接 `/pet` 页面实时推送新增/修改/删除事件。 */
  syncHotScripts(): HotScriptChange[] {
    const next = this.snapshotScriptSignatures();
    const changes: HotScriptChange[] = [];
    const now = Date.now();

    for (const [key, sig] of next.entries()) {
      const prevSig = this.scriptSignatures.get(key);
      if (prevSig !== sig) {
        const slash = key.indexOf('/');
        const kind = key.slice(0, slash) as 'transitions' | 'effects';
        const file = key.slice(slash + 1);
        changes.push({ kind, op: 'upsert', file, version: now });
      }
    }
    for (const key of this.scriptSignatures.keys()) {
      if (!next.has(key)) {
        const slash = key.indexOf('/');
        const kind = key.slice(0, slash) as 'transitions' | 'effects';
        const file = key.slice(slash + 1);
        changes.push({ kind, op: 'remove', file, version: now });
      }
    }

    this.scriptSignatures = next;
    if (changes.length > 0 && this.clients.size > 0) {
      this.broadcastCommand({ action: 'reload-scripts', changes });
    }
    return changes;
  }

  private scheduleHotScriptSync(): void {
    if (this.hotSyncTimer) clearTimeout(this.hotSyncTimer);
    this.hotSyncTimer = setTimeout(() => {
      this.hotSyncTimer = null;
      const changes = this.syncHotScripts();
      if (changes.some((c) => c.kind === 'transitions')) {
        this.runtimeManifest = null;
        this.onManifestChangeCb?.(this.getTransitionManifest());
      }
    }, 260);
    this.hotSyncTimer.unref?.();
  }

  private startScriptWatchers(): void {
    this.stopScriptWatchers();
    const dirs: string[] = [];
    for (const extra of this.extraFxDirs) {
      dirs.push(join(extra, 'transitions'), join(extra, 'effects'));
    }
    if (this.userFxDir) {
      dirs.push(join(this.userFxDir, 'transitions'), join(this.userFxDir, 'effects'));
    }
    for (const dir of dirs) {
      if (!existsSync(dir)) continue;
      try {
        const w = watch(dir, { persistent: false }, (_ev, filename) => {
          if (filename && !SAFE_JS_FILE.test(String(filename))) return;
          this.scheduleHotScriptSync();
        });
        w.on('error', () => { /* ignore watcher error */ });
        this.dirWatchers.push(w);
      } catch { /* ignore watch unsupported */ }
    }
  }

  private stopScriptWatchers(): void {
    if (this.hotSyncTimer) {
      clearTimeout(this.hotSyncTimer);
      this.hotSyncTimer = null;
    }
    while (this.dirWatchers.length > 0) {
      const w = this.dirWatchers.pop();
      try { w?.close(); } catch { /* ignore */ }
    }
  }

  private broadcastCommand(cmd: TransitionPlayCommand): boolean {
    if (this.clients.size === 0) return false;
    const id = cmd.id || randomUUID().slice(0, 12);
    const payload = `data: ${JSON.stringify({ ...cmd, id })}\n\n`;
    let sent = false;
    for (const client of this.clients) {
      try {
        client.write(payload);
        sent = true;
      } catch {
        this.clients.delete(client);
      }
    }
    return sent;
  }

  onActRequest(cb: (actions: string[]) => void | Promise<void>): void {
    this.onActRequestCb = cb;
  }

  onClientConnect(cb: () => void): void {
    this.onClientConnectCb = cb;
  }

  setAppearanceProvider(cb: () => PetAppearanceInfo): void {
    this.getAppearanceCb = cb;
  }

  /** 挂载插件自带的 `fx/` 目录（优先级低于用户 `<dataDir>/fx/`，高于内置 `web/`），自动触发实时注入。 */
  addExtraFxDir(fxDir: string): void {
    const trimmed = fxDir.trim();
    if (!trimmed || this.extraFxDirs.has(trimmed)) return;
    this.extraFxDirs.add(trimmed);
    if (this.attachedServer) {
      this.startScriptWatchers();
      this.invalidateManifest();
    } else {
      this.scriptSignatures = this.snapshotScriptSignatures();
    }
  }

  /** 移除插件自带的 `fx/` 目录并触发实时卸载。 */
  removeExtraFxDir(fxDir: string): void {
    const trimmed = fxDir.trim();
    if (!trimmed || !this.extraFxDirs.delete(trimmed)) return;
    if (this.attachedServer) {
      this.startScriptWatchers();
      this.invalidateManifest();
    } else {
      this.scriptSignatures = this.snapshotScriptSignatures();
    }
  }

  /** 返回当前已发现的普通特效脚本 ID 列表（供 `PetFxHost.scope().listEffects()` 使用）。 */
  listEffectIds(): string[] {
    return this.listPluginScripts('effects').map((s) => s.name.replace(/\.js$/i, ''));
  }

  /** 通知已连接 `/pet` 页面清除指定素材（或全部素材）的内存解码与 GPU 纹理缓存。 */
  invalidateAssets(files?: string[]): void {
    if (this.clients.size === 0) return;
    this.broadcastCommand({
      action: 'invalidate-assets',
      ...(Array.isArray(files) && files.length > 0 ? { files } : {}),
    });
  }

  private resolveAssetFile(relPath: string): { filePath: string; mime: string } | null {
    if (!relPath || relPath.includes('\\') || relPath.includes('..') || relPath.startsWith('/') || relPath.endsWith('/')) {
      return null;
    }
    const parts = relPath.split('/');
    if (parts.length < 1 || parts.length > MAX_ASSET_DEPTH) return null;
    for (const seg of parts) {
      if (!SAFE_ASSET_SEG.test(seg)) return null;
    }
    const extMatch = parts[parts.length - 1].match(SAFE_ASSET_EXT);
    if (!extMatch) return null;
    const ext = extMatch[1].toLowerCase();
    const mime = ASSET_MIME[ext];
    if (!mime) return null;
    const dirs: string[] = [];
    if (this.userFxDir) dirs.push(join(this.userFxDir, 'assets'));
    for (const extra of [...this.extraFxDirs].reverse()) dirs.push(join(extra, 'assets'));
    dirs.push(join(BUILTIN_WEB_DIR, 'assets'));
    for (const dir of dirs) {
      const candidate = join(dir, ...parts);
      if (existsSync(candidate)) {
        return { filePath: candidate, mime };
      }
    }
    return null;
  }

  private buildRuntimeContextFields(): Pick<TransitionPlayCommand, 'appearance' | 'audio'> {
    if (!this.getAppearanceCb) return {};
    try {
      const info = this.getAppearanceCb();
      return {
        appearance: { figure: info.figure || '', look: info.look || {} },
        audio: {
          enabled: info.soundEnabled !== false,
          volume: typeof info.soundVolume === 'number' && Number.isFinite(info.soundVolume) ? info.soundVolume : 0.85,
        },
      };
    } catch {
      return {};
    }
  }

  setFxMode(mode: PetFxMode): void {
    const next: PetFxMode = mode === 'off' || mode === '2d' ? mode : 'full';
    if (this.fxMode === next) return;
    this.fxMode = next;
    this.runtimeManifest = null;
    if (next === 'off') {
      this.prehideNextLoad = false;
      this.closeAllClients();
    }
    this.onManifestChangeCb?.(this.getTransitionManifest());
  }

  getFxMode(): PetFxMode {
    return this.fxMode;
  }

  /** 动态开关彩蛋随机抽选（零重启即时通过 SSE 同步至 `/pet`，并按 `weight: 0` 刷新上报清单以保留显式指定）。 */
  setEasterEggEnabled(enabled: boolean): void {
    const next = Boolean(enabled);
    if (this.easterEggEnabled === next) return;
    this.easterEggEnabled = next;
    if (this.clients.size > 0) {
      this.broadcastCommand({ action: 'set-config', easterEggEnabled: next });
    }
    this.onManifestChangeCb?.(this.getTransitionManifest());
  }

  isEasterEggEnabled(): boolean {
    return this.easterEggEnabled;
  }

  /** 将用户「不出现在截图和录屏里」设置实时同步到 `/pet`，已开启时截屏可直接跳过 DOM 瞬隐。 */
  syncUserHideFromCapture(hideFromCapture: boolean): void {
    if (this.clients.size > 0) {
      this.broadcastCommand({ action: 'set-config', hideFromCapture: Boolean(hideFromCapture) });
    }
  }

  /** 返回本机所有可用传送特效元信息（优先采用 `/pet` 页面实时上报，未开窗时回退静态扫描）。 */
  getTransitionManifest(): WireTransitionManifestEntry[] {
    if (this.fxMode === 'off') return [];
    const applyEasterEggPolicy = (entry: WireTransitionManifestEntry): WireTransitionManifestEntry => {
      if (!this.easterEggEnabled && entry.easterEgg === true) {
        return { ...entry, weight: 0 };
      }
      return { ...entry };
    };
    if (this.runtimeManifest && this.runtimeManifest.length > 0) {
      return this.runtimeManifest.map(applyEasterEggPolicy);
    }
    const list: WireTransitionManifestEntry[] = [];
    for (const s of this.listPluginScripts('transitions')) {
      try {
        const metas = parseStaticTransitionMetas(readFileSync(s.filePath, 'utf8'));
        for (const meta of metas) list.push(applyEasterEggPolicy(meta));
      } catch { /* ignore */ }
    }
    return list;
  }

  /** 扫描独立渲染引擎目录 `web/engines/*.js`。 */
  listEngineScripts(): Array<{ name: string; filePath: string }> {
    const dir = join(BUILTIN_WEB_DIR, 'engines');
    if (!existsSync(dir)) return [];
    try {
      return readdirSync(dir)
        .filter((name) => SAFE_JS_FILE.test(name))
        .sort((a, b) => a.localeCompare(b))
        .map((name) => ({ name, filePath: join(dir, name) }));
    } catch {
      return [];
    }
  }

  /** 扫描指定子目录（`transitions` 或 `effects`）下的全部 `.js` 文件，优先级：内置 < 插件 < 用户目录。 */
  listPluginScripts(kind: 'transitions' | 'effects'): Array<{ name: string; filePath: string }> {
    const byName = new Map<string, string>();
    const dirs = [join(BUILTIN_WEB_DIR, kind)];
    for (const extra of this.extraFxDirs) dirs.push(join(extra, kind));
    if (this.userFxDir) dirs.push(join(this.userFxDir, kind));
    for (const dir of dirs) {
      if (!existsSync(dir)) continue;
      try {
        for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
          if (entry.isFile() && SAFE_JS_FILE.test(entry.name)) {
            byName.set(entry.name, join(dir, entry.name));
          } else if (entry.isDirectory() && /^p_[A-Za-z0-9._-]+$/.test(entry.name)) {
            const nsDir = join(dir, entry.name);
            try {
              for (const sub of readdirSync(nsDir).sort()) {
                if (!SAFE_JS_FILE.test(sub)) continue;
                byName.set(`${entry.name}/${sub}`, join(nsDir, sub));
              }
            } catch { /* ignore unreadable plugin ns dir */ }
          }
        }
      } catch { /* ignore unreadable dir */ }
    }
    return [...byName.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([name, filePath]) => ({ name, filePath }));
  }

  private static readonly CORE_SCRIPTS = [
    'fx-core.js',
    'fx-canvas.js',
    'fx-capture.js',
    'fx-scheduler.js',
    'fx-bus.js',
    'pet-action-scheduler.js',
  ] as const;

  private resolveStaticScript(pathname: string): string | null {
    const coreMatch = pathname.match(/^\/edge\/core\/([A-Za-z0-9._-]+\.js)$/);
    if (coreMatch && (PetTransitionController.CORE_SCRIPTS as readonly string[]).includes(coreMatch[1])) {
      return join(BUILTIN_WEB_DIR, 'core', coreMatch[1]);
    }
    if (pathname === '/edge/pet-transition.js') return join(BUILTIN_WEB_DIR, 'pet-transition.js');
    if (pathname === '/edge/pet-effects.js') return join(BUILTIN_WEB_DIR, 'pet-effects.js');
    if (pathname === '/edge/pet-frame-capture.js') return join(BUILTIN_WEB_DIR, 'pet-frame-capture.js');
    const engineMatch = pathname.match(/^\/edge\/engines\/([A-Za-z0-9._-]+\.js)$/);
    if (engineMatch) {
      const found = this.listEngineScripts().find((s) => s.name === engineMatch[1]);
      return found?.filePath ?? null;
    }
    const match = pathname.match(/^\/edge\/(transitions|effects)\/((?:p_[A-Za-z0-9._-]+\/)?[A-Za-z0-9._-]+\.js)$/);
    if (!match) return null;
    const kind = match[1] as 'transitions' | 'effects';
    const filename = match[2];
    const found = this.listPluginScripts(kind).find((s) => s.name === filename);
    return found?.filePath ?? null;
  }

  private buildBootScript(): string {
    const userHideFromCapture = Boolean(this.getAppearanceCb?.().hideFromCapture);
    const parts = [
      `window.__coopanionScreenSnapToken=${JSON.stringify(this.screenSnapToken)};`,
      `window.__coopanionFxEasterEgg=${this.easterEggEnabled ? 'true' : 'false'};`,
      `window.__coopanionUserHideFromCapture=${userHideFromCapture ? 'true' : 'false'};`,
    ];
    if (this.fxMode === '2d') {
      parts.push('window.__coopanionRenderCapabilities={"2d":true,webgl:false,webgl2:false,webgpu:false};');
    }
    return parts.join('\n');
  }

  private buildInjectedTags(): string {
    if (this.fxMode === 'off') return '';
    const prehideTag = this.prehideNextLoad
      ? '<style id="coopanion-edge-prehide">#figureLayer,#bubble{opacity:0!important;visibility:hidden!important;}</style>'
      : '';
    if (this.prehideNextLoad) this.prehideNextLoad = false;

    const engineScripts = this.fxMode === '2d'
      ? this.listEngineScripts().filter((s) => s.name !== 'webgl2.js')
      : this.listEngineScripts();

    // 严禁注入内联 <script>：上游 PAGE_CSP 为 `default-src 'self'`，仅放行同源外链脚本；
    // `/edge/boot.js` 放在最前并带 defer，确保按序早于 core/fx-*.js / pet-transition.js 执行。
    const tags = [
      prehideTag,
      '<script src="/edge/boot.js" defer></script>',
      ...PetTransitionController.CORE_SCRIPTS.map(
        (name) => `<script src="/edge/core/${encodeURIComponent(name)}" defer></script>`,
      ),
      ...engineScripts.map(
        (s) => `<script src="/edge/engines/${encodeURIComponent(s.name)}" defer></script>`,
      ),
      '<script src="/edge/pet-transition.js" defer></script>',
      ...this.listPluginScripts('transitions').map(
        (s) => `<script src="/edge/transitions/${encodeURIComponent(s.name)}" defer></script>`,
      ),
      '<script src="/edge/pet-effects.js" defer></script>',
      ...this.listPluginScripts('effects').map(
        (s) => `<script src="/edge/effects/${encodeURIComponent(s.name)}" defer></script>`,
      ),
    ];
    return tags.filter(Boolean).join('');
  }

  attachToWorld(world: unknown): boolean {
    const petServer = (world as { server?: { http?: Server | null; server?: Server | null } } | null)?.server;
    const httpServer = petServer?.http ?? petServer?.server;
    if (!httpServer || typeof httpServer.prependListener !== 'function') {
      return false;
    }
    if (this.attachedServer === httpServer) return true;
    this.detach();

    const isLoopbackHost = (host: string): boolean =>
      host === '127.0.0.1' || host === 'localhost' || host === '[::1]';

    const isLoopbackEdgeRequestAllowed = (
      req: IncomingMessage,
      opts: { requireSameOriginFetch?: boolean; allowSandboxedScript?: boolean } = {},
    ): boolean => {
      const hostHeader = typeof req.headers.host === 'string' ? req.headers.host.trim() : '';
      let parsedHost: URL | null = null;
      if (hostHeader) {
        try {
          parsedHost = new URL(`http://${hostHeader}`);
        } catch {
          return false;
        }
        if (!isLoopbackHost(parsedHost.hostname.toLowerCase())) {
          return false;
        }
      }
      const secFetchSite = typeof req.headers['sec-fetch-site'] === 'string'
        ? req.headers['sec-fetch-site'].trim().toLowerCase()
        : '';
      const secFetchDest = typeof req.headers['sec-fetch-dest'] === 'string'
        ? req.headers['sec-fetch-dest'].trim().toLowerCase()
        : '';
      if (secFetchSite) {
        if (opts.requireSameOriginFetch) {
          if (secFetchSite !== 'same-origin') return false;
        } else if (secFetchSite === 'cross-site') {
          // `/figure-frame` 运行在 `sandbox="allow-scripts"` 不透明源（origin='null'）下，
          // 其 `<script src="/edge/pet-frame-capture.js">` 在 Chromium 中会携带
          // `Sec-Fetch-Site: cross-site` + `Sec-Fetch-Dest: script`，此处仅对只读抓帧/滤镜桥脚本放行。
          if (!(opts.allowSandboxedScript && req.method === 'GET' && secFetchDest === 'script')) {
            return false;
          }
        }
      }
      const originHeader = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : '';
      if (originHeader) {
        try {
          const parsedOrigin = new URL(originHeader);
          if (!isLoopbackHost(parsedOrigin.hostname.toLowerCase())) {
            return false;
          }
          if (parsedHost) {
            const originPort = parsedOrigin.port || (parsedOrigin.protocol === 'https:' ? '443' : '80');
            const hostPort = parsedHost.port || '80';
            if (originPort !== hostPort) return false;
          }
        } catch {
          return false;
        }
      }
      return true;
    };

    const handler = (req: IncomingMessage, res: ServerResponse): boolean => {
      const rawUrl = req.url || '/';
      const qIdx = rawUrl.indexOf('?');
      const pathname = qIdx >= 0 ? rawUrl.slice(0, qIdx) : rawUrl;

      if (
        pathname.startsWith('/edge/')
        && !isLoopbackEdgeRequestAllowed(req, {
          requireSameOriginFetch: pathname === '/edge/boot.js',
          allowSandboxedScript: pathname === '/edge/pet-frame-capture.js',
        })
      ) {
        res.writeHead(403, {
          'content-type': 'text/plain; charset=utf-8',
          'cache-control': 'no-store',
        });
        res.end('Forbidden');
        return true;
      }

      if (req.method === 'GET') {
        if (pathname === '/edge/boot.js') {
          res.writeHead(200, {
            'content-type': 'text/javascript; charset=utf-8',
            'cache-control': 'no-store',
          });
          res.end(this.buildBootScript());
          return true;
        }
        const scriptPath = this.resolveStaticScript(pathname);
        if (scriptPath && existsSync(scriptPath)) {
          try {
            const content = readFileSync(scriptPath);
            res.writeHead(200, {
              'content-type': 'text/javascript; charset=utf-8',
              'cache-control': 'no-cache',
            });
            res.end(content);
          } catch {
            res.writeHead(503, { 'content-type': 'text/plain; charset=utf-8' });
            res.end('Script temporarily busy');
          }
          return true;
        }
        if (pathname.startsWith('/edge/assets/')) {
          const rawRel = pathname.slice('/edge/assets/'.length);
          let decodedRel = '';
          try {
            decodedRel = rawRel.split('/').map((seg) => decodeURIComponent(seg)).join('/');
          } catch {
            res.writeHead(400).end('Invalid Asset Path');
            return true;
          }
          const found = this.resolveAssetFile(decodedRel);
          if (found) {
            try {
              const content = readFileSync(found.filePath);
              res.writeHead(200, {
                'content-type': found.mime,
                'cache-control': 'no-cache',
              });
              res.end(content);
            } catch {
              res.writeHead(503, { 'content-type': 'text/plain; charset=utf-8' });
              res.end('Asset temporarily busy');
            }
            return true;
          }
          res.writeHead(404).end('Asset Not Found');
          return true;
        }
        if (pathname === '/edge/screen-snap') {
          const reqToken = typeof req.headers['x-coopanion-snap-token'] === 'string'
            ? req.headers['x-coopanion-snap-token'].trim()
            : '';
          if (!reqToken || reqToken !== this.screenSnapToken) {
            res.writeHead(403, { 'cache-control': 'no-store' });
            res.end('Forbidden');
            return true;
          }
          const sp = new URLSearchParams(qIdx >= 0 ? rawUrl.slice(qIdx + 1) : '');
          const rawScale = Number(sp.get('scale'));
          const scale = Number.isFinite(rawScale) ? Math.max(0.25, Math.min(1.0, rawScale)) : 0.5;
          const hideOverlay = sp.get('hide') !== '0';
          const rawTimeout = Number(sp.get('timeout'));
          const timeoutMs = Number.isFinite(rawTimeout) ? Math.max(100, Math.min(1500, Math.round(rawTimeout))) : 380;
          const wx = Number(sp.get('wx'));
          const wy = Number(sp.get('wy'));
          const ww = Number(sp.get('ww'));
          const wh = Number(sp.get('wh'));
          const rect: ScreenSnapRect | undefined =
            sp.has('wx')
            && sp.has('wy')
            && sp.has('ww')
            && sp.has('wh')
            && Number.isFinite(wx)
            && Number.isFinite(wy)
            && Number.isFinite(ww)
            && Number.isFinite(wh)
            && ww >= 4
            && wh >= 4
              ? { x: wx, y: wy, width: ww, height: wh }
              : undefined;

          void this.screenSnapProvider
            .capture({ scale, hideOverlay, timeoutMs, ...(rect ? { rect } : {}) })
            .then((snap) => {
              if (res.writableEnded || res.destroyed) return;
              if (!snap || snap.body.length === 0) {
                res.writeHead(204, { 'cache-control': 'no-store' });
                res.end();
                return;
              }
              res.writeHead(200, {
                'content-type': snap.contentType,
                'content-length': String(snap.body.length),
                'cache-control': 'no-store',
                'x-snap-width': String(snap.width),
                'x-snap-height': String(snap.height),
              });
              res.end(snap.body);
            })
            .catch(() => {
              if (res.writableEnded || res.destroyed) return;
              res.writeHead(204, { 'cache-control': 'no-store' });
              res.end();
            });
          return true;
        }
      }

      if (pathname === '/edge/pet-transition/stream' && req.method === 'GET') {
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache',
          connection: 'keep-alive',
        });
        res.write(': ok\n\n');
        this.clients.add(res);
        this.clientEpoch += 1;
        try {
          this.onClientConnectCb?.();
        } catch { /* ignore */ }
        req.on('close', () => {
          this.clients.delete(res);
        });
        return true;
      }

      if (pathname === '/edge/pet-transition/manifest' && req.method === 'POST') {
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => {
          if (chunks.length < 16) chunks.push(c);
        });
        req.on('end', () => {
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
              transitions?: unknown[];
            };
            if (Array.isArray(parsed.transitions)) {
              const cleaned: WireTransitionManifestEntry[] = [];
              for (const item of parsed.transitions) {
                if (!item || typeof item !== 'object') continue;
                const rec = item as Record<string, unknown>;
                const id = typeof rec.id === 'string' ? rec.id.trim() : '';
                if (!id) continue;
                const scenes = Array.isArray(rec.scenes)
                  ? rec.scenes.filter((s): s is 'perch' | 'transfer' => s === 'perch' || s === 'transfer')
                  : undefined;
                const renderer = normalizeRenderer(rec.renderer);
                const fallbackEffectId = normalizeFallbackIds(rec.fallbackEffectId);
                cleaned.push({
                  id,
                  weight: typeof rec.weight === 'number' && Number.isFinite(rec.weight) ? rec.weight : 0,
                  ...(scenes && scenes.length > 0 ? { scenes } : {}),
                  ...(rec.syncMode === 'parallel' || rec.syncMode === 'serial' ? { syncMode: rec.syncMode } : {}),
                  ...(typeof rec.durationMs === 'number' && Number.isFinite(rec.durationMs) && rec.durationMs > 0
                    ? { durationMs: Math.round(rec.durationMs) }
                    : {}),
                  ...(typeof rec.prepareTimeoutMs === 'number' && Number.isFinite(rec.prepareTimeoutMs) && rec.prepareTimeoutMs > 0
                    ? { prepareTimeoutMs: Math.round(rec.prepareTimeoutMs) }
                    : {}),
                  ...(renderer ? { renderer } : {}),
                  ...(fallbackEffectId ? { fallbackEffectId } : {}),
                  ...(typeof rec.supported === 'boolean' ? { supported: rec.supported } : {}),
                  ...(rec.easterEgg === true ? { easterEgg: true } : {}),
                });
              }
              if (cleaned.length > 0) {
                this.runtimeManifest = cleaned;
                this.onManifestChangeCb?.(this.getTransitionManifest());
              }
            }
          } catch { /* ignore invalid manifest */ }
          res.writeHead(204);
          res.end();
        });
        return true;
      }

      if (pathname === '/edge/pet-transition/act' && req.method === 'POST') {
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => {
          if (chunks.length < 8) chunks.push(c);
        });
        req.on('end', () => {
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { actions?: unknown };
            const actions = Array.isArray(parsed.actions)
              ? parsed.actions.filter((a): a is string => typeof a === 'string' && a.trim().length > 0)
              : [];
            if (actions.length > 0) {
              void this.onActRequestCb?.(actions);
            }
          } catch { /* ignore */ }
          res.writeHead(204);
          res.end();
        });
        return true;
      }

      if (pathname === '/edge/pet-transition/preview' && req.method === 'POST') {
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => {
          if (chunks.length < 8) chunks.push(c);
        });
        req.on('end', () => {
          void (async () => {
            try {
              const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Omit<TransitionPlayCommand, 'action'>;
              const ackRes = await this.previewTransition(parsed);
              res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify({ ok: true, ...ackRes }));
            } catch (err) {
              res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }));
            }
          })();
        });
        return true;
      }

      if (pathname === '/edge/pet-transition/ack' && req.method === 'POST') {
        const parsed = new URL(rawUrl, 'http://127.0.0.1');
        const id = parsed.searchParams.get('id') || '';
        const rawX = parsed.searchParams.get('x');
        const rawY = parsed.searchParams.get('y');
        const rawEffectId = parsed.searchParams.get('effectId');
        const rawDurationMs = parsed.searchParams.get('durationMs');
        const rawSyncMode = parsed.searchParams.get('syncMode');
        const rawPrepareTimeoutMs = parsed.searchParams.get('prepareTimeoutMs');
        const xNum = rawX !== null ? Number(rawX) : Number.NaN;
        const yNum = rawY !== null ? Number(rawY) : Number.NaN;
        const durNum = rawDurationMs !== null ? Number(rawDurationMs) : Number.NaN;
        const prepNum = rawPrepareTimeoutMs !== null ? Number(rawPrepareTimeoutMs) : Number.NaN;
        const pending = this.pendingAcks.get(id);
        if (pending) {
          clearTimeout(pending.timer);
          this.pendingAcks.delete(id);
          pending.resolve({
            ...(Number.isFinite(xNum) ? { x: xNum } : {}),
            ...(Number.isFinite(yNum) ? { y: yNum } : {}),
            ...(rawEffectId ? { effectId: rawEffectId } : {}),
            ...(Number.isFinite(durNum) && durNum > 0 ? { durationMs: durNum } : {}),
            ...(rawSyncMode === 'parallel' || rawSyncMode === 'serial' ? { syncMode: rawSyncMode } : {}),
            ...(Number.isFinite(prepNum) && prepNum > 0 ? { prepareTimeoutMs: prepNum } : {}),
          });
        }
        res.writeHead(204);
        res.end();
        return true;
      }

      // 仅对 `/pet` 与 `/figure-frame` HTML 响应体注入同源特效/抓帧脚本（不拦截任何上游 /web/*.js）
      const isPetHtml = (pathname === '/pet' || pathname === '/pet.html') && req.method === 'GET';
      const isFigureFrameHtml = pathname === '/figure-frame' && req.method === 'GET';
      if (isPetHtml || isFigureFrameHtml) {
        const origWriteHead = res.writeHead.bind(res);
        const origEnd = res.end.bind(res);
        const origSetHeader = res.setHeader.bind(res);
        let isHtml = true;

        res.setHeader = ((name: string, value: number | string | readonly string[]) => {
          if (name.toLowerCase() === 'content-length') return res;
          if (name.toLowerCase() === 'content-type' && !String(value).includes('text/html')) isHtml = false;
          return origSetHeader(name, value);
        }) as ServerResponse['setHeader'];

        res.writeHead = ((statusCode: number, ...args: unknown[]) => {
          const headersArg = typeof args[0] === 'object' ? args[0] : typeof args[1] === 'object' ? args[1] : null;
          if (headersArg && typeof headersArg === 'object') {
            const clean: Record<string, unknown> = {};
            for (const [k, v] of Object.entries(headersArg as Record<string, unknown>)) {
              if (k.toLowerCase() === 'content-length') continue;
              if (k.toLowerCase() === 'content-type' && !String(v).includes('text/html')) isHtml = false;
              clean[k] = v;
            }
            if (typeof args[0] === 'object') args[0] = clean;
            else if (typeof args[1] === 'object') args[1] = clean;
          }
          return (origWriteHead as (...a: unknown[]) => ServerResponse)(statusCode, ...args);
        }) as ServerResponse['writeHead'];

        res.end = ((chunk?: unknown, ...rest: unknown[]) => {
          if (isHtml && (typeof chunk === 'string' || Buffer.isBuffer(chunk))) {
            const html = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : chunk;
            if (this.fxMode !== 'off' && isPetHtml && html.includes('</body>') && !html.includes('/edge/pet-transition.js')) {
              const injected = html.replace('</body>', `${this.buildInjectedTags()}</body>`);
              return (origEnd as (...a: unknown[]) => ServerResponse)(Buffer.from(injected, 'utf8'));
            }
            if (this.fxMode !== 'off' && isFigureFrameHtml && html.includes('</body>') && !html.includes('/edge/pet-frame-capture.js')) {
              const injected = html.replace('</body>', '<script src="/edge/pet-frame-capture.js" defer></script></body>');
              return (origEnd as (...a: unknown[]) => ServerResponse)(Buffer.from(injected, 'utf8'));
            }
          }
          return (origEnd as (...a: unknown[]) => ServerResponse)(chunk, ...rest);
        }) as ServerResponse['end'];
      }
      return false;
    };

    const existing = httpServer.listeners('request') as Array<(req: IncomingMessage, res: ServerResponse) => void>;
    httpServer.removeAllListeners('request');
    const wrapped = (req: IncomingMessage, res: ServerResponse): void => {
      if (handler(req, res) || res.writableEnded || res.headersSent) return;
      for (const fn of existing) {
        fn.call(httpServer, req, res);
      }
    };
    httpServer.on('request', wrapped);
    this.attachedServer = httpServer;
    this.listener = wrapped;
    this.scriptSignatures = this.snapshotScriptSignatures();
    this.startScriptWatchers();
    return true;
  }

  detach(): void {
    this.stopScriptWatchers();
    for (const c of this.clients) {
      try { c.end(); } catch { /* ignore */ }
    }
    this.clients.clear();
    for (const p of this.pendingAcks.values()) {
      clearTimeout(p.timer);
      p.resolve({});
    }
    this.pendingAcks.clear();
    this.attachedServer = null;
    this.listener = null;
  }

  hasConnectedClient(): boolean {
    return this.clients.size > 0;
  }

  getClientEpoch(): number {
    return this.clientEpoch;
  }

  /** 关窗重开前主动清空旧窗口残留的 SSE 连接，避免新入场命令误发给正在销毁的旧页面。 */
  closeAllClients(): void {
    for (const c of this.clients) {
      try { c.end(); } catch { /* ignore */ }
    }
    this.clients.clear();
  }

  /** 标记下一次 `/pet` HTML 加载时先隐藏桌宠本体与气泡，避免传送入场前闪现或从天上掉落。 */
  prepareTeleportIn(enabled = true): void {
    this.prehideNextLoad = this.fxMode === 'off' ? false : enabled;
  }

  private async dispatch(cmd: TransitionPlayCommand, timeoutMs: number): Promise<TransitionAckResult> {
    if (this.clients.size === 0) return {};
    const id = cmd.id || randomUUID().slice(0, 12);
    const payload = `data: ${JSON.stringify({ ...cmd, id })}\n\n`;
    return new Promise<TransitionAckResult>((resolve) => {
      const timer = setTimeout(() => {
        this.pendingAcks.delete(id);
        resolve({});
      }, timeoutMs);
      timer.unref?.();
      this.pendingAcks.set(id, { resolve, timer });
      for (const client of this.clients) {
        try {
          client.write(payload);
        } catch {
          this.clients.delete(client);
        }
      }
    });
  }

  /** 统一握手期资源预加载（可选同时等待桌宠落地，并并发预热 shaders/images/audio/palette/screenCapture）。 */
  async prepare(opts: {
    transferId?: string;
    effectId?: string;
    phase?: 'in' | 'out' | 'perch';
    waitLanded?: boolean;
    params?: FxParams;
    timeoutMs?: number;
  } = {}): Promise<TransitionAckResult> {
    if (this.fxMode === 'off') return {};
    const timeoutMs = opts.timeoutMs ?? 3500;
    const ctxFields = this.buildRuntimeContextFields();
    const safeParams = sanitizeFxParams(opts.params);
    return this.dispatch(
      {
        ...ctxFields,
        action: 'prepare',
        ...(opts.transferId ? { transferId: opts.transferId } : {}),
        ...(opts.effectId ? { effectId: opts.effectId } : {}),
        ...(opts.phase ? { phase: opts.phase } : {}),
        ...(opts.waitLanded ? { waitLanded: true } : {}),
        ...(safeParams ? { params: safeParams } : {}),
        timeoutMs,
      },
      timeoutMs + 1200,
    );
  }

  /** 取消握手期预加载缓存并释放临时屏幕快照。 */
  async cancelPrepare(transferId?: string): Promise<void> {
    if (this.fxMode === 'off' || this.clients.size === 0) return;
    await this.dispatch(
      {
        action: 'cancel-prepare',
        ...(transferId ? { transferId } : {}),
      },
      500,
    );
  }

  /** 返回当前启动期随机生成的 `/edge/screen-snap` 鉴权令牌（供测试与诊断读取）。 */
  getScreenSnapToken(): string {
    return this.screenSnapToken;
  }

  /** 替换屏幕背景快照提供者（用于跨平台扩展或单元测试注入）。 */
  setScreenSnapProvider(provider: ScreenSnapProvider): void {
    this.screenSnapProvider = provider;
  }

  /** Leader 端本地决策：按当前形象/配色/服装、冷却与对端可用列表抽选多端特效，并可融合触发源端后台预热。 */
  async selectEffect(opts: { peerEffectIds?: string[]; effectId?: string; runId?: string } = {}): Promise<TransitionAckResult> {
    if (this.fxMode === 'off') return {};
    if (this.clients.size > 0) {
      const ctxFields = this.buildRuntimeContextFields();
      const res = await this.dispatch(
        {
          action: 'select-effect',
          ...(opts.effectId ? { effectId: opts.effectId } : {}),
          ...(opts.peerEffectIds && opts.peerEffectIds.length > 0 ? { peerEffectIds: opts.peerEffectIds } : {}),
          ...(opts.runId ? { transferId: opts.runId } : {}),
          ...ctxFields,
        },
        1500,
      );
      if (res.effectId) return res;
    }
    // 页面未连接时回退用本机静态 manifest 抽选
    const list = this.getTransitionManifest();
    const allowedSet = opts.peerEffectIds && opts.peerEffectIds.length > 0 ? new Set(opts.peerEffectIds) : null;
    const pool = list.filter((e) => {
      if (e.supported === false) return false;
      if (allowedSet && !allowedSet.has(e.id)) return false;
      if (e.scenes && e.scenes.length > 0 && !e.scenes.includes('transfer')) return false;
      return true;
    });
    let chosen: WireTransitionManifestEntry | undefined;
    if (opts.effectId && opts.effectId.trim()) {
      chosen = pool.find((e) => e.id === opts.effectId!.trim());
    } else {
      const weighted = pool.filter((e) => (Number(e.weight) || 0) > 0);
      const total = weighted.reduce((s, e) => s + (Number(e.weight) || 0), 0);
      if (total > 0) {
        let r = Math.random() * total;
        for (const item of weighted) {
          r -= Number(item.weight) || 0;
          if (r <= 0) {
            chosen = item;
            break;
          }
        }
        chosen ??= weighted[weighted.length - 1];
      }
    }
    if (!chosen) return {};
    return {
      effectId: chosen.id,
      syncMode: chosen.syncMode ?? 'serial',
      ...(typeof chosen.durationMs === 'number' ? { durationMs: chosen.durationMs } : {}),
      ...(typeof chosen.prepareTimeoutMs === 'number' ? { prepareTimeoutMs: chosen.prepareTimeoutMs } : {}),
    };
  }

  /** 单机本地调试预览：在本机桌宠窗口试播指定特效的 `out` / `in` / `both`（不关窗）。 */
  async previewTransition(opts: Omit<TransitionPlayCommand, 'action'> = {}): Promise<TransitionAckResult> {
    if (this.fxMode === 'off') return {};
    const ctxFields = this.buildRuntimeContextFields();
    const estMs = opts.durationMs ?? 5000;
    const mode = opts.mode ?? 'both';
    const timeoutMs = (mode === 'both' ? estMs * 2 + 2000 : estMs + 2000) + 4000;
    return this.dispatch({ ...ctxFields, ...opts, action: 'preview', mode }, timeoutMs);
  }

  private estimateMaxTransitionDurationMs(explicitMs?: number, fallbackMs = 500, effectId?: string): number {
    if (typeof explicitMs === 'number' && Number.isFinite(explicitMs) && explicitMs > 0) {
      return Math.min(60_000, explicitMs);
    }
    const manifest = this.getTransitionManifest();
    if (effectId && effectId.trim()) {
      const hit = manifest.find((m) => m.id === effectId.trim());
      if (hit && typeof hit.durationMs === 'number' && Number.isFinite(hit.durationMs) && hit.durationMs > 0) {
        return Math.min(60_000, hit.durationMs);
      }
    }
    let maxMs = fallbackMs;
    for (const m of manifest) {
      if (typeof m.durationMs === 'number' && Number.isFinite(m.durationMs) && m.durationMs > maxMs) {
        maxMs = m.durationMs;
      }
    }
    return Math.min(60_000, maxMs);
  }

  /** 播放离场传送特效，支持传入 x/y、双端坐标与指定 effectId。 */
  async playTeleportOut(
    opts: number | Omit<TransitionPlayCommand, 'action'> = {},
    durationMs?: number,
  ): Promise<TransitionAckResult> {
    if (this.fxMode === 'off') return {};
    const norm: Omit<TransitionPlayCommand, 'action'> =
      typeof opts === 'number' ? { x: opts, ...(typeof durationMs === 'number' ? { durationMs } : {}) } : opts;
    if (this.clients.size === 0) return {};
    const explicitMs = typeof norm.durationMs === 'number' && norm.durationMs > 0 ? norm.durationMs : durationMs;
    const estMs = this.estimateMaxTransitionDurationMs(explicitMs, 480, norm.effectId);
    const delayMs = norm.startDelayMs ?? 0;
    const hasTrail = typeof norm.toX === 'number' || typeof norm.toY === 'number';
    const timeoutMs = Math.max(estMs + delayMs, hasTrail ? 2600 : 1200) + 4000;
    const ctxFields = this.buildRuntimeContextFields();
    const id = norm.id || randomUUID().slice(0, 12);
    const { params: rawParams, ...restNorm } = norm;
    const safeParams = sanitizeFxParams(rawParams);

    return this.dispatch(
      {
        ...ctxFields,
        ...restNorm,
        ...(safeParams ? { params: safeParams } : {}),
        id,
        action: 'teleport-out',
        ...(typeof explicitMs === 'number' && explicitMs > 0 ? { durationMs: explicitMs } : {}),
      },
      timeoutMs,
    );
  }

  /** 播放入场传送特效，支持传入 x/y、双端坐标与指定 effectId。 */
  async playTeleportIn(
    opts: number | Omit<TransitionPlayCommand, 'action'> = {},
    durationMs?: number,
  ): Promise<TransitionAckResult> {
    if (this.fxMode === 'off') return {};
    const norm: Omit<TransitionPlayCommand, 'action'> =
      typeof opts === 'number' ? { x: opts, ...(typeof durationMs === 'number' ? { durationMs } : {}) } : opts;
    const explicitMs = typeof norm.durationMs === 'number' && norm.durationMs > 0 ? norm.durationMs : durationMs;
    const estMs = this.estimateMaxTransitionDurationMs(explicitMs, 500, norm.effectId);
    const delayMs = norm.startDelayMs ?? 0;
    const ctxFields = this.buildRuntimeContextFields();
    const { params: rawParams, ...restNorm } = norm;
    const safeParams = sanitizeFxParams(rawParams);
    return this.dispatch(
      {
        ...ctxFields,
        ...restNorm,
        ...(safeParams ? { params: safeParams } : {}),
        action: 'teleport-in',
        ...(typeof explicitMs === 'number' && explicitMs > 0 ? { durationMs: explicitMs } : {}),
      },
      estMs + delayMs + 4000,
    );
  }

  /** 向已连接的 `/pet` 页面下发语义宠物动作指令（独立于视觉特效的 `pet-action` 通道）。 */
  dispatchPetAction(actionCmd: Record<string, unknown>): boolean {
    if (this.fxMode === 'off' || this.clients.size === 0) return false;
    const id = typeof actionCmd.id === 'string' && actionCmd.id.trim()
      ? actionCmd.id.trim()
      : randomUUID().slice(0, 12);
    const payload = `data: ${JSON.stringify({ ...actionCmd, id, action: 'pet-action' })}\n\n`;
    let sent = false;
    for (const client of this.clients) {
      try {
        client.write(payload);
        sent = true;
      } catch {
        this.clients.delete(client);
      }
    }
    return sent;
  }

  /** 向已连接的 `/pet` 页面下发通用视觉特效指令（`window.__coopanionFx.dispatch`）。 */
  dispatchFx(fxCmd: Record<string, unknown>): boolean {
    if (this.fxMode === 'off' || this.clients.size === 0) return false;
    const id = randomUUID().slice(0, 12);
    const payload = `data: ${JSON.stringify({ id, action: 'fx', cmd: fxCmd })}\n\n`;
    let sent = false;
    for (const client of this.clients) {
      try {
        client.write(payload);
        sent = true;
      } catch {
        this.clients.delete(client);
      }
    }
    return sent;
  }

  /** 参数化调用通用特效（支持插件传入 `params` 与 `wait: true` 等待本段演出结束）。 */
  async playFx(opts: PetFxPlayOptions): Promise<{ ok: boolean; id: string }> {
    const runId = typeof opts.id === 'string' && opts.id.trim() ? opts.id.trim() : `fx_${randomUUID().slice(0, 10)}`;
    if (this.fxMode === 'off') return { ok: true, id: runId };
    if (this.clients.size === 0) return { ok: false, id: runId };
    const ctxFields = this.buildRuntimeContextFields();
    const { params: rawParams, ...restOpts } = opts;
    const safeParams = sanitizeFxParams(rawParams);
    const fxCmd: Record<string, unknown> = {
      op: opts.op ?? 'preset',
      ...restOpts,
      ...(safeParams ? { params: safeParams } : {}),
      id: runId,
      ...(ctxFields.audio ? { audio: ctxFields.audio } : {}),
    };
    if (opts.wait) {
      const estMs = typeof opts.durationMs === 'number' && Number.isFinite(opts.durationMs) && opts.durationMs > 0
        ? Math.min(60_000, opts.durationMs)
        : 3000;
      await this.dispatch({ action: 'fx', cmd: fxCmd }, estMs + 4000);
      return { ok: true, id: runId };
    }
    const ok = this.dispatchFx(fxCmd);
    return { ok, id: runId };
  }

  async reset(): Promise<void> {
    this.prehideNextLoad = false;
    if (this.fxMode === 'off') return;
    await this.dispatch({ action: 'reset' }, 500);
  }
}
