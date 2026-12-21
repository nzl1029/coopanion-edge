import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import type { ServerResponse } from 'node:http';
import { createRequire, registerHooks } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { Language } from '../../../../vendor/cortico/src/core/language.ts';
import type { EventEnvelope, World, WorldHost } from '../../../../vendor/cortico/src/core/types.ts';
import { splitWorldConfig } from '../core/config-split.ts';
import type { EdgeGuidePet } from './edge-guide.ts';
import {
  deepMergeRecord,
  flattenDotPaths,
  normalizePetFxEasterEgg,
  normalizePetFxMode,
  setByDotPath,
  type PersistedEdgeState,
  type PetFxMode,
} from '../core/edge-state.ts';
import { PetTransitionController } from '../fx/pet-transition.ts';
import type { PetFxHost, PetWindowAdapter } from '../fx/pet-fx-host.ts';
import type { WireTransitionManifestEntry } from '../core/protocol.ts';
import type { ProxyWorldHost } from '../core/proxy-host.ts';

export interface PetPresenceCommand {
  visible: boolean;
  withEffect?: boolean;
  effectId?: string;
  targetX?: number;
  targetY?: number;
  durationMs?: number;
}

export interface PetPresenceOutcome {
  ok: boolean;
  x?: number;
  y?: number;
  effectId?: string;
  error?: string;
}

export interface DesktopPetHostOptions {
  dataDir: string;
  state: PersistedEdgeState;
  proxyHost: ProxyWorldHost;
  shouldMount: boolean;
  getLanguage: () => Language;
  isConnected: () => boolean;
  isGuideRunning: () => boolean;
  persistState: () => Promise<void>;
  scheduleCapabilitiesUpdate: () => void;
  triggerGuide: (force: boolean) => Promise<void>;
  pushLog: (line: string) => void;
  /** 本机修改了共享字段时推送到远端 Hub 广播给其他设备。 */
  onPushSharedConfig?: (worldId: string, sharedPatch: Record<string, unknown>) => void;
  /** 获取第三方 World 自主声明的共享字段集合。 */
  getDeclaredSharedFields?: (worldId: string) => ReadonlySet<string> | undefined;
  /** 可选外部注入的过渡/特效控制器（由 `entry.ts` 与 `PetFxHost` 共享，未传时内部自建）。 */
  transition?: PetTransitionController;
  petFxHost?: PetFxHost;
}

type MountedDesktopPet = World &
  EdgeGuidePet & {
    refresh?: () => void;
    openWindow?: () => void;
  };

const ADDRESS_SHIM_FLAG = Symbol.for('coopanion.edge.addressShimResolver');
const ADDRESS_SHIM_URL = new URL('./address-shim.ts', import.meta.url).href;
// Redirect upstream desktop-pet's pure `plainRemote` helper import without shipping the Agent provider package.
const LEGACY_ADDRESS_SPECIFIER = `${['cortico', 'provider', 'coo'].join('-')}/src/address.ts`;

/** Registers a module hook redirecting upstream desktop-pet's `plainRemote` import to the local zero-dependency shim. */
export function registerEdgeAddressResolver(): void {
  const g = globalThis as unknown as Record<symbol, unknown>;
  if (g[ADDRESS_SHIM_FLAG]) return;
  g[ADDRESS_SHIM_FLAG] = true;
  registerHooks({
    resolve(specifier, context, next) {
      if (specifier === LEGACY_ADDRESS_SPECIFIER) {
        return next(ADDRESS_SHIM_URL, context);
      }
      return next(specifier, context);
    },
  });
}

/**
 * 管理本机 `desktop-pet` World 的生命周期、配置组、静态 WebUI 资源、
 * 以服务端为准的云端共享配置同步，以及离线时的共享配置提醒气泡。
 */
export class DesktopPetHost {
  private readonly opts: DesktopPetHostOptions;
  private world: MountedDesktopPet | null = null;
  private worldHost: WorldHost | null = null;
  private remoteOpenAsk: { id: string; question: string; options: string[]; own: boolean } | null = null;
  private cfg: Record<string, unknown> | null = null;
  private webUiDir: string | null = null;
  private configGroupsFn: ((lang?: Language) => Array<{ id: string; owner: string; schema: Record<string, unknown> }>) | null = null;
  private lastOfflineSharedWarnAt = 0;
  private applyingCloudConfig = false;
  private pendingCloudFigureSync: { figureId: string; expiresAt: number } | null = null;
  private botDisplayName: string;
  private readonly transition: PetTransitionController;
  private presencePhase: 'absent' | 'appearing' | 'present' | 'disappearing' = 'absent';
  private petAbsentWindowAlive = false;
  private presenceSeq = 0;
  private readonly tempOverlayHolders = new Map<string, ReturnType<typeof setTimeout>>();
  private preparedTransfer: {
    transferId?: string;
    timer: ReturnType<typeof setTimeout>;
    prevRemember: unknown;
    prevPetX: unknown;
  } | null = null;

  constructor(opts: DesktopPetHostOptions) {
    this.opts = opts;
    const saved = opts.state.companionConfig?.botDisplayName;
    this.botDisplayName = typeof saved === 'string' && saved.trim() ? saved.trim() : 'Coo';
    this.transition = opts.transition ?? new PetTransitionController(opts.dataDir);
    this.transition.setFxMode(normalizePetFxMode(opts.state.petFxMode));
    this.transition.setEasterEggEnabled(normalizePetFxEasterEgg(opts.state.petFxEasterEgg));
    this.transition.onManifestChange(() => {
      this.opts.scheduleCapabilitiesUpdate();
    });
    this.transition.setAppearanceProvider(() => this.getCurrentAppearance());
    this.transition.onActRequest((actions) => this.playPetActions(actions));
    this.transition.onClientConnect(() => {
      if (!this.opts.petFxHost) return;
      for (const scene of this.opts.petFxHost.getAllScenes()) {
        this.transition.dispatchFx({ op: 'scene-upsert', scene });
      }
      if (this.petAbsentWindowAlive) {
        this.transition.dispatchFx({ op: 'pet-absent', absent: true });
      }
      const petSt = this.opts.petFxHost.getPetState();
      if (petSt.offsetX !== 0 || petSt.offsetY !== 0) {
        this.transition.dispatchFx({ op: 'pet-offset', dx: petSt.offsetX, dy: petSt.offsetY });
      }
    });
  }

  /** 读取本机桌宠当前形象、配色/服装、音量与防截屏设置，供特效外观匹配、音效播放与截屏跳过 DOM 瞬隐判断使用。 */
  getCurrentAppearance(): {
    figure: string;
    look: Record<string, unknown>;
    soundEnabled: boolean;
    soundVolume: number;
    hideFromCapture: boolean;
  } {
    const cfg = this.cfg ?? (this.opts.state.localWorldConfigs['desktop-pet'] as Record<string, unknown> | undefined);
    const rawSkin = cfg?.skin;
    let figure = 'coo';
    let look: Record<string, unknown> = {};
    if (rawSkin && typeof rawSkin === 'object' && !Array.isArray(rawSkin)) {
      const skinObj = rawSkin as Record<string, unknown>;
      if (typeof skinObj.figure === 'string' && skinObj.figure.trim()) {
        figure = skinObj.figure.trim();
      }
      for (const [k, v] of Object.entries(skinObj)) {
        if (k !== 'figure') look[k] = v;
      }
    } else if (typeof rawSkin === 'string' && rawSkin.trim()) {
      figure = rawSkin.trim();
      const looks = cfg?.looks && typeof cfg.looks === 'object' && !Array.isArray(cfg.looks)
        ? (cfg.looks as Record<string, unknown>)
        : {};
      const lookRaw = looks[figure];
      if (lookRaw && typeof lookRaw === 'object' && !Array.isArray(lookRaw)) {
        look = { ...(lookRaw as Record<string, unknown>) };
      }
    }
    const soundEnabled = cfg?.sound !== false;
    const soundsObj = cfg?.sounds && typeof cfg.sounds === 'object' && !Array.isArray(cfg.sounds)
      ? (cfg.sounds as Record<string, unknown>)
      : null;
    const pctVol = typeof soundsObj?.volume === 'number' && Number.isFinite(soundsObj.volume)
      ? soundsObj.volume / 100
      : null;
    const rawVol = pctVol !== null ? pctVol : 0.85;
    const winObj = cfg?.window && typeof cfg.window === 'object' && !Array.isArray(cfg.window)
      ? (cfg.window as Record<string, unknown>)
      : null;
    const hideFromCapture = winObj?.hideFromCapture === true;
    return {
      figure,
      look,
      soundEnabled,
      soundVolume: Math.max(0, Math.min(1, rawVol)),
      hideFromCapture,
    };
  }

