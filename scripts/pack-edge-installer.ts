/**
 * Builds an installable, auto-updating Coopanion Edge desktop package (`dist-edge/`)
 * from `build/edge-app/` (already verified by `scripts/pack-edge.ts` Zero-Agent CI gate).
 *
 * Publish source resolution (for `electron-updater` / `latest.yml`):
 * 1. `COOPANION_UPDATE_URL`: generic HTTPS static server URL (e.g. `https://example.com/updates/`).
 * 2. `COOPANION_UPDATE_OWNER` + `COOPANION_UPDATE_REPO`, or `GITHUB_REPOSITORY` (`owner/repo`) in CI.
 *
 * Run: `corepack pnpm run build:edge:installer`
 */
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const OUT = join(ROOT, 'build', 'edge-app');
const ARCH = process.env.PACK_ARCH || (process.arch === 'arm64' ? 'arm64' : 'x64');
const PORTABLE = process.env.COOPANION_CHANNEL === 'portable';

function run(cmd: string, args: string[], cwd: string): void {
  const res = spawnSync(cmd, args, {
    cwd,
    stdio: 'inherit',
    shell: process.platform === 'win32',
  });
  if (res.status !== 0) {
    process.exit(res.status ?? 1);
  }
}

function resolvePublishConfig(): { cliArgs: string[]; releasesUrl?: string } {
  const genericUrl = (process.env.COOPANION_UPDATE_URL || '').trim();
  if (genericUrl) {
    return {
      cliArgs: ['-c.publish.provider=generic', `-c.publish.url=${genericUrl}`],
      releasesUrl: genericUrl,
    };
  }

  let owner = (process.env.COOPANION_UPDATE_OWNER || '').trim();
  let repo = (process.env.COOPANION_UPDATE_REPO || '').trim();
  const ghRepo = (process.env.GITHUB_REPOSITORY || '').trim();
  if ((!owner || !repo) && ghRepo.includes('/')) {
    const [o, r] = ghRepo.split('/');
    owner = owner || o;
    repo = repo || r;
  }
  if (!owner || !repo) {
    try {
      const originRes = spawnSync('git', ['remote', 'get-url', 'origin'], { cwd: ROOT, encoding: 'utf8' });
      const rawUrl = (originRes.stdout || '').trim();
      const match = rawUrl.match(/github\.com[:/]([^/]+)\/([^/]+?)(?:\.git)?$/i);
      if (match) {
        owner = owner || match[1];
        repo = repo || match[2];
      }
    } catch { /* ignore if not a git checkout */ }
  }

  if (owner && repo) {
    return {
      cliArgs: [
        '-c.publish.provider=github',
        `-c.publish.owner=${owner}`,
        `-c.publish.repo=${repo}`,
      ],
      releasesUrl: `https://github.com/${owner}/${repo}/releases/latest`,
    };
  }

  return { cliArgs: [] };
}

if (!existsSync(join(OUT, 'package.json'))) {
  console.error('[pack-edge-installer] build/edge-app does not exist. Run `pnpm run pack:edge` first.');
  process.exit(1);
}

// 1. Ensure settings console & desktop-pet assets are built and staged into build/edge-app
if (!existsSync(join(ROOT, 'build', 'console', 'index.html'))) {
  run('corepack', ['pnpm', 'run', 'build:cortico'], ROOT);
}

mkdirSync(join(OUT, 'build'), { recursive: true });
cpSync(join(ROOT, 'build', 'console'), join(OUT, 'build', 'console'), { recursive: true });

// 2. Patch build/edge-app/package.json with Edge mode marker, releasesUrl & flat runtime deps
// Align with scripts/pack.ts: hoist desktop-pet's non-workspace deps here so npm installs
// a flat node_modules + package-lock.json with target-arch native binaries (avoiding npm
// `workspace:` protocol errors and arborist `file:` peer crashes).
const rootPkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as {
  version: string;
  description?: string;
  author?: unknown;
  homepage?: string;
  license?: string;
  dependencies?: Record<string, string>;
};
const petSrc = join(ROOT, 'packages', 'cortico-world-desktop-pet');
const petPkg = JSON.parse(readFileSync(join(petSrc, 'package.json'), 'utf8')) as {
  version: string;
  dependencies?: Record<string, string>;
};
const edgePkg = JSON.parse(readFileSync(join(OUT, 'package.json'), 'utf8')) as Record<string, unknown>;
const publish = resolvePublishConfig();

