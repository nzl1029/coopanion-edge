/**
 * 无头云端服务器的 Core 装配模块（由 `deploy/boot-cloud.ts` 在注册 `cortico/*` 解析钩子后导入）。
 *
 * 复用上游 `cortico-bot-coo` 与 `core/` 的人设种子、记忆工作区、多语言和 `cortico-provider-coo`，
 * 同时：
 * 1. 彻底不导入 `cortico-world-desktop-pet`，消除无头服务器 Electron 下载卡死与原生图形依赖；
 * 2. 将 `cortico-world-remote-hub` 设为内置（builtin）World 且默认 `enabled: true`，
 *    控制台不会显示卸载/误关开关，也无需在 `extensions/` 目录手动建软链。
 */
import { join } from 'node:path';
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
import COO_BOT, { followLanguage as followPersonaLanguage, type CooConfig } from 'cortico-bot-coo';
import COO, { CHATGPT, moveChatGPTAccounts, signedIn, vendorOf } from 'cortico-provider-coo';
import {
  REMOTE_HUB_WORLD_DEFINITION,
  RemoteHubWorld,
  attachCallerEdgeTokenMiddleware,
  defaultRemoteHubConfig,
  type RemoteHubConfig,
} from 'cortico-world-remote-hub';
import { bundledWebUiAssets } from '../core/bundled-panels.ts';
import { appLanguage } from '../core/language.ts';
import { DEPLOYMENT, MERGED_WORLD, seed } from '../core/seed.ts';

const LANGUAGE_OPTIONS = 'companion.language';

function hasKey(config: CoreConfig): boolean {
  const entry = config.providers[config.activeProvider];
  if (!entry) return false;
  if (entry.kind === COO.id && vendorOf(entry.baseUrl) === CHATGPT) return signedIn(join(providersRoot(), config.activeProvider));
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

export async function main(): Promise<void> {
  let core: Core<CoreConfig> | null = null;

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

  const definitionBase: BotDefinition<CooConfig> = {
    ...COO_BOT,
    // Cormini's id: Cortico builds and serves Cormini's panel bundle under it
    id: 'cormini',
    declares: [CONSOLE.id, REMOTE_HUB.id],
    build: (loaded, worlds) => {
      const parts = COO_BOT.build(loaded, worlds);
      return {
        ...parts,
        webUi: {
          ...parts.webUi,
          configOptions: (kind) => (kind === LANGUAGE_OPTIONS ? LANGUAGES.map((value) => ({ value, label: LANGUAGE_NAMES[value] })) : []),
        },
      };
    },
  };

  const bundled = [CONSOLE, REMOTE_HUB] as WorldDefinition<WorldSection>[];
  const extensions = await loadExtensions(repoRoot(), {
    reserved: [...bundled.map((w) => w.id), MERGED_WORLD],
    reservedProviders: [...providerModules.map((m) => m.id), COO.id, CHATGPT.id],
  });
  registerProviderModules([COO, ...extensions.providers]);
  moveChatGPTAccounts(providersRoot());
  extensions.webUiAssets.push(...bundledWebUiAssets([
    { kind: 'world', id: REMOTE_HUB.id, packageName: 'cortico-world-remote-hub' },
    { kind: 'llm', id: COO.id, packageName: 'cortico-provider-coo' },
  ]));
  const definition = withWorlds(definitionBase, [...bundled, ...extensions.worlds]);

  const loaded = loadDeployment(definition, deployDir, repoRoot(), join(repoRoot(), 'bots', 'cormini'), providersRoot());
  // 云端模式中 remote-hub 是内置必需 World，防止旧配置误写 enabled: false 导致所有 Edge 失联
  const hubSection = (loaded.config.worlds as unknown as Record<string, Record<string, unknown>>)['remote-hub'];
  if (hubSection && hubSection.enabled === false) {
    hubSection.enabled = true;
  }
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