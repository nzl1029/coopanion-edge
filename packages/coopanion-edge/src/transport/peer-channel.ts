import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, statfsSync, unlinkSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import type { LanDirectTransport, LanQosPriority, LanSessionKeyMaterial } from './lan-direct.ts';
import type { LanOfflineDiscovery } from './lan-offline-discovery.ts';
import type { EdgeToHubMessage, HubToEdgeMessage, WireLanSyncPeerTicket, WirePeerInfo } from '../core/protocol.ts';

export const DEFAULT_PEER_CHUNK_BYTES = 256 * 1024;
export const DEFAULT_MAX_LAN_BLOB_BYTES = 10 * 1024 * 1024;
export const DEFAULT_MAX_CLOUD_BLOB_BYTES = 2 * 1024 * 1024;
const DISK_SAFETY_HEADROOM_BYTES = 50 * 1024 * 1024;
const PRECHECK_DISK_THRESHOLD_BYTES = 1 * 1024 * 1024;
const TERMINAL_TRANSFER_TTL_MS = 60_000;
const TERMINAL_TRANSFER_MAX_ENTRIES = 1024;

export type PeerVia = 'lan' | 'cloud';

export interface PeerSendResult {
  ok: boolean;
  via?: PeerVia;
  code?: string;
  error?: string;
}

export interface PeerBlobSendResult extends PeerSendResult {
  transferId: string;
}

export interface PeerSignalEvent {
  fromDeviceId: string;
  service: string;
  signalType: string;
  payload: unknown;
  via: PeerVia;
}

export interface PeerRequestEvent {
  fromDeviceId: string;
  service: string;
  method: string;
  payload: unknown;
  via: PeerVia;
}

export interface PeerRequestResult<TRes = unknown> {
  ok: boolean;
  data?: TRes;
  via?: PeerVia;
  code?: string;
  error?: string;
}

export interface PeerBlobEvent {
  fromDeviceId: string;
  service: string;
  transferId: string;
  meta: Record<string, unknown>;
  via: PeerVia;
  totalBytes: number;
  /** 接收端落盘的临时文件路径；调用 `consumeTempFile()` 可接管该文件（免自动删除）。 */
  tempFilePath: string;
  /** 读取完整二进制内容（适合中小文件）。 */
  readBytes: () => Uint8Array;
  /** 声明由业务层接管临时文件（例如直接原子 `renameSync`），底座不再自动清理。 */
  consumeTempFile: () => string;
}

export interface PeerBlobReceiveOptions {
  /** 内网直连默认上限（字节）；未传时默认 10MB，传入 `Infinity` 表示不限。 */
  maxLanBytes?: number;
  /** 云端降级中转默认上限（字节）；未传时默认 2MB，传入 `Infinity` 表示不限。 */
  maxCloudBytes?: number;
}

export interface PeerSendSignalOptions {
  allowCloudFallback?: boolean;
  priority?: LanQosPriority;
}

export interface PeerSendBlobOptions {
  /** LAN 不可达时是否允许自动降级走服务器中转，默认 `true`。 */
  allowCloudFallback?: boolean;
  /** 自定义分片大小（字节），默认 256KB。 */
  chunkSize?: number;
  /** 发送端单次传输超时（毫秒），默认 60s。 */
  timeoutMs?: number;
  /** LAN QoS 优先级（默认 2，受低水位背压保护）。 */
  priority?: LanQosPriority;
}

export interface PeerRequestOptions {
  timeoutMs?: number;
  allowCloudFallback?: boolean;
  priority?: LanQosPriority;
}

export interface ScopedPeerChannel {
  readonly service: string;
  listPeers: () => Promise<WirePeerInfo[]>;
  onPeerPresence: (handler: (ev: { event: 'online' | 'offline'; peer: WirePeerInfo }) => void) => () => void;
  sendSignal: (
    targetDeviceId: string,
    signalType: string,
    payload: unknown,
    opts?: PeerSendSignalOptions,
  ) => Promise<PeerSendResult>;
  sendBlob: (
    targetDeviceId: string,
    meta: Record<string, unknown>,
    data: Uint8Array,
    opts?: PeerSendBlobOptions,
  ) => Promise<PeerBlobSendResult>;
  broadcastSignal: (
    signalType: string,
    payload: unknown,
    opts?: PeerSendSignalOptions & { targetDeviceIds?: string[] },
  ) => Promise<Record<string, PeerSendResult>>;
  broadcastBlob: (
    meta: Record<string, unknown>,
    data: Uint8Array,
    opts?: PeerSendBlobOptions & { targetDeviceIds?: string[] },
  ) => Promise<Record<string, PeerBlobSendResult>>;
  request: <TRes = unknown>(
    targetDeviceId: string,
    method: string,
    payload?: unknown,
    opts?: PeerRequestOptions,
  ) => Promise<PeerRequestResult<TRes>>;
  handleRequest: (
    method: string,
    handler: (req: PeerRequestEvent) => unknown | Promise<unknown>,
  ) => () => void;
  onSignal: (handler: (ev: PeerSignalEvent) => void | Promise<void>) => () => void;
  onBlob: (handler: (ev: PeerBlobEvent) => void | Promise<void>, opts?: PeerBlobReceiveOptions) => () => void;
}

export interface PeerChannelOptions {
  deviceId: string;
  dataDir: string;
  lanDirect?: LanDirectTransport;
  /** 可选离线局域网 UDP/组播发现器（Hub 断连时兜底提供本地 PSK 加密直连票据）。 */
  offlineDiscovery?: LanOfflineDiscovery;
  sendToHub: (msg: EdgeToHubMessage) => boolean;
  isHubConnected: () => boolean;
  /** 可选自定义磁盘剩余空间查询（便于单测模拟 `ENOSPC`）。 */
  getAvailableDiskBytes?: (dir: string) => number | null;
  onLog?: (line: string) => void;
}

