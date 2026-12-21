import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { Language } from '../../../../vendor/cortico/src/core/language.ts';
import type { World } from '../../../../vendor/cortico/src/core/types.ts';
import { extractDeclaredSharedFields, splitWorldConfig } from './config-split.ts';
import { deepMergeRecord, normalizeEdgeLanguage, type PersistedEdgeState } from './edge-state.ts';
import type { PeerChannel } from '../transport/peer-channel.ts';
import type { PetFxHost } from '../fx/pet-fx-host.ts';
import type { ProxyWorldHost } from './proxy-host.ts';

export interface MountedExtraLocalWorld {
  world: World;
  label: string;
  pkgName: string;
  webUiJs?: Buffer;
  webUiCss?: Buffer;
  declaredSharedFields?: ReadonlySet<string>;
}

interface MarketClient {
  merge: (search: Promise<unknown[]>, lang: Language) => Promise<Record<string, unknown>>;
  mergePackage: (name: string, detail: Promise<unknown>, lang: Language) => Promise<unknown>;
  indexBase: () => unknown;
  setIndexBase: (base: string) => unknown;
  account: () => unknown;
  login: () => Promise<unknown>;
  logout: () => void;
  vote: (name: string, vote: 'up' | 'down' | null) => Promise<unknown>;
  comments: (name: string, cursor?: string) => Promise<unknown>;
  comment: (name: string, body: string, replyTo?: string) => Promise<unknown>;
}

interface ExtManagerClient {
  search: (kind?: string) => Promise<unknown[]>;
  searchPartial: (kind?: string) => boolean;
  packageInfo: (name: string, version: string | undefined, lang: Language) => Promise<unknown>;
  npmRegistry: () => Promise<string>;
  configuredRegistry: () => string | null;
  setRegistry: (registry: string) => void;
  check: (
    target: { path: string } | { name: string; version?: string },
    expectedKind?: string,
    lang?: Language,
  ) => Promise<{ name: string; version: string; kind: string }>;
  install: (target: { path: string } | { name: string; version?: string }, lang?: Language) => Promise<string>;
  uninstall: (name: string, lang?: Language) => Promise<string>;
}

const MARKET_PATHS = new Set([
  '/api/extensions/search',
  '/api/extensions/package',
  '/api/extensions/registry',
  '/api/extensions/index-base',
  '/api/extensions/github',
  '/api/extensions/github/login',
  '/api/extensions/github/logout',
  '/api/extensions/vote',
  '/api/extensions/comments',
  '/api/extensions/check',
]);

export interface LocalExtensionSubsystemOptions {
  dataDir: string;
  state: PersistedEdgeState;
  proxyHost: ProxyWorldHost;
  getLanguage: () => Language;
  saveState: () => void;
  pushLog: (line: string) => void;
  notifyCapabilitiesChanged: () => Promise<void> | void;
  /** 可选统一双通道传输底座，按 `world:<id>` 命名空间注入给本机扩展 World 插件。 */
  peerChannel?: PeerChannel;
  petFxHost?: PetFxHost;
  onPluginFxDir?: (fxDir: string, worldId: string) => void;
  onPluginCleanup?: (ownerId: string, worldId: string) => void;
}

/**
 * Edge 模式下自成一体的本机扩展市场、ExtensionManager 与动态 World 加载器。
 * 市场查询与本机安装都在 Edge 机器上直接完成，不绕远端 Core。
 */
export class LocalExtensionSubsystem {
  private readonly opts: LocalExtensionSubsystemOptions;
  readonly mountedWorlds = new Map<string, MountedExtraLocalWorld>();
  private extensionRecords: Array<Record<string, unknown>> = [];
  private market: MarketClient | null = null;
  private extManager: ExtManagerClient | null = null;

  constructor(opts: LocalExtensionSubsystemOptions) {
    this.opts = opts;
  }

  getDeclaredSharedFields(worldId: string): ReadonlySet<string> | undefined {
    return this.mountedWorlds.get(worldId)?.declaredSharedFields;
  }

  applyCloudSharedConfig(worldId: string, rawShared: Record<string, unknown>): boolean {
    const entry = this.mountedWorlds.get(worldId);
    if (!entry) return false;
    const split = splitWorldConfig(worldId, rawShared, entry.declaredSharedFields);
    if (!split.hasShared) return false;
    this.opts.state.localWorldConfigs[worldId] = deepMergeRecord(
      this.opts.state.localWorldConfigs[worldId] ?? {},
      split.sharedPatch,
    );
    this.opts.saveState();
    (entry.world as World & { refresh?: () => void }).refresh?.();
    return true;
  }

