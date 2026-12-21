/**
 * 远端服务器按 Release 标签（`edge-v*`）执行安全自更新的独立脚本。
 *
 * 仅允许更新到正式发布的 `edge-v<semver>` 标签，绝不跟随任意未发版提交。
 * 可由 `cortico-world-remote-hub` 在收到已鉴权的管理端触发时调用，
 * 也可在服务器上手动执行：
 *
 *   node deploy/update-remote.mjs --tag edge-v0.2.28
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const TAG_PATTERN = /^edge-v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

function parseArgs(argv) {
  const out = {
    tag: '',
    repoDir: resolve(dirname(fileURLToPath(import.meta.url)), '..'),
    remote: 'origin',
    statusFile: '',
  };
  for (let i = 0; i < argv.length; i += 1) {
    const k = argv[i];
    const v = argv[i + 1];
    if (k === '--tag' && v) { out.tag = v.trim(); i += 1; }
    else if (k === '--repo-dir' && v) { out.repoDir = resolve(v); i += 1; }
    else if (k === '--remote' && v) { out.remote = v.trim(); i += 1; }
    else if (k === '--status-file' && v) { out.statusFile = resolve(v); i += 1; }
  }
  return out;
}

function writeStatus(statusFile, payload) {
  if (!statusFile) return;
  try {
    mkdirSync(dirname(statusFile), { recursive: true });
    const tmp = `${statusFile}.tmp`;
    writeFileSync(tmp, JSON.stringify({ ...payload, updatedAt: new Date().toISOString() }, null, 2), 'utf8');
    renameSync(tmp, statusFile);
  } catch { /* ignore status write failures */ }
}

function runBin(cmd, args, cwd) {
  const isWin = process.platform === 'win32';
  const bin = isWin && cmd === 'corepack' ? 'corepack.cmd' : cmd;
  return execFileSync(bin, args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, CI: 'true', ELECTRON_SKIP_BINARY_DOWNLOAD: '1' },
  });
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!TAG_PATTERN.test(args.tag)) {
    const msg = `Invalid release tag: "${args.tag}". Expected format edge-v<semver>.`;
    writeStatus(args.statusFile, { phase: 'failed', targetTag: args.tag, error: msg });
    console.error(`[update-remote] ${msg}`);
    process.exit(2);
  }

  const startedAt = new Date().toISOString();
  const report = (phase, extra = {}) => {
    writeStatus(args.statusFile, { phase, targetTag: args.tag, startedAt, ...extra });
    console.log(`[update-remote] phase=${phase} tag=${args.tag}`);
  };

  try {
    report('checking');
    const dirty = runBin('git', ['status', '--porcelain'], args.repoDir).trim();
    if (dirty) {
      throw new Error('Remote git working tree has uncommitted changes; aborting automatic update.');
    }

    report('fetching');
    runBin('git', ['fetch', args.remote, '--tags', '--prune'], args.repoDir);

    // 确认目标 Release 标签真实存在
    try {
      runBin('git', ['rev-parse', '--verify', `refs/tags/${args.tag}^{commit}`], args.repoDir);
    } catch {
      throw new Error(`Release tag ${args.tag} not found on remote "${args.remote}".`);
    }

    report('checkout');
    const branch = runBin('git', ['symbolic-ref', '--short', '-q', 'HEAD'], args.repoDir).trim();
    if (branch) {
      try {
        runBin('git', ['merge', '--ff-only', `refs/tags/${args.tag}`], args.repoDir);
      } catch {
        runBin('git', ['checkout', '--detach', `refs/tags/${args.tag}`], args.repoDir);
      }
    } else {
      runBin('git', ['checkout', '--detach', `refs/tags/${args.tag}`], args.repoDir);
    }

    runBin('git', ['submodule', 'update', '--init', '--recursive'], args.repoDir);

    report('installing');
    try {
      runBin('corepack', ['pnpm', 'install', '--frozen-lockfile'], args.repoDir);
    } catch {
      runBin('corepack', ['pnpm', 'install'], args.repoDir);
    }

    report('building');
    runBin('corepack', ['pnpm', 'run', 'build:cortico'], args.repoDir);

    report('ready_to_restart', { error: null });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    writeStatus(args.statusFile, { phase: 'failed', targetTag: args.tag, startedAt, error: message });
    console.error(`[update-remote] failed: ${message}`);
    process.exit(1);
  }
}

main();
