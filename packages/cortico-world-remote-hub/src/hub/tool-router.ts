import { randomUUID } from 'node:crypto';
import type {
  BlobInput,
  ToolCallContext,
  ToolDef,
  ToolOutcome,
} from 'cortico/core/types.ts';
import type {
  EdgeToHubMessage,
  WireBlobAttachment,
  WireToolDescriptor,
} from '../../../coopanion-edge/src/core/protocol.ts';
import type { EdgeDeviceSocket, RemoteHubEdgeGateway } from '../edge-gateway.ts';
import type { RemoteDeviceState, RemoteHubConfig } from '../world.ts';
import { resizeImageBuffer } from './image-resize.ts';

const DISPLAY_IMAGE_MAX_SIDE_PX = 1920;
const DISPLAY_IMAGE_WEBP_QUALITY = 85;
const PET_PRESENCE_ANNOTATED_TOOLS = new Set(['pet_say', 'pet_ask', 'pet_act']);
const CHAT_SYNC_ANNOTATED_TOOLS = new Set(['pet_say', 'pet_ask']);

interface PendingToolCall {
  callId: string;
  deviceId: string;
  deviceAlias: string;
  toolName: string;
  sessionEpoch: number;
  timer: ReturnType<typeof setTimeout>;
  resolve: (outcome: ToolOutcome) => void;
}

export interface HubToolRouterContext {
  cfg: RemoteHubConfig;
  gateway: RemoteHubEdgeGateway;
  getDevices: () => Map<string, RemoteDeviceState>;
  onExplicitSpeechDevice: (deviceId: string) => void;
  movePetToDevice: (target: string, opts?: { effectId?: string }) => Promise<{ ok: boolean; text: string; effectId?: string }>;
}

/**
 * 远端枢纽多端工具合并与实时路由控制器：
 * - 按 `schemaHash` 合并多设备同名工具并隔离旧版 Schema 冲突；
 * - 负责工具调用的实时设备解析、离线宽限期重连等待、Blob 句柄授权、超时/中止与结果回收。
 */
export class HubToolRouter {
  private readonly ctx: HubToolRouterContext;
  private readonly pendingToolCalls = new Map<string, PendingToolCall>();
  private readonly reconnectWaiters = new Map<string, Array<{ onReconnect: () => void; onCancel: () => void }>>();
  private readonly schemaWarnings: string[] = [];

  constructor(ctx: HubToolRouterContext) {
    this.ctx = ctx;
  }

  getSchemaWarnings(): readonly string[] {
    return this.schemaWarnings;
  }

  stop(): void {
    for (const pending of this.pendingToolCalls.values()) {
      clearTimeout(pending.timer);
      pending.resolve({ text: 'Remote Hub is stopping.', failed: true });
    }
    this.pendingToolCalls.clear();
    for (const waiters of this.reconnectWaiters.values()) {
      for (const w of [...waiters]) w.onCancel();
    }
    this.reconnectWaiters.clear();
  }

  notifyDeviceReconnected(deviceId: string): void {
    const waiters = this.reconnectWaiters.get(deviceId);
    if (!waiters) return;
    this.reconnectWaiters.delete(deviceId);
    for (const w of waiters) w.onReconnect();
  }

  abortSessionToolCalls(deviceId: string, sessionEpoch: number, assignedAlias: string, reasonText: string): void {
    for (const [callId, pending] of this.pendingToolCalls.entries()) {
      if (pending.deviceId === deviceId && pending.sessionEpoch === sessionEpoch) {
        clearTimeout(pending.timer);
        this.pendingToolCalls.delete(callId);
        pending.resolve({
          text: `[Device: ${assignedAlias}] ${reasonText}`,
          failed: true,
        });
      }
    }
  }

  computePrefixSignature(): string {
    const snap = [...this.ctx.getDevices().values()]
      .sort((a, b) => a.deviceId.localeCompare(b.deviceId))
      .map((d) => ({
        alias: d.assignedAlias,
        worlds: d.worlds.map((w) => ({
          id: w.worldId,
          tools: w.tools.map((t) => `${t.name}:${t.schemaHash}`),
        })),
      }));
    return JSON.stringify(snap);
  }