const deps: Record<string, string> = {
  ...(edgePkg.dependencies as Record<string, string> | undefined),
  tsx: rootPkg.dependencies?.tsx ?? '^4.23.15',
  ws: rootPkg.dependencies?.ws ?? '^8.21.3',
  pnpm: rootPkg.dependencies?.pnpm ?? '11.28.6',
  ...(PORTABLE ? {} : { 'electron-updater': rootPkg.dependencies?.['electron-updater'] ?? '^6.8.9' }),
};
for (const [dep, version] of Object.entries(petPkg.dependencies ?? {})) {
  if (dep === 'cortico-provider-coo' || version.startsWith('workspace:')) continue;
  deps[dep] = version;
}

edgePkg.version = rootPkg.version;
edgePkg.description = 'Lightweight Edge client for Coopanion';
if (rootPkg.author) edgePkg.author = rootPkg.author;
edgePkg.homepage = publish.releasesUrl || rootPkg.homepage || 'https://github.com/Pal-AI-Lab/Coopanion';
if (rootPkg.license) edgePkg.license = rootPkg.license;
edgePkg.coopanion = {
  mode: 'edge',
  channel: PORTABLE ? 'portable' : 'github',
  ...(publish.releasesUrl ? { releasesUrl: publish.releasesUrl } : {}),
};
edgePkg.dependencies = deps;
if (deps['sherpa-onnx-node']) {
  // sherpa-onnx-node loads its Windows-on-Arm binary from the sibling package without declaring it
  edgePkg.optionalDependencies = { 'sherpa-onnx-win-arm64': deps['sherpa-onnx-node'] };
}
writeFileSync(join(OUT, 'package.json'), JSON.stringify(edgePkg, null, 2), 'utf8');

// 3. Install flat runtime dependencies & target-arch native binaries into build/edge-app
run(
  'npm',
  ['install', '--omit=dev', '--no-audit', '--no-fund', '--loglevel=error', `--os=${process.platform}`, `--cpu=${ARCH}`],
  OUT,
);

// 4. Copy workspace packages into node_modules AFTER npm install and register them in package.json
// so electron-builder ships them (same pattern as scripts/pack.ts).
const skipWorkspaceNoise = (base: string) => (src: string) => {
  const rel = relative(base, src).split(sep);
  return !rel.some((p) => ['node_modules', '.git', 'tests', 'scratch'].includes(p));
};

const petNodeMod = join(OUT, 'node_modules', 'cortico-world-desktop-pet');
rmSync(petNodeMod, { recursive: true, force: true });
cpSync(petSrc, petNodeMod, { recursive: true, filter: skipWorkspaceNoise(petSrc) });
// Remove workspace-only peer entry from the staged copy so electron-builder emits zero unresolved-dep warnings
const stagedPetPkgPath = join(petNodeMod, 'package.json');
const stagedPetPkg = JSON.parse(readFileSync(stagedPetPkgPath, 'utf8')) as { dependencies?: Record<string, string> };
if (stagedPetPkg.dependencies) {
  delete stagedPetPkg.dependencies['cortico-provider-coo'];
  writeFileSync(stagedPetPkgPath, JSON.stringify(stagedPetPkg, null, 2), 'utf8');
}

const manifestAfterInstall = JSON.parse(readFileSync(join(OUT, 'package.json'), 'utf8')) as {
  dependencies: Record<string, string>;
};
manifestAfterInstall.dependencies['cortico-world-desktop-pet'] = petPkg.version;
writeFileSync(join(OUT, 'package.json'), JSON.stringify(manifestAfterInstall, null, 2), 'utf8');

// 5. Invoke electron-builder with electron-builder.edge.yml
const target = process.platform === 'win32' ? '--win' : process.platform === 'darwin' ? '--mac' : '--linux';
const winArm64Args =
  process.platform === 'win32' && ARCH === 'arm64'
    ? [`-c.nsis.artifactName=Coopanion-Edge-Setup-${rootPkg.version}-arm64.exe`, '-c.publish.channel=latest-arm64']
    : [];
if (winArm64Args.length) process.env.ELECTRON_BUILDER_7Z_FILTER = 'BCJ';

