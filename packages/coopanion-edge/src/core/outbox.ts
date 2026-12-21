import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { TriggerMode } from '../../../../vendor/cortico/src/core/types.ts';
import type { WireEventEnvelope } from './protocol.ts';

export interface OutboxEntry {
  seq: number;
  deviceId: string;
  envelope: WireEventEnvelope;
  trigger: TriggerMode;
  enqueuedAt: number;
  byteSize: number;
}

export interface WalOutboxOptions {
  /** 可选的 WAL 落盘路径（`edge-outbox.jsonl`）；省略则仅存于内存。 */
  filePath?: string;
  maxEntries?: number;
  maxBytes?: number;
}

/** 优先级数字越小，环形缓冲满时越先被淘汰。 */
const EVICTION_PRIORITY: Record<TriggerMode, number> = {
  piggyback: 0,
  debounce: 1,
  flush: 2,
  preempt: 3,
  interrupt: 4,
};

/**
 * 边缘 → 枢纽事件投递的持久化 WAL 环形缓冲。
 * - 默认上限 1,000 条 / 10MB。
 * - 优先淘汰最旧的 `piggyback` / `debounce` 帧，`interrupt` 帧始终保留。
 * - 收到 `event.ack` 后记录 `seq -> assignedCursor` 映射。
 */
export class WalOutbox {
  private readonly filePath?: string;
  private readonly maxEntries: number;
  private readonly maxBytes: number;
  private entries: OutboxEntry[] = [];
  private totalBytes = 0;
  private nextSeq = 1;
  private readonly seqFilePath?: string;
  private readonly seqToCursor = new Map<number, number>();
  private readonly cursorToSeq = new Map<number, number>();
  private evictedCount = 0;

  constructor(opts: WalOutboxOptions = {}) {
    this.filePath = opts.filePath;
    this.seqFilePath = opts.filePath ? `${opts.filePath}.seq` : undefined;
    this.maxEntries = opts.maxEntries ?? 1_000;
    this.maxBytes = opts.maxBytes ?? 10 * 1024 * 1024;
    if (this.filePath) {
      this.loadSeqFloor();
      this.loadFromDisk();
    }
  }

  enqueue(deviceId: string, envelope: WireEventEnvelope, trigger: TriggerMode): OutboxEntry {
    const seq = this.nextSeq++;
    this.persistSeqFloor();
    const serialized = JSON.stringify({ seq, deviceId, envelope, trigger });
    const byteSize = Buffer.byteLength(serialized, 'utf8');
    const entry: OutboxEntry = {
      seq,
      deviceId,
      envelope,
      trigger,
      enqueuedAt: Date.now(),
      byteSize,
    };

    this.entries.push(entry);
    this.totalBytes += byteSize;
    this.enforceLimits();
    this.persistToDisk();
    return entry;
  }

  ack(ackSeq: number, assignedCursor?: number): boolean {
    if (assignedCursor !== undefined) {
      this.seqToCursor.set(ackSeq, assignedCursor);
      this.cursorToSeq.set(assignedCursor, ackSeq);
      // 游标映射只保留最近 5000 条
      if (this.seqToCursor.size > 5_000) {
        const oldestSeq = this.seqToCursor.keys().next().value;
        if (oldestSeq !== undefined) {
          const oldCur = this.seqToCursor.get(oldestSeq);
          this.seqToCursor.delete(oldestSeq);
          if (oldCur !== undefined) this.cursorToSeq.delete(oldCur);
        }
      }
    }
    const idx = this.entries.findIndex((e) => e.seq === ackSeq);
    if (idx === -1) return false;
    const [removed] = this.entries.splice(idx, 1);
    this.totalBytes = Math.max(0, this.totalBytes - removed.byteSize);
    this.persistToDisk();
    return true;
  }

  /** 在本机移除一条尚未确认的条目（例如 ACK 之前被撤回）。 */
  remove(seq: number): boolean {
    return this.ack(seq);
  }

  pending(): readonly OutboxEntry[] {
    return this.entries;
  }

