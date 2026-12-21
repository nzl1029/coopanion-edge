import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { PeerCertificate } from 'node:tls';
import WebSocket from 'ws';
import {
  BLOB_MAX_UPLOAD_BYTES,
  EDGE_PROTOCOL_VERSION,
  HEARTBEAT_INTERVAL_MS,
  HEARTBEAT_TIMEOUT_MS,
  RECONNECT_BACKOFF_STEPS_MS,
  type EdgeToHubMessage,
  type HubToEdgeMessage,
  type WireLanEndpoint,
  type WireTransitionManifestEntry,
  type WireWorldDescriptor,
} from './protocol.ts';
import type { BlobTransport } from './proxy-host.ts';
import type { WalOutbox } from './outbox.ts';

export interface TlsTrustConfig {
  /** 私有/内网部署用的自定义 CA 包路径。 */
  caPath?: string;
  /** 用于固定的期望 SHA-256 证书指纹（冒号分隔或纯十六进制）。 */
  pinnedSha256?: string;
}

export interface EdgeWsClientOptions {
  /** 远端枢纽边缘 WS 地址，如 `wss://hub.example.com/edge/ws` 或 `ws://127.0.0.1:7789/edge/ws`。 */
  hubWsUrl: string;
  /** 远端枢纽边缘 HTTP 基址，用于 `/edge/blobs`，如 `https://hub.example.com` 或 `http://127.0.0.1:7789`。 */
  hubHttpUrl: string;
  deviceId: string;
  deviceAlias: string;
  pairingToken: string;
  outbox: WalOutbox;
  tls?: TlsTrustConfig;
  heartbeatIntervalMs?: number;
  heartbeatTimeoutMs?: number;
  collectWorlds: () => Promise<WireWorldDescriptor[]>;
  getPackIds?: () => string[];
  getTransitionManifest?: () => WireTransitionManifestEntry[];
  getLanEndpoints?: () => WireLanEndpoint[];
  onMessage: (msg: HubToEdgeMessage) => void | Promise<void>;
  onWelcome?: (msg: Extract<HubToEdgeMessage, { type: 'server.welcome' }>) => void;
  onConfigSync?: (msg: Extract<HubToEdgeMessage, { type: 'config.sync' }>) => void;
  onStateChange?: (state: EdgeConnectionState) => void;
  onProtocolIncompatible?: (info: { code: string; message: string; serverProtocolVersion?: number }) => void;
}

export type EdgeConnectionState = 'disconnected' | 'connecting' | 'connected';

export interface EdgeConnectionDiagnostics {
  state: EdgeConnectionState;
  deviceId: string;
  deviceAlias: string;
  sessionEpoch: number;
  reconnectAttempts: number;
  outboxSize: number;
  outboxBytes: number;
  lastRttMs: number | null;
  lastConnectedAt: string | null;
  protocolIncompatibleReason?: string | null;
}

export interface ThreeStageDiagResult {
  traceId: string;
  edgeToHubRttMs: number;
  hubToLlmLatencyMs: number | null;
  totalMs: number;
}

/** 规范化 SHA-256 指纹字符串，便于做恒定时间比较。 */
export function normalizeFingerprint(fp: string): string {
  return fp.replace(/[:\s-]/g, '').toLowerCase();
}

/**
 * 构造严格校验的 TLS 选项（绝不使用 `rejectUnauthorized: false`）。
 * 支持自定义 CA 文件与 SHA-256 证书固定，适配内网部署。
 */
export function buildStrictTlsOptions(tls?: TlsTrustConfig): Record<string, unknown> {
  const out: Record<string, unknown> = {
    rejectUnauthorized: true,
  };
  if (tls?.caPath) {
    out.ca = readFileSync(tls.caPath);
  }
  if (tls?.pinnedSha256) {
    const expected = normalizeFingerprint(tls.pinnedSha256);
    out.checkServerIdentity = (_host: string, cert: PeerCertificate) => {
      const actual = normalizeFingerprint(cert.fingerprint256 || '');
      if (actual !== expected) {
        return new Error(`TLS certificate pin mismatch: expected ${expected}, got ${actual}`);
      }
      return undefined;
    };
  }
  return out;
}

/**
 * 边缘 ↔ 远端枢纽的 WebSocket 客户端，外加 `/edge/blobs` 的 HTTP 传输。
 *
 * 实现边缘长连接心跳与重连策略：
 * - 10 秒心跳（`ws.ping` / `ws.pong`），25 秒无响应即 `terminate()` 半开连接。
 * - 指数退避 `1s -> 2s -> 4s -> 8s -> 16s -> 30s`，叠加 ±20% 抖动。
 * - `client.hello` → `server.welcome` 握手，`sessionEpoch` 由枢纽签发。
 * - 重连后重放 Outbox，热变更时发 `client.capabilities_update`。
 */