  /** 零侵入调用上游 `pet_act` 播放前摇/入场时间轴动作与表情（未知词表项自动安全忽略）。 */
  private async playPetActions(actions: string[]): Promise<void> {
    if (!this.world || actions.length === 0) return;
    try {
      const actTool = this.world.tools?.().find((t) => t.name === 'pet_act');
      if (actTool) {
        const ac = new AbortController();
        const noop = () => {};
        const logger = {
          trace: noop,
          debug: noop,
          info: noop,
          warn: noop,
          error: noop,
          emit: noop,
          child: () => logger,
        };
        await actTool.handler(
          { actions },
          {
            role: 'edge-fx',
            log: logger,
            signal: ac.signal,
          },
        );
      }
    } catch { /* ignore unsupported action */ }
  }

  getTransitionManifest(): WireTransitionManifestEntry[] {
    return this.transition.getTransitionManifest();
  }

  async setPetFxMode(mode: PetFxMode): Promise<void> {
    const next = normalizePetFxMode(mode);
    if (this.transition.getFxMode() === next) return;
    this.transition.setFxMode(next);
    this.opts.pushLog(`[pet-fx] mode changed -> ${next}`);
    await this.reloadPetWindowIfVisible('reload_fx');
  }

  /** 动态开关彩蛋随机抽选（零重启即时生效）。 */
  setPetFxEasterEgg(enabled: boolean): void {
    const next = normalizePetFxEasterEgg(enabled);
    if (this.transition.isEasterEggEnabled() === next) return;
    this.transition.setEasterEggEnabled(next);
    this.opts.pushLog(`[pet-fx] easterEgg -> ${next}`);
  }

  /** 特效文件同步落盘后刷新清单并重新上报 Hub。 */
  reloadTransitionManifest(): void {
    this.transition.invalidateManifest();
  }

  /** 静态素材变更后通知前端失效对应缓存。 */
  invalidateAssets(files?: string[]): void {
    this.transition.invalidateAssets(files);
  }

  private clearPreparedTransfer(restoreConfig: boolean): void {
    if (!this.preparedTransfer) return;
    const prev = this.preparedTransfer;
    clearTimeout(prev.timer);
    this.preparedTransfer = null;
    if (restoreConfig) {
      void this.transition.cancelPrepare(prev.transferId);
      if (this.cfg) {
        this.cfg.rememberPosition = prev.prevRemember;
        this.cfg.petX = prev.prevPetX;
      }
    }
  }

  get canMount(): boolean {
    return this.opts.shouldMount;
  }

  getWorld(): MountedDesktopPet | null {
    return this.world;
  }

  getBotName(): string {
    return this.botDisplayName;
  }

  /** 动态更新本地桌宠显示的陪伴体名称（来源于远端 Core `/api/status` 的 `displayName`）。 */
  setBotName(name: string): void {
    const clean = name.trim();
    if (!clean || clean === this.botDisplayName) return;
    this.botDisplayName = clean;
    this.opts.state.companionConfig = {
      ...(this.opts.state.companionConfig ?? {}),
      botDisplayName: clean,
    };
    void this.opts.persistState();
    this.world?.refresh?.();
  }

  getUserName(): string {
    return typeof this.cfg?.user === 'string' ? this.cfg.user : '';
  }

  setUserName(name: string): void {
    if (this.cfg) this.cfg.user = name;
    this.opts.state.localWorldConfigs['desktop-pet'] = deepMergeRecord(
      this.opts.state.localWorldConfigs['desktop-pet'] ?? {},
      { user: name },
    );
    void this.opts.persistState();
    this.world?.refresh?.();
    this.pushSharedPatchIfNeeded('desktop-pet', { user: name });
    this.notifyOfflineSharedConfigEdit('desktop-pet', { user: name });
    this.opts.scheduleCapabilitiesUpdate();
  }

