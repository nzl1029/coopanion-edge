/**
 * Stages the Agent-free Edge build (`build/edge/`) using an explicit whitelist from `vendor/cortico`
 * (Section 7.1) and bundles `cortico-world-remote-hub`'s WebUI client.
 *
 * Run: `pnpm run build:edge`
 */
import { cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const VENDOR = join(ROOT, 'vendor', 'cortico');
const EDGE_OUT = join(ROOT, 'build', 'edge');

/**
 * Explicit whitelist of pure contract, utility, path, i18n, and extension-resolver files
 * allowed from `vendor/cortico` (Section 7.1). Contains zero Agent core (no MainLoop,
 * WakeBus, EventStore, or Cormini) while allowing bundled local Worlds such as
 * `cortico-world-desktop-pet` to resolve `cortico/*` specifiers in packaged Edge builds.
 */
const LOCALES = ['zh-Hant', 'ja', 'ko', 'fr', 'de', 'es-419', 'pt-BR', 'it', 'ru'] as const;

export const CORTICO_EDGE_WHITELIST = [
  'src/core/types.ts',
  'src/core/config.ts',
  'src/core/config-schema.ts',
  'src/core/language.ts',
  'src/core/util.ts',
  'src/core/fs-busy.ts',
  'src/core/log-context.ts',
  'src/core/template.ts',
  'src/protocol/open-responses/tokens.ts',
  'src/protocol/open-responses/context.ts',
  'src/core/strings.ts',
  ...LOCALES.map((loc) => `src/core/strings.${loc}.ts`),
  'src/paths.ts',
  'src/config-file.ts',
  'src/strings.ts',
  ...LOCALES.map((loc) => `src/strings.${loc}.ts`),
  'src/world.ts',
  'src/worlds/index.ts',
  'src/extensions/runtime.ts',
  'src/extensions/manifest.ts',
  'src/extensions/previous-contract.ts',
  'src/extensions/strings.ts',
  ...LOCALES.map((loc) => `src/extensions/strings.${loc}.ts`),
] as const;

if (!existsSync(join(VENDOR, 'src', 'core', 'types.ts'))) {
  console.error('vendor/cortico is missing: run `git submodule update --init --recursive` first.');
  process.exit(1);
}

const t0 = Date.now();
rmSync(EDGE_OUT, { recursive: true, force: true });
mkdirSync(EDGE_OUT, { recursive: true });

// 1. Copy only whitelisted Cortico contract files (zero MainLoop / WakeBus / EventStore / Cormini)
const corticoOut = join(EDGE_OUT, 'vendor', 'cortico');
for (const rel of CORTICO_EDGE_WHITELIST) {
  const src = join(VENDOR, rel);
  if (!existsSync(src)) {
    console.error(`[stage-edge] missing whitelisted Cortico contract file: ${rel}`);
    process.exit(1);
  }
  const dst = join(corticoOut, rel);
  mkdirSync(dirname(dst), { recursive: true });
  cpSync(src, dst);
}
writeFileSync(
  join(corticoOut, 'package.json'),
  JSON.stringify({ name: 'cortico-edge-contracts', private: true, type: 'module' }, null, 2),
);

// 2. Copy coopanion-edge package into build/edge/packages/coopanion-edge
cpSync(join(ROOT, 'packages', 'coopanion-edge'), join(EDGE_OUT, 'packages', 'coopanion-edge'), {
  recursive: true,
});

// 3. Copy app/ shell (minimal Electron host)
cpSync(join(ROOT, 'app'), join(EDGE_OUT, 'app'), { recursive: true });

// 4. Build cortico-world-remote-hub WebUI bundle for remote Core deployments
const hubDir = join(ROOT, 'packages', 'cortico-world-remote-hub');
const hubBuild = spawnSync(process.execPath, [join(hubDir, 'scripts', 'build-webui.mjs')], {
  cwd: hubDir,
  stdio: 'inherit',
});
if (hubBuild.status !== 0) {
  console.error('[stage-edge] remote-hub webui build failed');
  process.exit(hubBuild.status ?? 1);
}

// 5. Ensure settings window console (`build/console/index.html`) exists so `dev:edge` / `electron .`
// never opens a blank 404 window when `build:cortico` has not been run yet.
if (!existsSync(join(ROOT, 'build', 'console', 'index.html'))) {
  const stageConsole = spawnSync(
    process.platform === 'win32' ? 'corepack.cmd' : 'corepack',
    ['pnpm', 'run', 'build:cortico'],
    { cwd: ROOT, stdio: 'inherit', shell: process.platform === 'win32' },
  );
  if (stageConsole.status !== 0) {
    console.error('[stage-edge] failed to build build/console via build:cortico');
    process.exit(stageConsole.status ?? 1);
  }
}

console.log(`stage-edge done in ${Date.now() - t0} ms -> build/edge/`);
