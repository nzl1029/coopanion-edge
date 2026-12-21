import { randomUUID } from 'node:crypto';

interface PendingRequest<T> {
  resolve: (value: T | null) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * 基于 Node/Electron 子进程 IPC 的轻量请求/应答协调器。
 * 免去重复的 pending 表、超时与关闭清理样板代码。
 */
export class EdgeIpcBridge {
  private readonly pending = new Map<string, PendingRequest<unknown>>();
  private readonly timeoutMs: number;

  constructor(timeoutMs = 120_000) {
    this.timeoutMs = timeoutMs;
  }

  request<T>(type: string, payload: Record<string, unknown>, timeoutMs = this.timeoutMs): Promise<T | null> {
    if (typeof process.send !== 'function') return Promise.resolve(null);
    return new Promise((resolve) => {
      const id = randomUUID().slice(0, 10);
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) {
          resolve(null);
        }
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, timer });
      process.send!({ type, id, ...payload });
    });
  }

  resolveReply<T>(id: string, value: T | null): boolean {
    const entry = this.pending.get(id);
    if (!entry) return false;
    clearTimeout(entry.timer);
    this.pending.delete(id);
    entry.resolve(value);
    return true;
  }

  dispose(): void {
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.resolve(null);
    }
    this.pending.clear();
  }
}