  size(): number {
    return this.entries.length;
  }

  bytes(): number {
    return this.totalBytes;
  }

  evicted(): number {
    return this.evictedCount;
  }

  allocateSeq(): number {
    const seq = this.nextSeq++;
    this.persistSeqFloor();
    return seq;
  }

  resolveSeqForCursor(localCursorOrSeq: number): number {
    return this.cursorToSeq.get(localCursorOrSeq) ?? localCursorOrSeq;
  }

  resolveCursorForSeq(seq: number): number | undefined {
    return this.seqToCursor.get(seq);
  }

  private enforceLimits(): void {
    while (this.entries.length > this.maxEntries || this.totalBytes > this.maxBytes) {
      if (this.entries.length <= 1) break;
      // 找出优先级最低（同优先级取最旧）的条目淘汰；除非全是 interrupt，否则不淘汰 interrupt
      let victimIdx = -1;
      let lowestPriority = Number.POSITIVE_INFINITY;
      for (let i = 0; i < this.entries.length; i++) {
        const prio = EVICTION_PRIORITY[this.entries[i].trigger] ?? 1;
        if (prio < lowestPriority) {
          lowestPriority = prio;
          victimIdx = i;
          if (prio === 0) break; // piggyback is lowest possible
        }
      }
      if (victimIdx === -1) victimIdx = 0;
      const [evicted] = this.entries.splice(victimIdx, 1);
      this.totalBytes = Math.max(0, this.totalBytes - evicted.byteSize);
      this.evictedCount++;
    }
  }

  private loadSeqFloor(): void {
    if (!this.seqFilePath) return;
    try {
      if (existsSync(this.seqFilePath)) {
        const parsed = Number(readFileSync(this.seqFilePath, 'utf8').trim());
        if (Number.isSafeInteger(parsed) && parsed >= 1) {
          this.nextSeq = Math.max(this.nextSeq, parsed);
          return;
        }
      }
      // 首次带着已落盘的 seq 下限启动：从高于历史小序号（1..N）的位置起算，避免与枢纽去重撞车
      this.nextSeq = Math.max(this.nextSeq, Date.now() * 100);
      this.persistSeqFloor();
    } catch { /* ignore */ }
  }

  private persistSeqFloor(): void {
    if (!this.seqFilePath) return;
    try {
      mkdirSync(dirname(this.seqFilePath), { recursive: true });
      const tmp = `${this.seqFilePath}.tmp`;
      writeFileSync(tmp, String(this.nextSeq), { encoding: 'utf8', mode: 0o600 });
      renameSync(tmp, this.seqFilePath);
    } catch { /* ignore */ }
  }

  private loadFromDisk(): void {
    if (!this.filePath || !existsSync(this.filePath)) return;
    try {
      const raw = readFileSync(this.filePath, 'utf8');
      const lines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0);
      for (const line of lines) {
        try {
          const parsed = JSON.parse(line) as OutboxEntry;
          if (typeof parsed.seq === 'number' && parsed.envelope) {
            const byteSize = typeof parsed.byteSize === 'number' ? parsed.byteSize : Buffer.byteLength(line, 'utf8');
            this.entries.push({ ...parsed, byteSize });
            this.totalBytes += byteSize;
            if (parsed.seq >= this.nextSeq) this.nextSeq = parsed.seq + 1;
          }
        } catch {
          // 单行 WAL 损坏时跳过该行，不丢弃其余正常缓冲的条目
        }
      }
      this.enforceLimits();
    } catch {
      this.entries = [];
      this.totalBytes = 0;
    }
  }

  private persistToDisk(): void {
    if (!this.filePath) return;
    mkdirSync(dirname(this.filePath), { recursive: true });
    const content = this.entries.map((e) => JSON.stringify(e)).join('\n') + (this.entries.length ? '\n' : '');
    const tmpPath = `${this.filePath}.tmp`;
    writeFileSync(tmpPath, content, 'utf8');
    renameSync(tmpPath, this.filePath);
  }
}
