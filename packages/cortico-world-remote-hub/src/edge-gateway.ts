import { randomBytes, randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { WebSocketServer, type WebSocket } from 'ws';
import {
  BLOB_MAX_UPLOAD_BYTES,
  BLOB_MAX_VIDEO_UPLOAD_BYTES,
  BLOB_PENDING_TTL_MS,
  HEARTBEAT_INTERVAL_MS,
  HEARTBEAT_TIMEOUT_MS,
  type EdgeToHubMessage,
  type HubToEdgeMessage,
} from '../../coopanion-edge/src/core/protocol.ts';
import { resizeImageBuffer, type ImageResizeResult } from './hub/image-resize.ts';

export const BLOB_COMMITTED_TTL_MS = 30 * 60_000;
export const BLOB_MAX_TOTAL_BYTES = 512 * 1024 * 1024;
export const REMOTE_IMAGE_MAX_COUNT = 80;
export const REMOTE_IMAGE_MAX_AGE_MS = 30 * 24 * 60 * 60_000;
export const THUMB_MAX_SIDE_PX = 640;
export const THUMB_WEBP_QUALITY = 80;
const THUMB_CACHE_MAX_ENTRIES = 128;
const THUMB_CACHE_MAX_BYTES = 16 * 1024 * 1024;

export interface PairingRecord {
  id?: string;
  token: string;
  deviceId?: string;
  label: string;
  createdAt: string;
  revoked: boolean;
}

interface StoredEdgeBlob {
  handle: string;
  deviceId: string;
  bytes: Uint8Array;
  mime: string;
  name?: string;
  state: 'pending' | 'committed';
  createdAt: number;
  expiresAt: number;
}

export interface EdgeGatewayOptions {
  host?: string;
  port?: number;
  pendingBlobTtlMs?: number;
  committedBlobTtlMs?: number;
  maxBlobBytes?: number;
  maxVideoBlobBytes?: number;
  maxTotalBlobBytes?: number;
  heartbeatIntervalMs?: number;
  heartbeatTimeoutMs?: number;
  /** 把配对令牌解析成记录；无效或已吊销返回 null。 */
  validatePairingToken: (token: string) => PairingRecord | null;
  /** 取某个已绑定 `deviceId` 当前权威的 `sessionEpoch`。 */
  getActiveSessionEpoch?: (deviceId: string) => number;
  /** 可选的外部 blob 解析器（如 `host.blob(handle)`），用于读取已授权的 `mem:` / `log:`。 */
  resolveCoreBlob?: (handle: string) => { bytes: Uint8Array; mime: string } | null;
  /** 边缘拉取聊天原图的保留张数上限（默认 80；0 表示不限），超限返回 410，仅影响非 thumb 原图下发。 */
  maxRemoteImageCount?: number;
  /** 边缘拉取聊天原图的保留时长上限（默认 30 天；0 表示不限），超限返回 410。 */
  maxRemoteImageAgeMs?: number;
  /** 可选缩略图生成器（默认调用 `resizeImageBuffer` 缩至 640px WebP q=80，无编码器时回退原图）。 */
  thumbnailTransform?: (bytes: Uint8Array, mime: string) => Promise<ImageResizeResult>;
  /** 可选的历史聊天图片按需鉴权回调：会话白名单未命中时，用于放行历史 `desktop-pet.*` 图片句柄。 */
  authorizeChatHistoryBlob?: (deviceId: string, handle: string) => boolean | Promise<boolean>;
  onSocketConnected: (socket: EdgeDeviceSocket, pairing: PairingRecord) => void;
  onSocketMessage: (socket: EdgeDeviceSocket, msg: EdgeToHubMessage) => void | Promise<void>;
  onSocketClosed: (socket: EdgeDeviceSocket) => void;
}

export interface EdgeDeviceSocket {
  readonly socketId: string;
  readonly pairing: PairingRecord;
  deviceId: string | null;
  sessionEpoch: number;
  send(msg: HubToEdgeMessage): boolean;
  close(code?: number, reason?: string): void;
  terminate(): void;
}

const ALLOWED_MIME_PREFIXES = ['image/', 'audio/', 'video/', 'text/'];
const ALLOWED_EXACT_MIMES = new Set(['application/pdf', 'application/json']);

function isMimeAllowed(mime: string): boolean {
  const clean = mime.split(';')[0].trim().toLowerCase();
  return ALLOWED_MIME_PREFIXES.some((p) => clean.startsWith(p)) || ALLOWED_EXACT_MIMES.has(clean);
}

function extractBearerToken(req: IncomingMessage): string {
  const auth = req.headers.authorization;
  if (auth && auth.startsWith('Bearer ')) return auth.slice('Bearer '.length).trim();
  return '';
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
  });
  res.end(payload);
}