interface BlobReceiverRecord {
  handler: (ev: PeerBlobEvent) => void | Promise<void>;
  maxLanBytes: number;
  maxCloudBytes: number;
}

interface IncomingBlobAssembly {
  transferId: string;
  fromDeviceId: string;
  service: string;
  via: PeerVia;
  meta: Record<string, unknown>;
  totalChunks: number;
  totalBytes: number;
  receivedChunks: number;
  receivedBytes: number;
  fd: number;
  tempFilePath: string;
  timer: ReturnType<typeof setTimeout>;
}

const LAN_INTERNAL_SIGNAL_PREFIX = '__peer_signal__:';
const LAN_INTERNAL_ABORT_SIGNAL = '__peer_blob_abort__';
const LAN_INTERNAL_ACK_SIGNAL = '__peer_blob_ack__';
const RPC_REQ_SIGNAL_TYPE = '__peer_rpc_req__';
const RPC_RES_SIGNAL_TYPE = '__peer_rpc_res__';

function defaultGetAvailableDiskBytes(dir: string): number | null {
  try {
    const st = statfsSync(dir);
    return Number(st.bavail) * Number(st.bsize);
  } catch {
    return null;
  }
}

/**
 * 统一设备间双通道传输底座（LAN 加密优先 + 云端 Hub 自动降级）：
 * - 支持 `sendSignal`、`sendBlob`、双向 RPC `request/handleRequest` 与多端扇出 `broadcastSignal/broadcastBlob`；
 * - 内置 `tryEnsureLan` 并发去重、分片顺序/来源强校验、终态集合 TTL + 容量上限、首片磁盘预检与 `ENOSPC` 熔断。
 */