  resolveWireBlobs(wireBlobs?: WireBlobAttachment[], deviceId?: string): BlobInput[] {
    if (!wireBlobs || wireBlobs.length === 0) return [];
    const out: BlobInput[] = [];
    for (const b of wireBlobs) {
      if (b.handle) {
        const committed = this.ctx.gateway.commitBlob(b.handle, deviceId);
        if (committed) {
          out.push({
            bytes: committed.bytes,
            mime: committed.mime,
            ...(committed.name ? { name: committed.name } : {}),
            fallbackText: b.fallbackText,
          });
        } else {
          const coreBlob = this.ctx.gateway.getBlob(b.handle);
          if (coreBlob) {
            out.push({
              bytes: coreBlob.bytes,
              mime: coreBlob.mime,
              ...(coreBlob.name || b.name ? { name: coreBlob.name ?? b.name } : {}),
              fallbackText: b.fallbackText,
            });
          } else {
            out.push({
              handle: b.handle,
              fallbackText: b.fallbackText,
            });
          }
        }
      } else if (b.base64) {
        out.push({
          bytes: new Uint8Array(Buffer.from(b.base64, 'base64')),
          mime: b.mime,
          ...(b.name ? { name: b.name } : {}),
          fallbackText: b.fallbackText,
        });
      }
    }
    return out;
  }

  /** 解析事件附件；当 `compressForDisplay` 为 true（仅用于不入模型上下文的 `desktop-pet.self`）时按需压至 1920px WebP。 */
  async resolveWireBlobsForEvent(
    wireBlobs?: WireBlobAttachment[],
    deviceId?: string,
    opts?: { compressForDisplay?: boolean },
  ): Promise<BlobInput[]> {
    const resolved = this.resolveWireBlobs(wireBlobs, deviceId);
    if (!opts?.compressForDisplay || resolved.length === 0) return resolved;
    return Promise.all(
      resolved.map(async (item) => {
        if (!('bytes' in item) || !item.bytes || !item.mime) return item;
        if (!item.mime.split(';')[0].trim().toLowerCase().startsWith('image/')) return item;
        const resized = await resizeImageBuffer(item.bytes, item.mime, {
          maxSide: DISPLAY_IMAGE_MAX_SIDE_PX,
          quality: DISPLAY_IMAGE_WEBP_QUALITY,
        });
        if (!resized.transformed) return item;
        return {
          ...item,
          bytes: resized.bytes,
          mime: resized.mime,
        };
      }),
    );
  }