export class EdgeWsClient {
  private readonly opts: EdgeWsClientOptions;
  private ws: WebSocket | null = null;
  private state: EdgeConnectionState = 'disconnected';
  private stopped = false;
  private sessionEpoch = 0;
  private assignedAlias: string;
  private blobEndpoint: string;
  private reconnectAttempts = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private lastActivityAt = 0;
  private lastRttMs: number | null = null;
  private lastConnectedAt: string | null = null;
  private lastCapabilitiesHash: string | null = null;
  private protocolIncompatibleReason: string | null = null;
  private readonly pendingDiags = new Map<
    string,
    { t0: number; resolve: (r: ThreeStageDiagResult) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }
  >();

  constructor(opts: EdgeWsClientOptions) {
    this.opts = opts;
    this.assignedAlias = opts.deviceAlias;
    this.blobEndpoint = `${opts.hubHttpUrl.replace(/\/$/, '')}/edge/blobs`;
  }

  start(): void {
    this.stopped = false;
    this.protocolIncompatibleReason = null;
    this.connectNow();
  }

  stop(): void {
    this.stopped = true;
    this.clearTimers();
    for (const pending of this.pendingDiags.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error('Edge WS client stopped'));
    }
    this.pendingDiags.clear();
    if (this.ws) {
      try {
        this.ws.close(1000, 'edge_shutdown');
      } catch {
        this.ws.terminate();
      }
      this.ws = null;
    }
    this.setState('disconnected');
  }

  isConnected(): boolean {
    return this.state === 'connected' && this.ws?.readyState === WebSocket.OPEN;
  }

  getSessionEpoch(): number {
    return this.sessionEpoch;
  }

  getAssignedAlias(): string {
    return this.assignedAlias;
  }

  getDiagnostics(): EdgeConnectionDiagnostics {
    return {
      state: this.state,
      deviceId: this.opts.deviceId,
      deviceAlias: this.assignedAlias,
      sessionEpoch: this.sessionEpoch,
      reconnectAttempts: this.reconnectAttempts,
      outboxSize: this.opts.outbox.size(),
      outboxBytes: this.opts.outbox.bytes(),
      lastRttMs: this.lastRttMs,
      lastConnectedAt: this.lastConnectedAt,
      protocolIncompatibleReason: this.protocolIncompatibleReason,
    };
  }

  send(msg: EdgeToHubMessage): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    try {
      this.ws.send(JSON.stringify(msg));
      return true;
    } catch {
      return false;
    }
  }

  private computeCapabilitiesHash(
    worlds: WireWorldDescriptor[],
    packIds: string[],
    transitionManifest?: WireTransitionManifestEntry[],
    lanEndpoints?: WireLanEndpoint[],
  ): string {
    return createHash('sha256')
      .update(
        JSON.stringify({
          worlds,
          packIds,
          ...(transitionManifest && transitionManifest.length > 0 ? { transitionManifest } : {}),
          ...(lanEndpoints && lanEndpoints.length > 0 ? { lanEndpoints } : {}),
        }),
      )
      .digest('hex');
  }

  /** 推送能力热更新（新增/移除本机 World 或形象包），无需重连。 */
  async sendCapabilitiesUpdate(opts?: { onlyIfChanged?: boolean }): Promise<boolean> {
    if (!this.isConnected() || this.sessionEpoch <= 0) return false;
    const worlds = await this.opts.collectWorlds();
    const packIds = this.opts.getPackIds?.() ?? [];
    const transitionManifest = this.opts.getTransitionManifest?.();
    const lanEndpoints = this.opts.getLanEndpoints?.();
    const hash = this.computeCapabilitiesHash(worlds, packIds, transitionManifest, lanEndpoints);
    if (opts?.onlyIfChanged && hash === this.lastCapabilitiesHash) {
      return false;
    }
    const sent = this.send({
      type: 'client.capabilities_update',
      sessionEpoch: this.sessionEpoch,
      worlds,
      packIds,
      ...(transitionManifest && transitionManifest.length > 0 ? { transitionManifest } : {}),
      ...(lanEndpoints && lanEndpoints.length > 0 ? { lanEndpoints } : {}),
    });
    if (sent) this.lastCapabilitiesHash = hash;
    return sent;
  }

  /** 执行三段式诊断探针（`边缘 → 枢纽 → 大模型`）。 */
  async runThreeStageDiag(timeoutMs = 5_000): Promise<ThreeStageDiagResult> {
    if (!this.isConnected()) {
      throw new Error('Edge client is not connected to Remote Hub');
    }
    const traceId = randomUUID().slice(0, 12);
    const t0 = Date.now();
    return new Promise<ThreeStageDiagResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingDiags.delete(traceId);
        reject(new Error(`diag.ping timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pendingDiags.set(traceId, { t0, resolve, reject, timer });
      const ok = this.send({ type: 'diag.ping', traceId, t0 });
      if (!ok) {
        clearTimeout(timer);
        this.pendingDiags.delete(traceId);
        reject(new Error('Failed to send diag.ping'));
      }
    });
  }

  /** 创建以 `DevicePairingToken` 认证、面向 `/edge/blobs` 的 `BlobTransport`。 */
  createBlobTransport(): BlobTransport {
    return {
      upload: async (bytes: Uint8Array, mime: string, name?: string): Promise<string> => {
        const url = new URL(this.blobEndpoint);
        const headers: Record<string, string> = {
          authorization: `Bearer ${this.opts.pairingToken}`,
          'content-type': mime,
          'x-device-id': this.opts.deviceId,
          'x-session-epoch': String(this.sessionEpoch),
          'content-length': String(bytes.byteLength),
        };
        if (name) headers['x-blob-name'] = encodeURIComponent(name);

        const body = await this.httpCall(url, 'POST', headers, Buffer.from(bytes));
        const parsed = JSON.parse(body.toString('utf8')) as { handle?: string; error?: string };
        if (!parsed.handle) throw new Error(parsed.error || 'Missing blob handle in response');
        return parsed.handle;
      },

      download: async (handle: string): Promise<{ bytes: Uint8Array; mime: string } | null> => {
        const url = new URL(`${this.blobEndpoint}/${encodeURIComponent(handle)}`);
        const headers: Record<string, string> = {
          authorization: `Bearer ${this.opts.pairingToken}`,
          'x-device-id': this.opts.deviceId,
          'x-session-epoch': String(this.sessionEpoch),
        };
        try {
          const { status, data, contentType } = await this.httpCallWithMeta(url, 'GET', headers);
          if (status !== 200) return null;
          return { bytes: new Uint8Array(data), mime: contentType || 'application/octet-stream' };
        } catch {
          return null;
        }
      },
    };
  }

  private connectNow(): void {
    if (this.stopped) return;
    this.clearTimers();
    this.setState('connecting');

    let url: URL;
    let wsOpts: WebSocket.ClientOptions;
    try {
      url = new URL(this.opts.hubWsUrl);
      const isSecure = url.protocol === 'wss:';
      wsOpts = {
        headers: {
          authorization: `Bearer ${this.opts.pairingToken}`,
          'x-device-id': this.opts.deviceId,
        },
        ...(isSecure ? buildStrictTlsOptions(this.opts.tls) : {}),
      };
    } catch (err) {
      console.error(`[coopanion-edge] Failed to initialize WS connection options: ${err instanceof Error ? err.message : String(err)}`);
      this.setState('disconnected');
      if (!this.stopped) this.scheduleReconnect();
      return;
    }

    let socket: WebSocket;
    try {
      socket = new WebSocket(url.toString(), wsOpts);
    } catch (err) {
      console.error(`[coopanion-edge] Failed to open WebSocket connection: ${err instanceof Error ? err.message : String(err)}`);
      this.setState('disconnected');
      if (!this.stopped) this.scheduleReconnect();
      return;
    }
    this.ws = socket;

    socket.on('open', () => {
      void (async () => {
        try {
          this.lastActivityAt = Date.now();
          const worlds = await this.opts.collectWorlds();
          const packIds = this.opts.getPackIds?.() ?? [];
          const transitionManifest = this.opts.getTransitionManifest?.();
          const lanEndpoints = this.opts.getLanEndpoints?.();
          if (this.ws !== socket || socket.readyState !== WebSocket.OPEN) return;
          const sentHello = this.send({
            type: 'client.hello',
            protocolVersion: EDGE_PROTOCOL_VERSION,
            deviceId: this.opts.deviceId,
            deviceAlias: this.opts.deviceAlias,
            pairingToken: this.opts.pairingToken,
            platform: process.platform,
            worlds,
            packIds,
            ...(transitionManifest && transitionManifest.length > 0 ? { transitionManifest } : {}),
            ...(lanEndpoints && lanEndpoints.length > 0 ? { lanEndpoints } : {}),
          });
          if (sentHello) {
            this.lastCapabilitiesHash = this.computeCapabilitiesHash(worlds, packIds, transitionManifest, lanEndpoints);
          }
          this.startHeartbeat(socket);
        } catch (err) {
          console.error(`[coopanion-edge] Failed to send client.hello: ${err instanceof Error ? err.message : String(err)}`);
          try {
            socket.close(1011, 'hello_init_failed');
          } catch {
            socket.terminate();
          }
        }
      })();
    });

    socket.on('pong', () => {
      this.lastActivityAt = Date.now();
    });

    socket.on('message', (raw) => {
      this.lastActivityAt = Date.now();
      let msg: HubToEdgeMessage;
      try {
        msg = JSON.parse(raw.toString('utf8')) as HubToEdgeMessage;
      } catch {
        return;
      }
      void this.handleIncoming(msg);
    });

    socket.on('close', () => {
      this.clearTimers();
      if (this.ws === socket) this.ws = null;
      this.setState('disconnected');
      if (!this.stopped && !this.protocolIncompatibleReason) this.scheduleReconnect();
    });

    socket.on('error', () => {
      // 'close' 紧跟在 'error' 之后触发
    });
  }

  private async handleIncoming(msg: HubToEdgeMessage): Promise<void> {
    if (msg.type === 'ws.ping') {
      this.send({ type: 'ws.pong', ts: msg.ts });
      return;
    }
    if (msg.type === 'ws.pong') {
      this.lastRttMs = Math.max(0, Date.now() - msg.ts);
      return;
    }
    if (msg.type === 'diag.ping') {
      const now = Date.now();
      this.send({ type: 'diag.pong', traceId: msg.traceId, t0: msg.t0, t1: now, t2: now });
      return;
    }
    if (msg.type === 'diag.pong') {
      const pending = this.pendingDiags.get(msg.traceId);
      if (pending) {
        clearTimeout(pending.timer);
        this.pendingDiags.delete(msg.traceId);
        const totalMs = Math.max(0, Date.now() - pending.t0);
        const edgeToHubRttMs = Math.max(0, totalMs - (msg.llmLatencyMs ?? 0));
        this.lastRttMs = edgeToHubRttMs;
        pending.resolve({
          traceId: msg.traceId,
          edgeToHubRttMs,
          hubToLlmLatencyMs: msg.llmLatencyMs ?? null,
          totalMs,
        });
      }
      return;
    }
    if (msg.type === 'server.error' && msg.code === 'PROTOCOL_UNSUPPORTED') {
      const reason = msg.message || `Protocol version mismatch (client=${EDGE_PROTOCOL_VERSION})`;
      this.protocolIncompatibleReason = reason;
      this.opts.onProtocolIncompatible?.({ code: msg.code, message: reason });
      try {
        this.ws?.close(4003, 'protocol_unsupported');
      } catch {
        this.ws?.terminate();
      }
      return;
    }
    if (msg.type === 'server.welcome') {
      if (msg.protocolVersion !== EDGE_PROTOCOL_VERSION) {
        const reason = `Unsupported server protocolVersion=${String(msg.protocolVersion)}, client requires ${EDGE_PROTOCOL_VERSION}`;
        this.protocolIncompatibleReason = reason;
        this.opts.onProtocolIncompatible?.({
          code: 'PROTOCOL_UNSUPPORTED',
          message: reason,
          serverProtocolVersion: msg.protocolVersion,
        });
        try {
          this.ws?.close(4003, 'protocol_unsupported');
        } catch {
          this.ws?.terminate();
        }
        return;
      }
      this.sessionEpoch = msg.sessionEpoch;
      this.assignedAlias = msg.assignedAlias;
      if (msg.blobEndpoint) {
        const resolved = this.resolveSafeBlobEndpoint(msg.blobEndpoint);
        if (resolved) {
          this.blobEndpoint = resolved;
        }
      }
      this.reconnectAttempts = 0;
      this.lastConnectedAt = new Date().toISOString();
      this.setState('connected');
      this.opts.onWelcome?.(msg);

      // 按顺序重放未确认的 Outbox 条目
      for (const entry of this.opts.outbox.pending()) {
        this.send({
          type: 'event.push',
          deviceId: entry.deviceId,
          seq: entry.seq,
          envelope: entry.envelope,
          trigger: entry.trigger,
        });
      }
      return;
    }
    if (msg.type === 'config.sync') {
      this.opts.onConfigSync?.(msg);
      return;
    }
    await this.opts.onMessage(msg);
  }

  private startHeartbeat(socket: WebSocket): void {
    const intervalMs = this.opts.heartbeatIntervalMs ?? HEARTBEAT_INTERVAL_MS;
    const timeoutMs = this.opts.heartbeatTimeoutMs ?? HEARTBEAT_TIMEOUT_MS;
    this.heartbeatTimer = setInterval(() => {
      if (socket.readyState !== WebSocket.OPEN) return;
      if (Date.now() - this.lastActivityAt > timeoutMs) {
        socket.terminate();
        return;
      }
      try {
        socket.ping();
      } catch { /* ignore */ }
      this.send({ type: 'ws.ping', ts: Date.now() });
    }, intervalMs);
    this.heartbeatTimer.unref?.();
  }

  private scheduleReconnect(): void {
    const stepIdx = Math.min(this.reconnectAttempts, RECONNECT_BACKOFF_STEPS_MS.length - 1);
    const baseMs = RECONNECT_BACKOFF_STEPS_MS[stepIdx];
    const jitter = 0.8 + Math.random() * 0.4; // ±20%
    const delayMs = Math.round(baseMs * jitter);
    this.reconnectAttempts++;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connectNow();
    }, delayMs);
    this.reconnectTimer.unref?.();
  }

  private clearTimers(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private setState(next: EdgeConnectionState): void {
    if (this.state === next) return;
    this.state = next;
    this.opts.onStateChange?.(next);
  }

  private async httpCall(url: URL, method: string, headers: Record<string, string>, body?: Buffer): Promise<Buffer> {
    const { status, data } = await this.httpCallWithMeta(url, method, headers, body);
    if (status < 200 || status >= 300) {
      throw new Error(`HTTP ${status}: ${data.toString('utf8')}`);
    }
    return data;
  }

  private resolveSafeBlobEndpoint(endpoint: string): string | null {
    const trimmed = endpoint.trim();
    if (!trimmed) return null;
    try {
      const base = new URL(this.opts.hubHttpUrl);
      if (trimmed.startsWith('/')) {
        if (trimmed.startsWith('//') || trimmed.startsWith('/\\')) return null;
        const resolved = new URL(trimmed, base);
        if (resolved.origin !== base.origin) return null;
        return resolved.toString().replace(/\/$/, '');
      }
      const parsed = new URL(trimmed);
      if (parsed.origin !== base.origin) return null;
      if (base.protocol === 'https:' && parsed.protocol !== 'https:') return null;
      return parsed.toString().replace(/\/$/, '');
    } catch {
      return null;
    }
  }

  private httpCallWithMeta(
    url: URL,
    method: string,
    headers: Record<string, string>,
    body?: Buffer,
    timeoutMs = 30_000,
    maxResponseBytes = BLOB_MAX_UPLOAD_BYTES + 64 * 1024,
  ): Promise<{ status: number; data: Buffer; contentType: string }> {
    return new Promise((resolve, reject) => {
      const isHttps = url.protocol === 'https:';
      const reqFn = isHttps ? httpsRequest : httpRequest;
      let settled = false;
      const fail = (err: Error) => {
        if (settled) return;
        settled = true;
        reject(err);
      };
      const req = reqFn(
        url,
        {
          method,
          headers,
          timeout: timeoutMs,
          ...(isHttps ? buildStrictTlsOptions(this.opts.tls) : {}),
        },
        (res) => {
          const chunks: Buffer[] = [];
          let totalBytes = 0;
          res.on('data', (chunk: Buffer) => {
            totalBytes += chunk.byteLength;
            if (totalBytes > maxResponseBytes) {
              res.destroy();
              req.destroy();
              fail(new Error(`Blob HTTP response exceeds max limit of ${maxResponseBytes} bytes`));
              return;
            }
            chunks.push(chunk);
          });
          res.on('end', () => {
            if (settled) return;
            settled = true;
            resolve({
              status: res.statusCode ?? 0,
              data: Buffer.concat(chunks),
              contentType: String(res.headers['content-type'] ?? ''),
            });
          });
          res.on('error', (err) => fail(err));
        },
      );
      req.on('timeout', () => {
        req.destroy(new Error(`Blob HTTP request timed out after ${timeoutMs}ms`));
      });
      req.on('error', (err) => fail(err));
      if (body) req.write(body);
      req.end();
    });
  }
}