  listRecords(): Array<Record<string, unknown>> {
    return this.extensionRecords.map((r) => {
      const worldId = typeof r.worldId === 'string' ? r.worldId : '';
      return worldId && r.loaded === true
        ? { ...r, enabled: this.mountedWorlds.has(worldId) }
        : r;
    });
  }

  private resolveCorticoRoot(): { appRoot: string; corticoRoot: string } | null {
    const appRoot = resolve(fileURLToPath(new URL('../../../../', import.meta.url)));
    const candidates = [join(appRoot, 'build', 'cortico'), join(appRoot, 'vendor', 'cortico')];
    const corticoRoot = candidates.find((p) => existsSync(join(p, 'src', 'extensions.ts')));
    return corticoRoot ? { appRoot, corticoRoot } : null;
  }

  async ensureInitialized(): Promise<boolean> {
    if (this.market && this.extManager) return true;
    try {
      const roots = this.resolveCorticoRoot();
      if (!roots || !existsSync(join(roots.corticoRoot, 'src', 'extensions', 'market.ts'))) return false;
      const runtimeLoader = join(roots.corticoRoot, 'src', 'extensions', 'runtime.ts');
      if (existsSync(runtimeLoader)) {
        await import(pathToFileURL(runtimeLoader).href);
      }
      const extDir = join(this.opts.dataDir, 'extensions');
      mkdirSync(extDir, { recursive: true });
      const marketMod = (await import(pathToFileURL(join(roots.corticoRoot, 'src', 'extensions', 'market.ts')).href)) as {
        ExtensionMarket: new (opts: { dir: string; log: unknown }) => MarketClient;
      };
      const extMod = (await import(pathToFileURL(join(roots.corticoRoot, 'src', 'extensions.ts')).href)) as {
        ExtensionManager: new (repoRoot: string, booted: Record<string, unknown>) => ExtManagerClient;
      };
      const log = {
        debug: () => {},
        info: (msg: string) => this.opts.pushLog(`[market] ${msg}`),
        warn: (msg: string) => this.opts.pushLog(`[market:warn] ${msg}`),
        error: (msg: string) => this.opts.pushLog(`[market:err] ${msg}`),
      };
      this.market = new marketMod.ExtensionMarket({ dir: extDir, log });
      this.extManager = new extMod.ExtensionManager(roots.appRoot, {
        dir: extDir,
        worldOwners: {},
        records: [],
        worlds: [],
        providers: [],
        webUiAssets: [],
      });
      this.opts.pushLog('[edge] local extension market initialized (direct mode)');
      return true;
    } catch (err) {
      this.opts.pushLog(`[edge:warn] local extension market init failed: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
  }

  async mountInstalledWorlds(): Promise<void> {
    const extDir = join(this.opts.dataDir, 'extensions');
    if (!existsSync(join(extDir, 'package.json'))) return;
    try {
      const roots = this.resolveCorticoRoot();
      if (!roots) return;
      const runtimeLoader = join(roots.corticoRoot, 'src', 'extensions', 'runtime.ts');
      if (existsSync(runtimeLoader)) {
        await import(pathToFileURL(runtimeLoader).href);
      }
      const prevExtEnv = process.env.CORTICO_EXTENSIONS_DIR;
      process.env.CORTICO_EXTENSIONS_DIR = extDir;
      const extMod = (await import(pathToFileURL(join(roots.corticoRoot, 'src', 'extensions.ts')).href)) as {
        loadExtensions: (
          repoRoot: string,
          opts?: { reserved?: Iterable<string>; log?: unknown },
        ) => Promise<{
          worldOwners: Record<string, string>;
          records: Array<{
            name: string;
            spec: string;
            version: string | null;
            description?: string;
            kind?: string;
            loaded: boolean;
            worldId?: string;
            label?: string;
            webUiClient: boolean;
          }>;
          worlds: Array<{
            id: string;
            label?: string;
            defaults: () => Record<string, unknown>;
            create: (ctx: Record<string, unknown>) => World;
          }>;
          webUiAssets: Array<{ pageId: string; jsBytes?: Buffer; cssBytes?: Buffer }>;
        }>;
      };
      const extLog = {
        debug: () => {},
        info: (msg: string) => this.opts.pushLog(`[local-ext] ${msg}`),
        warn: (msg: string) => this.opts.pushLog(`[local-ext:warn] ${msg}`),
        error: (msg: string) => this.opts.pushLog(`[local-ext:err] ${msg}`),
      };
      const loaded = await extMod.loadExtensions(roots.appRoot, { reserved: ['desktop-pet'], log: extLog });
      if (prevExtEnv === undefined) delete process.env.CORTICO_EXTENSIONS_DIR;
      else process.env.CORTICO_EXTENSIONS_DIR = prevExtEnv;

      this.extensionRecords = loaded.records.map((r) => ({
        name: r.name,
        spec: r.spec,
        version: r.version ?? '0.0.0',
        installedVersion: r.version ?? '0.0.0',
        description: r.description,
        kind: r.kind ?? 'world',
        loaded: r.loaded,
        worldId: r.worldId,
        label: r.label ? (r.label.startsWith('[') ? r.label : `[本机] ${r.label}`) : `[本机] ${r.name}`,
        webUiClient: r.webUiClient,
        state: r.loaded ? 'loaded' : 'failed',
        enabled: r.loaded && (!r.worldId || this.opts.state.localWorldConfigs[r.worldId]?.enabled !== false),
      }));

      const sharedDataDir = join(this.opts.dataDir, 'data');
      mkdirSync(sharedDataDir, { recursive: true });
      const assetsByPage = new Map(loaded.webUiAssets.map((a) => [a.pageId, a]));
      for (const def of loaded.worlds) {
        if (this.mountedWorlds.has(def.id)) continue;
        if (this.opts.state.localWorldConfigs[def.id]?.enabled === false) continue;
        try {
          const wSecrets = new Map<string, string>();
          const wCfg = deepMergeRecord({ ...def.defaults(), enabled: true }, this.opts.state.localWorldConfigs[def.id] ?? {});
          wCfg.enabled = true;
          const world = def.create({
            cfg: wCfg,
            dataDir: sharedDataDir,
            workspaceDir: join(this.opts.dataDir, 'workspace'),
            botName: 'Coo',
            timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai',
            log: extLog,
            persist: (patch: Record<string, unknown>) => {
              Object.assign(wCfg, deepMergeRecord(wCfg, patch));
              this.opts.state.localWorldConfigs[def.id] = deepMergeRecord(
                this.opts.state.localWorldConfigs[def.id] ?? {},
                patch,
              );
              this.opts.saveState();
              void this.opts.notifyCapabilitiesChanged();
            },
            secret: (key: string) => wSecrets.get(key) ?? process.env[key] ?? '',
            storeSecret: (key: string, val: string) => { wSecrets.set(key, val); },
            ...(this.opts.peerChannel ? { peerChannel: this.opts.peerChannel.scope(`world:${def.id}`) } : {}),
            ...(this.opts.petFxHost ? { petFx: this.opts.petFxHost.scope(`world:${def.id}`) } : {}),
          });
          await this.opts.proxyHost.mountWorld(world, { label: def.label || def.id });
          const asset = assetsByPage.get(`world:${def.id}`);
          const pkgName = loaded.worldOwners[def.id] ?? def.id;
          let pkgJson: unknown;
          try {
            const pkgDir = join(extDir, 'node_modules', pkgName);
            const pkgPath = join(pkgDir, 'package.json');
            if (existsSync(pkgPath)) pkgJson = JSON.parse(readFileSync(pkgPath, 'utf8'));
            const pluginFxDir = join(pkgDir, 'fx');
            if (existsSync(pluginFxDir)) this.opts.onPluginFxDir?.(pluginFxDir, def.id);
          } catch { /* ignore */ }
          const configGroups = world.webUi?.(this.opts.getLanguage())?.config;
          const declared = extractDeclaredSharedFields({ worldId: def.id, packageJson: pkgJson, configGroups });
          this.mountedWorlds.set(def.id, {
            world,
            label: def.label || def.id,
            pkgName,
            webUiJs: asset?.jsBytes,
            webUiCss: asset?.cssBytes,
            ...(declared.size > 0 ? { declaredSharedFields: declared } : {}),
          });
          this.opts.pushLog(`[edge] mounted locally installed world: ${def.id}`);
        } catch (err) {
          this.opts.pushLog(`[edge:warn] failed to mount local world ${def.id}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    } catch (err) {
      this.opts.pushLog(`[edge:warn] failed to scan local extensions: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async install(
    spec: string,
    installOpts?: { path?: string; version?: string },
  ): Promise<{ ok: boolean; result?: string; restartRequired?: boolean; message?: string }> {
    this.opts.pushLog(`[install] local world requested: ${spec}`);
    const ready = await this.ensureInitialized();
    if (!ready || !this.extManager) {
      return { ok: false, message: 'Local ExtensionManager unavailable' };
    }
    try {
      const target = installOpts?.path
        ? { path: installOpts.path }
        : { name: spec, ...(installOpts?.version ? { version: installOpts.version } : {}) };
      const extPkgFile = join(this.opts.dataDir, 'extensions', 'package.json');
      const readExtDeps = (): Set<string> => {
        try {
          if (!existsSync(extPkgFile)) return new Set();
          const parsed = JSON.parse(readFileSync(extPkgFile, 'utf8')) as { dependencies?: Record<string, string> };
          return new Set(Object.keys(parsed.dependencies ?? {}));
        } catch {
          return new Set();
        }
      };
      const beforeDeps = readExtDeps();
      const result = await this.extManager.install(target, this.opts.getLanguage());
      const afterDeps = readExtDeps();
      let pkgName = [...afterDeps].find((k) => !beforeDeps.has(k));
      if (!pkgName && installOpts?.path) {
        try {
          const localPkg = JSON.parse(readFileSync(join(installOpts.path, 'package.json'), 'utf8')) as { name?: string };
          if (localPkg.name) pkgName = localPkg.name;
        } catch { /* ignore */ }
      }
      if (!pkgName) {
        const atIdx = spec.lastIndexOf('@');
        pkgName = atIdx > 0 ? spec.slice(0, atIdx) : spec;
      }
      if (!this.extensionRecords.some((r) => r.name === pkgName)) {
        this.extensionRecords.push({
          name: pkgName,
          spec: installOpts?.path ? `link:${installOpts.path}` : spec,
          version: installOpts?.version ?? 'pending',
          installedVersion: installOpts?.version ?? 'pending',
          kind: 'world',
          loaded: false,
          label: `[本机] ${pkgName}`,
          webUiClient: false,
          state: 'pending-install',
          enabled: false,
        });
      }
      await this.opts.notifyCapabilitiesChanged();
      this.opts.pushLog(`[install] installed locally: ${pkgName} (restart Edge to load)`);
      return { ok: true, result, restartRequired: true, message: `已安装到本机：${pkgName}（重启后生效）` };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.opts.pushLog(`[install:err] local install failed: ${msg}`);
      return { ok: false, message: msg };
    }
  }

  async uninstall(worldIdOrPkg: string): Promise<boolean> {
    const extra =
      this.mountedWorlds.get(worldIdOrPkg) ??
      [...this.mountedWorlds.values()].find((e) => e.pkgName === worldIdOrPkg);
    const targetWorldId = extra ? extra.world.id : worldIdOrPkg;
    const targetPkgName = extra ? extra.pkgName : worldIdOrPkg;
    await this.opts.proxyHost.unmountWorld(targetWorldId).catch(() => {});
    this.mountedWorlds.delete(targetWorldId);
    try { this.opts.petFxHost?.cleanupOwner(`world:${targetWorldId}`); } catch { /* ignore */ }
    try { this.opts.onPluginCleanup?.(`world:${targetWorldId}`, targetWorldId); } catch { /* ignore */ }
    const ready = await this.ensureInitialized();
    if (ready && this.extManager && targetPkgName !== 'desktop-pet') {
      try {
        await this.extManager.uninstall(targetPkgName, this.opts.getLanguage());
      } catch (err) {
        this.opts.pushLog(`[uninstall:warn] local uninstall ${targetPkgName}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    this.extensionRecords = this.extensionRecords.filter(
      (r) => r.name !== targetPkgName && r.worldId !== targetWorldId,
    );
    await this.opts.notifyCapabilitiesChanged();
    return true;
  }

  async handleMarketRequest(
    method: string,
    pathname: string,
    searchParams: URLSearchParams,
    body: Record<string, unknown> | undefined,
    rawLang: string,
  ): Promise<{ handled: boolean; status?: number; body?: unknown }> {
    if (!MARKET_PATHS.has(pathname)) return { handled: false };
    const ready = await this.ensureInitialized();
    if (!ready || !this.market || !this.extManager) return { handled: false };
    const lang = normalizeEdgeLanguage(rawLang);
    try {
      if (pathname === '/api/extensions/check' && method === 'POST') {
        const nested = body?.target && typeof body.target === 'object' ? (body.target as Record<string, unknown>) : null;
        const rawPath = typeof nested?.path === 'string'
          ? nested.path.trim()
          : typeof body?.path === 'string'
            ? body.path.trim()
            : '';
        const rawName = typeof nested?.name === 'string'
          ? nested.name.trim()
          : typeof body?.name === 'string'
            ? body.name.trim()
            : '';
        const rawVer = typeof nested?.version === 'string'
          ? nested.version.trim() || undefined
          : typeof body?.version === 'string'
            ? body.version.trim() || undefined
            : undefined;
        const expectedKind = typeof body?.kind === 'string'
          ? body.kind
          : typeof body?.expectedKind === 'string'
            ? body.expectedKind
            : undefined;
        const target = rawPath ? { path: rawPath } : rawName ? { name: rawName, ...(rawVer ? { version: rawVer } : {}) } : null;
        if (!target) return { handled: true, status: 400, body: { error: 'Missing package name or path' } };
        return { handled: true, status: 200, body: await this.extManager.check(target, expectedKind, lang) };
      }
      if (pathname === '/api/extensions/search' && method === 'GET') {
        const kind = searchParams.get('kind') || undefined;
        const merged = await this.market.merge(this.extManager.search(kind), lang);
        let registry: string | undefined;
        try { registry = await this.extManager.npmRegistry(); } catch { /* ignore */ }
        return { handled: true, status: 200, body: { ...merged, partial: this.extManager.searchPartial(kind), registry } };
      }
      if (pathname === '/api/extensions/package' && method === 'GET') {
        const name = (searchParams.get('name') ?? '').trim();
        if (!name) return { handled: true, status: 400, body: { error: 'Missing package name' } };
        const version = (searchParams.get('version') ?? '').trim() || undefined;
        return { handled: true, status: 200, body: await this.market.mergePackage(name, this.extManager.packageInfo(name, version, lang), lang) };
      }
      if (pathname === '/api/extensions/registry' && (method === 'GET' || method === 'POST')) {
        if (method === 'POST') {
          this.extManager.setRegistry(typeof body?.registry === 'string' ? body.registry : '');
        }
        let effective: string | undefined;
        try { effective = await this.extManager.npmRegistry(); } catch { /* ignore */ }
        return { handled: true, status: 200, body: { configured: this.extManager.configuredRegistry(), effective } };
      }
      if (pathname === '/api/extensions/index-base' && method === 'GET') {
        return { handled: true, status: 200, body: this.market.indexBase() };
      }
      if (pathname === '/api/extensions/index-base' && method === 'POST') {
        return { handled: true, status: 200, body: this.market.setIndexBase(typeof body?.indexBase === 'string' ? body.indexBase : '') };
      }
      if (pathname === '/api/extensions/github' && method === 'GET') {
        return { handled: true, status: 200, body: this.market.account() };
      }
      if (pathname === '/api/extensions/github/login' && method === 'POST') {
        return { handled: true, status: 200, body: await this.market.login() };
      }
      if (pathname === '/api/extensions/github/logout' && method === 'POST') {
        this.market.logout();
        return { handled: true, status: 200, body: { ok: true } };
      }
      if (pathname === '/api/extensions/vote' && method === 'POST') {
        const name = typeof body?.name === 'string' ? body.name.trim() : '';
        const vote = body?.vote === 'up' || body?.vote === 'down' || body?.vote === null ? body.vote : null;
        if (!name) return { handled: true, status: 400, body: { error: 'Missing package name' } };
        return { handled: true, status: 200, body: await this.market.vote(name, vote) };
      }
      if (pathname === '/api/extensions/comments' && method === 'GET') {
        const name = (searchParams.get('name') ?? '').trim();
        if (!name) return { handled: true, status: 400, body: { error: 'Missing package name' } };
        return { handled: true, status: 200, body: await this.market.comments(name, searchParams.get('cursor') || undefined) };
      }
      if (pathname === '/api/extensions/comments' && method === 'POST') {
        const name = typeof body?.name === 'string' ? body.name.trim() : '';
        const text = typeof body?.body === 'string' ? body.body : '';
        if (!name || !text.trim()) return { handled: true, status: 400, body: { error: 'Missing name or body' } };
        return { handled: true, status: 200, body: await this.market.comment(name, text, typeof body?.replyTo === 'string' ? body.replyTo : undefined) };
      }
      return { handled: false };
    } catch (err) {
      return { handled: true, status: 502, body: { error: err instanceof Error ? err.message : String(err) } };
    }
  }
}