  tools(): ToolDef[] {
    this.schemaWarnings.length = 0;
    const grouped = new Map<
      string,
      Array<{ device: RemoteDeviceState; worldId: string; tool: WireToolDescriptor }>
    >();

    for (const device of this.ctx.getDevices().values()) {
      for (const w of device.worlds) {
        for (const t of w.tools) {
          const key = `${w.worldId}::${t.name}`;
          let list = grouped.get(key);
          if (!list) {
            list = [];
            grouped.set(key, list);
          }
          list.push({ device, worldId: w.worldId, tool: t });
        }
      }
    }

    const mergedTools: ToolDef[] = [];

    for (const [_key, candidates] of grouped.entries()) {
      const byHash = new Map<string, typeof candidates>();
      for (const c of candidates) {
        const arr = byHash.get(c.tool.schemaHash) ?? [];
        arr.push(c);
        byHash.set(c.tool.schemaHash, arr);
      }

      let activeCandidates = candidates;
      if (byHash.size > 1) {
        const sorted = [...candidates].sort((a, b) => b.device.connectedAt.localeCompare(a.device.connectedAt));
        const canonicalHash = sorted[0].tool.schemaHash;
        activeCandidates = sorted.filter((c) => c.tool.schemaHash === canonicalHash);
        const isolated = sorted.filter((c) => c.tool.schemaHash !== canonicalHash);
        this.schemaWarnings.push(
          `工具 ${sorted[0].worldId}.${sorted[0].tool.name} Schema 版本不一致：已隔离旧版设备 [${isolated.map((i) => i.device.assignedAlias).join(', ')}]`,
        );
      }

      const canonical = activeCandidates[0];
      const multiDevice = activeCandidates.length >= 2;
      const aliases = activeCandidates.map((c) => c.device.assignedAlias);

      const baseParams = structuredClone(canonical.tool.parameters) as {
        type?: string;
        properties?: Record<string, unknown>;
        required?: string[];
        [k: string]: unknown;
      };
      if (!baseParams.properties || typeof baseParams.properties !== 'object') {
        baseParams.properties = {};
      }
      if (multiDevice) {
        baseParams.properties.device = {
          type: 'string',
          enum: aliases,
          description: '指定执行该操作的目标设备名称（可用 list_edge_devices 查看当前实时在线设备）',
        };
        const req = Array.isArray(baseParams.required) ? [...baseParams.required] : [];
        if (!req.includes('device')) req.push('device');
        baseParams.required = req;
      } else {
        baseParams.properties.device = {
          type: 'string',
          description: '可选目标设备名称；若运行期间新设备上线进入多设备状态，需通过此参数指定目标设备（可用 list_edge_devices 查看）',
        };
      }

      mergedTools.push({
        name: canonical.tool.name,
        description: canonical.tool.description,
        parameters: baseParams,
        tags: canonical.tool.tags,
        ...(canonical.tool.endsTurn ? { endsTurn: true } : {}),
        ...(canonical.tool.barrierAfter ? { barrierAfter: true } : {}),
        ...(canonical.tool.streamsOutput ? { streamsOutput: true } : {}),
        ...(canonical.tool.interruptible ? { interruptible: true } : {}),
        handler: async (args: Record<string, unknown>, ctx: ToolCallContext): Promise<ToolOutcome> => {
          return this.dispatchMergedTool(canonical.worldId, canonical.tool.name, args, ctx);
        },
      });
    }

    mergedTools.push({
      name: 'list_edge_devices',
      description: '查询当前实时连接的边缘设备列表、在线状态及各设备挂载的扩展与工具',
      tags: ['read'],
      parameters: {
        type: 'object',
        properties: {},
      },
      handler: async (): Promise<ToolOutcome> => {
        const list = [...this.ctx.getDevices().values()];
        if (list.length === 0) {
          return { text: '当前没有已连接的边缘设备。' };
        }
        const lines = list.map((d) => {
          const statusLabel = d.status === 'online' ? '在线' : '宽限离线';
          const worldsSummary =
            d.worlds.length > 0
              ? d.worlds.map((w) => `${w.worldId}(${w.tools.map((t) => t.name).join(', ')})`).join('；')
              : '无扩展';
          const activeMark = this.ctx.cfg.activePetDeviceId === d.deviceId ? ' ★当前桌宠所在' : '';
          return `- ${d.assignedAlias} [${statusLabel}]${activeMark} (${d.platform}, id=${d.deviceId})：${worldsSummary}`;
        });
        return { text: `当前边缘设备（${list.length} 台，桌宠显示模式=${this.ctx.cfg.petPresenceMode ?? 'all'}）：\n${lines.join('\n')}` };
      },
    });

    mergedTools.push({
      name: 'pet_move_to_device',
      tags: ['act'],
      description:
        '让桌宠通过跨端传送特效离开当前设备并在目标设备上显现。若目标设备未就绪或无响应，桌宠会保留在原设备。',
      parameters: {
        type: 'object',
        properties: {
          device: {
            type: 'string',
            description: '目标设备别名（可通过 list_edge_devices 查看当前在线设备）',
          },
          effectId: {
            type: 'string',
            description: '可选：指定跨端传送特效 ID（如 gravity_singularity、real_dust_warp、cyber_glitch）；省略则按权重随机。',
          },
        },
        required: ['device'],
      },
      handler: async (args): Promise<ToolOutcome> => {
        const target = typeof args.device === 'string' ? args.device.trim() : '';
        if (!target) {
          return { text: '请通过 device 参数指定目标设备别名。', failed: true };
        }
        const effectId = typeof args.effectId === 'string' && args.effectId.trim() ? args.effectId.trim() : undefined;
        const res = await this.ctx.movePetToDevice(target, { ...(effectId ? { effectId } : {}) });
        return { text: res.text, ...(res.ok ? {} : { failed: true }) };
      },
    });

    return mergedTools;
  }