  async mount(opts?: { openWindow?: boolean }): Promise<void> {
    if (!this.opts.shouldMount) return;
    if (this.opts.state.localWorldConfigs['desktop-pet']?.enabled === false) return;
    try {
      const appRoot = resolve(fileURLToPath(new URL('../../../../', import.meta.url)));
      const runtimeLoader = [
        join(appRoot, 'build', 'cortico', 'src', 'extensions', 'runtime.ts'),
        join(appRoot, 'vendor', 'cortico', 'src', 'extensions', 'runtime.ts'),
      ].find((p) => existsSync(p));
      if (runtimeLoader) await import(pathToFileURL(runtimeLoader).href);
      registerEdgeAddressResolver();

      const petPkg = (await import('cortico-world-desktop-pet')) as unknown as {
        desktopPetDefinition: (assembly: Record<string, unknown>) => {
          id: string;
          label: string;
          defaults: () => Record<string, unknown>;
          create: (ctx: Record<string, unknown>) => World;
        };
        desktopPetConfigGroups?: (lang?: Language) => Array<{ id: string; owner: string; schema: Record<string, unknown> }>;
      };
      if (typeof petPkg.desktopPetConfigGroups === 'function') {
        this.configGroupsFn = petPkg.desktopPetConfigGroups;
      }

      const sharedDataDir = join(this.opts.dataDir, 'data');
      mkdirSync(sharedDataDir, { recursive: true });
      const petSecrets = new Map<string, string>();
      const def = petPkg.desktopPetDefinition({
        botName: () => this.botDisplayName,
        packRoots: () => [],
        controls: {
          paused: () => false,
          setPaused: () => { /* managed by remote Core */ },
          openSettings: (path?: string) => process.send?.({ type: 'companion:open', path: path ?? '' }),
          quit: () => process.send?.({ type: 'companion:quit' }),
          guide: () => { void this.opts.triggerGuide(true); },
        },
        onDesktopChange: (shown: boolean) => process.send?.({ type: 'companion:pet-shown', shown }),
        onClickThroughChange: (on: boolean) => process.send?.({ type: 'companion:click-through', on }),
        language: () => this.opts.getLanguage(),
      });

      const mergedCfg = deepMergeRecord(
        { ...def.defaults(), enabled: true },
        this.opts.state.localWorldConfigs['desktop-pet'] ?? {},
      );
      mergedCfg.enabled = true;
      const winSection =
        mergedCfg.window && typeof mergedCfg.window === 'object'
          ? (mergedCfg.window as Record<string, unknown>)
          : null;
      const cfgWindowEnabled = winSection ? winSection.enabled !== false : true;
      const wantOpenWindow = opts?.openWindow !== undefined ? opts.openWindow : cfgWindowEnabled;
      // 先暂缓自动开窗，待 PetServer 监听后挂入零侵入过渡层再经统一窗口闸门决定是否开窗，确保首个窗口即带 /edge/pet-transition.js
      if (winSection) winSection.enabled = false;
      this.cfg = mergedCfg;

      const world = def.create({
        cfg: mergedCfg,
        dataDir: sharedDataDir,
        workspaceDir: join(this.opts.dataDir, 'workspace'),
        botName: this.botDisplayName,
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai',
        log: {
          debug: () => {},
          info: (msg: string) => this.opts.pushLog(`[desktop-pet] ${msg}`),
          warn: (msg: string) => this.opts.pushLog(`[desktop-pet:warn] ${msg}`),
          error: (msg: string) => this.opts.pushLog(`[desktop-pet:err] ${msg}`),
        },
        persist: (patch: Record<string, unknown>) => {
          const prevSkin =
            mergedCfg.skin && typeof mergedCfg.skin === 'object'
              ? { ...(mergedCfg.skin as Record<string, unknown>) }
              : undefined;
          Object.assign(mergedCfg, deepMergeRecord(mergedCfg, patch));
          this.opts.state.localWorldConfigs['desktop-pet'] = deepMergeRecord(
            this.opts.state.localWorldConfigs['desktop-pet'] ?? {},
            patch,
          );
          void this.opts.persistState();
          this.pushSharedPatchIfNeeded('desktop-pet', patch);
          if (patch.skin && typeof patch.skin === 'object') {
            this.emitHeadlessManualFigureChangeIfNeeded(
              prevSkin,
              mergedCfg.skin && typeof mergedCfg.skin === 'object'
                ? (mergedCfg.skin as Record<string, unknown>)
                : undefined,
            );
          }
          this.notifyOfflineSharedConfigEdit('desktop-pet', patch);
          this.opts.scheduleCapabilitiesUpdate();
        },
        secret: (key: string) => petSecrets.get(key) ?? process.env[key] ?? '',
        storeSecret: (key: string, value: string) => { petSecrets.set(key, value); },
      }) as MountedDesktopPet;

      const resolvePetPkgRoot = (): string => {
        try {
          return dirname(createRequire(import.meta.url).resolve('cortico-world-desktop-pet/package.json'));
        } catch {
          return [
            join(appRoot, 'node_modules', 'cortico-world-desktop-pet'),
            join(appRoot, 'packages', 'cortico-world-desktop-pet'),
          ].find((p) => existsSync(join(p, 'package.json'))) ?? join(appRoot, 'packages', 'cortico-world-desktop-pet');
        }
      };
      const petPkgRoot = resolvePetPkgRoot();
      const petPromptDir = join(petPkgRoot, 'src');
      const preferredPrompt = join(petPromptDir, this.opts.getLanguage() === 'en' ? 'ENV_PROMPT.en.md' : 'ENV_PROMPT.md');
      const fallbackPrompt = join(petPromptDir, 'ENV_PROMPT.md');
      const staticEnvPrompt = existsSync(preferredPrompt)
        ? readFileSync(preferredPrompt, 'utf8')
        : existsSync(fallbackPrompt)
          ? readFileSync(fallbackPrompt, 'utf8')
          : undefined;

      this.worldHost = await this.opts.proxyHost.mountWorld(world, { label: def.label || '桌宠', staticEnvPrompt });
      this.world = world;
      const transitionAttached = this.transition.attachToWorld(world);
      if (!transitionAttached) {
        this.opts.pushLog(
          '[edge:error] failed to attach PetTransitionController to local desktop-pet http.Server; pet FX & transitions will be unavailable',
        );
      }
      if (winSection) winSection.enabled = cfgWindowEnabled;
      if (wantOpenWindow) {
        await this.openPetWindow('mount');
        this.presencePhase = 'present';
      } else {
        this.presencePhase = 'absent';
      }
      const candidateDist = join(petPkgRoot, 'dist');
      if (existsSync(join(candidateDist, 'webui.js'))) this.webUiDir = candidateDist;
      this.opts.pushLog(
        `[edge] mounted local desktop-pet world (pkg=${petPkgRoot}, webUi=${Boolean(this.webUiDir)}, transition=${transitionAttached})`,
      );
    } catch (err) {
      this.opts.pushLog(`[edge:warn] failed to mount local desktop-pet: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async unmount(): Promise<void> {
    for (const timer of this.tempOverlayHolders.values()) {
      clearTimeout(timer);
    }
    this.tempOverlayHolders.clear();
    this.transition.detach();
    if (!this.world) return;
    await this.opts.proxyHost.unmountWorld('desktop-pet').catch(() => {});
    this.world = null;
  }

  async restart(): Promise<{ ok: boolean; result: string }> {
    const hadWorld = Boolean(this.world);
    const wasOnDesktop = hadWorld ? this.getPetWindowState().onDesktop : undefined;
    await this.unmount();
    this.opts.state.localWorldConfigs['desktop-pet'] = {
      ...(this.opts.state.localWorldConfigs['desktop-pet'] ?? {}),
      enabled: true,
    };
    await this.opts.persistState();
    await this.mount({ openWindow: false });
    if (this.world && wasOnDesktop !== false) {
      await this.summonPet({ source: 'local_boot', withEffect: true });
    }
    return { ok: Boolean(this.world), result: this.world ? '本机桌宠已重启' : '本机桌宠重启失败' };
  }

  /** 收到 `server.welcome` 后按 Hub 权威归属确定性决定开窗或静默待命（无需盲等定时）。 */
  async reconcileWelcomePresence(mode?: 'single' | 'all', activePetDeviceId?: string): Promise<void> {
    if (!this.world) return;
    const winSection =
      this.cfg?.window && typeof this.cfg.window === 'object'
        ? (this.cfg.window as Record<string, unknown>)
        : null;
    if (winSection && winSection.enabled === false) return;
    const shouldShow = mode !== 'single' || !activePetDeviceId || activePetDeviceId === this.opts.state.deviceId;
    if (shouldShow) {
      if (this.presencePhase === 'absent') {
        await this.summonPet({ source: 'local_boot', withEffect: true });
      }
    } else if (this.presencePhase !== 'absent') {
      await this.handlePetPresence({ visible: false });
    }
  }

  /** 离线启动兜底：仅在无法连上 Hub 时，本地按配置走传送入场开窗。 */
  async ensureOfflineBootWindow(): Promise<void> {
    if (!this.world || this.opts.isConnected() || this.presencePhase !== 'absent') return;
    const winSection =
      this.cfg?.window && typeof this.cfg.window === 'object'
        ? (this.cfg.window as Record<string, unknown>)
        : null;
    if (winSection && winSection.enabled === false) return;
    await this.summonPet({ source: 'local_boot', withEffect: true });
  }

  getConfigGroups(): Array<Record<string, unknown>> {
    if (!this.cfg) return [];
    const flat = flattenDotPaths(this.cfg, 'worlds.desktop-pet');
    const groups = this.configGroupsFn?.(this.opts.getLanguage()) ?? [];
    if (groups.length > 0) {
      return groups.map((group) => ({ group, values: flat }));
    }
    return [
      { group: { id: 'world:desktop-pet', owner: 'world', schema: { type: 'object', title: '桌宠', properties: {} } }, values: flat },
      { group: { id: 'world:desktop-pet:sound', owner: 'world', schema: { type: 'object', title: '桌宠音效', properties: {} } }, values: flat },
    ];
  }

  saveConfigGroup(groupId: string, values: Record<string, unknown>): boolean {
    if (!groupId.startsWith('world:desktop-pet') || !this.cfg) return false;
    const prevSkin =
      this.cfg.skin && typeof this.cfg.skin === 'object'
        ? { ...(this.cfg.skin as Record<string, unknown>) }
        : undefined;
    const localStore = { ...(this.opts.state.localWorldConfigs['desktop-pet'] ?? {}) };
    const relPatch: Record<string, unknown> = {};
    for (const [fullKey, val] of Object.entries(values)) {
      const relKey = fullKey.startsWith('worlds.desktop-pet.') ? fullKey.slice('worlds.desktop-pet.'.length) : fullKey;
      if (!relKey) continue;
      setByDotPath(this.cfg, relKey, val);
      setByDotPath(localStore, relKey, val);
      setByDotPath(relPatch, relKey, val);
    }
    this.opts.state.localWorldConfigs['desktop-pet'] = localStore;
    void this.opts.persistState();
    this.world?.refresh?.();
    this.transition.syncUserHideFromCapture(this.getCurrentAppearance().hideFromCapture);
    this.pushSharedPatchIfNeeded('desktop-pet', relPatch);
    if (relPatch.skin && typeof relPatch.skin === 'object') {
      this.emitHeadlessManualFigureChangeIfNeeded(
        prevSkin,
        this.cfg.skin && typeof this.cfg.skin === 'object'
          ? (this.cfg.skin as Record<string, unknown>)
          : undefined,
      );
    }
    this.notifyOfflineSharedConfigEdit('desktop-pet', relPatch);
    this.opts.scheduleCapabilitiesUpdate();
    return true;
  }

  private pushSharedPatchIfNeeded(worldId: string, patch: Record<string, unknown>): void {
    if (this.applyingCloudConfig || !this.opts.isConnected() || !this.opts.onPushSharedConfig) return;
    const split = splitWorldConfig(worldId, patch, this.opts.getDeclaredSharedFields?.(worldId));
    if (!split.hasShared) return;
    this.opts.onPushSharedConfig(worldId, split.sharedPatch);
  }

  /** 调用桌宠自带的 `pet` 面板方法（`openWindow` / `hideWindow` / `closeWindow` / `state`）。 */
  private async invokePetPanel(method: string, args: unknown[] = []): Promise<unknown> {
    const decl = this.world?.webUi?.(this.opts.getLanguage());
    if (!decl?.invoke) return null;
    return decl.invoke('pet', method, args);
  }

  private getPetWindowState(): { connected: boolean; inWindow: boolean; onDesktop: boolean } {
    const raw = this.world?.petState?.() as { connected?: boolean; inWindow?: boolean; onDesktop?: boolean } | undefined;
    return {
      connected: Boolean(raw?.connected),
      inWindow: Boolean(raw?.inWindow),
      onDesktop: Boolean(raw?.onDesktop),
    };
  }

  /** 底层唯一关窗/隐窗闸门：统一处理 hideWindow、closeWindow 与 SSE 清理。 */
  private async closePetWindow(opts: { hideFirst?: boolean; closeClients?: boolean } = {}): Promise<void> {
    if (!this.world) return;
    if (opts.hideFirst) {
      await this.invokePetPanel('hideWindow');
    }
    await this.invokePetPanel('closeWindow');
    if (opts.closeClients) {
      this.transition.closeAllClients();
    }
  }

  /**
   * 底层唯一开窗闸门（全文件禁止其他位置直接调用 `openWindow`）：
   * - `prehide: true` 时在开窗前注入首帧隐藏样式（用于传送入场与 `ensureWindow` 预开隐藏窗）；
   * - `waitConnected: true` 时先关闭旧窗并等待新 `/pet` 页面的 SSE 客户端与 `petState().connected` 就绪。
   */
  private async openPetWindow(
    reason: 'mount' | 'reload_fx' | 'summon' | 'prepare_enter',
    opts: { prehide?: boolean; waitConnected?: boolean; seq?: number; timeoutMs?: number } = {},
  ): Promise<'opened' | 'superseded' | 'timeout'> {
    if (!this.world) return 'timeout';
    if (opts.prehide) {
      this.transition.prepareTeleportIn(true);
    }
    // 开窗后 `/pet` 页面首次加载当前已配置形象会上报一次 `onFigure`；若关窗期间已通过
    // 本机无头补发或云端同步切过形象，需抑制这次重连首帧的陈旧 `before !== shown` 误报
    // （加载失败 `kind: 'failed'` 与后续真实手动换装均不受影响）。
    this.armFigureSyncSuppressForCurrentSkin();
    const triggerOpen = async (): Promise<void> => {
      const invoked = await this.invokePetPanel('openWindow');
      if (invoked === null) {
        this.world?.openWindow?.();
      }
    };
    if (!opts.waitConnected) {
      await triggerOpen();
      return 'opened';
    }

    await this.closePetWindow({ closeClients: false });
    if (typeof opts.seq === 'number' && this.presenceSeq !== opts.seq) return 'superseded';
    // 清空旧窗口残留的 SSE 连接并记录 epoch，确保等到新窗口真实连上后再继续
    this.transition.closeAllClients();
    const prevEpoch = this.transition.getClientEpoch();
    await triggerOpen();
    const deadline = Date.now() + (opts.timeoutMs ?? 8_000);
    while (Date.now() < deadline) {
      if (typeof opts.seq === 'number' && this.presenceSeq !== opts.seq) return 'superseded';
      if (
        this.world?.petState?.().connected &&
        this.transition.hasConnectedClient() &&
        this.transition.getClientEpoch() > prevEpoch
      ) {
        return 'opened';
      }
      await new Promise((r) => setTimeout(r, 80));
    }
    if (typeof opts.seq === 'number' && this.presenceSeq !== opts.seq) return 'superseded';
    this.opts.pushLog(`[pet-window] openPetWindow(${reason}) timed out waiting for client connect`);
    return this.transition.hasConnectedClient() ? 'opened' : 'timeout';
  }

  /** 仅当桌宠当前真实显示在桌面时原地重载窗口；隐藏/离场状态绝不弹出，仅清理残留后台窗。 */
  private async reloadPetWindowIfVisible(reason: 'reload_fx'): Promise<void> {
    if (!this.world) return;
    if (this.presencePhase === 'appearing' || this.presencePhase === 'disappearing') return;
    const st = this.getPetWindowState();
    if (st.onDesktop) {
      await this.closePetWindow({ closeClients: true });
      await this.openPetWindow(reason);
      return;
    }
    if (st.connected || st.inWindow) {
      await this.closePetWindow({ closeClients: true });
    }
  }

  /** 当前尚未被回答的 `pet_ask` ID（覆盖跨设备同步与本机兜底，供对话页初始化与回答使用）。 */
  getRemoteOpenAskId(): string | null {
    return this.remoteOpenAsk?.id ?? null;
  }

  /** 判断上游本机 `desktop-pet` 实例当前是否仍持有同 ID 的活跃 `ask`（未被 `pet_say` 覆盖）。 */
  hasLocalActiveAsk(askId: string): boolean {
    const localAsk = (this.world as { ask?: { id?: string } | null } | null)?.ask;
    return Boolean(localAsk && localAsk.id === askId);
  }

  /**
   * 跟踪本机 `desktop-pet` 推送的事件以维持统一的 `pet_ask` 生命周期：
   * - `pet_say` 不再关闭未回答的提问；
   * - 仅在收到 `desktop-pet.answer`、新的 `pet_ask`、或用户主动发言（`message` / `speech`）时结单。
   */
  observeLocalEvent(ev?: EventEnvelope): void {
    if (!ev || ev.source !== 'desktop-pet') return;
    const m = (ev.meta ?? {}) as Record<string, unknown>;
    const chat = (this.world as { chat?: { broadcast?: (frame: unknown) => void } } | null)?.chat;
    if (ev.type === 'desktop-pet.self' && m.kind === 'ask' && typeof m.askId === 'string' && typeof m.question === 'string') {
      const options = Array.isArray(m.options)
        ? m.options.filter((o): o is string => typeof o === 'string')
        : [];
      this.remoteOpenAsk = { id: m.askId, question: m.question, options, own: m.own !== false };
      return;
    }
    if (ev.type === 'desktop-pet.answer' && typeof m.askId === 'string') {
      if (this.remoteOpenAsk?.id === m.askId) {
        this.remoteOpenAsk = null;
        chat?.broadcast?.({ t: 'ask', askId: null });
      }
      return;
    }
    if (ev.type === 'desktop-pet.message' || ev.type === 'desktop-pet.speech') {
      if (this.remoteOpenAsk) {
        this.remoteOpenAsk = null;
        chat?.broadcast?.({ t: 'ask', askId: null });
      }
    }
  }

  /** 从远端回填的对话历史中恢复最近一条尚未回答且未被用户新发言覆盖的 `pet_ask`（`pet_say` 不中断）。 */
  syncRemoteOpenAskFromHistory(events: readonly EventEnvelope[]): void {
    const answered = new Set<string>();
    let found: { id: string; question: string; options: string[]; own: boolean } | null = null;
    for (let i = events.length - 1; i >= 0; i--) {
      const ev = events[i];
      if (!ev || ev.source !== 'desktop-pet') continue;
      const m = (ev.meta ?? {}) as Record<string, unknown>;
      if (ev.type === 'desktop-pet.answer' && typeof m.askId === 'string') {
        answered.add(m.askId);
        continue;
      }
      if (ev.type === 'desktop-pet.message' || ev.type === 'desktop-pet.speech') {
        break;
      }
      if (ev.type === 'desktop-pet.self') {
        if (m.kind === 'ask' && typeof m.askId === 'string' && typeof m.question === 'string') {
          if (!answered.has(m.askId)) {
            const options = Array.isArray(m.options)
              ? m.options.filter((o): o is string => typeof o === 'string')
              : [];
            found = { id: m.askId, question: m.question, options, own: m.own !== false };
          }
          break;
        }
      }
    }
    this.remoteOpenAsk = found;
  }

  /** 在本机对话页回答由其他设备发起的 `pet_ask`，将 `desktop-pet.answer` 推送到远端大脑并更新本机对话页状态。 */
  async answerRemoteAsk(msg: Record<string, unknown>): Promise<boolean> {
    const ask = this.remoteOpenAsk;
    if (!ask || typeof msg.askId !== 'string' || msg.askId !== ask.id) return false;
    const host = this.worldHost;
    if (!host) return false;

    const chat = (this.world as { chat?: { broadcast?: (frame: unknown) => void } } | null)?.chat;
    const userName = this.opts.state.companionConfig?.userName || '你';

    if (msg.dismissed === true) {
      this.remoteOpenAsk = null;
      chat?.broadcast?.({ t: 'ask', askId: null });
      const e = await host.pushEvent(
        {
          type: 'desktop-pet.answer',
          source: 'desktop-pet',
          senderKey: 'desktop-pet.answer',
          ts: new Date().toISOString(),
          text: `${userName} 关掉了问题「${ask.question}」`,
          meta: { askId: ask.id, dismissed: true },
        },
        { trigger: 'debounce' },
      );
      chat?.broadcast?.({ t: 'item', item: { kind: 'answer', cursor: e.cursor, ts: e.ts, askId: ask.id, dismissed: true } });
      return true;
    }

    const index = typeof msg.index === 'number' && ask.options[msg.index] !== undefined ? msg.index : null;
    const text = typeof msg.text === 'string' ? msg.text.trim().slice(0, 500) : '';
    if (index === null && !text) return false;

    this.remoteOpenAsk = null;
    chat?.broadcast?.({ t: 'ask', askId: null });

    const line = index !== null
      ? `${userName} 回答了「${ask.question}」：选了 ${index + 1}. ${ask.options[index]}`
      : `${userName} 回答了「${ask.question}」：${text}`;
    const meta: Record<string, unknown> = {
      askId: ask.id,
      ...(index !== null ? { index } : { text }),
    };
    const e = await host.pushEvent(
      {
        type: 'desktop-pet.answer',
        source: 'desktop-pet',
        senderKey: 'desktop-pet.answer',
        ts: new Date().toISOString(),
        text: line,
        meta,
      },
      { trigger: 'flush' },
    );
    chat?.broadcast?.({
      t: 'item',
      item: {
        kind: 'answer',
        cursor: e.cursor,
        ts: e.ts,
        askId: ask.id,
        ...(index !== null ? { index } : { text }),
      },
    });
    return true;
  }

  /** 将来自其他设备的对话事件静默推送到本机桌宠的对话页（不触发桌宠气泡或语音）。 */
  pushSilentChatSync(ev: {
    cursor: number;
    type: string;
    ts: string;
    text: string;
    meta?: Record<string, unknown>;
    blobs?: ReadonlyArray<{ handle: string; mime: string; name?: string }>;
  }): void {
    const chat = (this.world as { chat?: { broadcast?: (frame: unknown) => void } } | null)?.chat;
    const m = ev.meta ?? {};
    const isLocalOnlyMedia = m.localOnlyMedia === true;
    const base = { cursor: ev.cursor, ts: ev.ts };
    const images = isLocalOnlyMedia
      ? []
      : (ev.blobs ?? [])
          .filter((b) => typeof b.handle === 'string' && b.handle.length > 0 && b.mime.startsWith('image/'))
          .map((b) => ({ ref: b.handle, mime: b.mime, ...(b.name ? { name: b.name } : {}) }));
    let item: Record<string, unknown> | null = null;
    let askFrameId: string | null | undefined;
    if (ev.type === 'desktop-pet.message' || ev.type === 'desktop-pet.speech') {
      if (this.remoteOpenAsk) {
        this.remoteOpenAsk = null;
        askFrameId = null;
      }
      const text = typeof m.text === 'string' ? m.text : ev.text;
      const trimmed = (text ?? '').trim();
      const skipLocalOnlyPureMedia =
        isLocalOnlyMedia && (!trimmed || (ev.type === 'desktop-pet.speech' && trimmed === '[语音]'));
      if (!skipLocalOnlyPureMedia && (trimmed || images.length > 0)) {
        const via = ev.type === 'desktop-pet.speech' ? 'voice' : m.via === 'chat' ? 'chat' : 'bubble';
        item = { kind: 'user', ...base, via, text: text ?? '', ...(images.length > 0 ? { images } : {}) };
      }
    } else if (ev.type === 'desktop-pet.answer' && typeof m.askId === 'string') {
      if (this.remoteOpenAsk?.id === m.askId) {
        this.remoteOpenAsk = null;
        askFrameId = null;
      }
      item = {
        kind: 'answer',
        ...base,
        askId: m.askId,
        ...(typeof m.index === 'number' ? { index: m.index } : {}),
        ...(typeof m.text === 'string' ? { text: m.text } : {}),
        ...(m.dismissed === true ? { dismissed: true } : {}),
      };
    } else if (ev.type === 'desktop-pet.self') {
      if (m.kind === 'say' && (Array.isArray(m.beats) || images.length > 0)) {
        const beats = Array.isArray(m.beats) ? m.beats : [];
        if (beats.length > 0 || images.length > 0) {
          item = { kind: 'say', ...base, beats, ...(images.length > 0 ? { images } : {}) };
        }
      } else if (m.kind === 'ask' && typeof m.askId === 'string' && typeof m.question === 'string') {
        const options = Array.isArray(m.options)
          ? m.options.filter((o): o is string => typeof o === 'string')
          : [];
        const own = m.own !== false;
        this.remoteOpenAsk = { id: m.askId, question: m.question, options, own };
        askFrameId = m.askId;
        item = {
          kind: 'ask',
          ...base,
          askId: m.askId,
          question: m.question,
          options,
          own,
        };
      } else if (m.kind === 'activity' && Array.isArray(m.steps)) {
        item = { kind: 'activity', ...base, steps: m.steps, ms: typeof m.ms === 'number' ? m.ms : 0 };
      }
    }
    if (!chat?.broadcast) return;
    if (item) {
      chat.broadcast({ t: 'item', item });
    }
    if (askFrameId !== undefined) {
      chat.broadcast({ t: 'ask', askId: askFrameId });
    }
  }

  /**
   * 统一「从无到有」桌宠入场管线（`pet.presence(visible: true)` / 编排入场步骤共用）：
   * - 通过 `presencePhase` + `presenceSeq` 互斥防重入，避免多次入场特效叠加或旧离场误关新窗；
   * - 未显式指定 `durationMs` 时不传默认 500ms，避免覆盖长前摇彩蛋特效自身时长。
   */
  private async summonPet(spec: {
    source: 'local_boot' | 'remote_show' | 'remote_transfer';
    withEffect?: boolean;
    targetX?: number;
    targetY?: number;
    effectId?: string;
    durationMs?: number;
    startDelayMs?: number;
    alreadyPrepared?: boolean;
    transferId?: string;
    params?: Record<string, unknown>;
  }): Promise<{ ok: boolean; x?: number; y?: number; effectId?: string; error?: string }> {
    if (!this.world) return { ok: false, error: 'desktop-pet is not mounted on this device' };
    const st = this.world.petState?.() as { connected?: boolean; onDesktop?: boolean } | undefined;
    const usePrepared = Boolean(spec.alreadyPrepared && this.preparedTransfer && this.transition.hasConnectedClient());
    // 同设备原地自传（out -> in）：窗口已在桌面且 SSE 已连，跳过幂等拦截并复用当前窗口直接播入场特效（不关窗重开）
    const reuseOpenWindow = Boolean(
      !usePrepared &&
      spec.source === 'remote_transfer' &&
      st?.onDesktop &&
      this.transition.hasConnectedClient(),
    );

    // 幂等防重入：已在场且可见时直接返回，不叠放第二次入场特效（同设备编排自传除外）
    if (!usePrepared && !reuseOpenWindow && this.presencePhase === 'present' && st?.onDesktop) {
      return { ok: true };
    }
    // 正在播入场特效时，非跨设备强指令直接忽略
    if (!usePrepared && this.presencePhase === 'appearing' && spec.source !== 'remote_transfer') {
      return { ok: true };
    }

    const mySeq = ++this.presenceSeq;
    this.presencePhase = 'appearing';

    const fallbackX = typeof this.cfg?.petX === 'number' && Number.isFinite(this.cfg.petX) ? this.cfg.petX : 0.7;
    const targetX =
      typeof spec.targetX === 'number' && Number.isFinite(spec.targetX)
        ? Math.max(0.08, Math.min(0.92, spec.targetX))
        : Math.max(0.08, Math.min(0.92, fallbackX));
    const targetY =
      typeof spec.targetY === 'number' && Number.isFinite(spec.targetY)
        ? Math.max(0.05, Math.min(0.98, spec.targetY))
        : undefined;

    const prevRemember = usePrepared ? this.preparedTransfer!.prevRemember : this.cfg?.rememberPosition;
    const prevPetX = usePrepared ? this.preparedTransfer!.prevPetX : this.cfg?.petX;
    this.clearPreparedTransfer(false);

    const withEffect = spec.withEffect !== false;
    if (!withEffect) {
      await this.transition.reset();
      if (st?.connected && !st.onDesktop) {
        await this.closePetWindow();
      }
      if (!st?.onDesktop) {
        await this.openPetWindow('summon');
      }
      if (this.presenceSeq === mySeq) this.presencePhase = 'present';
      return { ok: true, x: targetX, ...(typeof targetY === 'number' ? { y: targetY } : {}) };
    }

    if (!usePrepared && this.cfg) {
      this.cfg.rememberPosition = true;
      this.cfg.petX = targetX;
    }

    let inRes: { x?: number; y?: number; effectId?: string } = {};
    try {
      if (!usePrepared && !reuseOpenWindow) {
        // 窗口加载及初始落地期间先隐藏形象与气泡，待客户端落地后再播放传送入场光效
        const openRes = await this.openPetWindow('summon', { prehide: true, waitConnected: true, seq: mySeq });
        if (openRes === 'superseded') return { ok: true };
      }
      if (this.presenceSeq !== mySeq) return { ok: true };
      const effectiveDelayMs = typeof spec.startDelayMs === 'number' && spec.startDelayMs > 0 ? spec.startDelayMs : 0;
      inRes = await this.transition.playTeleportIn({
        x: targetX,
        ...(typeof targetY === 'number' ? { y: targetY } : {}),
        ...(spec.effectId ? { effectId: spec.effectId } : {}),
        ...(typeof spec.durationMs === 'number' && spec.durationMs > 0 ? { durationMs: spec.durationMs } : {}),
        ...(spec.transferId ? { transferId: spec.transferId } : {}),
        ...(usePrepared ? { alreadyPrepared: true } : {}),
        ...(effectiveDelayMs > 0 ? { startDelayMs: effectiveDelayMs } : {}),
        ...(spec.params ? { params: spec.params } : {}),
      });
    } finally {
      if (this.presenceSeq === mySeq) {
        await this.transition.reset();
        this.presencePhase = 'present';
      }
      if (this.cfg) {
        this.cfg.rememberPosition = prevRemember;
        this.cfg.petX = prevPetX;
      }
    }
    return {
      ok: true,
      x: typeof inRes.x === 'number' && Number.isFinite(inRes.x) ? inRes.x : targetX,
      ...(typeof inRes.y === 'number' && Number.isFinite(inRes.y)
        ? { y: inRes.y }
        : typeof targetY === 'number'
          ? { y: targetY }
          : {}),
      ...(inRes.effectId || spec.effectId ? { effectId: inRes.effectId ?? spec.effectId } : {}),
    };
  }

  /** 暴露给 `PetFxHost` 的最小窗口/存在态适配接口（不暴露 `DesktopPetHost` 内部实现）。 */
  createWindowAdapter(): PetWindowAdapter {
    return {
      isWindowOpen: () => Boolean(this.world && (this.getPetWindowState().inWindow || this.transition.hasConnectedClient())),
      getStandX: () => {
        if (!this.world) return null;
        const raw = (this.world as { standX?: number | null }).standX ?? this.cfg?.petX;
        return typeof raw === 'number' && Number.isFinite(raw) ? raw : 0.7;
      },
      preparePetEntryWindow: async (opts) => {
        if (!this.world) return false;
        if (this.petAbsentWindowAlive) {
          this.petAbsentWindowAlive = false;
          void this.transition.dispatchFx({ op: 'pet-absent', absent: false });
        }
        const mySeq = ++this.presenceSeq;
        this.clearPreparedTransfer(true);
        const fallbackX = typeof this.cfg?.petX === 'number' && Number.isFinite(this.cfg.petX) ? this.cfg.petX : 0.7;
        const paramX = typeof opts.params?.x === 'number' && Number.isFinite(opts.params.x) ? opts.params.x : undefined;
        const rawX = paramX ?? fallbackX;
        const targetX = Math.max(0.08, Math.min(0.92, rawX));
        const prevRemember = this.cfg?.rememberPosition;
        const prevPetX = this.cfg?.petX;
        if (this.cfg) {
          this.cfg.rememberPosition = true;
          this.cfg.petX = targetX;
        }
        try {
          const openRes = await this.openPetWindow('prepare_enter', { prehide: true, waitConnected: true, seq: mySeq });
          if (openRes === 'superseded' || openRes === 'timeout' || !this.transition.hasConnectedClient()) {
            throw new Error('Pet transition client did not connect during choreography prepare');
          }
          await this.transition.prepare({
            waitLanded: true,
            phase: 'in',
            ...(opts.effectId ? { effectId: opts.effectId } : {}),
            ...(opts.params ? { params: opts.params } : {}),
            transferId: opts.runId,
            timeoutMs: Math.min(3_200, Math.max(800, opts.timeoutMs ?? 3_200)),
          });
          if (this.presenceSeq !== mySeq) return false;
        } catch {
          if (this.presenceSeq === mySeq) {
            await this.transition.reset();
            await this.closePetWindow();
            if (this.cfg) {
              this.cfg.rememberPosition = prevRemember;
              this.cfg.petX = prevPetX;
            }
          }
          return false;
        }
        const guardMs = Math.max(10_000, (opts.durationMs ?? 0) + 10_000);
        const timer = setTimeout(() => {
          if (this.preparedTransfer?.timer !== timer) return;
          this.clearPreparedTransfer(true);
          void this.transition.reset().then(() => this.closePetWindow());
        }, guardMs);
        timer.unref?.();
        this.preparedTransfer = {
          transferId: opts.runId,
          timer,
          prevRemember,
          prevPetX,
        };
        return true;
      },
      cancelPreparedEntryWindow: (runId) => {
        if (this.preparedTransfer && (!runId || this.preparedTransfer.transferId === runId)) {
          this.clearPreparedTransfer(true);
          void this.transition.reset().then(() => this.closePetWindow());
        }
      },
      acquireTemporaryOverlay: async (runId, durationMs) => {
        if (!this.world) return false;
        if (this.getPetWindowState().inWindow && this.transition.hasConnectedClient()) {
          return true;
        }
        const mySeq = this.presenceSeq;
        this.petAbsentWindowAlive = true;
        const openRes = await this.openPetWindow('prepare_enter', { prehide: true, waitConnected: true, seq: mySeq });
        if (openRes === 'superseded' || openRes === 'timeout' || !this.transition.hasConnectedClient()) {
          if (this.presencePhase === 'absent' && this.tempOverlayHolders.size === 0 && !this.opts.petFxHost?.hasKeepWindowAliveScenes()) {
            this.petAbsentWindowAlive = false;
            await this.closePetWindow();
          }
          return false;
        }
        this.transition.dispatchFx({ op: 'pet-absent', absent: true });
        const guardMs = Math.max(15_000, (durationMs ?? 0) + 10_000);
        const existingTimer = this.tempOverlayHolders.get(runId);
        if (existingTimer) clearTimeout(existingTimer);
        const timer = setTimeout(() => {
          void this.releaseTemporaryOverlayInternal(runId);
        }, guardMs);
        timer.unref?.();
        this.tempOverlayHolders.set(runId, timer);
        return true;
      },
      releaseTemporaryOverlay: async (runId) => {
        await this.releaseTemporaryOverlayInternal(runId);
      },
      beginPetExit: (leaveAfter) => {
        const seq = leaveAfter ? ++this.presenceSeq : this.presenceSeq;
        if (leaveAfter) this.presencePhase = 'disappearing';
        return seq;
      },
      completePetExit: async (seq) => {
        if (this.presenceSeq !== seq) return;
        this.presencePhase = 'absent';
        this.opts.petFxHost?.updatePetPresence(false);
        if (this.opts.petFxHost?.hasKeepWindowAliveScenes() || this.tempOverlayHolders.size > 0) {
          this.petAbsentWindowAlive = true;
          void this.transition.dispatchFx({ op: 'pet-absent', absent: true });
          await this.transition.reset();
        } else {
          await this.closePetWindow({ hideFirst: true, closeClients: true });
          await this.transition.reset();
        }
      },
      summonPetForChoreography: async (opts) => {
        if (!this.world) return;
        if (this.petAbsentWindowAlive) {
          this.petAbsentWindowAlive = false;
          void this.transition.dispatchFx({ op: 'pet-absent', absent: false });
        }
        this.opts.petFxHost?.updatePetPresence(true);
        const targetX = typeof opts.params?.x === 'number' && Number.isFinite(opts.params.x) ? opts.params.x : undefined;
        const targetY = typeof opts.params?.y === 'number' && Number.isFinite(opts.params.y) ? opts.params.y : undefined;
        await this.summonPet({
          source: 'remote_transfer',
          withEffect: true,
          targetX,
          targetY,
          effectId: opts.effectId,
          durationMs: opts.durationMs,
          startDelayMs: opts.startDelayMs,
          alreadyPrepared: Boolean(this.preparedTransfer && this.preparedTransfer.transferId === opts.runId),
          transferId: opts.runId,
          ...(opts.params ? { params: opts.params } : {}),
        });
      },
    };
  }

  private async releaseTemporaryOverlayInternal(runId: string): Promise<void> {
    const timer = this.tempOverlayHolders.get(runId);
    if (timer) {
      clearTimeout(timer);
      this.tempOverlayHolders.delete(runId);
    }
    if (
      this.tempOverlayHolders.size === 0 &&
      this.petAbsentWindowAlive &&
      this.presencePhase === 'absent' &&
      !this.opts.petFxHost?.hasKeepWindowAliveScenes()
    ) {
      this.petAbsentWindowAlive = false;
      await this.transition.reset();
      await this.closePetWindow({ hideFirst: true, closeClients: true });
    }
  }

  /** 执行来自远端 Hub 的桌宠存在态切换指令（`pet.presence`）。 */
  async handlePetPresence(cmd: PetPresenceCommand): Promise<PetPresenceOutcome> {
    if (!this.world) return { ok: false, error: 'desktop-pet is not mounted on this device' };
    try {
      if (!cmd.visible) {
        this.presenceSeq += 1;
        this.presencePhase = 'absent';
        this.clearPreparedTransfer(true);
        await this.transition.reset();
        this.opts.petFxHost?.updatePetPresence(false);
        if (this.opts.petFxHost?.hasKeepWindowAliveScenes() || this.tempOverlayHolders.size > 0) {
          this.petAbsentWindowAlive = true;
          void this.transition.dispatchFx({ op: 'pet-absent', absent: true });
          return { ok: true };
        }
        this.petAbsentWindowAlive = false;
        // 启动初期桌宠 Electron 窗口可能尚未连上 PetServer，hideWindow 会静默丢弃；
        // 补调 closeWindow（windowHost.stop()）可同步中止仍在启动中的子进程，避免 1-2 秒后又弹出。
        await this.closePetWindow({ hideFirst: true });
        return { ok: true };
      }

      if (this.petAbsentWindowAlive) {
        this.petAbsentWindowAlive = false;
        void this.transition.dispatchFx({ op: 'pet-absent', absent: false });
      }
      this.opts.petFxHost?.updatePetPresence(true);
      return await this.summonPet({
        source: 'remote_show',
        withEffect: cmd.withEffect !== false,
        targetX: cmd.targetX,
        targetY: cmd.targetY,
        effectId: cmd.effectId,
        durationMs: cmd.durationMs,
      });
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  /** 把云端权威的共享字段套用到本机 World 配置上（以服务端为准，绝不触碰本机私有字段）。 */
  applyCloudSharedConfig(worldId: string, rawShared: Record<string, unknown>): void {
    const split = splitWorldConfig(worldId, rawShared, this.opts.getDeclaredSharedFields?.(worldId));
    if (!split.hasShared) return;
    this.applyingCloudConfig = true;
    try {
      if (worldId === 'desktop-pet' && this.cfg) {
        Object.assign(this.cfg, deepMergeRecord(this.cfg, split.sharedPatch));
        if (split.sharedPatch.skin && typeof split.sharedPatch.skin === 'object') {
          this.armFigureSyncSuppressForCurrentSkin();
        }
        this.opts.state.localWorldConfigs['desktop-pet'] = deepMergeRecord(
          this.opts.state.localWorldConfigs['desktop-pet'] ?? {},
          split.sharedPatch,
        );
        void this.opts.persistState();
        this.world?.refresh?.();
        this.opts.scheduleCapabilitiesUpdate();
        this.opts.pushLog(`[config.sync] applied cloud shared config to desktop-pet (${Object.keys(split.sharedPatch).join(', ')})`);
        return;
      }
      this.opts.state.localWorldConfigs[worldId] = deepMergeRecord(
        this.opts.state.localWorldConfigs[worldId] ?? {},
        split.sharedPatch,
      );
      void this.opts.persistState();
    } finally {
      this.applyingCloudConfig = false;
    }
  }

  /** 为当前 `cfg.skin.figure` 装填一次性 15 秒换装回声抑制标记（不拦截 `kind === 'failed'`）。 */
  private armFigureSyncSuppressForCurrentSkin(): void {
    const currentSkin = this.cfg?.skin as Record<string, unknown> | undefined;
    const figureId =
      typeof currentSkin?.figure === 'string' && currentSkin.figure.trim()
        ? currentSkin.figure.trim()
        : 'coo';
    this.pendingCloudFigureSync = { figureId, expiresAt: Date.now() + 15_000 };
  }

  /**
   * 云端共享配置同步或重新开窗触发的被动换装回声抑制（一次性消费 + 15s 超时兜底）：
   * 拦截 `kind !== 'failed'` 且目标形象 `id` 匹配当前已配置形象的 `desktop-pet.figure`
   * （含冷启动首次开窗时 `before === null` 仅因词表差异发出的无 `meta.figure` 通知）。
   */
  consumeCloudFigureSyncSuppress(eventType: string, meta?: Record<string, unknown>): boolean {
    if (eventType !== 'desktop-pet.figure' || !this.pendingCloudFigureSync) return false;
    if (Date.now() > this.pendingCloudFigureSync.expiresAt) {
      this.pendingCloudFigureSync = null;
      return false;
    }
    const fig = meta?.figure as { kind?: unknown; name?: { id?: unknown } } | undefined;
    if (fig?.kind === 'failed') return false;
    const expectedFigureId = this.pendingCloudFigureSync.figureId;
    if (fig) {
      const figureId = typeof fig.name?.id === 'string' ? fig.name.id.trim() : '';
      if (!figureId || figureId !== expectedFigureId) return false;
    }
    this.pendingCloudFigureSync = null;
    this.opts.pushLog(`[config.sync] suppressed redundant desktop-pet.figure echo (figure=${expectedFigureId}, vocabOnly=${!fig})`);
    return true;
  }

  /**
   * 单宠跨端换装补发：当本机无活跃桌宠渲染窗口（例如桌宠正停留在手机端），
   * 但用户在本机主动切换了形象/装扮时，读取本机形象包 `manifest.json`（含第三方包）
   * 拼出与原生一致的完整 `desktop-pet.figure` 事件上报云端。
   */
  private emitHeadlessManualFigureChangeIfNeeded(
    prevSkin: Record<string, unknown> | undefined,
    nextSkin: Record<string, unknown> | undefined,
  ): void {
    if (this.applyingCloudConfig) return;
    const prevFigure = typeof prevSkin?.figure === 'string' && prevSkin.figure.trim() ? prevSkin.figure.trim() : 'coo';
    const prevScheme = typeof prevSkin?.scheme === 'string' ? prevSkin.scheme.trim() : '';
    const nextFigure = typeof nextSkin?.figure === 'string' && nextSkin.figure.trim() ? nextSkin.figure.trim() : 'coo';
    const nextScheme = typeof nextSkin?.scheme === 'string' ? nextSkin.scheme.trim() : '';
    const prevKey = prevFigure === 'coo' ? 'coo' : `${prevFigure}:${prevScheme}`;
    const nextKey = nextFigure === 'coo' ? 'coo' : `${nextFigure}:${nextScheme}`;
    if (prevKey === nextKey) return;

    // 用户在本机主动改了形象，清空此前可能残留的云端被动同步抑制标记
    this.pendingCloudFigureSync = null;

    // 若本机桌宠窗口在线，交由原生 `onFigure` 上报（可携带真实加载失败与词表变化）
    if (this.getPetWindowState().connected || !this.worldHost) return;

    type FigurePackLike = {
      id: string;
      manifest?: {
        name?: Record<string, string>;
        about?: Record<string, string>;
        axes?: Array<{
          id: string;
          name?: Record<string, string>;
          options?: Array<{ id: string; name?: Record<string, string> }>;
        }>;
        presets?: Array<{ id: string; pick?: Record<string, string> }>;
      };
    };

    const lang = this.opts.getLanguage();
    const pickText = (rec: Record<string, string> | undefined, fallback: string): string =>
      rec?.[lang] || rec?.zh || rec?.en || fallback;

    const packs = (this.world as { packs?: () => FigurePackLike[] } | null)?.packs?.() ?? [];
    const pack = packs.find((p) => p.id === nextFigure) ?? null;

    let body: string;
    if (pack?.manifest) {
      const m = pack.manifest;
      const name = pickText(m.name, nextFigure);
      const about = pickText(m.about, '');
      const effectiveScheme = nextScheme || m.presets?.[0]?.id || '';
      const picks = effectiveScheme ? effectiveScheme.split('-') : [];
      const preset = m.presets?.find((p) => p.id === effectiveScheme);
      const chosen = (m.axes ?? [])
        .map((a, i) => {
          const optId = preset?.pick?.[a.id] ?? picks[i];
          const opt = a.options?.find((x) => x.id === optId) ?? a.options?.[0];
          if (!opt) return '';
          const axisLabel = pickText(a.name, a.id);
          const optLabel = pickText(opt.name, opt.id);
          return lang === 'en' ? `${axisLabel}: ${optLabel}` : `${axisLabel}:${optLabel}`;
        })
        .filter(Boolean);
      body =
        lang === 'en'
          ? `${name}${about ? `, ${about}` : ''}${chosen.length ? ` (${chosen.join(', ')})` : ''}`
          : `${name}${about ? `,${about}` : ''}${chosen.length ? `(${chosen.join(',')})` : ''}`;
    } else {
      body = nextScheme ? `${nextFigure}(${nextScheme})` : nextFigure;
    }

    const text =
      lang === 'en'
        ? `[figure] You now look like this: ${body}.`
        : `[figure] 你现在的样子:${body}。`;
    const kind: 'figure' | 'dress' = prevFigure === nextFigure ? 'dress' : 'figure';
    const nameMeta: Record<string, string> = { ...(pack?.manifest?.name ?? {}), id: nextFigure };

    void this.worldHost.pushEvent(
      {
        type: 'desktop-pet.figure',
        source: 'desktop-pet',
        senderKey: 'desktop-pet.figure',
        ts: new Date().toISOString(),
        text,
        meta: { figure: { kind, name: nameMeta } },
      },
      { trigger: 'debounce' },
    );
    this.opts.pushLog(`[desktop-pet] emitted headless desktop-pet.figure (${kind}: ${prevKey} -> ${nextKey})`);
  }

  /** 离线时若用户改动了共享字段，用桌宠气泡提醒一次（30 秒冷却）。 */
  notifyOfflineSharedConfigEdit(worldId: string, patch: Record<string, unknown>): void {
    if (this.opts.isConnected()) return;
    const split = splitWorldConfig(worldId, patch);
    if (!split.hasShared) return;
    const now = Date.now();
    if (this.opts.isGuideRunning() || now - this.lastOfflineSharedWarnAt < 30_000) return;
    const pet = this.world;
    if (!pet?.dialog || !pet.petState?.().connected) return;
    this.lastOfflineSharedWarnAt = now;
    const isEn = this.opts.getLanguage() === 'en';
    const text = isEn
      ? 'Not connected to the cloud right now — this shared setting will be overwritten by the cloud config once reconnected.'
      : '当前还没连上云端，这项共享配置先在本地临时生效，重连后会以云端配置为准哦～';
    const openLabel = isEn ? 'Open Connection Settings' : '去配置远端连接';
    const okLabel = isEn ? 'Got it' : '知道了';
    void pet
      .dialog({
        text,
        actions: ['thinking'],
        input: { kind: 'buttons', options: [{ label: openLabel, primary: true }, { label: okLabel }] },
      })
      .answer.then((ans) => {
        if ('index' in ans && ans.index === 0) {
          process.send?.({ type: 'companion:open', path: '#/provider/world:edge-setup' });
        }
      })
      .catch(() => {});
  }

  buildManifestProvider(lang: Language): Record<string, unknown> | null {
    if (!this.world) return null;
    const decl = this.world.webUi?.(lang);
    if (!decl) return null;
    return {
      id: 'world:desktop-pet',
      kind: 'world',
      label: decl.label || '桌宠',
      availability: 'active',
      lamps: decl.lamps ?? [],
      badges: decl.badges ?? [],
      panels: decl.panels ?? [],
      configGroups: this.configGroupsFn ? this.configGroupsFn(lang).map((g) => g.id) : ['world:desktop-pet'],
      declared: true,
      agentVisible: true,
      prefixDrifted: false,
      ...(this.webUiDir
        ? {
            client: {
              js: '/assets/edge-local/desktop-pet/webui.js',
              ...(existsSync(join(this.webUiDir, 'webui.css')) ? { css: '/assets/edge-local/desktop-pet/webui.css' } : {}),
            },
          }
        : {}),
    };
  }

  serveAsset(pathname: string, res: ServerResponse): boolean {
    if (!this.webUiDir) return false;
    if (pathname === '/assets/edge-local/desktop-pet/webui.js') {
      res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-cache' });
      res.end(readFileSync(join(this.webUiDir, 'webui.js')));
      return true;
    }
    if (pathname === '/assets/edge-local/desktop-pet/webui.css' && existsSync(join(this.webUiDir, 'webui.css'))) {
      res.writeHead(200, { 'content-type': 'text/css; charset=utf-8', 'cache-control': 'no-cache' });
      res.end(readFileSync(join(this.webUiDir, 'webui.css')));
      return true;
    }
    return false;
  }

  /**
   * 响应常驻场景 `keepWindowAlive` 汇总状态变化：
   * - `keepAlive === false`：最后一个常驻场景移除且当前处于 `absent` 时，自动关窗销毁进程；
   * - `keepAlive === true`：桌宠已 `absent` 且透明窗口未开时，按需拉起无宠透明窗口以承载常驻场景。
   */
  async handleKeepWindowAliveChanged(keepAlive: boolean): Promise<void> {
    if (!keepAlive) {
      if (this.petAbsentWindowAlive && this.presencePhase === 'absent' && this.tempOverlayHolders.size === 0) {
        this.petAbsentWindowAlive = false;
        await this.closePetWindow({ hideFirst: true });
      }
      return;
    }
    if (!this.world || this.presencePhase !== 'absent' || this.petAbsentWindowAlive) return;
    const mySeq = this.presenceSeq;
    this.petAbsentWindowAlive = true;
    const openRes = await this.openPetWindow('prepare_enter', { prehide: true, waitConnected: true, seq: mySeq });
    if (openRes === 'superseded' || openRes === 'timeout' || !this.transition.hasConnectedClient()) {
      if (this.presencePhase === 'absent' && this.tempOverlayHolders.size === 0 && !this.opts.petFxHost?.hasKeepWindowAliveScenes()) {
        this.petAbsentWindowAlive = false;
        await this.closePetWindow();
      }
      return;
    }
    if (this.presencePhase === 'absent') {
      this.transition.dispatchFx({ op: 'pet-absent', absent: true });
    }
  }

  isPetAbsentWindowAlive(): boolean {
    return this.petAbsentWindowAlive;
  }
}