export class PeerChannel {
  private readonly opts: PeerChannelOptions;
  private readonly tempDir: string;
  private readonly signalHandlers = new Map<string, Set<(ev: PeerSignalEvent) => void | Promise<void>>>();
  private readonly rpcHandlers = new Map<string, (req: PeerRequestEvent) => unknown | Promise<unknown>>();
  private readonly pendingRpcReqs = new Map<
    string,
    { resolve: (res: PeerRequestResult) => void; timer: ReturnType<typeof setTimeout> }
  >();
  private readonly blobReceivers = new Map<string, BlobReceiverRecord>();
  private readonly presenceHandlers = new Set<(ev: { event: 'online' | 'offline'; peer: WirePeerInfo }) => void>();
  private readonly pendingListReqs = new Map<string, { resolve: (peers: WirePeerInfo[]) => void; timer: ReturnType<typeof setTimeout> }>();
  private readonly knownPeerAliases = new Map<string, string>();
  private readonly pendingLanSessionReqs = new Map<
    string,
    {
      resolve: (res: { ok: boolean; sessionId?: string; peer?: WireLanSyncPeerTicket; error?: string }) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  private readonly inFlightLanEnsures = new Map<string, Promise<boolean>>();
  private readonly incomingBlobs = new Map<string, IncomingBlobAssembly>();
  private readonly abortedTransfers = new Map<string, { reason: string; at: number }>();
  private readonly ackedTransfers = new Map<string, number>();
  private readonly transferResultWaiters = new Map<
    string,
    { resolve: (res: { ok: boolean; code?: string }) => void; timer: ReturnType<typeof setTimeout> }
  >();

  constructor(opts: PeerChannelOptions) {
    this.opts = opts;
    this.tempDir = join(opts.dataDir, 'peer-tmp');
    mkdirSync(this.tempDir, { recursive: true });
    this.opts.lanDirect?.setHandlers({
      onSignal: (fromDeviceId, signalType, payload) => {
        this.handleLanSignal(fromDeviceId, signalType, payload);
      },
      onBinary: (fromDeviceId, meta, data) => {
        this.handleLanBinaryChunk(fromDeviceId, meta, data);
      },
    });
  }

  /** 为指定服务或 World 插件创建命名空间隔离的 `ScopedPeerChannel`。 */
  scope(service: string): ScopedPeerChannel {
    const clean = service.trim();
    return {
      service: clean,
      listPeers: () => this.listPeers(),
      onPeerPresence: (handler) => this.onPeerPresence(handler),
      sendSignal: (targetDeviceId, signalType, payload, opts) =>
        this.sendSignal(targetDeviceId, clean, signalType, payload, opts),
      sendBlob: (targetDeviceId, meta, data, opts) =>
        this.sendBlob(targetDeviceId, clean, meta, data, opts),
      broadcastSignal: (signalType, payload, opts) =>
        this.broadcastSignal(clean, signalType, payload, opts),
      broadcastBlob: (meta, data, opts) =>
        this.broadcastBlob(clean, meta, data, opts),
      request: <TRes = unknown>(targetDeviceId: string, method: string, payload?: unknown, opts?: PeerRequestOptions) =>
        this.request<TRes>(targetDeviceId, clean, method, payload, opts),
      handleRequest: (method, handler) => this.handleRequest(clean, method, handler),
      onSignal: (handler) => this.onSignal(clean, handler),
      onBlob: (handler, opts) => this.onBlob(clean, handler, opts),
    };
  }

  onPeerPresence(handler: (ev: { event: 'online' | 'offline'; peer: WirePeerInfo }) => void): () => void {
    this.presenceHandlers.add(handler);
    return () => {
      this.presenceHandlers.delete(handler);
    };
  }

  onSignal(service: string, handler: (ev: PeerSignalEvent) => void | Promise<void>): () => void {
    let set = this.signalHandlers.get(service);
    if (!set) {
      set = new Set();
      this.signalHandlers.set(service, set);
    }
    set.add(handler);
    return () => {
      set?.delete(handler);
      if (set && set.size === 0) this.signalHandlers.delete(service);
    };
  }

  handleRequest(
    service: string,
    method: string,
    handler: (req: PeerRequestEvent) => unknown | Promise<unknown>,
  ): () => void {
    const key = `${service}:${method}`;
    this.rpcHandlers.set(key, handler);
    return () => {
      if (this.rpcHandlers.get(key) === handler) {
        this.rpcHandlers.delete(key);
      }
    };
  }

  onBlob(
    service: string,
    handler: (ev: PeerBlobEvent) => void | Promise<void>,
    opts?: PeerBlobReceiveOptions,
  ): () => void {
    this.blobReceivers.set(service, {
      handler,
      maxLanBytes: typeof opts?.maxLanBytes === 'number' ? opts.maxLanBytes : DEFAULT_MAX_LAN_BLOB_BYTES,
      maxCloudBytes: typeof opts?.maxCloudBytes === 'number' ? opts.maxCloudBytes : DEFAULT_MAX_CLOUD_BLOB_BYTES,
    });
    return () => {
      this.blobReceivers.delete(service);
    };
  }

  /* ---------- 底层 LAN 辅助接口（供 FxSyncCoordinator 复用，不泄露 LanDirect 实例） ---------- */

  registerPeerSessionKey(peerDeviceId: string, keyMaterial: LanSessionKeyMaterial): void {
    this.opts.lanDirect?.registerSessionKey(peerDeviceId, keyMaterial);
  }

  async ensurePeerConnectedWithTicket(peer: WireLanSyncPeerTicket, sessionId: string): Promise<boolean> {
    if (!this.opts.lanDirect) return false;
    return await this.opts.lanDirect.ensurePeerConnected(peer, sessionId);
  }

  async measurePeerHalfRttMs(targetDeviceId: string, timeoutMs = 200): Promise<number> {
    if (!this.opts.lanDirect) return 0;
    return await this.opts.lanDirect.measurePeerHalfRttMs(targetDeviceId, timeoutMs);
  }

  isPeerLanConnected(targetDeviceId: string): boolean {
    return Boolean(this.opts.lanDirect?.isPeerConnected(targetDeviceId));
  }

  /** 同步零等待向已建连的 LAN 对端发送高优信令（供因果脉冲 `sync_go` 使用）。 */
  sendLanSignalImmediate(
    targetDeviceId: string,
    service: string,
    signalType: string,
    payload: unknown,
    priority: LanQosPriority = 0,
  ): boolean {
    if (!this.opts.lanDirect?.isPeerConnected(targetDeviceId)) return false;
    return this.opts.lanDirect.sendSignal(
      targetDeviceId,
      `${LAN_INTERNAL_SIGNAL_PREFIX}${service}`,
      { signalType, payload },
      priority,
    );
  }

  /** 查询当前在线对端设备列表（Hub 断连时自动回退离线局域网发现列表）。 */
  async listPeers(timeoutMs = 5_000): Promise<WirePeerInfo[]> {
    if (!this.opts.isHubConnected()) {
      const offline = this.opts.offlineDiscovery?.getDiscoveredPeers() ?? [];
      return offline.map((p) => ({
        deviceId: p.deviceId,
        alias: p.alias,
        platform: 'lan-offline',
        lanEndpoints: p.endpoints,
      }));
    }
    const requestId = `pl_${randomUUID().slice(0, 10)}`;
    return await new Promise<WirePeerInfo[]>((resolve) => {
      const timer = setTimeout(() => {
        this.pendingListReqs.delete(requestId);
        resolve([]);
      }, timeoutMs);
      timer.unref?.();
      this.pendingListReqs.set(requestId, { resolve, timer });
      const sent = this.opts.sendToHub({ type: 'peer.list_req', requestId });
      if (!sent) {
        clearTimeout(timer);
        this.pendingListReqs.delete(requestId);
        resolve([]);
      }
    });
  }

  /** 返回最近通过 Hub 或离线发现得知的对端设备别名（纯内存查找，无网络开销）。 */
  getKnownPeerAlias(deviceId: string): string | undefined {
    const cached = this.knownPeerAliases.get(deviceId);
    if (cached) return cached;
    const offline = this.opts.offlineDiscovery?.getDiscoveredPeers().find((p) => p.deviceId === deviceId);
    return offline?.alias;
  }

  /** 处理来自 Hub 的 `peer.*` 报文；返回 `true` 表示已消费。 */
  handleHubMessage(msg: HubToEdgeMessage): boolean {
    if (msg.type === 'peer.list_res') {
      const peers = Array.isArray(msg.peers) ? msg.peers : [];
      for (const p of peers) {
        if (p?.deviceId && p.alias) this.knownPeerAliases.set(p.deviceId, p.alias);
      }
      const pending = this.pendingListReqs.get(msg.requestId);
      if (pending) {
        clearTimeout(pending.timer);
        this.pendingListReqs.delete(msg.requestId);
        pending.resolve(peers);
      }
      return true;
    }
    if (msg.type === 'peer.lan_session_res') {
      if (msg.peer?.deviceId && msg.peer.alias) {
        this.knownPeerAliases.set(msg.peer.deviceId, msg.peer.alias);
      }
      const pending = this.pendingLanSessionReqs.get(msg.requestId);
      if (pending) {
        clearTimeout(pending.timer);
        this.pendingLanSessionReqs.delete(msg.requestId);
        pending.resolve({
          ok: msg.ok,
          sessionId: msg.sessionId,
          peer: msg.peer,
          error: msg.error,
        });
      }
      return true;
    }
    if (msg.type === 'peer.lan_ticket') {
      this.opts.lanDirect?.registerSessionKey(msg.leaderDeviceId, {
        keyId: msg.keyId,
        sessionKeyBase64: msg.sessionKeyBase64,
        expiresAt: msg.expiresAt,
      });
      return true;
    }
    if (msg.type === 'peer.key_revoke') {
      this.opts.lanDirect?.revokePeerSessionKey({
        ...(msg.deviceId ? { deviceId: msg.deviceId } : {}),
        ...(msg.keyId ? { keyId: msg.keyId } : {}),
      });
      return true;
    }
    if (msg.type === 'peer.presence') {
      for (const fn of this.presenceHandlers) {
        try {
          fn({ event: msg.event, peer: msg.peer });
        } catch { /* ignore */ }
      }
      return true;
    }
    if (msg.type === 'peer.relay_signal') {
      this.dispatchSignal({
        fromDeviceId: msg.fromDeviceId,
        service: msg.service,
        signalType: msg.signalType,
        payload: msg.payload,
        via: 'cloud',
      });
      return true;
    }
    if (msg.type === 'peer.relay_abort') {
      this.recordTransferAbort(msg.transferId, msg.reason || 'ABORTED');
      return true;
    }
    if (msg.type === 'peer.relay_ack') {
      this.recordTransferAck(msg.transferId);
      return true;
    }
    if (msg.type === 'peer.relay_chunk') {
      const bytes = Buffer.from(msg.dataBase64 || '', 'base64');
      this.handleIncomingChunk({
        fromDeviceId: msg.fromDeviceId,
        service: msg.service,
        transferId: msg.transferId,
        via: 'cloud',
        meta: msg.meta ?? {},
        chunkIndex: msg.chunkIndex,
        totalChunks: msg.totalChunks,
        totalBytes: msg.totalBytes,
        bytes: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength),
      });
      return true;
    }
    return false;
  }

