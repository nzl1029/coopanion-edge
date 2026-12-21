import { spawn } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { EDGE_RELEASE_TAG_RE, compareSemver } from '../../../coopanion-edge/src/core/protocol.ts';

export interface RemoteUpdateStatus {
  enabled: boolean;
  serverVersion: string;
  inProgress: boolean;
  phase: 'idle' | 'checking' | 'fetching' | 'checkout' | 'installing' | 'building' | 'restarting' | 'done' | 'failed';
  targetTag: string | null;
  startedAt: string | null;
  updatedAt: string | null;
  error: string | null;
}

export interface HubSelfUpdateTriggerResult {
  ok: boolean;
  status: 'started' | 'in_progress' | 'up_to_date' | 'disabled' | 'invalid_tag';
  targetTag?: string;
  serverVersion: string;
  error?: string;
}

export interface HubSelfUpdaterOptions {
  dataDir?: string;
  selfUpdateEnabled?: boolean;
  serverVersion?: string;
  runSelfUpdate?: (targetTag: string, statusFile: string) => Promise<{ ok: boolean; error?: string }>;
  requestRestart?: () => void;
  onBeforeRestart?: () => void;
}

const HUB_SELF_UPDATE_FILE = fileURLToPath(import.meta.url);
const REMOTE_REPO_ROOT = resolve(dirname(HUB_SELF_UPDATE_FILE), '..', '..', '..', '..');
const MAX_UPDATER_STDERR_BYTES = 64 * 1024;

export function readRepoPackageVersion(): string {
  try {
    const pkgPath = join(REMOTE_REPO_ROOT, 'package.json');
    if (existsSync(pkgPath)) {
      const parsed = JSON.parse(readFileSync(pkgPath, 'utf8')) as { version?: unknown };
      if (typeof parsed.version === 'string' && parsed.version.trim()) return parsed.version.trim();
    }
  } catch { /* ignore */ }
  return '0.0.0';
}

/**
 * 云端 Hub 按 Release 标签自更新与优雅重启控制器（独立子模块）。
 * 仅由 `RemoteHubWorld` 在通过管理员令牌校验后触发。
 */
export class HubSelfUpdater {
  private readonly opts: HubSelfUpdaterOptions;
  private readonly updateStatusPath?: string;
  private readonly serverVersion: string;

  private updateInProgress = false;
  private updatePhase: RemoteUpdateStatus['phase'] = 'idle';
  private updateTargetTag: string | null = null;
  private updateStartedAt: string | null = null;
  private updateUpdatedAt: string | null = null;
  private updateError: string | null = null;

  constructor(opts: HubSelfUpdaterOptions = {}) {
    this.opts = opts;
    this.serverVersion = opts.serverVersion || readRepoPackageVersion();
    if (opts.dataDir) {
      this.updateStatusPath = join(opts.dataDir, 'remote-update-status.json');
    }
  }

  getServerVersion(): string {
    return this.serverVersion;
  }

  isInProgress(): boolean {
    return this.updateInProgress;
  }

  isSelfUpdateEnabled(): boolean {
    if (typeof this.opts.selfUpdateEnabled === 'boolean') return this.opts.selfUpdateEnabled;
    return process.env.COOPANION_REMOTE_SELF_UPDATE === '1';
  }

  getUpdateStatus(): RemoteUpdateStatus {
    let phase = this.updatePhase;
    let updatedAt = this.updateUpdatedAt;
    let error = this.updateError;
    if (this.updateInProgress && this.updateStatusPath && existsSync(this.updateStatusPath)) {
      try {
        const parsed = JSON.parse(readFileSync(this.updateStatusPath, 'utf8')) as {
          phase?: string;
          updatedAt?: string;
          error?: string | null;
        };
        if (parsed.phase && ['checking', 'fetching', 'checkout', 'installing', 'building', 'restarting', 'failed'].includes(parsed.phase)) {
          phase = parsed.phase as RemoteUpdateStatus['phase'];
        }
        if (typeof parsed.updatedAt === 'string') updatedAt = parsed.updatedAt;
        if (typeof parsed.error === 'string' || parsed.error === null) error = parsed.error;
      } catch { /* ignore transient read while updater writes */ }
    }
    return {
      enabled: this.isSelfUpdateEnabled(),
      serverVersion: this.serverVersion,
      inProgress: this.updateInProgress,
      phase,
      targetTag: this.updateTargetTag,
      startedAt: this.updateStartedAt,
      updatedAt,
      error,
    };
  }

