import { randomBytes, randomUUID } from 'node:crypto';
import type { EdgeToHubMessage, WireLanEndpoint } from '../../../coopanion-edge/src/core/protocol.ts';
import { hasSharedLanRoute } from '../../../coopanion-edge/src/transport/lan-direct.ts';
import type { EdgeDeviceSocket } from '../edge-gateway.ts';

export interface PeerRelayDeviceView {
  deviceId: string;
  assignedAlias: string;
  platform: string;
  status: 'online' | 'grace-offline';
  socket: EdgeDeviceSocket | null;
  lanEndpoints?: WireLanEndpoint[];
}

export interface PeerSessionKeyRecord {
  keyId: string;
  sessionKeyBase64: string;
  expiresAt: number;
  deviceIds: [string, string];
}

const PEER_SESSION_KEY_TTL_MS = 24 * 60 * 60 * 1000;
const PEER_SESSION_KEY_REFRESH_MARGIN_MS = 60 * 60 * 1000;
const MAX_PEER_RELAY_CHUNK_BASE64_BYTES = 2 * 1024 * 1024;
const MAX_PEER_RELAY_TOTAL_BYTES = 16 * 1024 * 1024;
const MAX_PEER_RELAY_TOTAL_CHUNKS = 256;
const MAX_PEER_RELAY_GLOBAL_INFLIGHT_BYTES = 64 * 1024 * 1024;
const PEER_RELAY_TRANSFER_TTL_MS = 60_000;

/**
 * 云端 Hub 跨端发现、24h 长效局域网会话密钥管理与云端中转限流器（独立子模块）。
 */
export class HubPeerRelay {
  private readonly getDevices: () => Map<string, PeerRelayDeviceView>;
  private readonly pairSessionKeys = new Map<string, PeerSessionKeyRecord>();
  private readonly activePeerRelays = new Map<string, { relayedBytes: number; updatedAt: number }>();
  private totalPeerRelayInflightBytes = 0;

  constructor(getDevices: () => Map<string, PeerRelayDeviceView>) {
    this.getDevices = getDevices;
  }

  stop(): void {
    this.activePeerRelays.clear();
    this.totalPeerRelayInflightBytes = 0;
  }

  /** 为一对设备签发或复用 24h 长效局域网会话密钥（剩余不足 1h 时自动轮换）。 */
  issueOrGetPairSessionKey(deviceA: string, deviceB: string, now = Date.now()): PeerSessionKeyRecord {
    const pair: [string, string] = deviceA <= deviceB ? [deviceA, deviceB] : [deviceB, deviceA];
    const mapKey = `${pair[0]}::${pair[1]}`;
    const existing = this.pairSessionKeys.get(mapKey);
    if (existing && existing.expiresAt - now > PEER_SESSION_KEY_REFRESH_MARGIN_MS) {
      return existing;
    }
    const record: PeerSessionKeyRecord = {
      keyId: `lk_${randomBytes(8).toString('hex')}`,
      sessionKeyBase64: randomBytes(32).toString('base64'),
      expiresAt: now + PEER_SESSION_KEY_TTL_MS,
      deviceIds: pair,
    };
    this.pairSessionKeys.set(mapKey, record);
    return record;
  }

  /** 管理员吊销设备配对令牌时，立即吊销关联的 24h 局域网会话密钥并广播 `peer.key_revoke`。 */
  revokeDeviceSessionKeys(deviceId: string, reason = 'pairing_revoked'): void {
    const revokedKeyIds: string[] = [];
    for (const [k, rec] of this.pairSessionKeys.entries()) {
      if (rec.deviceIds[0] === deviceId || rec.deviceIds[1] === deviceId) {
        revokedKeyIds.push(rec.keyId);
        this.pairSessionKeys.delete(k);
      }
    }
    for (const dev of this.getDevices().values()) {
      if (dev.status !== 'online' || !dev.socket) continue;
      dev.socket.send({
        type: 'peer.key_revoke',
        deviceId,
        ...(revokedKeyIds.length === 1 ? { keyId: revokedKeyIds[0] } : {}),
        reason,
      });
    }
  }