  /** 确保与目标设备建立 LAN 连接（内置同目标并发去重，已有连接直接复用；Hub 离线时走本地 PSK 兜底）。 */
  async tryEnsureLan(targetDeviceId: string, timeoutMs = 1_500): Promise<boolean> {
    if (!this.opts.lanDirect) return false;
    if (this.opts.lanDirect.isPeerConnected(targetDeviceId)) return true;

    const existingFlight = this.inFlightLanEnsures.get(targetDeviceId);
    if (existingFlight) return await existingFlight;

    const promise = (async () => {
      if (!this.opts.isHubConnected()) {
        const offlineTicket = this.opts.offlineDiscovery?.buildOfflinePeerTicket(targetDeviceId);
        if (!offlineTicket) return false;
        return await this.opts.lanDirect!.ensurePeerConnected(offlineTicket.peer, offlineTicket.sessionId);
      }
      const requestId = `ls_${randomUUID().slice(0, 10)}`;
      const ticketRes = await new Promise<{ ok: boolean; sessionId?: string; peer?: WireLanSyncPeerTicket; error?: string }>((resolve) => {
        const timer = setTimeout(() => {
          this.pendingLanSessionReqs.delete(requestId);
          resolve({ ok: false, error: 'timeout' });
        }, timeoutMs);
        timer.unref?.();
        this.pendingLanSessionReqs.set(requestId, { resolve, timer });
        const sent = this.opts.sendToHub({
          type: 'peer.lan_session_req',
          requestId,
          targetDeviceId,
        });
        if (!sent) {
          clearTimeout(timer);
          this.pendingLanSessionReqs.delete(requestId);
          resolve({ ok: false, error: 'hub_not_connected' });
        }
      });
      if (!ticketRes.ok || !ticketRes.sessionId || !ticketRes.peer) return false;
      return await this.opts.lanDirect!.ensurePeerConnected(ticketRes.peer, ticketRes.sessionId);
    })().finally(() => {
      if (this.inFlightLanEnsures.get(targetDeviceId) === promise) {
        this.inFlightLanEnsures.delete(targetDeviceId);
      }
    });

    this.inFlightLanEnsures.set(targetDeviceId, promise);
    return await promise;
  }

  /** 发送轻量控制信令：优先 LAN，失败自动降级走服务器中转。 */
  async sendSignal(
    targetDeviceId: string,
    service: string,
    signalType: string,
    payload: unknown,
    opts?: PeerSendSignalOptions,
  ): Promise<PeerSendResult> {
    const lanReady = await this.tryEnsureLan(targetDeviceId);
    if (lanReady && this.opts.lanDirect) {
      const ok = this.opts.lanDirect.sendSignal(
        targetDeviceId,
        `${LAN_INTERNAL_SIGNAL_PREFIX}${service}`,
        { signalType, payload },
        opts?.priority ?? 1,
      );
      if (ok) return { ok: true, via: 'lan' };
    }
    if (opts?.allowCloudFallback === false) {
      return { ok: false, code: 'LAN_UNAVAILABLE', error: 'LAN direct link unavailable and cloud fallback disabled' };
    }
    if (!this.opts.isHubConnected()) {
      return { ok: false, code: 'OFFLINE', error: 'Hub is not connected' };
    }
    const ok = this.opts.sendToHub({
      type: 'peer.relay_signal',
      targetDeviceId,
      service,
      signalType,
      payload,
    });
    return ok ? { ok: true, via: 'cloud' } : { ok: false, code: 'SEND_FAILED', error: 'Failed to send relay signal' };
  }