  triggerSelfUpdate(rawTag: string): HubSelfUpdateTriggerResult {
    if (!this.isSelfUpdateEnabled()) {
      return {
        ok: false,
        status: 'disabled',
        serverVersion: this.serverVersion,
        error: '远端未启用自动更新（需在远端设置环境变量 COOPANION_REMOTE_SELF_UPDATE=1）',
      };
    }
    const targetTag = rawTag.trim();
    if (!EDGE_RELEASE_TAG_RE.test(targetTag)) {
      return {
        ok: false,
        status: 'invalid_tag',
        targetTag,
        serverVersion: this.serverVersion,
        error: `无效的 Release 标签「${targetTag}」，仅支持 edge-v<版本号>`,
      };
    }
    if (compareSemver(targetTag, this.serverVersion) <= 0) {
      return {
        ok: true,
        status: 'up_to_date',
        targetTag,
        serverVersion: this.serverVersion,
      };
    }
    if (this.updateInProgress) {
      return {
        ok: true,
        status: 'in_progress',
        targetTag: this.updateTargetTag ?? targetTag,
        serverVersion: this.serverVersion,
      };
    }

    this.updateInProgress = true;
    this.updatePhase = 'checking';
    this.updateTargetTag = targetTag;
    this.updateStartedAt = new Date().toISOString();
    this.updateUpdatedAt = this.updateStartedAt;
    this.updateError = null;

    void this.executeSelfUpdate(targetTag);
    return {
      ok: true,
      status: 'started',
      targetTag,
      serverVersion: this.serverVersion,
    };
  }

  private async executeSelfUpdate(targetTag: string): Promise<void> {
    const statusFile = this.updateStatusPath ?? '';
    try {
      const res = this.opts.runSelfUpdate
        ? await this.opts.runSelfUpdate(targetTag, statusFile)
        : await this.spawnReleaseUpdater(targetTag, statusFile);
      if (!res.ok) {
        this.updateInProgress = false;
        this.updatePhase = 'failed';
        this.updateError = res.error || '远端更新失败';
        this.updateUpdatedAt = new Date().toISOString();
        return;
      }
      this.updatePhase = 'restarting';
      this.updateError = null;
      this.updateUpdatedAt = new Date().toISOString();
      this.opts.onBeforeRestart?.();
      setTimeout(() => {
        this.triggerGracefulRestart();
      }, 500);
    } catch (err) {
      this.updateInProgress = false;
      this.updatePhase = 'failed';
      this.updateError = err instanceof Error ? err.message : String(err);
      this.updateUpdatedAt = new Date().toISOString();
    }
  }

  private spawnReleaseUpdater(targetTag: string, statusFile: string): Promise<{ ok: boolean; error?: string }> {
    const scriptPath = join(REMOTE_REPO_ROOT, 'deploy', 'update-remote.mjs');
    if (!existsSync(scriptPath)) {
      return Promise.resolve({ ok: false, error: `Updater script not found: ${scriptPath}` });
    }
    const args = [scriptPath, '--tag', targetTag, '--repo-dir', REMOTE_REPO_ROOT];
    if (statusFile) args.push('--status-file', statusFile);
    return new Promise((resolveRun) => {
      // 显式忽略 stdout，避免子进程大量输出撑满 64KB 管道缓冲导致死锁挂起
      const child = spawn(process.execPath, args, {
        cwd: REMOTE_REPO_ROOT,
        stdio: ['ignore', 'ignore', 'pipe'],
        env: { ...process.env, CI: 'true' },
      });
      const stderrChunks: Buffer[] = [];
      let stderrBytes = 0;
      child.stderr?.on('data', (c: Buffer) => {
        if (stderrBytes >= MAX_UPDATER_STDERR_BYTES) return;
        const remain = MAX_UPDATER_STDERR_BYTES - stderrBytes;
        const slice = c.byteLength > remain ? c.subarray(0, remain) : c;
        stderrChunks.push(slice);
        stderrBytes += slice.byteLength;
      });
      child.on('error', (err) => resolveRun({ ok: false, error: err.message }));
      child.on('exit', (code) => {
        if (code === 0) {
          resolveRun({ ok: true });
        } else {
          const stderr = Buffer.concat(stderrChunks).toString('utf8').trim();
          resolveRun({ ok: false, error: stderr || `update-remote exited with code ${code ?? -1}` });
        }
      });
    });
  }

  private triggerGracefulRestart(): void {
    if (this.opts.requestRestart) {
      this.opts.requestRestart();
      return;
    }
    if (this.opts.dataDir) {
      try {
        writeFileSync(join(this.opts.dataDir, '.restart-request'), `${new Date().toISOString()}\n`, 'utf8');
      } catch { /* ignore */ }
    }
    const restartCmd = (process.env.COOPANION_REMOTE_RESTART_CMD || '').trim();
    if (restartCmd) {
      const child = spawn(restartCmd, { shell: true, detached: true, stdio: 'ignore' });
      child.unref();
      return;
    }
    try {
      process.kill(process.pid, 'SIGTERM');
    } catch { /* ignore */ }
  }
}