const builderBin = join(
  ROOT,
  'node_modules',
  '.bin',
  process.platform === 'win32' ? 'electron-builder.cmd' : 'electron-builder',
);

run(
  builderBin,
  [
    target,
    ...(PORTABLE ? ['zip'] : []),
    `--${ARCH}`,
    '--publish',
    'never',
    '--projectDir',
    OUT,
    '--config',
    join(ROOT, 'electron-builder.edge.yml'),
    ...publish.cliArgs,
    ...winArm64Args,
    ...process.argv.slice(2),
  ],
  ROOT,
);

// 6. Verify target-arch native binaries and bundled desktop-pet runtime in packed output
const NATIVE = [
  `@esbuild/${process.platform}-${ARCH}`,
  `@koromix/koffi-${process.platform}-${ARCH}`,
  `sherpa-onnx-${process.platform === 'win32' ? 'win' : process.platform}-${ARCH}`,
];
const packed =
  process.platform === 'darwin'
    ? join(ROOT, 'dist-edge', ARCH === 'x64' ? 'mac' : `mac-${ARCH}`, 'Coopanion Edge.app', 'Contents', 'Resources', 'app')
    : join(
        ROOT,
        'dist-edge',
        `${process.platform === 'win32' ? 'win' : 'linux'}${ARCH === 'x64' ? '' : `-${ARCH}`}-unpacked`,
        'resources',
        'app',
      );
const missingNative = NATIVE.filter((name) => !existsSync(join(packed, 'node_modules', name, 'package.json')));
if (missingNative.length > 0) {
  console.error(`[pack-edge-installer] 打包出的应用缺少 ${process.platform}-${ARCH} 原生包: ${missingNative.join(', ')} (${relative(ROOT, packed)})`);
  process.exit(1);
}
const requiredFiles = [
  join(packed, 'node_modules', 'cortico-world-desktop-pet', 'package.json'),
  join(packed, 'node_modules', 'cortico-world-desktop-pet', 'dist', 'webui.js'),
  join(packed, 'node_modules', 'cortico-world-desktop-pet', 'src', 'ENV_PROMPT.md'),
  join(packed, 'packages', 'coopanion-edge', 'src', 'pet', 'address-shim.ts'),
  join(packed, 'vendor', 'cortico', 'src', 'extensions', 'runtime.ts'),
];
const missingFiles = requiredFiles.filter((file) => !existsSync(file));
if (missingFiles.length > 0) {
  console.error(`[pack-edge-installer] 打包出的应用缺少必要运行时文件: ${missingFiles.map((f) => relative(packed, f)).join(', ')}`);
  process.exit(1);
}
if (existsSync(join(packed, 'node_modules', 'cortico-provider-coo'))) {
  console.error('[pack-edge-installer] 打包出的 Edge 应用不应包含 node_modules/cortico-provider-coo');
  process.exit(1);
}
if (ARCH === process.arch) {
  // Smoke-verify that the packaged app can resolve `cortico/*` + address-shim and load `cortico-world-desktop-pet` + `koffi`
  // completely standalone (prevents silent `worldCount=0` regressions when upstream adds transitive imports).
  const tsxLoader = pathToFileURL(join(packed, 'node_modules', 'tsx', 'dist', 'loader.mjs')).href;
  const smoke = spawnSync(
    process.execPath,
    [
      '--import',
      tsxLoader,
      '-e',
      "Promise.all([import('./vendor/cortico/src/extensions/runtime.ts'), import('./packages/coopanion-edge/src/pet/desktop-pet-host.ts')]).then(([, host]) => { host.registerEdgeAddressResolver(); return Promise.all([import('cortico-world-desktop-pet'), import('koffi')]); }).then(([pet, koffi]) => { if (typeof pet.desktopPetDefinition !== 'function') throw new Error('missing desktopPetDefinition'); if (!koffi) throw new Error('missing koffi'); })",
    ],
    { cwd: packed, stdio: 'inherit' },
  );
  if (smoke.status !== 0) {
    console.error(`[pack-edge-installer] 打包出的应用无法加载 cortico-world-desktop-pet / koffi (exit=${smoke.status})`);
    process.exit(smoke.status ?? 1);
  }
}

console.log(`[pack-edge-installer] OK -> dist-edge/ (arch=${ARCH}, native=${NATIVE.join(', ')}, publish=${publish.releasesUrl ?? 'none'})`);
