import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';
import type { WireLanEndpoint, WireLanSyncPeerTicket } from '../core/protocol.ts';
import {
  DEFAULT_LAN_ALLOWED_CIDRS,
  collectLocalLanIps,
  filterAllowedLanEndpoints,
  getIpv4Subnet24,
  hasSharedLanRoute,
  isVirtualInterfaceName,
  matchesIpv4Cidr,
  parseIpv4ToUint32,
  parseLanCidrsEnv,
} from './lan/lan-network-selector.ts';
import {
  computeAuthMac,
  computeServerAuthMac,
  decodeSessionMasterKey,
  decodeSingleFrame,
  decryptLanFrame,
  deriveSessionCiphers,
  encodeSingleFrame,
  encryptLanFrame,
  type CipherDirectionState,
  type LanQosPriority,
  type LanSessionKeyMaterial,
} from './lan/lan-crypto-v2.ts';

export {
  DEFAULT_LAN_ALLOWED_CIDRS,
  collectLocalLanIps,
  decodeSingleFrame,
  encodeSingleFrame,
  filterAllowedLanEndpoints,
  getIpv4Subnet24,
  hasSharedLanRoute,
  isVirtualInterfaceName,
  matchesIpv4Cidr,
  parseIpv4ToUint32,
  parseLanCidrsEnv,
  type LanQosPriority,
  type LanSessionKeyMaterial,
};

const LAN_MAX_WS_PAYLOAD_BYTES = 4 * 1024 * 1024;
const LAN_P2_LOW_WATER_BYTES = 256 * 1024;
const LAN_AUTH_TIMEOUT_MS = 2_000;
const LAN_AUTH_CLOCK_SKEW_MS = 60_000;

export interface LanDirectTransportOptions {
  deviceId: string;
  enabled?: boolean;
  port?: number;
  bindHost?: string;
  probeTimeoutMs?: number;
  /** 允许局域网直连上报与探测的 CIDR / 前缀列表，默认 RFC1918 全段。 */
  allowedCidrs?: string[];
  /** 是否仅探测与本机同 `/24` 网段的地址，默认 `false`（同 `/24` 仍优先）。 */
  sameSubnetOnly?: boolean;
  /** 仅用于本机自动化测试，允许 `127.0.0.1` 绕过 CIDR 过滤。 */
  allowLoopbackForTest?: boolean;
  onLog?: (line: string) => void;
  onSignal?: (fromDeviceId: string, signalType: string, payload: unknown) => void;
  onBinary?: (fromDeviceId: string, meta: Record<string, unknown>, data: Uint8Array) => void;
}

interface QueuedFrame {
  priority: LanQosPriority;
  header: Record<string, unknown>;
  payload?: Uint8Array;
}

export interface LanConnectedPeerSnapshot {
  deviceId: string;
  direction: 'inbound' | 'outbound';
  ip: string;
  port: number;
  connectedAt: number;
  lastRttMs: number | null;
}

interface PooledPeerConn {
  deviceId: string;
  keyId?: string;
  direction: 'inbound' | 'outbound';
  ws: WebSocket;
  endpoint: WireLanEndpoint;
  connectedAt: number;
  lastRttMs: number | null;
  txCipher: CipherDirectionState;
  rxCipher: CipherDirectionState;
  lastRecvSeq: bigint;
  queues: [QueuedFrame[], QueuedFrame[], QueuedFrame[]];
  drainTimer: ReturnType<typeof setTimeout> | null;
  pendingPings: Map<string, { t0: number; resolve: (halfRttMs: number) => void; timer: ReturnType<typeof setTimeout> }>;
}

function enableTcpNoDelay(ws: WebSocket): void {
  const sock = (ws as unknown as {
    _socket?: {
      setNoDelay?: (noDelay?: boolean) => void;
      setKeepAlive?: (enable?: boolean, initialDelay?: number) => void;
    };
  })._socket;
  try {
    sock?.setNoDelay?.(true);
    // 启用内核态 TCP Keepalive（60s），在不主动断连的前提下自动回收手机离网/切流量产生的半开僵尸连接
    sock?.setKeepAlive?.(true, 60_000);
  } catch { /* ignore */ }
}

