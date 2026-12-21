import { createHmac, hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto';
import { createSocket, type Socket } from 'node:dgram';
import type { LanSessionKeyMaterial } from './lan-direct.ts';
import type { WireLanEndpoint, WireLanSyncPeerTicket } from '../core/protocol.ts';

export interface OfflineDiscoveredPeer {
  deviceId: string;
  alias: string;
  endpoints: WireLanEndpoint[];
  lastSeenAt: number;
}

export interface LanOfflineDiscoveryOptions {
  deviceId: string;
  alias?: string;
  /** 本地配对共享密钥（PSK），用于 UDP 广播 HMAC 认证及离线 AES-256-GCM 会话密钥派生。 */
  psk: string;
  getLanEndpoints: () => WireLanEndpoint[];
  /** 组播地址（默认 `239.255.77.89`；单测可用 `127.0.0.1` 单播回环）。 */
  multicastAddress?: string;
  /** UDP 发现端口（默认 `48251`；传 `0` 允许单测绑定随机端口）。 */
  port?: number;
  /** 显式单播测试目标端口列表（仅单测回环模式使用）。 */
  unicastPeers?: Array<{ host: string; port: number }>;
  beaconIntervalMs?: number;
  peerTtlMs?: number;
  onPeerDiscovered?: (peer: OfflineDiscoveredPeer) => void;
  onLog?: (line: string) => void;
}

interface OfflineBeaconPacket {
  v: 1;
  deviceId: string;
  alias: string;
  endpoints: WireLanEndpoint[];
  ts: number;
  nonce: string;
  mac: string;
}

const DEFAULT_MULTICAST_ADDR = '239.255.77.89';
const DEFAULT_DISCOVERY_PORT = 48251;
const MAX_CLOCK_SKEW_MS = 30_000;

function canonicalPairId(a: string, b: string): string {
  return a < b ? `${a}<->${b}` : `${b}<->${a}`;
}

function signBeacon(psk: string, fields: Omit<OfflineBeaconPacket, 'mac'>): string {
  const payload = `${fields.v}|${fields.deviceId}|${fields.alias}|${fields.ts}|${fields.nonce}|${JSON.stringify(fields.endpoints)}`;
  return createHmac('sha256', psk).update(payload).digest('hex');
}

/** 基于本地配对 PSK 为任意一对同局域网设备派生 24h 离线 `AES-256-GCM` 会话密钥。 */
export function deriveOfflinePskSessionKey(psk: string, deviceA: string, deviceB: string): LanSessionKeyMaterial {
  const pair = canonicalPairId(deviceA, deviceB);
  const raw = Buffer.from(
    hkdfSync('sha256', Buffer.from(psk, 'utf8'), Buffer.from('coopanion-offline-lan-v1', 'utf8'), Buffer.from(pair, 'utf8'), 32),
  );
  const keyId = `psk_${createHmac('sha256', psk).update(`keyid:${pair}`).digest('hex').slice(0, 16)}`;
  return {
    keyId,
    sessionKeyBase64: raw.toString('base64'),
    expiresAt: Date.now() + 24 * 60 * 60 * 1000,
  };
}

/**
 * 阶段 4：离线局域网 UDP / 组播发现与本地 PSK 直连底座（`LanOfflineDiscovery`）：
 * - 当公网中断或云端 Hub 重启时，同路由器下的已配对设备通过 HMAC-SHA256 签名信标自动互相发现；
 * - 拒绝未携带有效本地 PSK 签名的伪造信标，防止局域网劫持；
 * - 直接输出 `WireLanSyncPeerTicket`（含离线派生会话密钥），无缝衔接 `LanDirectTransport` 建立加密直连。
 */
export class LanOfflineDiscovery {
  private readonly opts: LanOfflineDiscoveryOptions;
  private readonly multicastAddr: string;
  private readonly peers = new Map<string, OfflineDiscoveredPeer>();
  private socket: Socket | null = null;
  private boundPort = 0;
  private beaconTimer: ReturnType<typeof setInterval> | null = null;
  private gcTimer: ReturnType<typeof setInterval> | null = null;
  private running = false;

  constructor(opts: LanOfflineDiscoveryOptions) {
    this.opts = opts;
    this.multicastAddr = opts.multicastAddress ?? DEFAULT_MULTICAST_ADDR;
  }

  getPort(): number {
    return this.boundPort;
  }

  async start(): Promise<boolean> {
    if (this.running) return true;
    const port = this.opts.port ?? DEFAULT_DISCOVERY_PORT;
    const useLoopback = this.multicastAddr === '127.0.0.1';

    return await new Promise<boolean>((resolve) => {
      const sock = createSocket({ type: 'udp4', reuseAddr: true });
      this.socket = sock;

      sock.on('error', (err) => {
        this.opts.onLog?.(`[lan-offline:err] ${err.message}`);
        if (!this.running) {
          try { sock.close(); } catch { /* ignore */ }
          this.socket = null;
          resolve(false);
        }
      });

      sock.on('message', (msg) => {
        this.handleDatagram(msg);
      });

      sock.bind(port, useLoopback ? '127.0.0.1' : undefined, () => {
        try {
          const addr = sock.address();
          this.boundPort = typeof addr === 'object' ? addr.port : port;
          if (!useLoopback) {
            try {
              sock.addMembership(this.multicastAddr);
              sock.setMulticastTTL(1);
              sock.setMulticastLoopback(false);
            } catch { /* fallback if multicast unavailable */ }
          }
          this.running = true;
          const intervalMs = Math.max(250, this.opts.beaconIntervalMs ?? 3_000);
          this.beaconTimer = setInterval(() => this.broadcastBeacon(), intervalMs);
          this.beaconTimer.unref?.();
          this.gcTimer = setInterval(() => this.pruneExpiredPeers(), 5_000);
          this.gcTimer.unref?.();
          this.broadcastBeacon();
          resolve(true);
        } catch {
          try { sock.close(); } catch { /* ignore */ }
          this.socket = null;
          resolve(false);
        }
      });
    });
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.beaconTimer) {
      clearInterval(this.beaconTimer);
      this.beaconTimer = null;
    }
    if (this.gcTimer) {
      clearInterval(this.gcTimer);
      this.gcTimer = null;
    }
    const sock = this.socket;
    this.socket = null;
    this.boundPort = 0;
    this.peers.clear();
    if (sock) {
      await new Promise<void>((resolve) => {
        try { sock.close(() => resolve()); } catch { resolve(); }
      });
    }
  }

  broadcastBeacon(extraTargets?: Array<{ host: string; port: number }>): void {
    if (!this.socket || !this.running) return;
    const endpoints = this.opts.getLanEndpoints();
    if (endpoints.length === 0) return;
    const body: Omit<OfflineBeaconPacket, 'mac'> = {
      v: 1,
      deviceId: this.opts.deviceId,
      alias: this.opts.alias ?? this.opts.deviceId,
      endpoints,
      ts: Date.now(),
      nonce: randomBytes(8).toString('hex'),
    };
    const packet: OfflineBeaconPacket = { ...body, mac: signBeacon(this.opts.psk, body) };
    const buf = Buffer.from(JSON.stringify(packet), 'utf8');

    const targets = extraTargets ?? this.opts.unicastPeers;
    if (targets && targets.length > 0) {
      for (const t of targets) {
        try { this.socket.send(buf, t.port, t.host); } catch { /* ignore */ }
      }
      return;
    }
    const targetPort = this.opts.port ?? DEFAULT_DISCOVERY_PORT;
    if (targetPort > 0) {
      try { this.socket.send(buf, targetPort, this.multicastAddr); } catch { /* ignore */ }
    }
  }

  getDiscoveredPeers(): OfflineDiscoveredPeer[] {
    this.pruneExpiredPeers();
    return [...this.peers.values()];
  }

  /** 为已发现的离线同局域网对端构造可直接交给 `LanDirectTransport.ensurePeerConnected` 的会话密钥票据。 */
  buildOfflinePeerTicket(targetDeviceId: string): { sessionId: string; peer: WireLanSyncPeerTicket } | null {
    this.pruneExpiredPeers();
    const peer = this.peers.get(targetDeviceId);
    if (!peer || peer.endpoints.length === 0) return null;
    const keyMat = deriveOfflinePskSessionKey(this.opts.psk, this.opts.deviceId, targetDeviceId);
    return {
      sessionId: `offline_${keyMat.keyId}`,
      peer: {
        deviceId: targetDeviceId,
        endpoints: peer.endpoints,
        keyId: keyMat.keyId,
        sessionKeyBase64: keyMat.sessionKeyBase64,
        expiresAt: keyMat.expiresAt,
      },
    };
  }

  private handleDatagram(msg: Buffer): void {
    if (msg.byteLength > 8192) return;
    let parsed: OfflineBeaconPacket;
    try {
      parsed = JSON.parse(msg.toString('utf8')) as OfflineBeaconPacket;
    } catch {
      return;
    }
    if (!parsed || parsed.v !== 1 || typeof parsed.deviceId !== 'string' || !parsed.deviceId) return;
    if (parsed.deviceId === this.opts.deviceId) return;
    if (typeof parsed.ts !== 'number' || Math.abs(Date.now() - parsed.ts) > MAX_CLOCK_SKEW_MS) return;
    if (!Array.isArray(parsed.endpoints) || parsed.endpoints.length === 0) return;
    if (typeof parsed.mac !== 'string' || !/^[a-f0-9]{64}$/i.test(parsed.mac)) return;

    const expectedMac = signBeacon(this.opts.psk, {
      v: 1,
      deviceId: parsed.deviceId,
      alias: typeof parsed.alias === 'string' ? parsed.alias : parsed.deviceId,
      endpoints: parsed.endpoints,
      ts: parsed.ts,
      nonce: typeof parsed.nonce === 'string' ? parsed.nonce : '',
    });
    const a = Buffer.from(parsed.mac, 'hex');
    const b = Buffer.from(expectedMac, 'hex');
    if (a.length !== b.length || !timingSafeEqual(a, b)) return;

    const rec: OfflineDiscoveredPeer = {
      deviceId: parsed.deviceId,
      alias: typeof parsed.alias === 'string' ? parsed.alias : parsed.deviceId,
      endpoints: parsed.endpoints,
      lastSeenAt: Date.now(),
    };
    const isNew = !this.peers.has(rec.deviceId);
    this.peers.set(rec.deviceId, rec);
    if (isNew) {
      this.opts.onPeerDiscovered?.(rec);
    }
  }

  private pruneExpiredPeers(): void {
    const ttl = Math.max(2_000, this.opts.peerTtlMs ?? 15_000);
    const cutoff = Date.now() - ttl;
    for (const [id, p] of this.peers.entries()) {
      if (p.lastSeenAt < cutoff) this.peers.delete(id);
    }
  }
}