  /** 向对端发起请求/响应 RPC（支持超时与自动通道选择）。 */
  async request<TRes = unknown>(
    targetDeviceId: string,
    service: string,
    method: string,
    payload?: unknown,
    opts?: PeerRequestOptions,
  ): Promise<PeerRequestResult<TRes>> {
    const reqId = `rpc_${randomUUID().slice(0, 12)}`;
    const timeoutMs = Math.max(200, opts?.timeoutMs ?? 8_000);
    const waitPromise = new Promise<PeerRequestResult>((resolve) => {
      const timer = setTimeout(() => {
        this.pendingRpcReqs.delete(reqId);
        resolve({ ok: false, code: 'RPC_TIMEOUT', error: `RPC ${service}.${method} timed out after ${timeoutMs}ms` });
      }, timeoutMs);
      timer.unref?.();
      this.pendingRpcReqs.set(reqId, { resolve, timer });
    });

    const sent = await this.sendSignal(
      targetDeviceId,
      service,
      RPC_REQ_SIGNAL_TYPE,
      { reqId, method, payload },
      { allowCloudFallback: opts?.allowCloudFallback, priority: opts?.priority ?? 1 },
    );
    if (!sent.ok) {
      const pending = this.pendingRpcReqs.get(reqId);
      if (pending) {
        clearTimeout(pending.timer);
        this.pendingRpcReqs.delete(reqId);
      }
      return { ok: false, code: sent.code ?? 'SEND_FAILED', error: sent.error };
    }
    return (await waitPromise) as PeerRequestResult<TRes>;
  }

  /** 向所有在线对端（或指定目标集合）扇出发送控制信令。 */
  async broadcastSignal(
    service: string,
    signalType: string,
    payload: unknown,
    opts?: PeerSendSignalOptions & { targetDeviceIds?: string[] },
  ): Promise<Record<string, PeerSendResult>> {
    const targets = opts?.targetDeviceIds
      ? opts.targetDeviceIds.filter((id) => id && id !== this.opts.deviceId)
      : (await this.listPeers()).map((p) => p.deviceId);
    const results: Record<string, PeerSendResult> = {};
    await Promise.all(
      targets.map(async (deviceId) => {
        results[deviceId] = await this.sendSignal(deviceId, service, signalType, payload, opts);
      }),
    );
    return results;
  }

  /** 向所有在线对端（或指定目标集合）扇出发送二进制数据。 */
  async broadcastBlob(
    service: string,
    meta: Record<string, unknown>,
    data: Uint8Array,
    opts?: PeerSendBlobOptions & { targetDeviceIds?: string[] },
  ): Promise<Record<string, PeerBlobSendResult>> {
    const targets = opts?.targetDeviceIds
      ? opts.targetDeviceIds.filter((id) => id && id !== this.opts.deviceId)
      : (await this.listPeers()).map((p) => p.deviceId);
    const results: Record<string, PeerBlobSendResult> = {};
    await Promise.all(
      targets.map(async (deviceId) => {
        results[deviceId] = await this.sendBlob(deviceId, service, meta, data, opts);
      }),
    );
    return results;
  }

  /** 发送二进制数据/文件：优先 LAN 直连，不可达时按 `allowCloudFallback` 自动降级走服务器中转。 */
  async sendBlob(
    targetDeviceId: string,
    service: string,
    meta: Record<string, unknown>,
    data: Uint8Array,
    opts?: PeerSendBlobOptions,
  ): Promise<PeerBlobSendResult> {
    const transferId = `blb_${randomUUID().slice(0, 12)}`;
    const chunkSize = Math.max(16 * 1024, Math.min(1024 * 1024, opts?.chunkSize ?? DEFAULT_PEER_CHUNK_BYTES));
    const totalBytes = data.byteLength;
    const totalChunks = Math.max(1, Math.ceil(totalBytes / chunkSize));
    const allowCloud = opts?.allowCloudFallback !== false;

    const lanReady = await this.tryEnsureLan(targetDeviceId);
    let via: PeerVia;
    if (lanReady && this.opts.lanDirect) {
      via = 'lan';
    } else if (allowCloud && this.opts.isHubConnected()) {
      via = 'cloud';
    } else {
      return {
        ok: false,
        transferId,
        code: allowCloud ? 'OFFLINE' : 'LAN_UNAVAILABLE',
        error: allowCloud ? 'Peer unreachable via LAN or Hub' : 'LAN direct link unavailable and cloud fallback disabled',
      };
    }

    const deadline = Date.now() + (opts?.timeoutMs ?? 60_000);
    for (let idx = 0; idx < totalChunks; idx += 1) {
      const abortEntry = this.abortedTransfers.get(transferId);
      if (abortEntry) {
        this.abortedTransfers.delete(transferId);
        return { ok: false, via, transferId, code: abortEntry.reason, error: `Peer aborted transfer: ${abortEntry.reason}` };
      }
      if (Date.now() > deadline) {
        this.sendAbort(targetDeviceId, service, transferId, 'TIMEOUT', via);
        return { ok: false, via, transferId, code: 'TIMEOUT', error: 'Blob transfer timed out' };
      }

      const start = idx * chunkSize;
      const slice = data.subarray(start, Math.min(totalBytes, start + chunkSize));
      let sent = false;
      if (via === 'lan' && this.opts.lanDirect) {
        sent = this.opts.lanDirect.sendBinary(
          targetDeviceId,
          {
            __peerBlob: true,
            service,
            transferId,
            chunkIndex: idx,
            totalChunks,
            totalBytes,
            ...(idx === 0 ? { meta } : {}),
          },
          slice,
          opts?.priority ?? 2,
        );
        if (!sent && idx === 0 && allowCloud && this.opts.isHubConnected()) {
          via = 'cloud';
        }
      }
      if (via === 'cloud') {
        sent = this.opts.sendToHub({
          type: 'peer.relay_chunk',
          targetDeviceId,
          transferId,
          service,
          ...(idx === 0 ? { meta } : {}),
          chunkIndex: idx,
          totalChunks,
          totalBytes,
          dataBase64: Buffer.from(slice.buffer, slice.byteOffset, slice.byteLength).toString('base64'),
        });
      }
      if (!sent) {
        return { ok: false, via, transferId, code: 'SEND_FAILED', error: `Failed to send chunk ${idx}/${totalChunks}` };
      }
      if (idx + 1 < totalChunks) {
        await new Promise((r) => setImmediate(r));
      }
    }

    const remainingMs = Math.max(1_000, Math.min(10_000, deadline - Date.now()));
    const finalRes = await this.waitForTransferOutcome(transferId, remainingMs);
    if (!finalRes.ok) {
      return {
        ok: false,
        via,
        transferId,
        code: finalRes.code ?? 'ABORTED',
        error: `Peer aborted transfer: ${finalRes.code ?? 'ABORTED'}`,
      };
    }
    return { ok: true, via, transferId };
  }

