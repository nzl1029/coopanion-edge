/**
 * 无头云端服务器的 Core 装配模块（由 `deploy/boot-cloud.ts` 在注册 `cortico/*` 解析钩子后导入）。
 *
 * 复用上游 `core/` 的人设种子、记忆工作区、更新通知、多语言与 `cortico-provider-coo`，
 * 同时：
 * 1. 彻底不导入 `cortico-world-desktop-pet`，消除无头服务器 Electron 下载卡死与原生图形依赖；
 * 2. 将 `cortico-world-remote-hub` 设为内置（builtin）World 且默认 `enabled: true`，
 *    控制台不会显示卸载/误关开关，也无需在 `extensions/` 目录手动建软链。
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { BotDefinition } from 'cortico/bot.ts';
import { createBot } from 'cortico/bot.ts';
import { announceDataDir, consumeBootFlags } from 'cortico/boot.ts';
import { LANGUAGES, LANGUAGE_NAMES, isLanguage, type Language } from 'cortico/core/language.ts';
import { secretReader } from 'cortico/core/secrets.ts';
import type { Core } from 'cortico/core/core.ts';
import type { CoreConfig } from 'cortico/core/types.ts';
import { loadDeployment } from 'cortico/deploy.ts';
import { loadExtensions } from 'cortico/extensions.ts';
import { deploymentRoot, providersRoot, repoRoot } from 'cortico/paths.ts';
import { providerModules, registerProviderModules } from 'cortico/providers/registry.ts';
import { withWorlds, type WorldDefinition, type WorldSection } from 'cortico/world.ts';
import { CONSOLE } from 'cortico/worlds/console/definition.ts';
import COO, { CHATGPT_PROVIDER, signedIn } from 'cortico-provider-coo';
import {
  REMOTE_HUB_WORLD_DEFINITION,
  RemoteHubWorld,
  attachCallerEdgeTokenMiddleware,
  defaultRemoteHubConfig,
  type RemoteHubConfig,
} from 'cortico-world-remote-hub';
import { appWebUiAsset, bundledWebUiAssets } from '../core/bundled-panels.ts';
import { coreText } from '../core/i18n/index.ts';
import { appLanguage } from '../core/language.ts';
import { NOTICE_ID, noticeDefinition } from '../core/notice.ts';
import { coopanionPersona } from '../core/persona.ts';
import { CONSOLE_PORT, DEPLOYMENT, DISPLAY_NAME, followLanguage as followPersonaLanguage, seed } from '../core/seed.ts';
import type { Cormini } from '../vendor/cortico/bots/cormini/persona/persona.ts';
import type { contextStageConfigGroup } from '../vendor/cortico/bots/cormini/persona/config.ts';
import type { CorminiConfig } from '../vendor/cortico/bots/cormini/index.ts';

const APP_ROOT = fileURLToPath(new URL('../', import.meta.url));
const NOTICE_FILE = 'notice.json';
const LANGUAGE_OPTIONS = 'companion.language';

function readAppVersion(): string {
  if (process.env.COOPANION_VERSION) return process.env.COOPANION_VERSION;
  try {
    const pkgPath = join(APP_ROOT, 'package.json');
    if (existsSync(pkgPath)) {
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { version?: unknown };
      if (typeof pkg.version === 'string' && pkg.version.trim()) return pkg.version.trim();
    }
  } catch { /* ignore */ }
  return 'cloud';
}

function hasKey(config: CoreConfig): boolean {
  const entry = config.providers[config.activeProvider];
  if (!entry) return false;
  if (entry.kind === CHATGPT_PROVIDER.id) return signedIn(join(providersRoot(), config.activeProvider));
  if (!entry.secret) return true;
  return secretReader(join(providersRoot(), config.activeProvider, '.env'))(entry.secret) !== '';
}

function watchLanguage(config: CoreConfig, onChange: (language: Language) => void): void {
  let raw: Language | null | undefined = config.language;
  let current = appLanguage(raw);
  Object.defineProperty(config, 'language', {
    configurable: true,
    enumerable: true,
    get: () => raw,
    set: (value: Language | null | undefined) => {
      raw = value;
      const next = appLanguage(raw);
      if (next !== current) {
        current = next;
        onChange(next);
      }
    },
  });
}