/**
 * 纯化后的边缘设备间加密局域网直连传输底座（LAN Direct Bus v2）：
 * - 不含任何桌宠/业务耦合（多端演出同步已收口至 `PeerChannel.scope('fx_sync_play')`）；
 * - 放开 RFC1918 私网（同 `/24` 优先 + 过滤虚拟网卡）；
 * - URL 零明文凭证，首帧 HMAC-SHA256 认证 + 一次性票据即用即删 / 24h 长效会话密钥；
 * - HKDF 双向密钥派生 + `AES-256-GCM` 帧级加密 + 单调 `seq` 防重放；
 * - 单帧二进制打包 `[4B headerLen][JSON][binary]`，根除并发串包；
 * - 3 级 QoS 队列（`P0 > P1 > P2`）+ `P2` 256KB 低水位背压；
 * - 双 Ping 测 RTT + `TCP_NODELAY` + 字典序消除双 Socket 竞态。
 */
export class LanDirectTransport {
  private readonly opts: Required<
    Pick<
      LanDirectTransportOptions,
      'deviceId' | 'enabled' | 'port' | 'bindHost' | 'probeTimeoutMs' | 'allowLoopbackForTest'
    >
  > &
    Pick<LanDirectTransportOptions, 'onLog' | 'onSignal' | 'onBinary'>;

  private allowedCidrs: string[];
  private sameSubnetOnly: boolean;
  private server: Server | null = null;
  private wss: WebSocketServer | null = null;
  private boundPort = 0;
  private readonly peerSessionKeys = new Map<string, LanSessionKeyMaterial>();
  private readonly seenAuthNonces = new Map<string, number>();
  private readonly peerPool = new Map<string, PooledPeerConn>();

  constructor(opts: LanDirectTransportOptions) {
    this.opts = {
      deviceId: opts.deviceId,
      enabled: opts.enabled ?? process.env.COOPANION_LAN_ENABLED !== '0',
      port: opts.port ?? (Number(process.env.COOPANION_LAN_PORT) || 0),
      bindHost: opts.bindHost ?? (opts.allowLoopbackForTest ? '127.0.0.1' : '0.0.0.0'),
      probeTimeoutMs: opts.probeTimeoutMs ?? 350,
      allowLoopbackForTest: opts.allowLoopbackForTest ?? false,
      onLog: opts.onLog,
      onSignal: opts.onSignal,
      onBinary: opts.onBinary,
    };
    const envCidrs = parseLanCidrsEnv(process.env.COOPANION_LAN_CIDRS);
    this.allowedCidrs =
      opts.allowedCidrs && opts.allowedCidrs.length > 0
        ? [...opts.allowedCidrs]
        : envCidrs ?? [...DEFAULT_LAN_ALLOWED_CIDRS];
    this.sameSubnetOnly = opts.sameSubnetOnly ?? process.env.COOPANION_LAN_SAME_SUBNET_ONLY === '1';
  }

  /** 运行时热更新局域网允许的 CIDR 范围与同网段开关。 */
  updateLanPolicy(policy: { allowedCidrs?: string[]; sameSubnetOnly?: boolean }): void {
    if (Array.isArray(policy.allowedCidrs) && policy.allowedCidrs.length > 0) {
      this.allowedCidrs = [...policy.allowedCidrs];
    }
    if (typeof policy.sameSubnetOnly === 'boolean') {
      this.sameSubnetOnly = policy.sameSubnetOnly;
    }
  }

  async start(): Promise<boolean> {
    if (!this.opts.enabled || this.server) return false;
    const srv = createServer((_req, res) => {
      res.writeHead(404).end('Not Found');
    });
    srv.on('clientError', (_err, socket) => {
      try {
        if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
      } catch { /* ignore */ }
    });

    const wss = new WebSocketServer({ noServer: true, maxPayload: LAN_MAX_WS_PAYLOAD_BYTES });
    wss.on('error', (err) => {
      this.opts.onLog?.(`[lan:warn] wss error: ${err.message}`);
    });

    srv.on('upgrade', (req, socket, head) => {
      let pathname = '';
      try {
        pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;
      } catch {
        pathname = '';
      }
      if (pathname !== '/lan') {
        socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        enableTcpNoDelay(ws);
        const rawIp = req.socket.remoteAddress || '';
        const remoteIp = rawIp.startsWith('::ffff:') ? rawIp.slice(7) : (rawIp || 'inbound');
        const remotePort = req.socket.remotePort || 0;
        this.handleIncomingHandshake(ws, { ip: remoteIp, port: remotePort });
      });
    });