  /** 清理未完成的接收临时文件与挂起请求。 */
  stop(): void {
    for (const p of this.pendingListReqs.values()) {
      clearTimeout(p.timer);
      p.resolve([]);
    }
    this.pendingListReqs.clear();
    for (const p of this.pendingLanSessionReqs.values()) {
      clearTimeout(p.timer);
      p.resolve({ ok: false, error: 'stopped' });
    }
    this.pendingLanSessionReqs.clear();
    for (const p of this.pendingRpcReqs.values()) {
      clearTimeout(p.timer);
      p.resolve({ ok: false, code: 'STOPPED', error: 'PeerChannel stopped' });
    }
    this.pendingRpcReqs.clear();
    for (const w of this.transferResultWaiters.values()) {
      clearTimeout(w.timer);
      w.resolve({ ok: false, code: 'STOPPED' });
    }
    this.transferResultWaiters.clear();
    this.inFlightLanEnsures.clear();
    for (const transferId of [...this.incomingBlobs.keys()]) {
      this.cleanupIncomingBlob(transferId);
    }
    this.abortedTransfers.clear();
    this.ackedTransfers.clear();
  }

  private pruneTerminalTransfers(now = Date.now()): void {
    for (const [id, entry] of this.abortedTransfers.entries()) {
      if (now - entry.at > TERMINAL_TRANSFER_TTL_MS) this.abortedTransfers.delete(id);
    }
    while (this.abortedTransfers.size > TERMINAL_TRANSFER_MAX_ENTRIES) {
      const oldest = this.abortedTransfers.keys().next().value;
      if (!oldest) break;
      this.abortedTransfers.delete(oldest);
    }
    for (const [id, at] of this.ackedTransfers.entries()) {
      if (now - at > TERMINAL_TRANSFER_TTL_MS) this.ackedTransfers.delete(id);
    }
    while (this.ackedTransfers.size > TERMINAL_TRANSFER_MAX_ENTRIES) {
      const oldest = this.ackedTransfers.keys().next().value;
      if (!oldest) break;
      this.ackedTransfers.delete(oldest);
    }
  }

  private recordTransferAbort(transferId: string, reason: string): void {
    this.cleanupIncomingBlob(transferId);
    const waiter = this.transferResultWaiters.get(transferId);
    if (waiter) {
      clearTimeout(waiter.timer);
      this.transferResultWaiters.delete(transferId);
      waiter.resolve({ ok: false, code: reason });
      return;
    }
    if (this.abortedTransfers.has(transferId)) return;
    this.pruneTerminalTransfers();
    this.abortedTransfers.set(transferId, { reason, at: Date.now() });
  }

  private recordTransferAck(transferId: string): void {
    const waiter = this.transferResultWaiters.get(transferId);
    if (waiter) {
      clearTimeout(waiter.timer);
      this.transferResultWaiters.delete(transferId);
      waiter.resolve({ ok: true });
      return;
    }
    this.pruneTerminalTransfers();
    this.ackedTransfers.set(transferId, Date.now());
  }