async function cormini() {
  const load = <T>(...path: string[]) => import(pathToFileURL(join(repoRoot(), 'bots', 'cormini', ...path)).href) as Promise<T>;
  const [definition, persona, config] = await Promise.all([
    load<{ default: BotDefinition<CorminiConfig> }>('index.ts'),
    load<{ Cormini: typeof Cormini }>('persona', 'persona.ts'),
    load<{ contextStageConfigGroup: typeof contextStageConfigGroup }>('persona', 'config.ts'),
  ]);
  return {
    definition: definition.default,
    Persona: coopanionPersona(persona.Cormini),
    contextGroup: (language: Language) => config.contextStageConfigGroup('cormini', language),
  };
}

export async function main(): Promise<void> {
  const appVersion = readAppVersion();
  let core: Core<CoreConfig> | null = null;
  let config: CoreConfig | null = null;
  const language = () => appLanguage(config?.language);

  const home = deploymentRoot();
  const system = process.env.COOPANION_SYSTEM_LANGUAGE;
  seed(home, isLanguage(system) ? system : 'zh');
  const deployDir = join(home, DEPLOYMENT);

  // 内置 Remote Hub：默认启用，接入系统前缀热重载回调，且控制台将其视为 builtin 不可误卸载/关闭
  const REMOTE_HUB: WorldDefinition<RemoteHubConfig> = {
    ...REMOTE_HUB_WORLD_DEFINITION,
    defaults: () => ({ ...defaultRemoteHubConfig(), enabled: true }),
    create: (ctx) =>
      new RemoteHubWorld({
        dataDir: ctx.dataDir,
        config: ctx.cfg,
        persistConfig: (patch) => ctx.persist(patch),
        onReloadPrefix: async () => {
          if (core?.loop.modulePrefixDrift().length) await core.loop.reloadSystemPrefix();
        },
      }),
  };

  const NOTICE = noticeDefinition({
    version: appVersion,
    notesDir: join(APP_ROOT, 'docs', 'releases'),
    stateFile: join(deployDir, NOTICE_FILE),
    alarmsFile: join(deployDir, 'alarms.json'),
    newInstall: () => config === null || !hasKey(config),
    read: () => undefined,
    petConnected: () => false,
    guiding: () => false,
    refreshTools: async () => {
      if (core?.loop.modulePrefixDrift().length) await core.loop.reloadSystemPrefix();
    },
    label: () => coreText(language()).noticeLabel,
  });

  const base = await cormini();
  const definitionBase: BotDefinition<CorminiConfig> = {
    ...base.definition,
    declares: [CONSOLE.id, REMOTE_HUB.id, NOTICE.id],
    describe: {
      tools: base.definition.describe?.tools ?? [],
      memory: {
        form: {
          zh: '工作区目录里的文本文件,有 Git 时每次改动存为一个版本;CONSTITUTION.md、PARTNER.md 与文件清单进系统前缀,其余按需用文件工具读写。',
          en: 'Text files in a workspace directory, each change kept as a version where Git is available; CONSTITUTION.md, PARTNER.md and the file listing are in the system prefix, the rest is read and written with the file tools.',
        },
      },
    },
    defaults: () => ({
      ...base.definition.defaults(),
      displayName: DISPLAY_NAME,
      web: { port: CONSOLE_PORT, theme: 'mint' },
      rounds: { soft: 20, hard: 40 },
      context: { ...base.definition.defaults().context, maxTokens: 128_000, keepRatio: 0.25 },
    }),
    build: (loaded, worlds) => {
      const cfg = loaded.config;
      const persona = new base.Persona({
        memoryDir: loaded.memoryDir,
        context: () => cfg.context,
        rounds: { ...cfg.rounds },
        worlds,
        orientationOverrideFile: join(loaded.rootDir, 'prompts', 'ORIENTATION.md'),
        firstTurnDir: join(loaded.rootDir, 'prompts'),
        tickDelayMs: () => (cfg.tick.intervalMinutes === null ? null : cfg.tick.intervalMinutes * 60_000),
      });
      persona.snapshot(appVersion);
      return {
        persona,
        onStart: () => persona.startRhythm(),
        onStop: () => persona.stopRhythm(),
        webUi: {
          configGroups: (lang) => [base.contextGroup(lang)],
          status: () => ({ context: { maxTokens: cfg.context.maxTokens, softRatio: cfg.context.softRatio } }),
          configOptions: (kind) => (kind === LANGUAGE_OPTIONS ? LANGUAGES.map((value) => ({ value, label: LANGUAGE_NAMES[value] })) : []),
        },
      };
    },
  };

  const bundled = [CONSOLE, REMOTE_HUB, NOTICE] as WorldDefinition<WorldSection>[];
  const extensions = await loadExtensions(repoRoot(), {
    reserved: bundled.map((w) => w.id),
    reservedProviders: [...providerModules.map((m) => m.id), COO.id, CHATGPT_PROVIDER.id],
  });
  registerProviderModules([COO, CHATGPT_PROVIDER, ...extensions.providers]);
  extensions.webUiAssets.push(
    ...bundledWebUiAssets([{ id: REMOTE_HUB.id, packageName: 'cortico-world-remote-hub' }]),
    ...appWebUiAsset(NOTICE_ID, join(APP_ROOT, 'build', 'panels', 'coopanion'), appVersion),
  );
  const definition = withWorlds(definitionBase, [...bundled, ...extensions.worlds]);

  const loaded = loadDeployment(definition, deployDir, repoRoot(), join(repoRoot(), 'bots', 'cormini'), providersRoot());
  // 云端模式下 remote-hub 是内置必需 World，防止旧配置误写 enabled: false 导致所有 Edge 失联
  const hubSection = (loaded.config.worlds as unknown as Record<string, Record<string, unknown>>)['remote-hub'];
  if (hubSection && hubSection.enabled === false) {
    hubSection.enabled = true;
  }
  config = loaded.config;
  watchLanguage(loaded.config, (next) => {
    followPersonaLanguage(loaded.memoryDir, next);
  });
  announceDataDir(loaded.dataDir);
  consumeBootFlags(loaded.dataDir);

  const bot = createBot(loaded, definition, { extensions });
  core = bot.core;

  const keyMissing = !hasKey(loaded.config);
  let keyWatchTimer: ReturnType<typeof setInterval> | null = null;
  if (keyMissing) {
    bot.core.bus.setPaused(true);
    // 无头模式没有本地桌宠引导，轮询检测首个模型 Key 就绪后自动恢复总线（若用户已提前手动恢复则直接停止轮询）
    keyWatchTimer = setInterval(() => {
      if (!bot.core.bus.isPaused()) {
        if (keyWatchTimer) { clearInterval(keyWatchTimer); keyWatchTimer = null; }
        return;
      }
      if (hasKey(loaded.config)) {
        bot.core.bus.setPaused(false);
        if (keyWatchTimer) { clearInterval(keyWatchTimer); keyWatchTimer = null; }
        console.log('[coopanion-cloud] LLM provider key detected; event bus resumed automatically.');
      }
    }, 3_000);
    keyWatchTimer.unref?.();
  }

  const { port } = await bot.start();
  attachCallerEdgeTokenMiddleware((bot.webApp as unknown as { server?: import('node:http').Server } | null)?.server);
  console.log(
    `[coopanion-cloud] ready: webui=http://127.0.0.1:${port} dataDir=${loaded.dataDir} keyMissing=${keyMissing} builtinWorlds=${bundled.map((w) => w.id).join(',')}`,
  );

  let stopping = false;
  const shutdown = async (reason: string) => {
    if (stopping) return;
    stopping = true;
    if (keyWatchTimer) { clearInterval(keyWatchTimer); keyWatchTimer = null; }
    try {
      const report = await bot.shutdown(reason);
      process.exit(report.complete ? 0 : 1);
    } catch (error) {
      console.error(error);
      process.exit(1);
    }
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  const log = bot.core.runlog.logger('process');
  process.on('uncaughtException', (err) => {
    log.emit('error', '未捕获异常,正在关机', { event: 'uncaught-exception', err });
    void shutdown('uncaughtException');
  });
  process.on('unhandledRejection', (reason) => {
    log.emit('error', '未处理的 promise 拒绝', { event: 'unhandled-rejection', err: reason });
  });
  bot.core.runlog.onWrite((entry) => {
    if (entry.event !== 'loop-exit') return;
    void shutdown('主循环异常退出');
  });
}