/**
 * 托管在 `cortico-world-remote-hub` 内的独立边缘接入网关（默认端口 7789）。
 *
 * 与 Cortico 原生的管理 WebUI 端口（7788）物理隔离——生产环境由前置反向代理
 * （Nginx/Caddy）终止 TLS：
 * - `/edge/ws`：以 DevicePairingToken 认证的 WS 通道，带错误防护。
 * - `POST /edge/blobs`：以 DevicePairingToken 认证的上传（25MB 上限、MIME 白名单、10 分钟 pending TTL，另有有界的 committed LRU/TTL 回收）。
 * - `GET /edge/blobs/:handle`：严格限定在已授权给 `(pairing.deviceId, activeSessionEpoch)` 的句柄。
 */
export class RemoteHubEdgeGateway {
  private readonly opts: EdgeGatewayOptions;
  private readonly host: string;
  private readonly requestedPort: number;
  private readonly pendingBlobTtlMs: number;
  private readonly committedBlobTtlMs: number;
  private readonly maxBlobBytes: number;
  private readonly maxVideoBlobBytes: number;
  private readonly maxTotalBlobBytes: number;
  private readonly maxRemoteImageCount: number;
  private readonly maxRemoteImageAgeMs: number;
  private readonly thumbnailTransform: (bytes: Uint8Array, mime: string) => Promise<ImageResizeResult>;

  private server: Server | null = null;
  private wss: WebSocketServer | null = null;
  private boundPort = 0;

  private readonly blobs = new Map<string, StoredEdgeBlob>();
  private totalBlobBytes = 0;
  /** 按 `${deviceId}:${sessionEpoch}` 记录的已授权 blob 句柄，供 GET /edge/blobs/:handle 使用。 */
  private readonly authorizedHandles = new Map<string, Set<string>>();
  /** 已记录的聊天图片句柄（按插入顺序维护，用于原图下发上限与 410 判定）。 */
  private readonly chatImageOrder = new Map<string, number>();
  /** 缩略图内存 LRU 缓存（`handle -> ImageResizeResult`）。 */
  private readonly thumbCache = new Map<string, ImageResizeResult>();
  private totalThumbBytes = 0;
  private gcTimer: ReturnType<typeof setInterval> | null = null;

  constructor(opts: EdgeGatewayOptions) {
    this.opts = opts;
    this.host = opts.host ?? '127.0.0.1';
    this.requestedPort = opts.port ?? 7789;
    this.pendingBlobTtlMs = opts.pendingBlobTtlMs ?? BLOB_PENDING_TTL_MS;
    this.committedBlobTtlMs = opts.committedBlobTtlMs ?? BLOB_COMMITTED_TTL_MS;
    this.maxBlobBytes = opts.maxBlobBytes ?? BLOB_MAX_UPLOAD_BYTES;
    this.maxVideoBlobBytes = opts.maxVideoBlobBytes ?? BLOB_MAX_VIDEO_UPLOAD_BYTES;
    this.maxTotalBlobBytes = opts.maxTotalBlobBytes ?? BLOB_MAX_TOTAL_BYTES;
    this.maxRemoteImageCount = opts.maxRemoteImageCount ?? REMOTE_IMAGE_MAX_COUNT;
    this.maxRemoteImageAgeMs = opts.maxRemoteImageAgeMs ?? REMOTE_IMAGE_MAX_AGE_MS;
    this.thumbnailTransform =
      opts.thumbnailTransform ??
      ((bytes, mime) => resizeImageBuffer(bytes, mime, { maxSide: THUMB_MAX_SIDE_PX, quality: THUMB_WEBP_QUALITY }));
  }