    try {
      await new Promise<void>((resolve, reject) => {
        const onErr = (err: Error) => {
          srv.off('listening', onListen);
          reject(err);
        };
        const onListen = () => {
          srv.off('error', onErr);
          resolve();
        };
        srv.once('error', onErr);
        srv.once('listening', onListen);
        srv.listen(this.opts.port, this.opts.bindHost);
      });
      const addr = srv.address();
      this.boundPort = typeof addr === 'object' && addr ? addr.port : 0;
      this.server = srv;
      this.wss = wss;
      this.opts.onLog?.(`[lan] direct listener ready on ${this.opts.bindHost}:${this.boundPort}`);
      return true;
    } catch (err) {
      this.opts.onLog?.(`[lan] listener disabled (bind failed): ${err instanceof Error ? err.message : String(err)}`);
      try { wss.close(); } catch { /* ignore */ }
      try { srv.close(); } catch { /* ignore */ }
      return false;
    }
  }

  async stop(): Promise<void> {
    for (const id of [...this.peerPool.keys()]) {
      this.evictPoolConn(id);
    }
    this.peerSessionKeys.clear();
    this.seenAuthNonces.clear();
    const wss = this.wss;
    const srv = this.server;
    this.wss = null;
    this.server = null;
    this.boundPort = 0;
    if (wss) {
      for (const c of wss.clients) {
        try { c.close(); } catch { /* ignore */ }
      }
      try { wss.close(); } catch { /* ignore */ }
    }
    if (srv) {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  }

  /** 返回当前可上报给 Hub 的局域网监听端点列表（按 `allowedCidrs` 过滤并排除虚拟网卡）。 */
  getEndpoints(): WireLanEndpoint[] {
    if (!this.server || this.boundPort <= 0) return [];
    if (this.opts.allowLoopbackForTest) {
      return [{ ip: '127.0.0.1', port: this.boundPort }];
    }
    return collectLocalLanIps(this.allowedCidrs).map((ip) => ({ ip, port: this.boundPort }));
  }

  /** 登记与对端共享的 24h 长效会话密钥（单轨鉴权唯一真值源）。 */
  registerSessionKey(peerDeviceId: string, keyMaterial: LanSessionKeyMaterial): void {
    this.peerSessionKeys.set(peerDeviceId, keyMaterial);
  }

  /** 收到 `peer.key_revoke` 时立即吊销会话密钥并关闭对应直连连接。 */
  revokePeerSessionKey(target: { deviceId?: string; keyId?: string }): void {
    if (target.deviceId) {
      this.peerSessionKeys.delete(target.deviceId);
      this.evictPoolConn(target.deviceId);
    }
    if (target.keyId) {
      for (const [devId, key] of this.peerSessionKeys.entries()) {
        if (key.keyId === target.keyId) {
          this.peerSessionKeys.delete(devId);
          this.evictPoolConn(devId);
        }
      }
      for (const [devId, conn] of this.peerPool.entries()) {
        if (conn.keyId === target.keyId) {
          this.evictPoolConn(devId);
        }
      }
    }
  }

  /** 运行时绑定或替换通用信令与二进制帧回调（供 `PeerChannel` 挂载统一路由）。 */
  setHandlers(handlers: {
    onSignal?: (fromDeviceId: string, signalType: string, payload: unknown) => void;
    onBinary?: (fromDeviceId: string, meta: Record<string, unknown>, data: Uint8Array) => void;
  }): void {
    if (handlers.onSignal !== undefined) this.opts.onSignal = handlers.onSignal;
    if (handlers.onBinary !== undefined) this.opts.onBinary = handlers.onBinary;
  }

  /** 判断与指定设备的局域网直连是否处于活跃可用状态。 */
  isPeerConnected(peerDeviceId: string): boolean {
    const conn = this.peerPool.get(peerDeviceId);
    return Boolean(conn && conn.ws.readyState === WebSocket.OPEN);
  }

  /** 公开按需建连/复用入口（供 `PeerChannel` 及上层协调器使用）。 */
  async ensurePeerConnected(peer: WireLanSyncPeerTicket, sessionId: string): Promise<boolean> {
    if (peer.keyId && peer.sessionKeyBase64 && peer.expiresAt) {
      this.registerSessionKey(peer.deviceId, {
        keyId: peer.keyId,
        sessionKeyBase64: peer.sessionKeyBase64,
        expiresAt: peer.expiresAt,
      });
    }
    const conn = await this.connectPeer(peer, sessionId);
    return Boolean(conn && conn.ws.readyState === WebSocket.OPEN);
  }

  /** 双 Ping 测算半程 RTT（毫秒，取两次最小值降低单次抖动）。 */
  async measurePeerHalfRttMs(peerDeviceId: string, timeoutMs = 200): Promise<number> {
    const conn = this.peerPool.get(peerDeviceId);
    if (!conn || conn.ws.readyState !== WebSocket.OPEN) return 0;
    const first = await this.singlePingHalfRttMs(conn, timeoutMs);
    if (conn.ws.readyState !== WebSocket.OPEN) return first;
    const second = await this.singlePingHalfRttMs(conn, timeoutMs);
    return Math.min(first, second);
  }

  /** 通过已建立的加密局域网连接发送 JSON 控制信令（支持 3 级 QoS，默认 P1）。 */
  sendSignal(
    peerDeviceId: string,
    signalType: string,
    payload: unknown,
    priority: LanQosPriority = 1,
  ): boolean {
    const conn = this.peerPool.get(peerDeviceId);
    if (!conn || conn.ws.readyState !== WebSocket.OPEN) return false;
    return this.enqueueFrame(conn, priority, { kind: 'signal', signalType, payload });
  }

  /** 通过已建立的加密局域网连接单帧直传二进制数据块（默认 P2 受低水位背压控制）。 */
  sendBinary(
    peerDeviceId: string,
    meta: Record<string, unknown>,
    data: Uint8Array,
    priority: LanQosPriority = 2,
  ): boolean {
    const conn = this.peerPool.get(peerDeviceId);
    if (!conn || conn.ws.readyState !== WebSocket.OPEN) return false;
    return this.enqueueFrame(conn, priority, { kind: 'binary', meta }, data);
  }

  /* ---------- 首帧 HMAC 认证与加密会话建立 ---------- */

  private handleIncomingHandshake(ws: WebSocket, remoteEndpoint: WireLanEndpoint): void {
    const authTimer = setTimeout(() => {
      try { ws.close(4401, 'auth_timeout'); } catch { /* ignore */ }
    }, LAN_AUTH_TIMEOUT_MS);
    authTimer.unref?.();

    const onFirstMessage = (raw: Buffer | ArrayBuffer | Buffer[], isBinary: boolean) => {
      clearTimeout(authTimer);
      if (isBinary) {
        try { ws.close(4401, 'auth_required'); } catch { /* ignore */ }
        return;
      }
      let msg: Record<string, unknown>;
      try {
        const str = Buffer.isBuffer(raw)
          ? raw.toString('utf8')
          : Buffer.concat(Array.isArray(raw) ? raw : [Buffer.from(raw)]).toString('utf8');
        msg = JSON.parse(str) as Record<string, unknown>;
      } catch {
        try { ws.close(4401, 'invalid_auth_json'); } catch { /* ignore */ }
        return;
      }

      if (msg.type !== 'lan.auth') {
        try { ws.close(4401, 'auth_required'); } catch { /* ignore */ }
        return;
      }
      const sessionId = typeof msg.sessionId === 'string' ? msg.sessionId : '';
      const fromDeviceId = typeof msg.fromDeviceId === 'string' ? msg.fromDeviceId : '';
      const keyId = typeof msg.keyId === 'string' ? msg.keyId : '';
      const clientNonce = typeof msg.nonce === 'string' ? msg.nonce : '';
      const ts = typeof msg.ts === 'number' ? msg.ts : 0;
      const macHex = typeof msg.mac === 'string' ? msg.mac : '';

      if (!fromDeviceId || !clientNonce || !macHex || Math.abs(Date.now() - ts) > LAN_AUTH_CLOCK_SKEW_MS) {
        const skew = Date.now() - ts;
        this.opts.onLog?.(
          `[lan:warn] inbound auth rejected (invalid_auth_params) from=${fromDeviceId || '?'} keyId=${keyId || '-'} skewMs=${skew}`,
        );
        try { ws.close(4401, 'invalid_auth_params'); } catch { /* ignore */ }
        return;
      }

      this.pruneSeenAuthNonces();
      const nonceKey = `${fromDeviceId}:${clientNonce}`;
      if (this.seenAuthNonces.has(nonceKey)) {
        this.opts.onLog?.(`[lan:warn] inbound auth rejected (auth_replay) from=${fromDeviceId}`);
        try { ws.close(4401, 'auth_replay'); } catch { /* ignore */ }
        return;
      }

      let masterKey: Buffer | null = null;
      let resolvedKeyId: string | undefined;

      // 单轨校验 24h 长效会话密钥（Hub 签发或离线 PSK 派生）
      const keyRec = this.peerSessionKeys.get(fromDeviceId);
      if (keyRec && keyRec.expiresAt >= Date.now() && (!keyId || keyRec.keyId === keyId)) {
        const candidate = decodeSessionMasterKey(keyRec.sessionKeyBase64);
        if (candidate && this.verifyMac(candidate, sessionId, fromDeviceId, keyRec.keyId, clientNonce, ts, macHex)) {
          masterKey = candidate;
          resolvedKeyId = keyRec.keyId;
        }
      }

      if (!masterKey) {
        const reason = !keyRec
          ? 'no_key'
          : keyRec.expiresAt < Date.now()
            ? 'key_expired'
            : (keyId && keyRec.keyId !== keyId)
              ? `keyId_mismatch(got=${keyId},have=${keyRec.keyId})`
              : 'mac_mismatch';
        this.opts.onLog?.(`[lan:warn] inbound auth rejected (auth_failed:${reason}) from=${fromDeviceId}`);
        try { ws.close(4401, 'auth_failed'); } catch { /* ignore */ }
        return;
      }

      this.seenAuthNonces.set(nonceKey, Date.now());
      const serverNonce = randomBytes(16).toString('hex');
      const serverMac = computeServerAuthMac(masterKey, sessionId, clientNonce, serverNonce);
      const { tx, rx } = deriveSessionCiphers(masterKey, clientNonce, serverNonce, 'server');
      try {
        ws.send(JSON.stringify({ type: 'lan.auth_ok', nonce: serverNonce, mac: serverMac }));
      } catch {
        try { ws.close(4401, 'auth_reply_failed'); } catch { /* ignore */ }
        return;
      }

      this.registerAuthenticatedConn(ws, fromDeviceId, 'inbound', remoteEndpoint, tx, rx, resolvedKeyId);
    };

    ws.once('message', onFirstMessage);
    ws.once('close', () => clearTimeout(authTimer));
    ws.once('error', () => clearTimeout(authTimer));
  }

  private verifyMac(
    masterKey: Buffer,
    sessionId: string,
    fromDeviceId: string,
    keyId: string,
    nonce: string,
    ts: number,
    macHex: string,
  ): boolean {
    const expected = computeAuthMac(masterKey, sessionId, fromDeviceId, keyId, nonce, ts);
    const a = Buffer.from(expected, 'utf8');
    const b = Buffer.from(macHex, 'utf8');
    return a.byteLength === b.byteLength && timingSafeEqual(a, b);
  }

  /**
   * 将已完成加密握手的连接注册进连接池，使用 `deviceId` 字典序消除同时双向建连时的双 Socket 竞态：
   * - 约定：字典序较小的一方（`local < remote`）优先保留自己的 `outbound`，字典序较大的一方优先保留 `inbound`。
   */
  private registerAuthenticatedConn(
    ws: WebSocket,
    peerDeviceId: string,
    direction: 'inbound' | 'outbound',
    endpoint: WireLanEndpoint,
    txCipher: CipherDirectionState,
    rxCipher: CipherDirectionState,
    keyId?: string,
  ): PooledPeerConn {
    const existing = this.peerPool.get(peerDeviceId);
    if (existing && existing.ws.readyState === WebSocket.OPEN) {
      const preferOutbound = this.opts.deviceId < peerDeviceId;
      const keepExisting =
        existing.direction !== direction && ((preferOutbound && existing.direction === 'outbound') || (!preferOutbound && existing.direction === 'inbound'));
      if (keepExisting) {
        try { ws.close(4009, 'duplicate_connection'); } catch { /* ignore */ }
        return existing;
      }
      this.evictPoolConn(peerDeviceId);
    }

    const pendingPings = new Map<string, { t0: number; resolve: (halfRttMs: number) => void; timer: ReturnType<typeof setTimeout> }>();
    const conn: PooledPeerConn = {
      deviceId: peerDeviceId,
      ...(keyId ? { keyId } : {}),
      direction,
      ws,
      endpoint,
      connectedAt: Date.now(),
      lastRttMs: null,
      txCipher,
      rxCipher,
      lastRecvSeq: 0n,
      queues: [[], [], []],
      drainTimer: null,
      pendingPings,
    };
    this.peerPool.set(peerDeviceId, conn);

    ws.on('message', (raw, isBinary) => {
      if (!isBinary) return; // 握手完成后只接受加密二进制帧
      const buf = Buffer.isBuffer(raw)
        ? raw
        : Buffer.concat(Array.isArray(raw) ? raw : [Buffer.from(raw as ArrayBuffer)]);
      const decrypted = decryptLanFrame(conn.rxCipher, conn.lastRecvSeq, buf);
      if (!decrypted) {
        this.opts.onLog?.(`[lan:warn] dropped invalid/replayed frame from ${peerDeviceId}`);
        return;
      }
      conn.lastRecvSeq = decrypted.seq;
      const decoded = decodeSingleFrame(decrypted.plaintext);
      if (!decoded) return;
      this.dispatchDecodedFrame(conn, decoded.header, decoded.payload);
    });

    ws.once('close', () => {
      if (this.peerPool.get(peerDeviceId) === conn) {
        this.evictPoolConn(peerDeviceId);
      }
    });
    ws.on('error', () => {
      if (this.peerPool.get(peerDeviceId) === conn) {
        this.evictPoolConn(peerDeviceId);
      }
    });

    return conn;
  }

  private dispatchDecodedFrame(conn: PooledPeerConn, header: Record<string, unknown>, payload: Uint8Array): void {
    const kind = header.kind;
    if (kind === 'ping' && typeof header.pingId === 'string') {
      this.enqueueFrame(conn, 0, { kind: 'pong', pingId: header.pingId });
      return;
    }
    if (kind === 'pong' && typeof header.pingId === 'string') {
      const p = conn.pendingPings.get(header.pingId);
      if (p) {
        clearTimeout(p.timer);
        conn.pendingPings.delete(header.pingId);
        const rttMs = Math.max(0, Date.now() - p.t0);
        conn.lastRttMs = rttMs;
        p.resolve(Math.max(0, Math.round(rttMs / 2)));
      }
      return;
    }
    if (kind === 'signal' && typeof header.signalType === 'string') {
      this.opts.onSignal?.(conn.deviceId, header.signalType, header.payload);
      return;
    }
    if (kind === 'binary' && header.meta && typeof header.meta === 'object') {
      this.opts.onBinary?.(conn.deviceId, header.meta as Record<string, unknown>, payload);
    }
  }

  /* ---------- 3 级 QoS 出站队列与 P2 低水位背压 ---------- */

  private enqueueFrame(
    conn: PooledPeerConn,
    priority: LanQosPriority,
    header: Record<string, unknown>,
    payload?: Uint8Array,
  ): boolean {
    if (conn.ws.readyState !== WebSocket.OPEN) return false;
    conn.queues[priority].push({ priority, header, payload });
    this.drainQueues(conn);
    return true;
  }

  private drainQueues(conn: PooledPeerConn): void {
    if (conn.ws.readyState !== WebSocket.OPEN) return;

    // 优先彻底排空 P0 与 P1（绝不被 P2 大文件背压阻塞）
    for (const prio of [0, 1] as const) {
      while (conn.queues[prio].length > 0 && conn.ws.readyState === WebSocket.OPEN) {
        const item = conn.queues[prio].shift()!;
        this.writeEncryptedFrame(conn, item.header, item.payload);
      }
    }

    // P2 强制检测 ws.bufferedAmount 低水位（256KB）
    while (conn.queues[2].length > 0 && conn.ws.readyState === WebSocket.OPEN) {
      if (conn.ws.bufferedAmount > LAN_P2_LOW_WATER_BYTES) {
        if (!conn.drainTimer) {
          conn.drainTimer = setTimeout(() => {
            conn.drainTimer = null;
            this.drainQueues(conn);
          }, 5);
          conn.drainTimer.unref?.();
        }
        return;
      }
      const item = conn.queues[2].shift()!;
      this.writeEncryptedFrame(conn, item.header, item.payload);
    }
  }

  private writeEncryptedFrame(conn: PooledPeerConn, header: Record<string, unknown>, payload?: Uint8Array): boolean {
    if (conn.ws.readyState !== WebSocket.OPEN) return false;
    try {
      const plain = encodeSingleFrame(header, payload);
      const encrypted = encryptLanFrame(conn.txCipher, plain);
      conn.ws.send(encrypted, { binary: true });
      return true;
    } catch {
      return false;
    }
  }

  /* ---------- 出站并行探测与首帧加密握手 ---------- */

  private async connectPeer(peer: WireLanSyncPeerTicket, sessionId: string): Promise<PooledPeerConn | null> {
    const existing = this.peerPool.get(peer.deviceId);
    if (existing && existing.ws.readyState === WebSocket.OPEN) {
      return existing;
    }

    const cachedKey = this.peerSessionKeys.get(peer.deviceId);
    const activeKeyBase64 = peer.sessionKeyBase64 || (cachedKey && cachedKey.expiresAt >= Date.now() ? cachedKey.sessionKeyBase64 : undefined);
    const activeKeyId = peer.keyId || (cachedKey && cachedKey.expiresAt >= Date.now() ? cachedKey.keyId : '');
    const masterKey = decodeSessionMasterKey(activeKeyBase64);
    if (!masterKey || !activeKeyId) {
      this.opts.onLog?.(
        `[lan:warn] outbound skipped (no_session_key) peer=${peer.deviceId} hasKeyId=${Boolean(activeKeyId)} hasKey=${Boolean(masterKey)}`,
      );
      return null;
    }

    const localIps = this.opts.allowLoopbackForTest ? ['127.0.0.1'] : collectLocalLanIps(this.allowedCidrs);
    const candidates = filterAllowedLanEndpoints(localIps, peer.endpoints, {
      allowedCidrs: this.allowedCidrs,
      sameSubnetOnly: this.sameSubnetOnly,
      allowLoopbackForTest: this.opts.allowLoopbackForTest,
    });
    if (candidates.length === 0) {
      const epStr = (peer.endpoints ?? []).map((e) => `${e.ip}:${e.port}`).join(',');
      this.opts.onLog?.(
        `[lan:warn] outbound skipped (no_candidates) peer=${peer.deviceId} local=[${localIps.join(',')}] remote=[${epStr}]`,
      );
      return null;
    }

    const dialOnce = () => new Promise<{
      winner: {
        ws: WebSocket;
        endpoint: WireLanEndpoint;
        tx: CipherDirectionState;
        rx: CipherDirectionState;
      } | null;
      sawAuthFailed: boolean;
    }>((resolve) => {
      let settled = false;
      let sawAuthFailed = false;
      let remaining = candidates.length;
      const sockets: WebSocket[] = [];

      const finish = (
        res: { ws: WebSocket; endpoint: WireLanEndpoint; tx: CipherDirectionState; rx: CipherDirectionState } | null,
      ) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        for (const s of sockets) {
          if (!res || s !== res.ws) {
            try { s.terminate(); } catch { /* ignore */ }
          }
        }
        resolve({ winner: res, sawAuthFailed });
      };

      const failOne = () => {
        remaining -= 1;
        if (remaining <= 0) finish(null);
      };

      const timer = setTimeout(() => finish(null), this.opts.probeTimeoutMs);
      timer.unref?.();

      for (const ep of candidates) {
        // URL 不再携带任何 token/凭证，凭首帧 HMAC 完成双向认证
        const url = `ws://${ep.ip}:${ep.port}/lan`;
        const ws = new WebSocket(url, {
          handshakeTimeout: this.opts.probeTimeoutMs,
          maxPayload: LAN_MAX_WS_PAYLOAD_BYTES,
        });
        sockets.push(ws);

        ws.once('open', () => {
          enableTcpNoDelay(ws);
          const clientNonce = randomBytes(16).toString('hex');
          const ts = Date.now();
          const mac = computeAuthMac(masterKey, sessionId, this.opts.deviceId, activeKeyId, clientNonce, ts);
          ws.once('message', (raw, isBinary) => {
            if (isBinary) {
              try { ws.terminate(); } catch { /* ignore */ }
              failOne();
              return;
            }
            try {
              const str = Buffer.isBuffer(raw)
                ? raw.toString('utf8')
                : Buffer.concat(Array.isArray(raw) ? raw : [Buffer.from(raw as ArrayBuffer)]).toString('utf8');
              const reply = JSON.parse(str) as { type?: unknown; nonce?: unknown; mac?: unknown };
              if (
                reply.type === 'lan.auth_ok'
                && typeof reply.nonce === 'string'
                && reply.nonce.length >= 16
                && typeof reply.mac === 'string'
              ) {
                const expectedServerMac = computeServerAuthMac(masterKey, sessionId, clientNonce, reply.nonce);
                const a = Buffer.from(expectedServerMac, 'utf8');
                const b = Buffer.from(reply.mac, 'utf8');
                if (a.byteLength === b.byteLength && timingSafeEqual(a, b)) {
                  const { tx, rx } = deriveSessionCiphers(masterKey, clientNonce, reply.nonce, 'client');
                  finish({ ws, endpoint: ep, tx, rx });
                  return;
                }
              }
            } catch { /* ignore */ }
            try { ws.terminate(); } catch { /* ignore */ }
            failOne();
          });
          try {
            ws.send(
              JSON.stringify({
                type: 'lan.auth',
                sessionId,
                fromDeviceId: this.opts.deviceId,
                ...(activeKeyId ? { keyId: activeKeyId } : {}),
                nonce: clientNonce,
                ts,
                mac,
              }),
            );
          } catch {
            failOne();
          }
        });
        ws.once('error', failOne);
        ws.once('close', (code) => {
          if (code === 4401) sawAuthFailed = true;
          if (!settled) failOne();
        });
      }
    });

    let attempt = await dialOnce();
    if (!attempt.winner && attempt.sawAuthFailed) {
      // 缓解冷启动首次建连时 peer.lan_ticket 经 WAN 到达晚于 LAN 拨号的竞态
      await new Promise<void>((r) => setTimeout(r, 150));
      attempt = await dialOnce();
    }
    const winner = attempt.winner;
    if (!winner) {
      const epStr = candidates.map((e) => `${e.ip}:${e.port}`).join(',');
      this.opts.onLog?.(
        `[lan:warn] outbound dial failed peer=${peer.deviceId} endpoints=[${epStr}] saw4401=${attempt.sawAuthFailed} timeoutMs=${this.opts.probeTimeoutMs}`,
      );
      return null;
    }
    this.opts.onLog?.(`[lan] connected (outbound) -> ${peer.deviceId} (${winner.endpoint.ip}:${winner.endpoint.port})`);
    return this.registerAuthenticatedConn(
      winner.ws,
      peer.deviceId,
      'outbound',
      winner.endpoint,
      winner.tx,
      winner.rx,
      activeKeyId || undefined,
    );
  }

  /** 当前局域网直连监听是否已启用。 */
  isEnabled(): boolean {
    return this.opts.enabled && this.boundPort > 0;
  }

  /** 返回当前处于活跃长连接状态的局域网直连对端快照列表。 */
  getConnectedPeers(): LanConnectedPeerSnapshot[] {
    const out: LanConnectedPeerSnapshot[] = [];
    for (const conn of this.peerPool.values()) {
      if (conn.ws.readyState !== WebSocket.OPEN) continue;
      out.push({
        deviceId: conn.deviceId,
        direction: conn.direction,
        ip: conn.endpoint.ip,
        port: conn.endpoint.port,
        connectedAt: conn.connectedAt,
        lastRttMs: conn.lastRttMs,
      });
    }
    out.sort((a, b) => a.connectedAt - b.connectedAt);
    return out;
  }

  /** 对所有当前活跃的局域网长连接执行一次按需 ping 探测，刷新各端 `lastRttMs`。 */
  async pingConnectedPeers(timeoutMs = 500): Promise<LanConnectedPeerSnapshot[]> {
    const active = [...this.peerPool.values()].filter((c) => c.ws.readyState === WebSocket.OPEN);
    await Promise.all(active.map((conn) => this.singlePingHalfRttMs(conn, timeoutMs)));
    return this.getConnectedPeers();
  }

  private singlePingHalfRttMs(conn: PooledPeerConn, timeoutMs = 200): Promise<number> {
    if (conn.ws.readyState !== WebSocket.OPEN) return Promise.resolve(0);
    const pingId = randomUUID().slice(0, 8);
    const t0 = Date.now();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        conn.pendingPings.delete(pingId);
        resolve(0);
      }, timeoutMs);
      timer.unref?.();
      conn.pendingPings.set(pingId, { t0, resolve, timer });
      if (!this.enqueueFrame(conn, 0, { kind: 'ping', pingId })) {
        clearTimeout(timer);
        conn.pendingPings.delete(pingId);
        resolve(0);
      }
    });
  }

  private evictPoolConn(deviceId: string): void {
    const conn = this.peerPool.get(deviceId);
    if (!conn) return;
    if (conn.drainTimer) {
      clearTimeout(conn.drainTimer);
      conn.drainTimer = null;
    }
    for (const p of conn.pendingPings.values()) {
      clearTimeout(p.timer);
      p.resolve(0);
    }
    conn.pendingPings.clear();
    conn.queues[0].length = 0;
    conn.queues[1].length = 0;
    conn.queues[2].length = 0;
    this.peerPool.delete(deviceId);
    try { conn.ws.close(); } catch { /* ignore */ }
  }

  private pruneSeenAuthNonces(): void {
    const cutoff = Date.now() - LAN_AUTH_CLOCK_SKEW_MS * 2;
    for (const [k, ts] of this.seenAuthNonces.entries()) {
      if (ts < cutoff) this.seenAuthNonces.delete(k);
    }
  }
}