  /** 处理全部 `peer.*` 入站报文；返回 `true` 表示已消费。 */
  handleMessage(socket: EdgeDeviceSocket, msg: EdgeToHubMessage): boolean {
    switch (msg.type) {
      case 'peer.list_req': {
        if (!socket.deviceId) return true;
        const peers = [...this.getDevices().values()]
          .filter((d) => d.status === 'online' && d.socket && d.deviceId !== socket.deviceId)
          .map((d) => ({
            deviceId: d.deviceId,
            alias: d.assignedAlias,
            platform: d.platform,
            ...(d.lanEndpoints && d.lanEndpoints.length > 0 ? { lanEndpoints: d.lanEndpoints } : {}),
          }));
        socket.send({ type: 'peer.list_res', requestId: msg.requestId, peers });
        return true;
      }

      case 'peer.lan_session_req': {
        if (!socket.deviceId) return true;
        const devices = this.getDevices();
        const sender = devices.get(socket.deviceId);
        const target = devices.get(msg.targetDeviceId);
        if (!sender || !target || target.status !== 'online' || !target.socket) {
          socket.send({ type: 'peer.lan_session_res', requestId: msg.requestId, ok: false, error: 'target_offline' });
          return true;
        }
        const canLan = hasSharedLanRoute(sender.lanEndpoints, target.lanEndpoints, { requireSameSubnet24: false });
        if (!canLan || !target.lanEndpoints?.length) {
          socket.send({ type: 'peer.lan_session_res', requestId: msg.requestId, ok: false, error: 'no_shared_lan' });
          return true;
        }
        const sessionId = `lan_${randomUUID().slice(0, 12)}`;
        const keyRec = this.issueOrGetPairSessionKey(sender.deviceId, target.deviceId);
        target.socket.send({
          type: 'peer.lan_ticket',
          sessionId,
          keyId: keyRec.keyId,
          sessionKeyBase64: keyRec.sessionKeyBase64,
          expiresAt: keyRec.expiresAt,
          leaderDeviceId: sender.deviceId,
        });
        socket.send({
          type: 'peer.lan_session_res',
          requestId: msg.requestId,
          ok: true,
          sessionId,
          peer: {
            deviceId: target.deviceId,
            endpoints: target.lanEndpoints,
            keyId: keyRec.keyId,
            sessionKeyBase64: keyRec.sessionKeyBase64,
            expiresAt: keyRec.expiresAt,
          },
        });
        return true;
      }

      case 'peer.relay_signal': {
        if (!socket.deviceId) return true;
        const target = this.getDevices().get(msg.targetDeviceId);
        if (!target || target.status !== 'online' || !target.socket) return true;
        target.socket.send({
          type: 'peer.relay_signal',
          fromDeviceId: socket.deviceId,
          service: msg.service,
          signalType: msg.signalType,
          payload: msg.payload,
        });
        return true;
      }

      case 'peer.relay_chunk': {
        if (!socket.deviceId) return true;
        const now = Date.now();
        this.pruneExpiredPeerRelays(now);

        const chunkB64Len = typeof msg.dataBase64 === 'string' ? Buffer.byteLength(msg.dataBase64, 'utf8') : -1;
        const estimatedChunkBytes = chunkB64Len > 0 ? Math.ceil((chunkB64Len * 3) / 4) : 0;
        const validChunkMeta =
          chunkB64Len >= 0
          && chunkB64Len <= MAX_PEER_RELAY_CHUNK_BASE64_BYTES
          && Number.isInteger(msg.totalChunks)
          && msg.totalChunks >= 1
          && msg.totalChunks <= MAX_PEER_RELAY_TOTAL_CHUNKS
          && Number.isInteger(msg.chunkIndex)
          && msg.chunkIndex >= 0
          && msg.chunkIndex < msg.totalChunks
          && Number.isFinite(msg.totalBytes)
          && msg.totalBytes >= 0
          && msg.totalBytes <= MAX_PEER_RELAY_TOTAL_BYTES;

        const relayKey = `${socket.deviceId}:${msg.transferId}`;
        const existingRelay = this.activePeerRelays.get(relayKey);
        const nextTransferBytes = (existingRelay?.relayedBytes ?? 0) + estimatedChunkBytes;
        const nextGlobalBytes = this.totalPeerRelayInflightBytes + estimatedChunkBytes;

        if (
          !validChunkMeta
          || nextTransferBytes > MAX_PEER_RELAY_TOTAL_BYTES
          || nextGlobalBytes > MAX_PEER_RELAY_GLOBAL_INFLIGHT_BYTES
        ) {
          this.releasePeerRelay(relayKey);
          socket.send({
            type: 'peer.relay_abort',
            fromDeviceId: msg.targetDeviceId,
            transferId: msg.transferId,
            service: msg.service,
            reason: 'RELAY_LIMIT_EXCEEDED',
          });
          return true;
        }

        const target = this.getDevices().get(msg.targetDeviceId);
        if (!target || target.status !== 'online' || !target.socket) {
          this.releasePeerRelay(relayKey);
          socket.send({
            type: 'peer.relay_abort',
            fromDeviceId: msg.targetDeviceId,
            transferId: msg.transferId,
            service: msg.service,
            reason: 'TARGET_OFFLINE',
          });
          return true;
        }

        if (msg.chunkIndex === msg.totalChunks - 1) {
          this.releasePeerRelay(relayKey);
        } else {
          this.activePeerRelays.set(relayKey, { relayedBytes: nextTransferBytes, updatedAt: now });
          this.totalPeerRelayInflightBytes = nextGlobalBytes;
        }

        target.socket.send({
          type: 'peer.relay_chunk',
          fromDeviceId: socket.deviceId,
          transferId: msg.transferId,
          service: msg.service,
          ...(msg.meta ? { meta: msg.meta } : {}),
          chunkIndex: msg.chunkIndex,
          totalChunks: msg.totalChunks,
          totalBytes: msg.totalBytes,
          dataBase64: msg.dataBase64,
        });
        return true;
      }

      case 'peer.relay_abort': {
        if (!socket.deviceId) return true;
        this.releasePeerRelay(`${socket.deviceId}:${msg.transferId}`);
        this.releasePeerRelay(`${msg.targetDeviceId}:${msg.transferId}`);
        const target = this.getDevices().get(msg.targetDeviceId);
        if (!target || target.status !== 'online' || !target.socket) return true;
        target.socket.send({
          type: 'peer.relay_abort',
          fromDeviceId: socket.deviceId,
          transferId: msg.transferId,
          service: msg.service,
          reason: msg.reason,
        });
        return true;
      }

      case 'peer.relay_ack': {
        if (!socket.deviceId) return true;
        this.releasePeerRelay(`${msg.targetDeviceId}:${msg.transferId}`);
        const target = this.getDevices().get(msg.targetDeviceId);
        if (!target || target.status !== 'online' || !target.socket) return true;
        target.socket.send({
          type: 'peer.relay_ack',
          fromDeviceId: socket.deviceId,
          transferId: msg.transferId,
          service: msg.service,
        });
        return true;
      }

      default:
        return false;
    }
  }

  private releasePeerRelay(key: string): void {
    const prev = this.activePeerRelays.get(key);
    if (!prev) return;
    this.activePeerRelays.delete(key);
    this.totalPeerRelayInflightBytes = Math.max(0, this.totalPeerRelayInflightBytes - prev.relayedBytes);
  }

  private pruneExpiredPeerRelays(now: number): void {
    for (const [key, entry] of this.activePeerRelays.entries()) {
      if (now - entry.updatedAt > PEER_RELAY_TRANSFER_TTL_MS) {
        this.releasePeerRelay(key);
      }
    }
  }
}