  async start(): Promise<number> {
    if (this.server) return this.boundPort;

    const srv = createServer((req, res) => {
      void this.handleHttp(req, res).catch((err) => {
        if (!res.headersSent) {
          sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
        }
      });
    });

    // 防住畸形 HTTP 请求 / 客户端 RST 把 Core 进程打崩
    srv.on('clientError', (_err, socket) => {
      if (socket.writable) {
        socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
      }
    });

    const wss = new WebSocketServer({ noServer: true, maxPayload: 32 * 1024 * 1024 });
    wss.on('error', () => {
      // 防止未处理的 WebSocketServer 错误打崩远端 Core
    });

    srv.on('upgrade', (req, socket, head) => {
      let url: URL;
      try {
        url = new URL(req.url || '/', `http://${this.host}`);
      } catch {
        socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
        socket.destroy();
        return;
      }
      if (url.pathname !== '/edge/ws') {
        socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
        socket.destroy();
        return;
      }
      const token = extractBearerToken(req);
      const pairing = token ? this.opts.validatePairingToken(token) : null;
      if (!pairing || pairing.revoked) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        this.attachWs(ws, pairing);
      });
    });

    this.server = srv;
    this.wss = wss;

    await new Promise<void>((resolve, reject) => {
      srv.once('error', reject);
      srv.listen(this.requestedPort, this.host, () => {
        srv.off('error', reject);
        resolve();
      });
    });

    const addr = srv.address();
    this.boundPort = typeof addr === 'object' && addr ? addr.port : this.requestedPort;

    this.gcTimer = setInterval(() => this.sweepOrphanBlobs(), 60_000);
    this.gcTimer.unref?.();

    return this.boundPort;
  }

  async stop(): Promise<void> {
    if (this.gcTimer) {
      clearInterval(this.gcTimer);
      this.gcTimer = null;
    }
    if (this.wss) {
      for (const client of this.wss.clients) {
        try {
          client.close(1001, 'hub_shutdown');
        } catch {
          client.terminate();
        }
      }
      this.wss.close();
      this.wss = null;
    }
    if (this.server) {
      const srv = this.server;
      this.server = null;
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  }

  getPort(): number {
    return this.boundPort;
  }

  /** 把已上传的 pending blob 标记为 committed，并限定保留 TTL（默认 30 分钟）。 */
  commitBlob(handle: string, expectedDeviceId?: string, now = Date.now()): StoredEdgeBlob | null {
    const entry = this.blobs.get(handle);
    if (!entry) return null;
    if (expectedDeviceId !== undefined && entry.deviceId !== expectedDeviceId) return null;
    entry.state = 'committed';
    entry.expiresAt = now + this.committedBlobTtlMs;
    return entry;
  }

  getBlob(handle: string): { bytes: Uint8Array; mime: string; name?: string } | null {
    const entry = this.blobs.get(handle);
    if (entry) return { bytes: entry.bytes, mime: entry.mime, name: entry.name };
    return this.opts.resolveCoreBlob?.(handle) ?? null;
  }

  /** 记录聊天图片句柄的落库时间，供边缘原图下发上限（410 Gone）判定。 */
  recordChatImageHandle(handle: string, recordedAtMs = Date.now()): void {
    if (!handle) return;
    if (this.chatImageOrder.has(handle)) {
      this.chatImageOrder.delete(handle);
    }
    this.chatImageOrder.set(handle, recordedAtMs);
    const hardCap = Math.max(2000, this.maxRemoteImageCount * 8);
    while (this.chatImageOrder.size > hardCap) {
      const oldest = this.chatImageOrder.keys().next().value;
      if (!oldest) break;
      this.chatImageOrder.delete(oldest);
    }
  }

  /** 检查句柄是否已登记为聊天图片。 */
  hasChatImageHandle(handle: string): boolean {
    return this.chatImageOrder.has(handle);
  }

  /** 判断某个已记录的聊天图片句柄是否超出原图云端下发保留窗口（仅作用于非 thumb 原图请求）。 */
  isFullImageExpired(handle: string, now = Date.now()): boolean {
    const recordedAt = this.chatImageOrder.get(handle);
    if (recordedAt === undefined) return false;
    if (this.maxRemoteImageAgeMs > 0 && now - recordedAt > this.maxRemoteImageAgeMs) {
      return true;
    }
    if (this.maxRemoteImageCount > 0 && this.chatImageOrder.size > this.maxRemoteImageCount) {
      let rankFromOldest = 0;
      for (const h of this.chatImageOrder.keys()) {
        if (h === handle) break;
        rankFromOldest++;
      }
      const expiredCutoff = this.chatImageOrder.size - this.maxRemoteImageCount;
      if (rankFromOldest < expiredCutoff) {
        return true;
      }
    }
    return false;
  }

  private putThumbCache(handle: string, res: ImageResizeResult): void {
    const prev = this.thumbCache.get(handle);
    if (prev) {
      this.totalThumbBytes = Math.max(0, this.totalThumbBytes - prev.bytes.byteLength);
      this.thumbCache.delete(handle);
    }
    this.thumbCache.set(handle, res);
    this.totalThumbBytes += res.bytes.byteLength;
    while (
      (this.thumbCache.size > THUMB_CACHE_MAX_ENTRIES || this.totalThumbBytes > THUMB_CACHE_MAX_BYTES) &&
      this.thumbCache.size > 1
    ) {
      const oldest = this.thumbCache.keys().next().value;
      if (!oldest) break;
      const entry = this.thumbCache.get(oldest)!;
      this.thumbCache.delete(oldest);
      this.totalThumbBytes = Math.max(0, this.totalThumbBytes - entry.bytes.byteLength);
    }
  }

  /** 授予某个 `(deviceId, sessionEpoch)` 对指定 blob 句柄的读取权限（6.3 节）。 */
  authorizeHandleForSession(deviceId: string, sessionEpoch: number, handle: string): void {
    const key = `${deviceId}:${sessionEpoch}`;
    let set = this.authorizedHandles.get(key);
    if (!set) {
      set = new Set<string>();
      this.authorizedHandles.set(key, set);
    }
    set.add(handle);
  }

  revokeSessionAuthorizations(deviceId: string, sessionEpoch: number): void {
    this.authorizedHandles.delete(`${deviceId}:${sessionEpoch}`);
  }

  /** 清理过期的 `pending` 孤儿 blob、过期的 `committed` blob，并修剪失效的授权键。 */
  sweepOrphanBlobs(now = Date.now()): number {
    let removed = 0;
    for (const [handle, entry] of this.blobs.entries()) {
      if (now >= entry.expiresAt) {
        this.blobs.delete(handle);
        this.totalBlobBytes = Math.max(0, this.totalBlobBytes - entry.bytes.byteLength);
        removed++;
        for (const [authKey, handles] of this.authorizedHandles.entries()) {
          handles.delete(handle);
          if (handles.size === 0) this.authorizedHandles.delete(authKey);
        }
      }
    }
    return removed;
  }

  private enforceBlobMemoryCap(): void {
    while (this.totalBlobBytes > this.maxTotalBlobBytes && this.blobs.size > 1) {
      const oldestKey = this.blobs.keys().next().value;
      if (!oldestKey) break;
      const entry = this.blobs.get(oldestKey)!;
      this.blobs.delete(oldestKey);
      this.totalBlobBytes = Math.max(0, this.totalBlobBytes - entry.bytes.byteLength);
      for (const [authKey, handles] of this.authorizedHandles.entries()) {
        handles.delete(oldestKey);
        if (handles.size === 0) this.authorizedHandles.delete(authKey);
      }
    }
  }

  getPendingBlobCount(): number {
    let count = 0;
    for (const entry of this.blobs.values()) {
      if (entry.state === 'pending') count++;
    }
    return count;
  }

  getTotalBlobCount(): number {
    return this.blobs.size;
  }

  private attachWs(ws: WebSocket, pairing: PairingRecord): void {
    const socketId = randomUUID().slice(0, 12);
    let lastActivityAt = Date.now();
    const hbInterval = this.opts.heartbeatIntervalMs ?? HEARTBEAT_INTERVAL_MS;
    const hbTimeout = this.opts.heartbeatTimeoutMs ?? HEARTBEAT_TIMEOUT_MS;

    const handle: EdgeDeviceSocket = {
      socketId,
      pairing,
      deviceId: pairing.deviceId ?? null,
      sessionEpoch: 0,
      send(msg: HubToEdgeMessage): boolean {
        if (ws.readyState !== ws.OPEN) return false;
        try {
          ws.send(JSON.stringify(msg));
          return true;
        } catch {
          return false;
        }
      },
      close(code = 1000, reason = 'closing') {
        try {
          ws.close(code, reason);
        } catch {
          ws.terminate();
        }
      },
      terminate() {
        ws.terminate();
      },
    };

    const timer = setInterval(() => {
      if (ws.readyState !== ws.OPEN) return;
      if (Date.now() - lastActivityAt > hbTimeout) {
        ws.terminate();
        return;
      }
      try {
        ws.ping();
      } catch { /* ignore */ }
      handle.send({ type: 'ws.ping', ts: Date.now() });
    }, hbInterval);
    timer.unref?.();

    // P1-4：必须有错误监听，客户端 RST / 畸形帧才不会打崩远端 Core
    ws.on('error', () => {
      clearInterval(timer);
      try {
        ws.terminate();
      } catch { /* ignore */ }
    });

    ws.on('pong', () => {
      lastActivityAt = Date.now();
    });

    ws.on('message', (raw) => {
      lastActivityAt = Date.now();
      if (pairing.revoked) {
        handle.close(4001, 'pairing_revoked');
        return;
      }
      let msg: EdgeToHubMessage;
      try {
        msg = JSON.parse(raw.toString('utf8')) as EdgeToHubMessage;
      } catch {
        return;
      }
      if (msg.type === 'ws.ping') {
        handle.send({ type: 'ws.pong', ts: msg.ts });
        return;
      }
      if (msg.type === 'ws.pong') return;
      void this.opts.onSocketMessage(handle, msg);
    });

    ws.on('close', () => {
      clearInterval(timer);
      this.opts.onSocketClosed(handle);
    });

    this.opts.onSocketConnected(handle, pairing);
  }

  private async handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url || '/', `http://${this.host}:${this.boundPort}`);
    const pathname = url.pathname;
    const method = (req.method || 'GET').toUpperCase();

    if (pathname === '/edge/health' && method === 'GET') {
      sendJson(res, 200, { ok: true, pendingBlobs: this.getPendingBlobCount(), totalBlobs: this.blobs.size });
      return;
    }

    // 在边缘端口上显式拦掉任何 Admin / Core 管理接口（6.1 节）
    if (pathname.startsWith('/api/')) {
      sendJson(res, 403, { error: 'Admin API is isolated from Edge Gateway port' });
      return;
    }

    const token = extractBearerToken(req);
    const pairing = token ? this.opts.validatePairingToken(token) : null;
    if (!pairing || pairing.revoked) {
      sendJson(res, 401, { error: 'Invalid or revoked DevicePairingToken' });
      return;
    }

    // P1-1：权威设备身份必须来自 pairing.deviceId（绝不能靠请求头伪造）
    const authoritativeDeviceId = pairing.deviceId;
    if (!authoritativeDeviceId) {
      sendJson(res, 403, { error: 'Pairing token is not yet bound to a device; complete WS handshake first' });
      return;
    }
    const headerDeviceId = req.headers['x-device-id'];
    if (typeof headerDeviceId === 'string' && headerDeviceId && headerDeviceId !== authoritativeDeviceId) {
      sendJson(res, 403, { error: 'Forbidden: x-device-id does not match pairing token identity' });
      return;
    }

    const activeEpoch = this.opts.getActiveSessionEpoch
      ? this.opts.getActiveSessionEpoch(authoritativeDeviceId)
      : Number(req.headers['x-session-epoch'] || 0);

    // POST /edge/blobs：上传 pending blob（常规 25MB / video/* 100MB）+ MIME 白名单
    if (pathname === '/edge/blobs' && method === 'POST') {
      const mime = String(req.headers['content-type'] || '').trim();
      if (!mime || !isMimeAllowed(mime)) {
        sendJson(res, 415, { error: `Unsupported MIME type: ${mime || 'empty'}` });
        return;
      }
      const isVideoMime = mime.split(';')[0].trim().toLowerCase().startsWith('video/');
      const effectiveMaxBytes = isVideoMime ? this.maxVideoBlobBytes : this.maxBlobBytes;
      const chunks: Buffer[] = [];
      let total = 0;
      let tooLarge = false;
      for await (const chunk of req) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += buf.byteLength;
        if (total > effectiveMaxBytes) {
          tooLarge = true;
          break;
        }
        chunks.push(buf);
      }
      if (tooLarge) {
        sendJson(res, 413, { error: `Blob exceeds max limit of ${effectiveMaxBytes} bytes` });
        return;
      }
      const bytes = new Uint8Array(Buffer.concat(chunks));
      const nameHeader = req.headers['x-blob-name'];
      let name: string | undefined;
      if (typeof nameHeader === 'string' && nameHeader) {
        try {
          name = decodeURIComponent(nameHeader);
        } catch {
          sendJson(res, 400, { error: 'Malformed percent-encoding in x-blob-name header' });
          return;
        }
      }
      const handle = `edge:${randomBytes(12).toString('hex')}`;
      const now = Date.now();
      this.blobs.set(handle, {
        handle,
        deviceId: authoritativeDeviceId,
        bytes,
        mime,
        name,
        state: 'pending',
        createdAt: now,
        expiresAt: now + this.pendingBlobTtlMs,
      });
      this.totalBlobBytes += bytes.byteLength;
      this.enforceBlobMemoryCap();
      if (activeEpoch > 0) {
        this.authorizeHandleForSession(authoritativeDeviceId, activeEpoch, handle);
      }
      sendJson(res, 200, { handle, state: 'pending', size: bytes.byteLength, mime });
      return;
    }

    // GET /edge/blobs/:handle：严格校验 `(pairing.deviceId, activeEpoch)` 权威白名单
    const blobMatch = pathname.match(/^\/edge\/blobs\/(.+)$/);
    if (blobMatch && method === 'GET') {
      let handle: string;
      try {
        handle = decodeURIComponent(blobMatch[1]);
      } catch {
        sendJson(res, 400, { error: 'Malformed percent-encoding in blob handle' });
        return;
      }
      const allowed = activeEpoch > 0 ? this.authorizedHandles.get(`${authoritativeDeviceId}:${activeEpoch}`) : undefined;
      let isAuthorized = Boolean(allowed && allowed.has(handle));
      if (!isAuthorized && activeEpoch > 0 && this.opts.authorizeChatHistoryBlob) {
        const ok = await this.opts.authorizeChatHistoryBlob(authoritativeDeviceId, handle);
        if (ok) {
          this.authorizeHandleForSession(authoritativeDeviceId, activeEpoch, handle);
          isAuthorized = true;
        }
      }
      if (!isAuthorized) {
        sendJson(res, 403, { error: 'Forbidden: blob handle is not authorized for this device session' });
        return;
      }
      const found = this.getBlob(handle);
      if (!found) {
        sendJson(res, 404, { error: 'Blob not found' });
        return;
      }
      const wantThumb = url.searchParams.get('thumb') === '1' || url.searchParams.get('thumb') === 'true';
      const isImage = found.mime.split(';')[0].trim().toLowerCase().startsWith('image/');
      if (!wantThumb && isImage && this.isFullImageExpired(handle)) {
        sendJson(res, 410, {
          error: 'remote_image_expired',
          message: 'Full-size image exceeded remote retention limit; request ?thumb=1 instead',
        });
        return;
      }
      if (wantThumb && isImage) {
        let thumb = this.thumbCache.get(handle);
        if (!thumb) {
          thumb = await this.thumbnailTransform(found.bytes, found.mime);
          this.putThumbCache(handle, thumb);
        }
        res.writeHead(200, {
          'content-type': thumb.mime,
          'content-length': thumb.bytes.byteLength,
          'cache-control': 'no-store',
          'x-blob-thumb': thumb.transformed ? '1' : 'fallback',
        });
        res.end(Buffer.from(thumb.bytes));
        return;
      }
      res.writeHead(200, {
        'content-type': found.mime,
        'content-length': found.bytes.byteLength,
        'cache-control': 'no-store',
      });
      res.end(Buffer.from(found.bytes));
      return;
    }

    sendJson(res, 404, { error: 'Not found on Edge Gateway' });
  }
}