  handleToolOutcome(socket: EdgeDeviceSocket, msg: Extract<EdgeToHubMessage, { type: 'tool.outcome' }>): void {
    const pending = this.pendingToolCalls.get(msg.callId);
    if (!pending) return;
    if (pending.deviceId !== socket.deviceId || pending.sessionEpoch !== msg.sessionEpoch) return;

    clearTimeout(pending.timer);
    this.pendingToolCalls.delete(msg.callId);

    const blobs = this.resolveWireBlobs(msg.outcome.blobs, socket.deviceId ?? undefined);
    const normalizedText = this.annotateChatSyncOutcome(
      pending,
      this.annotateAbsentPetLocation(pending, msg.outcome.text),
      Boolean(msg.outcome.failed),
    );
    const anchoredText = `[Device: ${pending.deviceAlias}] ${normalizedText}`;
    pending.resolve({
      text: anchoredText,
      ...(blobs.length > 0 ? { blobs } : {}),
      ...(msg.outcome.failed ? { failed: true } : {}),
    });
  }

  /** 单端模式下当 `pet_say`/`pet_ask`/`pet_act` 落在非桌宠所在设备时，由 Hub 权威状态补全「桌宠当前在「alias」」。 */
  private annotateAbsentPetLocation(pending: PendingToolCall, rawText: string): string {
    if (!PET_PRESENCE_ANNOTATED_TOOLS.has(pending.toolName)) return rawText;
    if (this.ctx.cfg.petPresenceMode !== 'single') return rawText;
    const activeId = this.ctx.cfg.activePetDeviceId?.trim();
    if (!activeId || activeId === pending.deviceId) return rawText;
    const activeAlias = this.ctx.getDevices().get(activeId)?.assignedAlias?.trim();
    if (!activeAlias || rawText.includes('桌宠当前在「')) return rawText;
    const locationTag = `（桌宠当前在「${activeAlias}」）`;
    if (rawText === '桌宠当前不在本机' || rawText === '桌宠不在本机') {
      return `未执行${locationTag}`;
    }
    if (rawText.endsWith('（桌宠当前不在本机）')) {
      return `${rawText.slice(0, -'（桌宠当前不在本机）'.length)}${locationTag}`;
    }
    if (rawText.endsWith('（桌宠不在本机）')) {
      return `${rawText.slice(0, -'（桌宠不在本机）'.length)}${locationTag}`;
    }
    return rawText;
  }

  /** 多台设备在线时，`pet_say`/`pet_ask` 成功回执标出「（对话已同步）」。 */
  private annotateChatSyncOutcome(pending: PendingToolCall, text: string, failed: boolean): string {
    if (failed || !CHAT_SYNC_ANNOTATED_TOOLS.has(pending.toolName)) return text;
    if (text.includes('对话已同步')) return text;
    const hasOtherOnlinePeer = [...this.ctx.getDevices().values()].some(
      (d) => d.deviceId !== pending.deviceId && d.status === 'online' && Boolean(d.socket),
    );
    if (!hasOtherOnlinePeer) return text;
    return `${text}（对话已同步）`;
  }

  private extractBlobHandlesFromArgs(args: Record<string, unknown>): string[] {
    const handles: string[] = [];
    const visit = (val: unknown) => {
      if (typeof val === 'string' && /^(mem|log|edge):[^\s]+$/.test(val)) {
        handles.push(val);
      } else if (Array.isArray(val)) {
        for (const item of val) visit(item);
      } else if (val && typeof val === 'object') {
        for (const v of Object.values(val as Record<string, unknown>)) visit(v);
      }
    };
    visit(args);
    return handles;
  }