  private waitForTransferOutcome(transferId: string, timeoutMs: number): Promise<{ ok: boolean; code?: string }> {
    const aborted = this.abortedTransfers.get(transferId);
    if (aborted) {
      this.abortedTransfers.delete(transferId);
      return Promise.resolve({ ok: false, code: aborted.reason });
    }
    if (this.ackedTransfers.has(transferId)) {
      this.ackedTransfers.delete(transferId);
      return Promise.resolve({ ok: true });
    }
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.transferResultWaiters.delete(transferId);
        resolve({ ok: false, code: 'ACK_TIMEOUT' });
      }, timeoutMs);
      timer.unref?.();
      this.transferResultWaiters.set(transferId, { resolve, timer });
    });
  }

  private handleLanSignal(fromDeviceId: string, rawSignalType: string, payload: unknown): void {
    if (rawSignalType === LAN_INTERNAL_ABORT_SIGNAL && payload && typeof payload === 'object') {
      const rec = payload as { transferId?: unknown; reason?: unknown };
      if (typeof rec.transferId === 'string') {
        this.recordTransferAbort(rec.transferId, typeof rec.reason === 'string' ? rec.reason : 'ABORTED');
      }
      return;
    }
    if (rawSignalType === LAN_INTERNAL_ACK_SIGNAL && payload && typeof payload === 'object') {
      const rec = payload as { transferId?: unknown };
      if (typeof rec.transferId === 'string') {
        this.recordTransferAck(rec.transferId);
      }
      return;
    }
    if (rawSignalType.startsWith(LAN_INTERNAL_SIGNAL_PREFIX) && payload && typeof payload === 'object') {
      const service = rawSignalType.slice(LAN_INTERNAL_SIGNAL_PREFIX.length);
      const rec = payload as { signalType?: unknown; payload?: unknown };
      if (typeof rec.signalType === 'string') {
        this.dispatchSignal({
          fromDeviceId,
          service,
          signalType: rec.signalType,
          payload: rec.payload,
          via: 'lan',
        });
      }
    }
  }

  private handleLanBinaryChunk(fromDeviceId: string, rawMeta: Record<string, unknown>, data: Uint8Array): void {
    if (rawMeta.__peerBlob !== true) return;
    const service = typeof rawMeta.service === 'string' ? rawMeta.service : '';
    const transferId = typeof rawMeta.transferId === 'string' ? rawMeta.transferId : '';
    const chunkIndex = typeof rawMeta.chunkIndex === 'number' ? rawMeta.chunkIndex : -1;
    const totalChunks = typeof rawMeta.totalChunks === 'number' ? rawMeta.totalChunks : 0;
    const totalBytes = typeof rawMeta.totalBytes === 'number' ? rawMeta.totalBytes : data.byteLength;
    const meta = rawMeta.meta && typeof rawMeta.meta === 'object' ? (rawMeta.meta as Record<string, unknown>) : {};
    if (!service || !transferId || chunkIndex < 0 || totalChunks <= 0) return;
    this.handleIncomingChunk({
      fromDeviceId,
      service,
      transferId,
      via: 'lan',
      meta,
      chunkIndex,
      totalChunks,
      totalBytes,
      bytes: data,
    });
  }

  private dispatchSignal(ev: PeerSignalEvent): void {
    // 拦截内部 RPC 请求/响应信令
    if (ev.signalType === RPC_REQ_SIGNAL_TYPE && ev.payload && typeof ev.payload === 'object') {
      const rec = ev.payload as { reqId?: unknown; method?: unknown; payload?: unknown };
      const reqId = typeof rec.reqId === 'string' ? rec.reqId : '';
      const method = typeof rec.method === 'string' ? rec.method : '';
      if (!reqId || !method) return;
      const handler = this.rpcHandlers.get(`${ev.service}:${method}`);
      if (!handler) {
        void this.sendSignal(
          ev.fromDeviceId,
          ev.service,
          RPC_RES_SIGNAL_TYPE,
          { reqId, ok: false, code: 'METHOD_NOT_FOUND', error: `No RPC handler for ${ev.service}.${method}` },
          { priority: 1 },
        );
        return;
      }
      void Promise.resolve()
        .then(() =>
          handler({
            fromDeviceId: ev.fromDeviceId,
            service: ev.service,
            method,
            payload: rec.payload,
            via: ev.via,
          }),
        )
        .then((data) =>
          this.sendSignal(ev.fromDeviceId, ev.service, RPC_RES_SIGNAL_TYPE, { reqId, ok: true, data }, { priority: 1 }),
        )
        .catch((err) =>
          this.sendSignal(
            ev.fromDeviceId,
            ev.service,
            RPC_RES_SIGNAL_TYPE,
            { reqId, ok: false, code: 'HANDLER_ERROR', error: err instanceof Error ? err.message : String(err) },
            { priority: 1 },
          ),
        );
      return;
    }

    if (ev.signalType === RPC_RES_SIGNAL_TYPE && ev.payload && typeof ev.payload === 'object') {
      const rec = ev.payload as { reqId?: unknown; ok?: unknown; data?: unknown; code?: unknown; error?: unknown };
      const reqId = typeof rec.reqId === 'string' ? rec.reqId : '';
      const pending = reqId ? this.pendingRpcReqs.get(reqId) : undefined;
      if (pending) {
        clearTimeout(pending.timer);
        this.pendingRpcReqs.delete(reqId);
        pending.resolve({
          ok: rec.ok === true,
          ...(rec.data !== undefined ? { data: rec.data } : {}),
          via: ev.via,
          ...(typeof rec.code === 'string' ? { code: rec.code } : {}),
          ...(typeof rec.error === 'string' ? { error: rec.error } : {}),
        });
      }
      return;
    }

    const set = this.signalHandlers.get(ev.service);
    if (!set) return;
    for (const fn of set) {
      try {
        void Promise.resolve(fn(ev)).catch(() => {});
      } catch { /* ignore */ }
    }
  }

  private sendAbort(targetDeviceId: string, service: string, transferId: string, reason: string, via: PeerVia): void {
    this.recordTransferAbort(transferId, reason);
    if (via === 'lan' && this.opts.lanDirect?.isPeerConnected(targetDeviceId)) {
      this.opts.lanDirect.sendSignal(targetDeviceId, LAN_INTERNAL_ABORT_SIGNAL, { transferId, service, reason }, 1);
      return;
    }
    this.opts.sendToHub({
      type: 'peer.relay_abort',
      targetDeviceId,
      transferId,
      service,
      reason,
    });
  }

  private sendAck(targetDeviceId: string, service: string, transferId: string, via: PeerVia): void {
    if (via === 'lan' && this.opts.lanDirect?.isPeerConnected(targetDeviceId)) {
      this.opts.lanDirect.sendSignal(targetDeviceId, LAN_INTERNAL_ACK_SIGNAL, { transferId, service }, 1);
      return;
    }
    this.opts.sendToHub({
      type: 'peer.relay_ack',
      targetDeviceId,
      transferId,
      service,
    });
  }

  private cleanupIncomingBlob(transferId: string): void {
    const rec = this.incomingBlobs.get(transferId);
    if (!rec) return;
    clearTimeout(rec.timer);
    this.incomingBlobs.delete(transferId);
    try { closeSync(rec.fd); } catch { /* ignore */ }
    try { if (existsSync(rec.tempFilePath)) unlinkSync(rec.tempFilePath); } catch { /* ignore */ }
  }

  private handleIncomingChunk(input: {
    fromDeviceId: string;
    service: string;
    transferId: string;
    via: PeerVia;
    meta: Record<string, unknown>;
    chunkIndex: number;
    totalChunks: number;
    totalBytes: number;
    bytes: Uint8Array;
  }): void {
    if (this.abortedTransfers.has(input.transferId)) return;
    const receiver = this.blobReceivers.get(input.service);
    if (!receiver) {
      this.sendAbort(input.fromDeviceId, input.service, input.transferId, 'NO_RECEIVER', input.via);
      return;
    }

    const maxAllowed = input.via === 'lan' ? receiver.maxLanBytes : receiver.maxCloudBytes;
    if (input.totalBytes > maxAllowed) {
      this.cleanupIncomingBlob(input.transferId);
      this.sendAbort(input.fromDeviceId, input.service, input.transferId, 'SIZE_LIMIT', input.via);
      this.opts.onLog?.(
        `[peer] rejected blob transfer=${input.transferId} service=${input.service} via=${input.via} size=${input.totalBytes} > limit=${maxAllowed}`,
      );
      return;
    }

    let assembly = this.incomingBlobs.get(input.transferId);
    if (!assembly) {
      if (input.chunkIndex !== 0) {
        this.sendAbort(input.fromDeviceId, input.service, input.transferId, 'CHUNK_MISMATCH', input.via);
        return;
      }
      if (input.totalBytes > PRECHECK_DISK_THRESHOLD_BYTES) {
        const getAvail = this.opts.getAvailableDiskBytes ?? defaultGetAvailableDiskBytes;
        const avail = getAvail(this.tempDir);
        if (avail !== null && avail < input.totalBytes + DISK_SAFETY_HEADROOM_BYTES) {
          this.sendAbort(input.fromDeviceId, input.service, input.transferId, 'ENOSPC', input.via);
          this.opts.onLog?.(
            `[peer] aborted blob transfer=${input.transferId} due to low disk space (need=${input.totalBytes}, avail=${avail})`,
          );
          return;
        }
      }
      mkdirSync(this.tempDir, { recursive: true });
      const tempFilePath = join(this.tempDir, `${input.transferId.replace(/[^a-zA-Z0-9_-]/g, '_')}.tmp`);
      let fd: number;
      try {
        fd = openSync(tempFilePath, 'w');
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code === 'ENOSPC' ? 'ENOSPC' : 'IO_ERROR';
        this.sendAbort(input.fromDeviceId, input.service, input.transferId, code, input.via);
        return;
      }
      const timer = setTimeout(() => {
        this.cleanupIncomingBlob(input.transferId);
      }, 60_000);
      timer.unref?.();
      assembly = {
        transferId: input.transferId,
        fromDeviceId: input.fromDeviceId,
        service: input.service,
        via: input.via,
        meta: input.meta,
        totalChunks: input.totalChunks,
        totalBytes: input.totalBytes,
        receivedChunks: 0,
        receivedBytes: 0,
        fd,
        tempFilePath,
        timer,
      };
      this.incomingBlobs.set(input.transferId, assembly);
    } else {
      // 严格校验后续分片顺序、来源设备、服务命名空间与总片数一致性
      if (
        input.chunkIndex !== assembly.receivedChunks
        || input.fromDeviceId !== assembly.fromDeviceId
        || input.service !== assembly.service
        || input.totalChunks !== assembly.totalChunks
      ) {
        this.cleanupIncomingBlob(input.transferId);
        this.sendAbort(input.fromDeviceId, input.service, input.transferId, 'CHUNK_MISMATCH', input.via);
        return;
      }
    }

    try {
      if (input.bytes.byteLength > 0) {
        writeSync(assembly.fd, input.bytes);
      }
      assembly.receivedBytes += input.bytes.byteLength;
      assembly.receivedChunks += 1;
      if (assembly.receivedBytes > maxAllowed) {
        this.cleanupIncomingBlob(input.transferId);
        this.sendAbort(input.fromDeviceId, input.service, input.transferId, 'SIZE_LIMIT', input.via);
        return;
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code === 'ENOSPC' ? 'ENOSPC' : 'IO_ERROR';
      this.cleanupIncomingBlob(input.transferId);
      this.sendAbort(input.fromDeviceId, input.service, input.transferId, code, input.via);
      return;
    }

    if (assembly.receivedChunks >= assembly.totalChunks) {
      clearTimeout(assembly.timer);
      this.incomingBlobs.delete(input.transferId);
      try { closeSync(assembly.fd); } catch { /* ignore */ }
      this.sendAck(assembly.fromDeviceId, assembly.service, assembly.transferId, assembly.via);
      const tempFilePath = assembly.tempFilePath;
      let consumed = false;
      const ev: PeerBlobEvent = {
        fromDeviceId: assembly.fromDeviceId,
        service: assembly.service,
        transferId: assembly.transferId,
        meta: assembly.meta,
        via: assembly.via,
        totalBytes: assembly.receivedBytes,
        tempFilePath,
        readBytes: () => new Uint8Array(readFileSync(tempFilePath)),
        consumeTempFile: () => {
          consumed = true;
          return tempFilePath;
        },
      };
      void Promise.resolve(receiver.handler(ev))
        .catch((err) => {
          this.opts.onLog?.(
            `[peer:warn] blob handler failed for service=${assembly.service}: ${err instanceof Error ? err.message : String(err)}`,
          );
        })
        .finally(() => {
          if (!consumed) {
            try { if (existsSync(tempFilePath)) unlinkSync(tempFilePath); } catch { /* ignore */ }
          }
        });
    }
  }
}