  private getLiveToolCandidates(
    worldId: string,
    toolName: string,
  ): Array<{ deviceId: string; assignedAlias: string }> {
    const matched: Array<{ device: RemoteDeviceState; schemaHash: string }> = [];
    for (const device of this.ctx.getDevices().values()) {
      for (const w of device.worlds) {
        if (w.worldId !== worldId) continue;
        const t = w.tools.find((tool) => tool.name === toolName);
        if (t) {
          matched.push({ device, schemaHash: t.schemaHash });
        }
      }
    }
    if (matched.length <= 1) {
      return matched.map((m) => ({ deviceId: m.device.deviceId, assignedAlias: m.device.assignedAlias }));
    }
    const hashes = new Set(matched.map((m) => m.schemaHash));
    if (hashes.size > 1) {
      const sorted = [...matched].sort((a, b) => b.device.connectedAt.localeCompare(a.device.connectedAt));
      const canonicalHash = sorted[0].schemaHash;
      return sorted
        .filter((m) => m.schemaHash === canonicalHash)
        .map((m) => ({ deviceId: m.device.deviceId, assignedAlias: m.device.assignedAlias }));
    }
    return matched.map((m) => ({ deviceId: m.device.deviceId, assignedAlias: m.device.assignedAlias }));
  }

  private waitForDeviceReconnect(deviceId: string, waitMs: number, signal?: AbortSignal): Promise<boolean> {
    const current = this.ctx.getDevices().get(deviceId);
    if (current?.status === 'online' && current.socket) return Promise.resolve(true);

    return new Promise<boolean>((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      let settled = false;
      const waiter = {
        onReconnect: () => done(true),
        onCancel: () => done(false),
      };
      const done = (ok: boolean) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        const list = this.reconnectWaiters.get(deviceId);
        if (list) {
          const idx = list.indexOf(waiter);
          if (idx !== -1) list.splice(idx, 1);
          if (list.length === 0) this.reconnectWaiters.delete(deviceId);
        }
        resolve(ok);
      };
      const onAbort = () => done(false);
      timer = setTimeout(() => done(false), waitMs);
      if (signal) signal.addEventListener('abort', onAbort, { once: true });

      const list = this.reconnectWaiters.get(deviceId) ?? [];
      list.push(waiter);
      this.reconnectWaiters.set(deviceId, list);
    });
  }

  private async dispatchMergedTool(
    worldId: string,
    toolName: string,
    args: Record<string, unknown>,
    ctx: ToolCallContext,
  ): Promise<ToolOutcome> {
    const candidates = this.getLiveToolCandidates(worldId, toolName);
    const cleanArgs = { ...args };
    const requested = typeof cleanArgs.device === 'string' ? cleanArgs.device.trim() : '';
    delete cleanArgs.device;

    if (candidates.length === 0) {
      return {
        text: `当前没有在线设备支持工具 ${toolName}。可调用 list_edge_devices 查看最新设备状态。`,
        failed: true,
      };
    }

    let matched: { deviceId: string; assignedAlias: string } | undefined;

    if (candidates.length === 1) {
      const sole = candidates[0];
      if (!requested || sole.assignedAlias === requested || sole.deviceId === requested) {
        matched = sole;
      } else {
        return {
          text: `[Device: ${requested}] 目标设备已下线或不支持工具 ${toolName}（当前仅设备「${sole.assignedAlias}」在线）。请改用在线设备或调用 list_edge_devices 查看最新状态。`,
          failed: true,
        };
      }
    } else {
      if (!requested) {
        return {
          text: `当前有多个设备同时在线（${candidates.map((c) => c.assignedAlias).join('、')}），请通过 device 参数指定目标设备名称（可调用 list_edge_devices 查看详情）。`,
          failed: true,
        };
      }
      matched = candidates.find((d) => d.assignedAlias === requested || d.deviceId === requested);
      if (!matched) {
        return {
          text: `[Device: ${requested}] 目标设备已下线或不支持工具 ${toolName}（当前可选设备：${candidates.map((c) => c.assignedAlias).join('、')}）。可调用 list_edge_devices 查看最新状态。`,
          failed: true,
        };
      }
    }

    const targetDeviceId = matched.deviceId;
    let targetDevice = this.ctx.getDevices().get(targetDeviceId);
    const targetAlias = targetDevice?.assignedAlias ?? matched.assignedAlias;

    if (toolName === 'pet_say' || toolName === 'pet_ask') {
      this.ctx.onExplicitSpeechDevice(targetDeviceId);
    }

    if (!targetDevice || targetDevice.status === 'grace-offline' || !targetDevice.socket) {
      const reconnected = await this.waitForDeviceReconnect(targetDeviceId, this.ctx.cfg.toolReconnectWaitMs, ctx.signal);
      if (!reconnected) {
        return {
          text: `[Device: ${targetAlias}] 目标设备当前处于离线宽限期，等待重连超时，请稍后重试。`,
          failed: true,
        };
      }
      targetDevice = this.ctx.getDevices().get(targetDeviceId);
    }

    if (!targetDevice || !targetDevice.socket) {
      return { text: `[Device: ${targetAlias}] 目标设备不可用。`, failed: true };
    }

    const callId = ctx.callId || `call_${randomUUID().slice(0, 12)}`;
    const sessionEpoch = targetDevice.sessionEpoch;
    const deadlineMs = Date.now() + this.ctx.cfg.toolTimeoutMs;

    const blobHandles = this.extractBlobHandlesFromArgs(cleanArgs);
    for (const h of blobHandles) {
      this.ctx.gateway.authorizeHandleForSession(targetDevice.deviceId, sessionEpoch, h);
    }

    return new Promise<ToolOutcome>((resolve) => {
      const timer = setTimeout(() => {
        this.pendingToolCalls.delete(callId);
        targetDevice?.socket?.send({ type: 'tool.abort', callId, reason: 'timeout' });
        resolve({
          text: `[Device: ${targetDevice!.assignedAlias}] 工具 ${toolName} 执行超时。`,
          failed: true,
        });
      }, this.ctx.cfg.toolTimeoutMs);

      const onAbort = () => {
        const pending = this.pendingToolCalls.get(callId);
        if (!pending) return;
        clearTimeout(pending.timer);
        this.pendingToolCalls.delete(callId);
        targetDevice?.socket?.send({ type: 'tool.abort', callId, reason: 'aborted' });
        resolve({
          text: `[Device: ${targetDevice!.assignedAlias}] 工具 ${toolName} 已被全局打断信号中止。`,
          failed: true,
        });
      };

      if (ctx.signal) {
        if (ctx.signal.aborted) {
          clearTimeout(timer);
          onAbort();
          return;
        }
        ctx.signal.addEventListener('abort', onAbort, { once: true });
      }

      this.pendingToolCalls.set(callId, {
        callId,
        deviceId: targetDevice!.deviceId,
        deviceAlias: targetDevice!.assignedAlias,
        toolName,
        sessionEpoch,
        timer,
        resolve: (outcome) => {
          ctx.signal?.removeEventListener('abort', onAbort);
          resolve(outcome);
        },
      });

      const sent = targetDevice!.socket!.send({
        type: 'tool.invoke',
        callId,
        sessionEpoch,
        deadlineMs,
        worldId,
        toolName,
        args: cleanArgs,
        ...(blobHandles.length > 0 ? { blobHandles } : {}),
      });

      if (!sent) {
        clearTimeout(timer);
        this.pendingToolCalls.delete(callId);
        ctx.signal?.removeEventListener('abort', onAbort);
        resolve({
          text: `[Device: ${targetDevice!.assignedAlias}] 发送工具指令失败，设备连接已断开。`,
          failed: true,
        });
      }
    });
  }
}
