import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { afterEach, describe, it } from 'node:test';
import { FakeHost } from '../vendor/cortico/tests/helpers/fake-host.ts';
import type { EventEnvelope, ToolDef, World, WorldHost } from '../vendor/cortico/src/core/types.ts';
import { WalOutbox } from '../packages/coopanion-edge/src/core/outbox.ts';
import {
  BUILTIN_WORLD_KNOWN_LOCAL_FIELDS,
  BUILTIN_WORLD_SHARED_FIELDS,
  computeSharedConfigBackfill,
  extractDeclaredSharedFields,
  mergeWorldConfig,
  splitWorldConfig,
} from '../packages/coopanion-edge/src/core/config-split.ts';
import { DESKTOP_PET_DEFAULTS } from '../packages/cortico-world-desktop-pet/src/config.ts';
import { ProxyWorldHost } from '../packages/coopanion-edge/src/core/proxy-host.ts';
import { EdgeWsClient } from '../packages/coopanion-edge/src/core/ws-client.ts';
import { EdgeBffServer, parseInstallSpecModifier } from '../packages/coopanion-edge/src/bff/bff.ts';
import { invokeEdgeSetupPanel } from '../packages/coopanion-edge/src/bff/edge-setup-handler.ts';
import { RemoteWebUiAuthSession } from '../packages/coopanion-edge/src/bff/remote-auth.ts';
import { triggerRemoteSelfUpdate } from '../packages/coopanion-edge/src/bff/http/remote-client.ts';
import { PetTransitionController, parseStaticTransitionMetas } from '../packages/coopanion-edge/src/fx/pet-transition.ts';
import { DesktopPetHost } from '../packages/coopanion-edge/src/pet/desktop-pet-host.ts';
import { runEdgePetGuide } from '../packages/coopanion-edge/src/pet/edge-guide.ts';
import {
  LanDirectTransport,
  filterAllowedLanEndpoints,
  hasSharedLanRoute,
  matchesIpv4Cidr,
} from '../packages/coopanion-edge/src/transport/lan-direct.ts';
import { PeerChannel, type ScopedPeerChannel } from '../packages/coopanion-edge/src/transport/peer-channel.ts';
import { FxSyncCoordinator } from '../packages/coopanion-edge/src/fx/fx-sync-coordinator.ts';
import { PetFxHost } from '../packages/coopanion-edge/src/fx/pet-fx-host.ts';
import { SceneSyncService } from '../packages/coopanion-edge/src/fx/scene-sync.ts';
import { createSceneSenseWorld } from '../packages/coopanion-scene-sense/src/index.ts';
import { LanOfflineDiscovery, deriveOfflinePskSessionKey } from '../packages/coopanion-edge/src/transport/lan-offline-discovery.ts';
import { FxSyncService } from '../packages/coopanion-edge/src/fx/fx-sync.ts';
import { compareSemver, sanitizeFxParams, type EdgeToHubMessage, type HubToEdgeMessage } from '../packages/coopanion-edge/src/core/protocol.ts';
import { startEdgeRuntime } from '../packages/coopanion-edge/src/entry.ts';
import {
  EDGE_STATE_SCHEMA_VERSION,
  loadOrCreateEdgeState,
  loadOrCreateEdgeStateAsync,
  saveEdgeState,
  saveEdgeStateAsync,
  type SecretCodec,
} from '../packages/coopanion-edge/src/core/edge-state.ts';
import { pathToFileURL } from 'node:url';
import { REMOTE_HUB_CACHE_SCHEMA_VERSION, RemoteHubWorld } from '../packages/cortico-world-remote-hub/src/world.ts';
import { RemoteHubEdgeGateway } from '../packages/cortico-world-remote-hub/src/edge-gateway.ts';
import { scanForAgentResidue } from '../scripts/pack-edge.ts';
import WebSocket from 'ws';

function makeMockPetWorld(opts: {
  id?: string;
  screen?: string;
  cuaDelayMs?: number;
  schemaVersion?: 'v1' | 'v2';
  onCuaStart?: () => void;
  onCuaAborted?: () => void;
  onToolCall?: (name: string, args: Record<string, unknown>) => void;
} = {}): { world: World; getHost: () => WorldHost | null } {
  let boundHost: WorldHost | null = null;
  const world: World = {
    id: opts.id ?? 'desktop-pet',
    envPromptVars: () => ({
      screen: opts.screen ?? '1920x1080',
      figure: 'DeepSeek Chan',
      // High-frequency key that MUST be filtered out of System Prefix by RemoteHubWorld
      mouseX: '1234',
    }),
    tools: (): ToolDef[] => [
      {
        name: 'pet_say',
        description: 'Speak in the desktop pet bubble',
        tags: ['speak'],
        streamsOutput: true,
        parameters: {
          type: 'object',
          properties: {
            text: { type: 'string' },
            ...(opts.schemaVersion === 'v2' ? { mood: { type: 'string' } } : {}),
          },
          required: ['text'],
        },
        handler: async (args) => {
          opts.onToolCall?.('pet_say', args);
          return `said: ${String(args.text ?? '')}`;
        },
      },
      {
        name: 'pet_cua_click',
        description: 'Click on the local desktop screen',
        tags: ['act'],
        barrierAfter: true,
        interruptible: true,
        parameters: {
          type: 'object',
          properties: { x: { type: 'number' }, y: { type: 'number' } },
          required: ['x', 'y'],
        },
        handler: async (args, ctx) => {
          opts.onToolCall?.('pet_cua_click', args);
          opts.onCuaStart?.();
          const delay = opts.cuaDelayMs ?? 15;
          await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(resolve, delay);
            ctx.signal?.addEventListener(
              'abort',
              () => {
                clearTimeout(timer);
                opts.onCuaAborted?.();
                reject(new Error('hardware_interrupted'));
              },
              { once: true },
            );
          });
          return `clicked (${args.x},${args.y})`;
        },
      },
      {
        name: 'pet_read_state',
        description: 'Read current pet status',
        tags: ['read', 'snapshot'],
        parameters: { type: 'object', properties: {} },
        handler: async (args) => {
          opts.onToolCall?.('pet_read_state', args);
          await new Promise((r) => setTimeout(r, 25));
          return 'ok:idle';
        },
      },
    ],
    start: async (host) => {
      boundHost = host;
    },
    stop: async () => {
      boundHost = null;
    },
  };
  return { world, getHost: () => boundHost };
}

async function waitUntil(cond: () => boolean, timeoutMs = 3_000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitUntil timed out');
    await new Promise((r) => setTimeout(r, 15));
  }
}

describe('Coopanion Edge <-> Remote Hub v4 Contract Suite', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  it('WalOutbox protects interrupt frames on overflow and persists across restarts', () => {
    const dir = mkdtempSync(join(tmpdir(), 'edge-outbox-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const filePath = join(dir, 'edge-outbox.jsonl');

    const outbox = new WalOutbox({ filePath, maxEntries: 3 });
    const e1 = outbox.enqueue('dev-1', { type: 'a', ts: '', source: 'pet', origin: 'external', text: '1' }, 'interrupt');
    const e2 = outbox.enqueue('dev-1', { type: 'b', ts: '', source: 'pet', origin: 'external', text: '2' }, 'piggyback');
    outbox.enqueue('dev-1', { type: 'c', ts: '', source: 'pet', origin: 'external', text: '3' }, 'debounce');
    outbox.enqueue('dev-1', { type: 'd', ts: '', source: 'pet', origin: 'external', text: '4' }, 'debounce');

    const remainingSeqs = outbox.pending().map((e) => e.seq);
    assert.ok(remainingSeqs.includes(e1.seq)); // interrupt MUST be preserved
    assert.ok(!remainingSeqs.includes(e2.seq)); // piggyback evicted first

    const reloaded = new WalOutbox({ filePath, maxEntries: 3 });
    assert.deepEqual(reloaded.pending().map((e) => e.seq), remainingSeqs);
    reloaded.ack(e1.seq, 101);
    assert.equal(reloaded.resolveCursorForSeq(e1.seq), 101);
    assert.equal(reloaded.resolveSeqForCursor(101), e1.seq);
  });

  it('Config Split-Write isolates CUA & unknown third-party fields as local-only', () => {
    const splitPet = splitWorldConfig('desktop-pet', {
      look: 'gemini-chan',
      bubbleScale: 1.2,
      cuaEnabled: true,
      asrModelPath: 'C:\\models\\sherpa',
    });
    assert.deepEqual(splitPet.sharedPatch, { look: 'gemini-chan', bubbleScale: 1.2 });
    assert.deepEqual(splitPet.localPatch, { cuaEnabled: true, asrModelPath: 'C:\\models\\sherpa' });

    const splitThirdParty = splitWorldConfig('third-party-plugin', {
      customEndpoint: 'http://localhost:9000',
      apiSecret: 'xyz',
    });
    assert.equal(splitThirdParty.hasShared, false);
    assert.deepEqual(splitThirdParty.localPatch, {
      customEndpoint: 'http://localhost:9000',
      apiSecret: 'xyz',
    });

    const merged = mergeWorldConfig(
      'desktop-pet',
      { look: 'deepseek', cuaEnabled: true },
      { cuaEnabled: false },
    );
    assert.deepEqual(merged, { look: 'deepseek', cuaEnabled: false });
  });

  it('End-to-end multi-device merge, device enum routing, [Device] anchor, ENV_PROMPT dedup, and 1ms hardware interrupt', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'edge-hub-e2e-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    let reloadCount = 0;
    const fakeCoreHost = new FakeHost();
    const hub = new RemoteHubWorld({
      dataDir: dir,
      config: { edgePort: 0, reconnectGraceMs: 5_000, toolTimeoutMs: 5_000 },
      onReloadPrefix: () => {
        reloadCount++;
      },
      measureLlmLatencyMs: async () => 42,
    });
    await hub.start(fakeCoreHost);
    cleanups.push(() => hub.stop());

    const port = hub.gateway.getPort();
    const tokA = hub.issuePairingToken('办公室台式机').token;
    const tokB = hub.issuePairingToken('MacBook').token;

    const callsA: string[] = [];
    const callsB: string[] = [];
    let cuaAbortedOnA = false;
    let cuaStartedOnA = false;

    const connectEdge = async (deviceId: string, alias: string, token: string, screen: string, cuaDelayMs: number, calls: string[]) => {
      const outbox = new WalOutbox();
      let client: EdgeWsClient | undefined;
      const proxy = new ProxyWorldHost({
        deviceId,
        outbox,
        sendToHub: (m) => client?.send(m) ?? false,
        isConnected: () => client?.isConnected() ?? false,
        getSessionEpoch: () => client?.getSessionEpoch() ?? 0,
      });
      const pet = makeMockPetWorld({
        screen,
        cuaDelayMs,
        onToolCall: (n) => calls.push(n),
        onCuaStart: () => {
          if (deviceId === 'dev-a') cuaStartedOnA = true;
        },
        onCuaAborted: () => {
          if (deviceId === 'dev-a') cuaAbortedOnA = true;
        },
      });
      await proxy.mountWorld(pet.world, { label: '桌宠', staticEnvPrompt: '你是桌面宠物助手。' });

      client = new EdgeWsClient({
        hubWsUrl: `ws://127.0.0.1:${port}/edge/ws`,
        hubHttpUrl: `http://127.0.0.1:${port}`,
        deviceId,
        deviceAlias: alias,
        pairingToken: token,
        outbox,
        collectWorlds: () => proxy.collectWorldDescriptors(),
        onMessage: (m) => proxy.handleHubMessage(m),
      });
      client.start();
      cleanups.push(() => client.stop());
      await waitUntil(() => client.isConnected());
      return { proxy, client, pet, outbox };
    };

    const edgeA = await connectEdge('dev-a', '办公室台式机', tokA, '3840x2160', 2_000, callsA);
    const edgeB = await connectEdge('dev-b', 'MacBook', tokB, '3024x1964', 10, callsB);

    // 1. Verify merged tools have `device` enum & preserved flags
    const tools = hub.tools();
    const sayTool = tools.find((t) => t.name === 'pet_say')!;
    const cuaTool = tools.find((t) => t.name === 'pet_cua_click')!;
    assert.equal(sayTool.streamsOutput, true);
    assert.equal(cuaTool.barrierAfter, true);
    assert.equal(cuaTool.interruptible, true);
    const props = sayTool.parameters.properties as Record<string, { enum?: string[] }>;
    assert.deepEqual(props.device?.enum, ['办公室台式机', 'MacBook']);
    assert.ok((sayTool.parameters.required as string[]).includes('device'));

    // 2. Verify ENV_PROMPT deduplication, per-device block, high-freq filtering, and routing rule
    const envVars = hub.envPromptVars()!;
    const summary = envVars['remoteHub.summary'];
    assert.equal(summary.split('你是桌面宠物助手。').length - 1, 1);
    assert.ok(summary.includes('3840x2160'));
    assert.ok(summary.includes('3024x1964'));
    assert.ok(!summary.includes('mouseX'));
    assert.ok(summary.includes('[多设备调度规范]'));
    assert.ok(summary.includes('[Device: <设备别名>]'));
    assert.ok(summary.includes('对话内容会自动同步至所有在线设备的对话记录'));

    // 3. Route tool explicitly to MacBook and verify [Device: MacBook] anchor & chat sync marker
    const resB = await sayTool.handler({ device: 'MacBook', text: 'hello' }, { role: 'main', log: fakeCoreHost.log });
    assert.equal(typeof resB === 'object' ? resB.text : resB, '[Device: MacBook] said: hello（对话已同步）');
    assert.ok(callsB.includes('pet_say'));
    assert.ok(!callsA.includes('pet_say'));

    // 4. Event zero-processing push & ACK clears Outbox
    await edgeA.pet.getHost()!.pushEvent(
      { type: 'desktop-pet.message', source: 'desktop-pet', ts: new Date().toISOString(), text: '你好' },
      { trigger: 'preempt' },
    );
    await waitUntil(() => fakeCoreHost.events.length === 1 && edgeA.outbox.size() === 0);
    assert.equal(fakeCoreHost.events[0].text, '[Device: 办公室台式机] 你好');

    // 5. Three-stage diagnostic probe (`diag.ping` / `diag.pong`)
    const diag = await edgeA.client.runThreeStageDiag();
    assert.equal(diag.hubToLlmLatencyMs, 42);
    assert.ok(diag.edgeToHubRttMs >= 0);

    // 6. 1ms Local Hardware Interlock aborts active CUA on device A
    const cuaPromise = cuaTool.handler({ device: '办公室台式机', x: 100, y: 200 }, { role: 'main', log: fakeCoreHost.log });
    await waitUntil(() => cuaStartedOnA);
    const { abortedCallIds, latencyMs } = edgeA.proxy.triggerLocalInterrupt('mouse_moved');
    assert.equal(abortedCallIds.length, 1);
    assert.ok(latencyMs < 10);
    const cuaResult = await cuaPromise;
    assert.equal(cuaAbortedOnA, true);
    assert.equal(typeof cuaResult === 'object' ? cuaResult.failed : false, true);

    // 7. Offline grace period: disconnecting edgeB does NOT immediately drop MacBook from device enum
    const reloadsBefore = reloadCount;
    edgeB.client.stop();
    await waitUntil(() => hub.listDevices().find((d) => d.deviceId === 'dev-b')?.status === 'grace-offline');
    const toolsDuringGrace = hub.tools();
    const sayDuringGrace = toolsDuringGrace.find((t) => t.name === 'pet_say')!;
    assert.deepEqual(
      (sayDuringGrace.parameters.properties as Record<string, { enum?: string[] }>).device?.enum,
      ['办公室台式机', 'MacBook'],
    );
    assert.equal(reloadCount, reloadsBefore);
  });

  it('Enforces /edge/blobs session-scoped read whitelist, blocks header spoofing, expires committed blobs, and blocks /api/* on Edge port', async () => {
    const fakeCoreHost = new FakeHost();
    fakeCoreHost.blob = (handle) => (handle === 'mem:secret' ? { bytes: new Uint8Array([1, 2, 3]), mime: 'image/png' } : null);

    const hub = new RemoteHubWorld({ config: { edgePort: 0 } });
    await hub.start(fakeCoreHost);
    cleanups.push(() => hub.stop());
    const port = hub.gateway.getPort();
    const tokenA = hub.issuePairingToken('Edge1', 'dev-1').token;
    const tokenB = hub.issuePairingToken('Edge2', 'dev-2').token;

    const outbox1 = new WalOutbox();
    let client1: EdgeWsClient | undefined;
    const proxy1 = new ProxyWorldHost({
      deviceId: 'dev-1',
      outbox: outbox1,
      sendToHub: (m) => client1?.send(m) ?? false,
      isConnected: () => client1?.isConnected() ?? false,
      getSessionEpoch: () => client1?.getSessionEpoch() ?? 0,
    });
    client1 = new EdgeWsClient({
      hubWsUrl: `ws://127.0.0.1:${port}/edge/ws`,
      hubHttpUrl: `http://127.0.0.1:${port}`,
      deviceId: 'dev-1',
      deviceAlias: 'Edge1',
      pairingToken: tokenA,
      outbox: outbox1,
      collectWorlds: () => proxy1.collectWorldDescriptors(),
      onMessage: (m) => proxy1.handleHubMessage(m),
    });
    client1.start();
    cleanups.push(() => client1?.stop());
    await waitUntil(() => client1!.isConnected());

    const adminAttempt = await fetch(`http://127.0.0.1:${port}/api/providers`, {
      headers: { authorization: `Bearer ${tokenA}` },
    });
    assert.equal(adminAttempt.status, 403);

    const up = await fetch(`http://127.0.0.1:${port}/edge/blobs`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${tokenA}`,
        'content-type': 'image/png',
      },
      body: Buffer.from([0x89, 0x50, 0x4e, 0x47]),
    });
    assert.equal(up.status, 200);
    const { handle } = (await up.json()) as { handle: string };
    assert.equal(hub.gateway.getPendingBlobCount(), 1);

    const spoofed = await fetch(`http://127.0.0.1:${port}/edge/blobs/${encodeURIComponent(handle)}`, {
      headers: { authorization: `Bearer ${tokenB}`, 'x-device-id': 'dev-1', 'x-session-epoch': '1' },
    });
    assert.equal(spoofed.status, 403);

    const leak = await fetch(`http://127.0.0.1:${port}/edge/blobs/${encodeURIComponent('mem:secret')}`, {
      headers: { authorization: `Bearer ${tokenA}` },
    });
    assert.equal(leak.status, 403);

    const okRead = await fetch(`http://127.0.0.1:${port}/edge/blobs/${encodeURIComponent(handle)}`, {
      headers: { authorization: `Bearer ${tokenA}` },
    });
    assert.equal(okRead.status, 200);

    hub.gateway.commitBlob(handle, 'dev-1', Date.now());
    assert.equal(hub.gateway.getPendingBlobCount(), 0);
    assert.equal(hub.gateway.getTotalBlobCount(), 1);
    const swept = hub.gateway.sweepOrphanBlobs(Date.now() + 60 * 60_000);
    assert.equal(swept, 1);
    assert.equal(hub.gateway.getTotalBlobCount(), 0);
  });

  it('BFF handles Split-Write, AdminToken isolation, and Section 3.2.3 modal/syntax-sugar install routing', async () => {
    const remoteRequests: Array<{ method: string; url: string; auth?: string; body?: unknown }> = [];
    const mockRemoteCore: Server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        const body = raw ? JSON.parse(raw) : undefined;
        remoteRequests.push({ method: req.method || 'GET', url: req.url || '/', auth: req.headers.authorization, body });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, from: 'remote-core' }));
      });
    });
    await new Promise<void>((r) => mockRemoteCore.listen(0, '127.0.0.1', () => r()));
    cleanups.push(() => new Promise<void>((r) => mockRemoteCore.close(() => r())));
    const remotePort = (mockRemoteCore.address() as { port: number }).port;

    const localSavedConfigs: Record<string, Record<string, unknown>> = {};
    const localInstalled: string[] = [];
    let installPref: 'ask' | 'local' | 'remote' = 'ask';

    const bff = new EdgeBffServer({
      port: 0,
      getRemoteCoreUrl: () => `http://127.0.0.1:${remotePort}`,
      listLocalWorlds: () => [
        { id: 'desktop-pet', label: '桌宠', enabled: true, kind: 'world', localConfig: localSavedConfigs['desktop-pet'] ?? { cuaEnabled: false } },
      ],
      getLocalWorldConfig: (id) => localSavedConfigs[id] ?? {},
      saveLocalWorldConfig: (id, patch) => {
        localSavedConfigs[id] = { ...(localSavedConfigs[id] ?? {}), ...patch };
      },
      resolveExtensionMeta: async (spec) => ({
        spec,
        kind: spec.includes('provider') ? 'provider' : 'world',
      }),
      installLocalWorld: async (spec) => {
        localInstalled.push(spec);
        return { ok: true };
      },
      setLocalWorldEnabled: async () => true,
      uninstallLocalWorld: async () => true,
      getWorldInstallTarget: () => installPref,
      setWorldInstallTarget: (t) => {
        installPref = t;
      },
      confirmWorldInstall: async (meta) => {
        if (meta.spec === 'world-cancel') return { choice: 'cancel', remember: false };
        if (meta.spec === 'world-remote') return { choice: 'remote', remember: false };
        return { choice: 'local', remember: false };
      },
      getDiagnostics: () => ({
        state: 'connected',
        deviceId: 'dev-1',
        deviceAlias: 'TestPC',
        sessionEpoch: 1,
        reconnectAttempts: 0,
        outboxSize: 0,
        outboxBytes: 0,
        lastRttMs: 12,
        lastConnectedAt: new Date().toISOString(),
      }),
    });
    const bffPort = await bff.start();
    cleanups.push(() => bff.stop());

    const cfgRes = await fetch(`http://127.0.0.1:${bffPort}/api/worlds/desktop-pet/config`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cuaEnabled: true, look: 'whale' }),
    });
    assert.equal(cfgRes.status, 200);
    assert.deepEqual(localSavedConfigs['desktop-pet'], { cuaEnabled: true });
    assert.deepEqual(remoteRequests[0].body, { look: 'whale' });

    assert.deepEqual(parseInstallSpecModifier('remote:cortico-world-qq'), { spec: 'cortico-world-qq', forceRemote: true });
    assert.deepEqual(parseInstallSpecModifier('cortico-world-bili@remote'), { spec: 'cortico-world-bili', forceRemote: true });
    assert.deepEqual(parseInstallSpecModifier('cortico-world-bili #remote'), { spec: 'cortico-world-bili', forceRemote: true });

    const provRes = await fetch(`http://127.0.0.1:${bffPort}/api/extensions/install`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ spec: 'cortico-provider-openai' }),
    });
    assert.equal(((await provRes.json()) as { target: string }).target, 'remote');

    const localRes = await fetch(`http://127.0.0.1:${bffPort}/api/extensions/install`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ spec: 'world-local' }),
    });
    assert.equal(((await localRes.json()) as { target: string }).target, 'local');
    assert.deepEqual(localInstalled, ['world-local']);

    const cancelRes = await fetch(`http://127.0.0.1:${bffPort}/api/extensions/install`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ spec: 'world-cancel' }),
    });
    assert.equal(((await cancelRes.json()) as { cancelled: boolean }).cancelled, true);
  });

  it('reports built-in Worlds as builtin so the console offers no off switch or trash', async () => {
    // Remote Core built-in remote-hub reports `builtin: true` directly; BFF preserves it and marks local desktop-pet as builtin.
    const remote = createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify(
          req.url?.startsWith('/api/worlds')
            ? { worlds: [] }
            : {
                extensions: [
                  { name: 'remote-hub', spec: 'builtin', version: '0.1.0', kind: 'world', worldId: 'remote-hub', loaded: true, state: 'loaded', builtin: true },
                ],
              },
        ),
      );
    });
    await new Promise<void>((r) => remote.listen(0, '127.0.0.1', () => r()));
    cleanups.push(() => new Promise<void>((r) => { remote.close(() => r()); }));
    const remotePort = (remote.address() as { port: number }).port;

    const bff = new EdgeBffServer({
      port: 0,
      getRemoteCoreUrl: () => `http://127.0.0.1:${remotePort}`,
      listLocalWorlds: () => [
        { id: 'desktop-pet', label: '桌宠', enabled: true, kind: 'world', localConfig: {} },
        { id: 'cortico-world-wardrobe', label: '衣橱', enabled: true, kind: 'world', localConfig: {} },
      ],
      getLocalWorldConfig: () => ({}),
      saveLocalWorldConfig: () => {},
      resolveExtensionMeta: async (spec) => ({ spec, kind: 'world' }),
      installLocalWorld: async () => ({ ok: true }),
      setLocalWorldEnabled: async () => true,
      uninstallLocalWorld: async () => true,
      getWorldInstallTarget: () => 'local',
      setWorldInstallTarget: () => {},
      getDiagnostics: () => ({
        state: 'connected',
        deviceId: 'dev-1',
        deviceAlias: 'TestPC',
        sessionEpoch: 1,
        reconnectAttempts: 0,
        outboxSize: 0,
        outboxBytes: 0,
        lastRttMs: 12,
        lastConnectedAt: new Date().toISOString(),
      }),
    });
    const port = await bff.start();
    cleanups.push(() => bff.stop());

    const listed = (await (await fetch(`http://127.0.0.1:${port}/api/extensions`)).json()) as {
      extensions: Array<Record<string, unknown>>;
    };
    const byWorld = (id: string) => listed.extensions.find((item) => item.worldId === id) ?? {};

    // Built into the two processes, so there is nothing to stop or remove; the console greys out
    // power, visibility and trash from this flag alone.
    assert.equal(byWorld('desktop-pet').builtin, true);
    assert.equal(byWorld('desktop-pet').spec, 'builtin');
    assert.equal(byWorld('remote-hub').builtin, true);
    // Everything else is an ordinary install and keeps its switches.
    assert.equal(byWorld('cortico-world-wardrobe').builtin, undefined);
    assert.equal(byWorld('cortico-world-wardrobe').spec, 'local-edge');
  });

  it('CI Zero-Agent Assertion passes on coopanion-edge and app source', () => {
    const violations = scanForAgentResidue(process.cwd());
    assert.deepEqual(violations, []);
  });

  it('P0-1: Built Remote Hub WebUI bundle (dist/webui.js) satisfies WebUiClientBundle contract (panels.<id>.mount)', async () => {
    const bundleUrl = pathToFileURL(join(process.cwd(), 'packages', 'cortico-world-remote-hub', 'dist', 'webui.js')).href;
    const mod = (await import(bundleUrl)) as { default?: { panels?: Record<string, { mount?: unknown }> } };
    const bundle = mod.default;
    assert.ok(bundle && typeof bundle === 'object');
    assert.ok(bundle.panels && typeof bundle.panels === 'object');
    for (const id of ['devices', 'diagnostics', 'logs'] as const) {
      assert.equal(typeof bundle.panels[id]?.mount, 'function');
    }
    assert.equal(bundle.panels['remote-install'], undefined);
  });

  it('P1-1/P1-2/P1-3/P1-4: Blocks device impersonation, persists tokens across restart, expires cached devices, and survives client RST', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'edge-hub-sec-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const fakeHost = new FakeHost();
    const hub1 = new RemoteHubWorld({ dataDir: dir, config: { edgePort: 0, reconnectGraceMs: 120 } });
    await hub1.start(fakeHost);
    cleanups.push(() => hub1.stop());
    const port1 = hub1.gateway.getPort();
    const victimTok = hub1.issuePairingToken('Victim').token;
    const attackerTok = hub1.issuePairingToken('Attacker').token;

    const victimOutbox = new WalOutbox();
    let victimClient: EdgeWsClient | undefined;
    const victimProxy = new ProxyWorldHost({
      deviceId: 'dev-victim',
      outbox: victimOutbox,
      sendToHub: (m) => victimClient?.send(m) ?? false,
      isConnected: () => victimClient?.isConnected() ?? false,
      getSessionEpoch: () => victimClient?.getSessionEpoch() ?? 0,
    });
    victimClient = new EdgeWsClient({
      hubWsUrl: `ws://127.0.0.1:${port1}/edge/ws`,
      hubHttpUrl: `http://127.0.0.1:${port1}`,
      deviceId: 'dev-victim',
      deviceAlias: 'VictimPC',
      pairingToken: victimTok,
      outbox: victimOutbox,
      collectWorlds: () => victimProxy.collectWorldDescriptors(),
      onMessage: (m) => victimProxy.handleHubMessage(m),
    });
    victimClient.start();
    cleanups.push(() => victimClient?.stop());
    await waitUntil(() => victimClient!.isConnected());

    const hijackCloseCode = await new Promise<number>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port1}/edge/ws`, {
        headers: { authorization: `Bearer ${attackerTok}` },
      });
      ws.on('open', () => {
        ws.send(JSON.stringify({
          type: 'client.hello',
          protocolVersion: 4,
          deviceId: 'dev-victim',
          deviceAlias: 'Hijacker',
          pairingToken: attackerTok,
          worlds: [],
          packIds: [],
        }));
      });
      ws.on('close', (code) => resolve(code));
    });
    assert.equal(hijackCloseCode, 4001);
    assert.equal(victimClient.isConnected(), true);

    const rstWs = new WebSocket(`ws://127.0.0.1:${port1}/edge/ws`, {
      headers: { authorization: `Bearer ${attackerTok}` },
    });
    await new Promise<void>((r) => rstWs.once('open', () => r()));
    rstWs.terminate();
    const health = await fetch(`http://127.0.0.1:${port1}/edge/health`);
    assert.equal(health.status, 200);

    victimClient.stop();
    await hub1.stop();

    const hub2 = new RemoteHubWorld({ dataDir: dir, config: { edgePort: 0, reconnectGraceMs: 120 } });
    await hub2.start(fakeHost);
    cleanups.push(() => hub2.stop());
    assert.equal(hub2.listPairingTokens().length, 2);
    assert.equal(hub2.listDevices().length, 1);
    await waitUntil(() => hub2.listDevices().length === 0, 2_000);
  });

  it('P1-5: Offline large blob (>=64KB) falls back cleanly instead of dropping WAL event', async () => {
    const outbox = new WalOutbox();
    const proxy = new ProxyWorldHost({
      deviceId: 'dev-offline',
      outbox,
      sendToHub: () => false,
      isConnected: () => false,
      getSessionEpoch: () => 0,
      blobTransport: {
        upload: async () => {
          throw new Error('ECONNREFUSED');
        },
        download: async () => null,
      },
    });
    const host = proxy.createWorldHost('desktop-pet');
    const bigBytes = new Uint8Array(70 * 1024).fill(0xab);
    const ev = await host.pushEvent(
      {
        type: 'desktop-pet.screenshot',
        source: 'desktop-pet',
        ts: new Date().toISOString(),
        text: 'offline screenshot',
        blobs: [{ bytes: bigBytes, mime: 'image/png', fallbackText: '[screenshot]' }],
      },
      { trigger: 'debounce' },
    );
    assert.equal(ev.cursor, 1);
    assert.equal(outbox.size(), 1);
    assert.ok(outbox.pending()[0].envelope.blobs?.[0].base64);
  });

  it('P0-3: replaced_by_reconnect still dispatches tools through previously fetched hub.tools() closure', async () => {
    const fakeHost = new FakeHost();
    const hub = new RemoteHubWorld({ config: { edgePort: 0, reconnectGraceMs: 5_000, toolTimeoutMs: 5_000 } });
    await hub.start(fakeHost);
    cleanups.push(() => hub.stop());
    const port = hub.gateway.getPort();
    const tok = hub.issuePairingToken('WorkPC', 'dev-reconn').token;

    const calls1: string[] = [];
    const calls2: string[] = [];

    const connectClient = async (calls: string[]) => {
      const outbox = new WalOutbox();
      let client: EdgeWsClient | undefined;
      const proxy = new ProxyWorldHost({
        deviceId: 'dev-reconn',
        outbox,
        sendToHub: (m) => client?.send(m) ?? false,
        isConnected: () => client?.isConnected() ?? false,
        getSessionEpoch: () => client?.getSessionEpoch() ?? 0,
      });
      const pet = makeMockPetWorld({ onToolCall: (n) => calls.push(n) });
      await proxy.mountWorld(pet.world, { label: '桌宠' });
      client = new EdgeWsClient({
        hubWsUrl: `ws://127.0.0.1:${port}/edge/ws`,
        hubHttpUrl: `http://127.0.0.1:${port}`,
        deviceId: 'dev-reconn',
        deviceAlias: 'WorkPC',
        pairingToken: tok,
        outbox,
        collectWorlds: () => proxy.collectWorldDescriptors(),
        onMessage: (m) => proxy.handleHubMessage(m),
      });
      client.start();
      cleanups.push(() => client?.stop());
      await waitUntil(() => client!.isConnected());
      return client;
    };

    const client1 = await connectClient(calls1);
    // Capture tool closure BEFORE reconnect replaces the device state
    const cachedTools = hub.tools();
    const sayTool = cachedTools.find((t) => t.name === 'pet_say')!;
    assert.ok(sayTool);

    // Connect a second socket for the same deviceId while client1 is still open (triggers replaced_by_reconnect)
    const client2 = await connectClient(calls2);
    await waitUntil(() => hub.listDevices().find((d) => d.deviceId === 'dev-reconn')?.sessionEpoch === 2);
    // Stop client1 so its backoff loop does not steal the session back during the assertion
    client1.stop();
    assert.equal(client2.isConnected(), true);

    const outcome = await sayTool.handler({ text: 'after-reconnect' }, { role: 'main', log: fakeHost.log });
    assert.equal(typeof outcome === 'object' ? outcome.failed : false, undefined);
    assert.equal(typeof outcome === 'object' ? outcome.text : outcome, '[Device: WorkPC] said: after-reconnect');
    assert.deepEqual(calls1, []);
    assert.deepEqual(calls2, ['pet_say']);
  });

  it('P1-4: Cross-device commitBlob is rejected and malformed percent-encoding returns HTTP 400', async () => {
    const fakeHost = new FakeHost();
    const hub = new RemoteHubWorld({ config: { edgePort: 0 } });
    await hub.start(fakeHost);
    cleanups.push(() => hub.stop());
    const port = hub.gateway.getPort();
    const tokenA = hub.issuePairingToken('EdgeA', 'dev-a').token;

    const up = await fetch(`http://127.0.0.1:${port}/edge/blobs`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${tokenA}`,
        'content-type': 'image/png',
        'x-blob-name': encodeURIComponent('shot.png'),
      },
      body: Buffer.from([0x89, 0x50, 0x4e, 0x47]),
    });
    assert.equal(up.status, 200);
    const { handle } = (await up.json()) as { handle: string };

    // Cross-device commit MUST be rejected and keep blob pending
    assert.equal(hub.gateway.commitBlob(handle, 'dev-b'), null);
    assert.equal(hub.gateway.getPendingBlobCount(), 1);

    // Owner device commit succeeds
    const committed = hub.gateway.commitBlob(handle, 'dev-a');
    assert.ok(committed);
    assert.equal(committed.state, 'committed');
    assert.equal(hub.gateway.getPendingBlobCount(), 0);

    // Malformed percent-encoding in x-blob-name or :handle MUST return 400, not 500
    const badNameRes = await fetch(`http://127.0.0.1:${port}/edge/blobs`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${tokenA}`,
        'content-type': 'image/png',
        'x-blob-name': '%E0%A4%A',
      },
      body: Buffer.from([1, 2, 3]),
    });
    assert.equal(badNameRes.status, 400);

    const badHandleRes = await fetch(`http://127.0.0.1:${port}/edge/blobs/%E0%A4%A`, {
      headers: { authorization: `Bearer ${tokenA}` },
    });
    assert.equal(badHandleRes.status, 400);
  });

  it('P0-4: sharedConfigs persists across RemoteHubWorld restart via remote-hub-cache.json', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'edge-hub-sharedcfg-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const fakeHost = new FakeHost();

    const hub1 = new RemoteHubWorld({ dataDir: dir, config: { edgePort: 0 } });
    await hub1.start(fakeHost);
    cleanups.push(() => hub1.stop());

    const r1 = hub1.setSharedWorldConfig('desktop-pet', { look: 'gemini-chan', bubbleScale: 1.5 });
    assert.deepEqual(r1, { ok: true, revision: 1 });
    await hub1.stop();

    const hub2 = new RemoteHubWorld({ dataDir: dir, config: { edgePort: 0 } });
    await hub2.start(fakeHost);
    cleanups.push(() => hub2.stop());

    assert.deepEqual(hub2.getSharedWorldConfigs(), {
      'desktop-pet': { look: 'gemini-chan', bubbleScale: 1.5 },
    });
    // Revision counter is also preserved for optimistic concurrency checks
    assert.deepEqual(hub2.setSharedWorldConfig('desktop-pet', { look: 'stale' }, 0), {
      ok: false,
      revision: 1,
      conflict: true,
    });
    assert.deepEqual(hub2.setSharedWorldConfig('desktop-pet', { look: 'whale' }, 1), {
      ok: true,
      revision: 2,
    });
  });

  it('P1-2: WalOutbox full of interrupt frames does not evict any interrupt frame when piggyback is enqueued', () => {
    const outbox = new WalOutbox({ maxEntries: 3 });
    const i1 = outbox.enqueue('dev-1', { type: 'i', ts: '', source: 'pet', origin: 'external', text: '1' }, 'interrupt');
    const i2 = outbox.enqueue('dev-1', { type: 'i', ts: '', source: 'pet', origin: 'external', text: '2' }, 'interrupt');
    const i3 = outbox.enqueue('dev-1', { type: 'i', ts: '', source: 'pet', origin: 'external', text: '3' }, 'interrupt');
    const p1 = outbox.enqueue('dev-1', { type: 'p', ts: '', source: 'pet', origin: 'external', text: 'p' }, 'piggyback');

    const remainingSeqs = outbox.pending().map((e) => e.seq);
    assert.deepEqual(remainingSeqs, [i1.seq, i2.seq, i3.seq]);
    assert.ok(!remainingSeqs.includes(p1.seq));
  });

  it('P0-1: EdgeBffServer blocks protocol-relative ///evil.example/leak with HTTP 400 and never forwards request', async () => {
    let forwardedCount = 0;
    const mockRemoteCore: Server = createServer((_req, res) => {
      forwardedCount++;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((r) => mockRemoteCore.listen(0, '127.0.0.1', () => r()));
    cleanups.push(() => new Promise<void>((r) => mockRemoteCore.close(() => r())));
    const remotePort = (mockRemoteCore.address() as { port: number }).port;

    const bff = new EdgeBffServer({
      port: 0,
      getRemoteCoreUrl: () => `http://127.0.0.1:${remotePort}`,
      listLocalWorlds: () => [],
      getLocalWorldConfig: () => ({}),
      saveLocalWorldConfig: () => {},
      resolveExtensionMeta: async (spec) => ({ spec, kind: 'world' }),
      installLocalWorld: async () => ({ ok: true }),
      setLocalWorldEnabled: async () => true,
      uninstallLocalWorld: async () => true,
      getWorldInstallTarget: () => 'local',
      setWorldInstallTarget: () => {},
      getDiagnostics: () => ({
        state: 'connected',
        deviceId: 'dev-1',
        deviceAlias: 'TestPC',
        sessionEpoch: 1,
        reconnectAttempts: 0,
        outboxSize: 0,
        outboxBytes: 0,
        lastRttMs: 10,
        lastConnectedAt: new Date().toISOString(),
      }),
    });
    const bffPort = await bff.start();
    cleanups.push(() => bff.stop());

    const res = await fetch(`http://127.0.0.1:${bffPort}///evil.example/leak`);
    assert.equal(res.status, 400);
    assert.equal(forwardedCount, 0);
  });

  it('P1-5: ProxyWorldHost unblocks exclusiveTail when an uncooperative exclusive tool hits deadlineMs', async () => {
    const outbox = new WalOutbox();
    const sentMessages: Array<{ type: string; callId?: string; outcome?: { text: string; failed?: boolean } }> = [];
    const proxy = new ProxyWorldHost({
      deviceId: 'dev-excl',
      outbox,
      sendToHub: (m) => {
        sentMessages.push(m as { type: string; callId?: string; outcome?: { text: string; failed?: boolean } });
        return true;
      },
      isConnected: () => true,
      getSessionEpoch: () => 1,
    });

    const uncooperativeWorld: World = {
      id: 'test-excl',
      envPromptVars: () => ({}),
      tools: (): ToolDef[] => [
        {
          name: 'excl_act',
          description: 'Exclusive action tool',
          tags: ['act'],
          barrierAfter: true,
          parameters: { type: 'object', properties: { hang: { type: 'boolean' } } },
          handler: async (args) => {
            if (args.hang) {
              // Uncooperative handler: ignores ctx.signal and never resolves
              return await new Promise<string>(() => {});
            }
            return 'recovered-ok';
          },
        },
      ],
      start: async () => {},
      stop: async () => {},
    };
    await proxy.mountWorld(uncooperativeWorld, { label: 'ExclusiveTest' });

    const now = Date.now();
    proxy.handleHubMessage({
      type: 'tool.invoke',
      callId: 'call-hang',
      sessionEpoch: 1,
      deadlineMs: now + 60,
      worldId: 'test-excl',
      toolName: 'excl_act',
      args: { hang: true },
    });
    proxy.handleHubMessage({
      type: 'tool.invoke',
      callId: 'call-next',
      sessionEpoch: 1,
      deadlineMs: now + 2_000,
      worldId: 'test-excl',
      toolName: 'excl_act',
      args: { hang: false },
    });

    await waitUntil(() => sentMessages.some((m) => m.type === 'tool.outcome' && m.callId === 'call-next'), 1_500);
    const nextOutcome = sentMessages.find((m) => m.type === 'tool.outcome' && m.callId === 'call-next')!;
    assert.equal(nextOutcome.outcome?.failed, undefined);
    assert.equal(nextOutcome.outcome?.text, 'recovered-ok');
  });

  it('Item #1: replaced_by_reconnect revokes old session blob auth and fails-fast in-flight pendingToolCalls', async () => {
    const fakeHost = new FakeHost();
    fakeHost.blob = (handle) =>
      handle === 'mem:old-session-blob' ? { bytes: new Uint8Array([9, 8, 7]), mime: 'image/png' } : null;

    const hub = new RemoteHubWorld({ config: { edgePort: 0, reconnectGraceMs: 5_000, toolTimeoutMs: 10_000 } });
    await hub.start(fakeHost);
    cleanups.push(() => hub.stop());
    const port = hub.gateway.getPort();
    const tok = hub.issuePairingToken('DeskPC', 'dev-replace').token;

    let cuaStarted = false;
    const connectClient = async (cuaDelayMs: number) => {
      const outbox = new WalOutbox();
      let client: EdgeWsClient | undefined;
      const proxy = new ProxyWorldHost({
        deviceId: 'dev-replace',
        outbox,
        sendToHub: (m) => client?.send(m) ?? false,
        isConnected: () => client?.isConnected() ?? false,
        getSessionEpoch: () => client?.getSessionEpoch() ?? 0,
      });
      const pet = makeMockPetWorld({
        cuaDelayMs,
        onCuaStart: () => {
          cuaStarted = true;
        },
      });
      await proxy.mountWorld(pet.world, { label: '桌宠' });
      client = new EdgeWsClient({
        hubWsUrl: `ws://127.0.0.1:${port}/edge/ws`,
        hubHttpUrl: `http://127.0.0.1:${port}`,
        deviceId: 'dev-replace',
        deviceAlias: 'DeskPC',
        pairingToken: tok,
        outbox,
        collectWorlds: () => proxy.collectWorldDescriptors(),
        onMessage: (m) => proxy.handleHubMessage(m),
      });
      client.start();
      cleanups.push(() => client?.stop());
      await waitUntil(() => client!.isConnected());
      return client;
    };

    const client1 = await connectClient(5_000);
    hub.gateway.authorizeHandleForSession('dev-replace', 1, 'mem:old-session-blob');
    const beforeRead = await fetch(`http://127.0.0.1:${port}/edge/blobs/${encodeURIComponent('mem:old-session-blob')}`, {
      headers: { authorization: `Bearer ${tok}` },
    });
    assert.equal(beforeRead.status, 200);

    const cuaTool = hub.tools().find((t) => t.name === 'pet_cua_click')!;
    const cuaPromise = cuaTool.handler({ x: 10, y: 20 }, { role: 'main', log: fakeHost.log });
    await waitUntil(() => cuaStarted);

    const t0 = Date.now();
    const client2 = await connectClient(10);
    await waitUntil(() => hub.listDevices().find((d) => d.deviceId === 'dev-replace')?.sessionEpoch === 2);
    client1.stop();
    assert.equal(client2.isConnected(), true);

    const outcome = await cuaPromise;
    assert.ok(Date.now() - t0 < 2_000, 'in-flight tool call should fail-fast well before toolTimeoutMs');
    assert.equal(typeof outcome === 'object' ? outcome.failed : false, true);
    assert.ok((typeof outcome === 'object' ? outcome.text : outcome).includes('重新建立连接'));

    // Old session blob authorization must be revoked upon reconnect replacement
    const afterRead = await fetch(`http://127.0.0.1:${port}/edge/blobs/${encodeURIComponent('mem:old-session-blob')}`, {
      headers: { authorization: `Bearer ${tok}` },
    });
    assert.equal(afterRead.status, 403);
  });

  it('Item #2: concurrent duplicate event.push with same seq invokes host.pushEvent once and ACKs both with same cursor', async () => {
    const fakeHost = new FakeHost();
    const origPushEvent = fakeHost.pushEvent.bind(fakeHost);
    let pushCount = 0;
    let releasePush!: () => void;
    const pushGate = new Promise<void>((r) => {
      releasePush = r;
    });
    fakeHost.pushEvent = async (e, opts) => {
      pushCount++;
      await pushGate;
      return origPushEvent(e, opts);
    };

    const hub = new RemoteHubWorld({ config: { edgePort: 0 } });
    await hub.start(fakeHost);
    cleanups.push(() => hub.stop());
    const port = hub.gateway.getPort();
    const tok = hub.issuePairingToken('DedupPC', 'dev-dedup').token;

    const acks: Array<{ ackSeq: number; assignedCursor: number }> = [];
    const ws = new WebSocket(`ws://127.0.0.1:${port}/edge/ws`, {
      headers: { authorization: `Bearer ${tok}` },
    });
    cleanups.push(() => {
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) ws.close();
    });

    let welcomed = false;
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString('utf8')) as { type: string; ackSeq?: number; assignedCursor?: number };
      if (msg.type === 'server.welcome') welcomed = true;
      if (msg.type === 'event.ack' && msg.ackSeq !== undefined && msg.assignedCursor !== undefined) {
        acks.push({ ackSeq: msg.ackSeq, assignedCursor: msg.assignedCursor });
      }
    });

    await new Promise<void>((r) => ws.once('open', () => r()));
    ws.send(JSON.stringify({
      type: 'client.hello',
      protocolVersion: 4,
      deviceId: 'dev-dedup',
      deviceAlias: 'DedupPC',
      pairingToken: tok,
      worlds: [],
      packIds: [],
    }));
    await waitUntil(() => welcomed);

    const dupFrame = JSON.stringify({
      type: 'event.push',
      deviceId: 'dev-dedup',
      seq: 42,
      trigger: 'debounce',
      envelope: {
        type: 'desktop-pet.message',
        ts: new Date().toISOString(),
        source: 'desktop-pet',
        origin: 'external',
        text: 'hello-dedup',
      },
    });
    ws.send(dupFrame);
    ws.send(dupFrame);
    await waitUntil(() => pushCount === 1);
    releasePush();

    await waitUntil(() => acks.length === 2);
    assert.equal(pushCount, 1);
    assert.equal(acks[0].ackSeq, 42);
    assert.equal(acks[1].ackSeq, 42);
    assert.equal(acks[0].assignedCursor, acks[1].assignedCursor);
    assert.ok(acks[0].assignedCursor > 0);
  });

  it('Hardening: supports token revoke by non-secret id and rejects invalid setup URL protocol with HTTP 400', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'edge-hardening-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const hub = new RemoteHubWorld({ dataDir: dir, config: { edgePort: 0 } });
    const fakeHost = new FakeHost();
    await hub.start(fakeHost as unknown as WorldHost);
    cleanups.push(() => hub.stop());

    const issued = hub.issuePairingToken('WorkLaptop');
    assert.ok(issued.id && issued.id.startsWith('tok_'));
    const listedBefore = hub.listPairingTokens();
    assert.equal(listedBefore[0].id, issued.id);
    assert.equal(listedBefore[0].revoked, false);

    const { runWithCallerEdgeToken } = await import('../packages/cortico-world-remote-hub/src/world.ts');
    writeFileSync(join(dir, 'remote-hub-admin-tokens.json'), JSON.stringify({ adminTokens: ['cpk_hardening_admin'] }), 'utf8');
    const ui = hub.webUi();
    const revokeRes = (await runWithCallerEdgeToken('cpk_hardening_admin', () => ui.invoke!('devices', 'revokeToken', [issued.id!]))) as { ok: boolean };
    assert.equal(revokeRes.ok, true);
    assert.equal(hub.listPairingTokens()[0].revoked, true);

    const runtime = await startEdgeRuntime({ dataDir: join(dir, 'edge'), port: 0 });
    cleanups.push(() => runtime.stop());

    const badSetup = await fetch(`http://127.0.0.1:${runtime.port}/api/webui/providers/world%3Aedge-setup/panels/connection/save`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ args: [{ remoteCoreUrl: 'file:///etc/passwd' }] }),
    });
    assert.equal(badSetup.status, 400);

    const badType = await fetch(`http://127.0.0.1:${runtime.port}/api/webui/providers/world%3Aedge-setup/panels/connection/save`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ args: [{ pinnedSha256: 12345, worldInstallTarget: 'invalid-target' }] }),
    });
    assert.equal(badType.status, 400);
  });

  it('encrypts Edge tokens via SecretCodec (Electron safeStorage) and migrates legacy plaintext state', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'edge-safe-storage-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const mockCodec: SecretCodec = {
      encrypt: async (values) => {
        const out: Record<string, string> = {};
        for (const [k, v] of Object.entries(values)) {
          out[k] = Buffer.from(`enc:${v}`, 'utf8').toString('base64');
        }
        return out;
      },
      decrypt: async (values) => {
        const out: Record<string, string> = {};
        for (const [k, v] of Object.entries(values)) {
          const raw = Buffer.from(v, 'base64').toString('utf8');
          if (raw.startsWith('enc:')) out[k] = raw.slice(4);
        }
        return out;
      },
    };

    // 1. Save encrypted state: disk must NOT contain plaintext tokens
    const initial = await loadOrCreateEdgeStateAsync(dir, mockCodec);
    initial.pairingToken = 'cpk_secret_pair_123';
    initial.remoteWebUiPassword = 'webui_secret_pass_456';
    await saveEdgeStateAsync(dir, initial, mockCodec);

    const diskRaw = readFileSync(join(dir, 'edge-state.json'), 'utf8');
    assert.ok(!diskRaw.includes('cpk_secret_pair_123'), 'pairingToken must not be plaintext on disk');
    assert.ok(!diskRaw.includes('webui_secret_pass_456'), 'remoteWebUiPassword must not be plaintext on disk');
    const diskJson = JSON.parse(diskRaw) as { encryptedSecrets?: Record<string, string> };
    assert.ok(diskJson.encryptedSecrets?.pairingToken);
    assert.ok(diskJson.encryptedSecrets?.remoteWebUiPassword);

    // 2. Reload with codec restores plaintext tokens in memory
    const reloaded = await loadOrCreateEdgeStateAsync(dir, mockCodec);
    assert.equal(reloaded.pairingToken, 'cpk_secret_pair_123');
    assert.equal(reloaded.remoteWebUiPassword, 'webui_secret_pass_456');

    // 3. Legacy plaintext file is transparently migrated to encryptedSecrets on load
    const legacyDir = mkdtempSync(join(tmpdir(), 'edge-safe-legacy-'));
    cleanups.push(() => rmSync(legacyDir, { recursive: true, force: true }));
    saveEdgeState(legacyDir, {
      ...initial,
      pairingToken: 'cpk_legacy_plain',
      remoteWebUiPassword: 'webui_legacy_plain',
    });
    const migrated = await loadOrCreateEdgeStateAsync(legacyDir, mockCodec);
    assert.equal(migrated.pairingToken, 'cpk_legacy_plain');
    assert.equal(migrated.remoteWebUiPassword, 'webui_legacy_plain');
    const migratedRaw = readFileSync(join(legacyDir, 'edge-state.json'), 'utf8');
    assert.ok(!migratedRaw.includes('cpk_legacy_plain'));
    assert.ok(!migratedRaw.includes('webui_legacy_plain'));

    // 4. Graceful fallback when safeStorage is unavailable
    const unavailableCodec: SecretCodec = {
      encrypt: async () => null,
      decrypt: async () => null,
    };
    const fallbackDir = mkdtempSync(join(tmpdir(), 'edge-safe-fallback-'));
    cleanups.push(() => rmSync(fallbackDir, { recursive: true, force: true }));
    const fbState = await loadOrCreateEdgeStateAsync(fallbackDir, unavailableCodec);
    fbState.pairingToken = 'cpk_fallback_ok';
    await saveEdgeStateAsync(fallbackDir, fbState, unavailableCodec);
    const fbReloaded = await loadOrCreateEdgeStateAsync(fallbackDir, unavailableCodec);
    assert.equal(fbReloaded.pairingToken, 'cpk_fallback_ok');
  });

  it('reads Remote Core logs via default file fallback when readCoreLogs callback is not injected', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hub-core-logs-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const logDir = join(dir, 'logs');
    mkdirSync(logDir, { recursive: true });
    writeFileSync(
      join(logDir, 'core.log'),
      ['line-1', 'line-2', 'line-3', 'line-4', 'line-5'].join('\n') + '\n',
      'utf8',
    );

    const prevEnv = process.env.COOPANION_CORE_LOG;
    const prevLogFile = process.env.COOPANION_LOG_FILE;
    delete process.env.COOPANION_CORE_LOG;
    delete process.env.COOPANION_LOG_FILE;
    try {
      const hub = new RemoteHubWorld({
        dataDir: join(dir, 'home', 'deployments', 'coo', 'data'),
        config: { enabled: true, edgeHost: '127.0.0.1', edgePort: 0 },
      });
      const res = (await hub.webUi().invoke!('logs', 'tail', [3])) as { coreLogs: string[] };
      assert.deepEqual(res.coreLogs, ['line-3', 'line-4', 'line-5']);

      const hubWithOverride = new RemoteHubWorld({
        dataDir: join(dir, 'home', 'deployments', 'coo', 'data'),
        config: { enabled: true, edgeHost: '127.0.0.1', edgePort: 0 },
        readCoreLogs: (n) => [`override-${n}`],
      });
      const overrideRes = (await hubWithOverride.webUi().invoke!('logs', 'tail', [10])) as { coreLogs: string[] };
      assert.deepEqual(overrideRes.coreLogs, ['override-10']);
    } finally {
      if (prevEnv !== undefined) process.env.COOPANION_CORE_LOG = prevEnv;
      if (prevLogFile !== undefined) process.env.COOPANION_LOG_FILE = prevLogFile;
    }
  });

  it('routes tools against live device state without prefix reload and exposes list_edge_devices', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hub-live-routing-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const fakeHost = new FakeHost();
    const hub = new RemoteHubWorld({
      dataDir: dir,
      config: {
        enabled: true,
        edgeHost: '127.0.0.1',
        edgePort: 0,
        reconnectGraceMs: 120,
        toolReconnectWaitMs: 120,
      },
    });
    await hub.start(fakeHost);
    cleanups.push(() => hub.stop());

    const port = hub.gateway.getPort();
    const tokA = hub.issuePairingToken('DesktopA').token;
    const tokB = hub.issuePairingToken('LaptopB').token;

    const connectDevice = async (deviceId: string, alias: string, token: string) => {
      const outbox = new WalOutbox({ filePath: join(dir, `outbox-${deviceId}.jsonl`) });
      let client: EdgeWsClient | undefined;
      const proxy = new ProxyWorldHost({
        deviceId,
        outbox,
        sendToHub: (m) => client?.send(m) ?? false,
        isConnected: () => client?.isConnected() ?? false,
        getSessionEpoch: () => client?.getSessionEpoch() ?? 0,
      });
      await proxy.mountWorld(makeMockPetWorld().world, { label: 'Desktop Pet' });
      client = new EdgeWsClient({
        hubWsUrl: `ws://127.0.0.1:${port}/edge/ws`,
        hubHttpUrl: `http://127.0.0.1:${port}`,
        deviceId,
        deviceAlias: alias,
        pairingToken: token,
        outbox,
        collectWorlds: () => proxy.collectWorldDescriptors(),
        onMessage: (m) => proxy.handleHubMessage(m),
      });
      client.start();
      const startedClient = client;
      cleanups.push(() => startedClient.stop());
      await waitUntil(() => hub.listDevices().some((d) => d.deviceId === deviceId && d.status === 'online'));
      return { client: startedClient, proxy };
    };

    // 1. Single device (A) connects; Core snapshots tools() ONCE
    await connectDevice('dev-a', 'DesktopA', tokA);
    const singleSnapshotTools = hub.tools();
    const cachedSingleSay = singleSnapshotTools.find((t) => t.name === 'pet_say')!;
    const listTool = singleSnapshotTools.find((t) => t.name === 'list_edge_devices')!;
    assert.ok(cachedSingleSay, 'pet_say must exist');
    assert.ok(listTool, 'list_edge_devices must exist');
    assert.ok(!(cachedSingleSay.parameters.required as string[] | undefined)?.includes('device'));
    assert.ok((cachedSingleSay.parameters.properties as Record<string, unknown>).device);

    const ctx = (callId: string) => ({ callId, role: 'main' as const, log: fakeHost.log });
    const asOutcome = (v: string | { text: string; failed?: boolean }) =>
      typeof v === 'string' ? { text: v, failed: undefined } : v;

    const singleOk = asOutcome(await cachedSingleSay.handler({ text: 'hello A' }, ctx('c-single-1')));
    assert.equal(singleOk.failed, undefined);
    assert.ok(singleOk.text.includes('[Device: DesktopA]'));

    // 2. Single -> Multi (B connects), WITHOUT reloading tools()
    const devB = await connectDevice('dev-b', 'LaptopB', tokB);
    const listMulti = asOutcome(await listTool.handler({}, ctx('c-list-1')));
    assert.ok(listMulti.text.includes('DesktopA'));
    assert.ok(listMulti.text.includes('LaptopB'));

    // Calling cached single-device tool WITHOUT device param prompts LLM to specify device
    const missingDevice = asOutcome(await cachedSingleSay.handler({ text: 'ambiguous' }, ctx('c-multi-miss')));
    assert.equal(missingDevice.failed, true);
    assert.ok(missingDevice.text.includes('DesktopA') && missingDevice.text.includes('LaptopB'));
    assert.ok(missingDevice.text.includes('device'));

    // Calling cached single-device tool WITH device='LaptopB' routes directly to B
    const routedToB = asOutcome(await cachedSingleSay.handler({ text: 'hello B', device: 'LaptopB' }, ctx('c-multi-b')));
    assert.equal(routedToB.failed, undefined);
    assert.ok(routedToB.text.includes('[Device: LaptopB]'));

    // Snapshot multi-device tool while both A and B are online
    const multiSnapshotSay = hub.tools().find((t) => t.name === 'pet_say')!;

    // 3. Multi -> Single (B disconnects and grace expires), WITHOUT reloading tools()
    devB.client.stop();
    await waitUntil(() => !hub.listDevices().some((d) => d.deviceId === 'dev-b'), 3000);

    // Passing device='DesktopA' still forwards cleanly to A
    const routedToA = asOutcome(await multiSnapshotSay.handler({ text: 'still A', device: 'DesktopA' }, ctx('c-back-a')));
    assert.equal(routedToA.failed, undefined);
    assert.ok(routedToA.text.includes('[Device: DesktopA]'));

    // Passing device='LaptopB' immediately rejects and informs LLM that B is offline
    const rejectedB = asOutcome(await multiSnapshotSay.handler({ text: 'dead B', device: 'LaptopB' }, ctx('c-back-b')));
    assert.equal(rejectedB.failed, true);
    assert.ok(rejectedB.text.includes('LaptopB'));
    assert.ok(rejectedB.text.includes('已下线'));
    assert.ok(rejectedB.text.includes('DesktopA'));
  });

  it('authenticates against password-protected remote WebUI via cortico_session cookie and strips X-Cortico-Auth to prevent reload flicker', async () => {
    const validCookie = 'cortico_session=test-hmac-token-1234';
    const expectedPassword = 'my-secret-webui-password';
    let loginCalls = 0;

    const remoteCore = createServer((req, res) => {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      if (url.pathname === '/api/auth/login' && req.method === 'POST') {
        loginCalls += 1;
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { password?: string };
          if (parsed.password === expectedPassword) {
            res.writeHead(200, {
              'content-type': 'application/json',
              'set-cookie': `${validCookie}; HttpOnly; SameSite=Lax; Path=/`,
            });
            res.end(JSON.stringify({ ok: true }));
          } else {
            res.writeHead(401, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: '密码不对' }));
          }
        });
        return;
      }
      const cookie = String(req.headers.cookie || '');
      if (!cookie.includes(validCookie)) {
        res.writeHead(401, {
          'content-type': 'application/json',
          'x-cortico-auth': 'required',
        });
        res.end(JSON.stringify({ error: '需要登录' }));
        return;
      }
      if (url.pathname === '/api/status') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, modelConnection: { ready: true } }));
        return;
      }
      if (url.pathname === '/api/webui/manifest') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ protocolVersion: 1, providers: [{ id: 'world:remote-hub', kind: 'world', label: 'Remote Hub' }] }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => remoteCore.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise<void>((resolve) => remoteCore.close(() => resolve())));
    const remotePort = (remoteCore.address() as { port: number }).port;
    const remoteUrl = `http://127.0.0.1:${remotePort}`;

    let currentPassword = '';
    let degradedCalled = 0;
    const remoteAuth = new RemoteWebUiAuthSession({
      getRemoteCoreUrl: () => remoteUrl,
      getPassword: () => currentPassword || null,
    });

    const bff = new EdgeBffServer({
      port: 0,
      getRemoteCoreUrl: () => remoteUrl,
      remoteAuth,
      isHubConnected: () => true,
      onDegradedBoot: () => { degradedCalled += 1; },
      listLocalWorlds: () => [],
      getLocalWorldConfig: () => ({}),
      saveLocalWorldConfig: () => {},
      resolveExtensionMeta: async (spec) => ({ spec, kind: 'world' }),
      installLocalWorld: async () => ({ ok: true }),
      setLocalWorldEnabled: async () => true,
      uninstallLocalWorld: async () => true,
      getWorldInstallTarget: () => 'ask',
      setWorldInstallTarget: () => {},
      getDiagnostics: () => ({
        state: 'connected',
        deviceId: 'dev-auth',
        deviceAlias: 'AuthEdge',
        sessionEpoch: 1,
        reconnectAttempts: 0,
        outboxSize: 0,
        outboxBytes: 0,
        lastRttMs: 5,
        lastConnectedAt: new Date().toISOString(),
      }),
      getLocalManifestProviders: () => [{ id: 'world:edge-setup', kind: 'world', label: '远端连接' }],
    });
    const bffPort = await bff.start();
    cleanups.push(() => bff.stop());

    // 1. Without password: proxied remote routes return 401 WITHOUT x-cortico-auth (no reload flicker), while boot routes (/api/status, /api/webui/manifest) degrade cleanly
    const unauthProxied = await fetch(`http://127.0.0.1:${bffPort}/api/providers`);
    assert.equal(unauthProxied.status, 401);
    assert.equal(unauthProxied.headers.get('x-cortico-auth'), null);
    assert.equal(remoteAuth.isAuthBlocked(), true);
    assert.ok(degradedCalled > 0);

    const degradedStatus = await fetch(`http://127.0.0.1:${bffPort}/api/status`);
    assert.equal(degradedStatus.status, 200);
    assert.equal(((await degradedStatus.json()) as { degraded?: boolean }).degraded, true);

    const degradedManifest = await fetch(`http://127.0.0.1:${bffPort}/api/webui/manifest`);
    assert.equal(degradedManifest.status, 200);
    const degradedBody = (await degradedManifest.json()) as { protocolVersion: number; degraded?: boolean; providers: Array<{ id: string }> };
    assert.equal(degradedBody.protocolVersion, 1);
    assert.equal(degradedBody.degraded, true);
    assert.ok(degradedBody.providers.some((p) => p.id === 'world:edge-setup'));

    // 2. Wrong password: fails once and caches failure (no repeated hammering)
    currentPassword = 'wrong-password';
    remoteAuth.reset();
    const wrongOk1 = await remoteAuth.ensureLoggedIn();
    assert.equal(wrongOk1, false);
    assert.equal(loginCalls, 1);
    assert.equal(remoteAuth.isAuthBlocked(), true);
    const wrongOk2 = await remoteAuth.ensureLoggedIn();
    assert.equal(wrongOk2, false);
    assert.equal(loginCalls, 1);

    // 3. Correct password: logs in, caches cookie, and proxies /api/status + /api/webui/manifest seamlessly
    currentPassword = expectedPassword;
    remoteAuth.reset();
    const okStatus = await fetch(`http://127.0.0.1:${bffPort}/api/status`);
    assert.equal(okStatus.status, 200);
    const okStatusBody = (await okStatus.json()) as { ok: boolean };
    assert.equal(okStatusBody.ok, true);
    assert.equal(loginCalls, 2);

    const okManifest = await fetch(`http://127.0.0.1:${bffPort}/api/webui/manifest`);
    assert.equal(okManifest.status, 200);
    const okManifestBody = (await okManifest.json()) as { providers: Array<{ id: string }> };
    assert.ok(okManifestBody.providers.some((p) => p.id === 'world:edge-setup'));
    assert.ok(okManifestBody.providers.some((p) => p.id === 'world:remote-hub'));
    assert.equal(loginCalls, 2);
  });

  it('supports release-tag-only remote self-update with opt-in guard, concurrency dedup, and safe failure handling', async () => {
    assert.equal(compareSemver('0.2.29', '0.2.28'), 1);
    assert.equal(compareSemver('edge-v0.2.29', '0.2.29'), 0);
    assert.equal(compareSemver('v0.2.27', '0.2.28'), -1);

    const disabledHub = new RemoteHubWorld({
      config: { enabled: true, edgeHost: '127.0.0.1', edgePort: 0, reconnectGraceMs: 5000, toolReconnectWaitMs: 1000, toolTimeoutMs: 5000, outputRouting: 'follow-input' },
      selfUpdateEnabled: false,
      serverVersion: '0.2.28',
    });
    const disabledRes = disabledHub.triggerSelfUpdate('edge-v0.2.29');
    assert.equal(disabledRes.ok, false);
    assert.equal(disabledRes.status, 'disabled');

    let runCalls = 0;
    let restartCalls = 0;
    let releaseRunner!: (val: { ok: boolean; error?: string }) => void;
    const enabledHub = new RemoteHubWorld({
      config: { enabled: true, edgeHost: '127.0.0.1', edgePort: 0, reconnectGraceMs: 5000, toolReconnectWaitMs: 1000, toolTimeoutMs: 5000, outputRouting: 'follow-input' },
      selfUpdateEnabled: true,
      serverVersion: '0.2.28',
      runSelfUpdate: async () => {
        runCalls += 1;
        return new Promise((r) => { releaseRunner = r; });
      },
      requestRestart: () => { restartCalls += 1; },
    });

    // Rejects non-release tags (e.g. arbitrary branch/commit)
    const badTag = enabledHub.triggerSelfUpdate('main');
    assert.equal(badTag.ok, false);
    assert.equal(badTag.status, 'invalid_tag');

    // Already up-to-date
    const sameVer = enabledHub.triggerSelfUpdate('edge-v0.2.28');
    assert.equal(sameVer.ok, true);
    assert.equal(sameVer.status, 'up_to_date');

    // Starts update and deduplicates concurrent second call
    const started = enabledHub.triggerSelfUpdate('edge-v0.2.29');
    assert.equal(started.ok, true);
    assert.equal(started.status, 'started');
    assert.equal(enabledHub.getUpdateStatus().inProgress, true);

    const dup = enabledHub.triggerSelfUpdate('edge-v0.2.29');
    assert.equal(dup.ok, true);
    assert.equal(dup.status, 'in_progress');
    assert.equal(runCalls, 1);

    // Failed run does not restart
    releaseRunner({ ok: false, error: 'tag not found' });
    await waitUntil(() => !enabledHub.getUpdateStatus().inProgress, 2000);
    assert.equal(enabledHub.getUpdateStatus().phase, 'failed');
    assert.equal(restartCalls, 0);

    // Successful run enters restarting and calls requestRestart
    const retry = enabledHub.triggerSelfUpdate('edge-v0.2.29');
    assert.equal(retry.status, 'started');
    releaseRunner({ ok: true });
    await waitUntil(() => restartCalls === 1, 2000);
    assert.equal(enabledHub.getUpdateStatus().phase, 'restarting');
  });

  it('degrades /api/status, /api/worlds, and /api/extensions cleanly when remote Core is unreachable', async () => {
    const bff = new EdgeBffServer({
      port: 0,
      getRemoteCoreUrl: () => null,
      isHubConnected: () => false,
      listLocalWorlds: () => [
        { id: 'desktop-pet', label: '桌宠', enabled: true, kind: 'world', localConfig: {} },
      ],
      getLocalWorldConfig: () => ({}),
      saveLocalWorldConfig: () => {},
      resolveExtensionMeta: async (spec) => ({ spec, kind: 'world' }),
      installLocalWorld: async () => ({ ok: true }),
      setLocalWorldEnabled: async () => true,
      uninstallLocalWorld: async () => true,
      getWorldInstallTarget: () => 'local',
      setWorldInstallTarget: () => {},
      getDiagnostics: () => ({
        state: 'disconnected',
        deviceId: 'dev-offline',
        deviceAlias: 'offline-pc',
        sessionEpoch: 0,
        lastAckedSeq: 0,
        outboxSize: 0,
        outboxBytes: 0,
        reconnectAttempts: 0,
        lastRttMs: null,
        lastConnectedAt: null,
        lastError: 'ECONNREFUSED',
      }),
    });
    const bffPort = await bff.start();
    cleanups.push(() => bff.stop());

    const statusRes = await fetch(`http://127.0.0.1:${bffPort}/api/status`);
    assert.equal(statusRes.status, 200);
    const statusBody = (await statusRes.json()) as { degraded?: boolean; loop?: { paused?: boolean }; modelConnection?: unknown };
    assert.equal(statusBody.degraded, true);
    assert.equal(statusBody.loop?.paused, true);
    assert.equal(statusBody.modelConnection, null);

    const worldsRes = await fetch(`http://127.0.0.1:${bffPort}/api/worlds`);
    assert.equal(worldsRes.status, 200);
    const worldsBody = (await worldsRes.json()) as { degraded?: boolean; worlds: Array<{ id: string; label?: string }> };
    assert.equal(worldsBody.degraded, true);
    assert.ok(worldsBody.worlds.some((w) => w.id === 'desktop-pet' && String(w.label ?? '').startsWith('[本机]')));

    const extRes = await fetch(`http://127.0.0.1:${bffPort}/api/extensions`);
    assert.equal(extRes.status, 200);
    const extBody = (await extRes.json()) as { degraded?: boolean; extensions: Array<{ worldId?: string; builtin?: boolean }> };
    assert.equal(extBody.degraded, true);
    assert.ok(extBody.extensions.some((e) => e.worldId === 'desktop-pet' && e.builtin === true));
  });

  it('tags inbound edge event text with [Device: <alias>] and formats multiline envVars cleanly', async () => {
    const fakeHost = new FakeHost();
    const hub = new RemoteHubWorld({
      config: { enabled: true, edgeHost: '127.0.0.1', edgePort: 0, reconnectGraceMs: 5000, toolReconnectWaitMs: 1000, toolTimeoutMs: 5000, outputRouting: 'follow-input' },
    });
    await hub.start(fakeHost);
    cleanups.push(() => hub.stop());
    const hubPort = hub.gateway.getPort();

    const tok1 = hub.issuePairingToken('AlphaPC').token;
    const tok2 = hub.issuePairingToken('BetaMac').token;

    const connectClient = async (token: string, deviceId: string, alias: string, platform: string, envVars: Record<string, string>) => {
      const ws = new WebSocket(`ws://127.0.0.1:${hubPort}/edge/ws`, { headers: { authorization: `Bearer ${token}` } });
      await new Promise<void>((r) => ws.once('open', () => r()));
      cleanups.push(() => { try { ws.close(); } catch { /* ignore */ } });
      ws.send(JSON.stringify({
        type: 'client.hello',
        protocolVersion: 4,
        deviceId,
        deviceAlias: alias,
        pairingToken: token,
        platform,
        worlds: [{ worldId: 'desktop-pet', label: '桌宠', tools: [], staticEnvPrompt: '## 桌宠规范', envVars }],
        packIds: [],
      }));
      await new Promise<void>((r) => ws.once('message', () => r()));
      return ws;
    };

    const ws1 = await connectClient(tok1, 'dev-a', 'AlphaPC', 'win32', { screen: '1920x1080', extra: 'line1\nline2' });
    await connectClient(tok2, 'dev-b', 'BetaMac', 'darwin', { screen: '2560x1440' });

    // Inbound event text should carry [Device: AlphaPC] prefix
    ws1.send(JSON.stringify({
      type: 'event.push',
      deviceId: 'dev-a',
      seq: 1,
      trigger: 'immediate',
      envelope: { type: 'desktop-pet.message', ts: new Date().toISOString(), source: 'desktop-pet', origin: 'user', text: '[typed] 你好' },
    }));
    await waitUntil(() => fakeHost.events.length >= 1, 2000);
    assert.equal(fakeHost.events[0].text, '[Device: AlphaPC] [typed] 你好');

    // Already-tagged text should not be double-tagged
    ws1.send(JSON.stringify({
      type: 'event.push',
      deviceId: 'dev-a',
      seq: 2,
      trigger: 'immediate',
      envelope: { type: 'desktop-pet.message', ts: new Date().toISOString(), source: 'desktop-pet', origin: 'user', text: '[Device: AlphaPC] 已有前缀' },
    }));
    await waitUntil(() => fakeHost.events.length >= 2, 2000);
    assert.equal(fakeHost.events[1].text, '[Device: AlphaPC] 已有前缀');

    // Multiline envVars should be formatted as an indented sub-block rather than inline comma-joined
    const summary = hub.envPromptVars()!['remoteHub.summary'];
    assert.ok(summary.includes('  - extra:\n    line1\n    line2'));
    assert.equal(summary.split('## 桌宠规范').length - 1, 1);
  });

  it('extracts third-party declared shared fields while enforcing always-local security locks', () => {
    const declared = extractDeclaredSharedFields({
      worldId: 'my-widget',
      packageJson: { cortico: { sharedConfigFields: ['theme', 'worlds.my-widget.greeting', 'apiSecret'] } },
      configGroups: [
        {
          group: {
            id: 'world:my-widget',
            schema: {
              type: 'object',
              properties: {
                'worlds.my-widget.palette': { type: 'string', 'x-edge-scope': 'shared' },
                'worlds.my-widget.localPath': { type: 'string', 'x-edge-scope': 'shared' },
                'worlds.my-widget.privateNote': { type: 'string' },
              },
            },
          },
        },
      ],
    });
    assert.ok(declared.has('theme'));
    assert.ok(declared.has('greeting'));
    assert.ok(declared.has('palette'));

    const split = splitWorldConfig(
      'my-widget',
      {
        theme: 'mint',
        greeting: 'hi',
        palette: 'warm',
        apiSecret: 'sk-123',
        localPath: 'C:\\secret',
        privateNote: 'local-only',
      },
      declared,
    );
    assert.deepEqual(split.sharedPatch, { theme: 'mint', greeting: 'hi', palette: 'warm' });
    assert.deepEqual(split.localPatch, { apiSecret: 'sk-123', localPath: 'C:\\secret', privateNote: 'local-only' });
  });

  it('propagates config.push to peer devices and coordinates single-pet pet_move_to_device transfer', async () => {
    const fakeHost = new FakeHost();
    const hub = new RemoteHubWorld({
      config: {
        enabled: true,
        edgeHost: '127.0.0.1',
        edgePort: 0,
        reconnectGraceMs: 5000,
        toolReconnectWaitMs: 1000,
        toolTimeoutMs: 5000,
        outputRouting: 'follow-input',
        petPresenceMode: 'single',
      },
    });
    await hub.start(fakeHost);
    cleanups.push(() => hub.stop());
    const hubPort = hub.gateway.getPort();

    const tokA = hub.issuePairingToken('DeskA').token;
    const tokB = hub.issuePairingToken('LapB').token;

    const msgsA: Array<Record<string, unknown>> = [];
    const msgsB: Array<Record<string, unknown>> = [];

    const connect = async (token: string, deviceId: string, deviceAlias: string, bucket: Array<Record<string, unknown>>) => {
      const ws = new WebSocket(`ws://127.0.0.1:${hubPort}/edge/ws`, { headers: { authorization: `Bearer ${token}` } });
      await new Promise<void>((r) => ws.once('open', () => r()));
      cleanups.push(() => { try { ws.close(); } catch { /* ignore */ } });
      let welcomed = false;
      ws.on('message', (raw) => {
        const m = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
        bucket.push(m);
        if (m.type === 'server.welcome') welcomed = true;
        if (m.type === 'pet.presence' && typeof m.requestId === 'string') {
          ws.send(JSON.stringify({ type: 'pet.presence_ack', requestId: m.requestId, ok: true }));
        }
        if (m.type === 'fx.choreography' && typeof m.requestId === 'string') {
          const steps = Array.isArray(m.steps) ? (m.steps as Array<{ deviceId?: string }>) : [];
          const targetsSilentC = m.mode === 'run' && steps.some((s) => s.deviceId === 'dev-c');
          ws.send(JSON.stringify({
            type: 'fx.choreography_ack',
            requestId: m.requestId,
            ok: !targetsSilentC,
            ...(targetsSilentC ? { error: 'peer_not_ready' } : {}),
          }));
        }
      });
      ws.send(JSON.stringify({
        type: 'client.hello',
        protocolVersion: 4,
        deviceId,
        deviceAlias,
        pairingToken: token,
        platform: 'win32',
        worlds: [{ worldId: 'desktop-pet', label: '桌宠', tools: [] }],
        packIds: [],
      }));
      await waitUntil(() => welcomed, 2000);
      return ws;
    };

    const wsA = await connect(tokA, 'dev-a', 'DeskA', msgsA);
    await connect(tokB, 'dev-b', 'LapB', msgsB);

    // Single-pet mode: second device receives pet.presence(visible=false) upon joining
    await waitUntil(() => msgsB.some((m) => m.type === 'pet.presence' && m.visible === false), 2000);

    // Device A pushes shared skin change -> Device B receives config.sync, Device A does NOT echo back
    wsA.send(JSON.stringify({
      type: 'config.push',
      worldId: 'desktop-pet',
      sharedConfig: { skin: { figure: 'hakimi' } },
    }));
    await waitUntil(() => msgsB.some((m) => m.type === 'config.sync' && m.worldId === 'desktop-pet'), 2000);
    const syncB = msgsB.find((m) => m.type === 'config.sync') as { sharedConfig?: { skin?: { figure?: string } }; sourceDeviceId?: string };
    assert.equal(syncB.sharedConfig?.skin?.figure, 'hakimi');
    assert.equal(syncB.sourceDeviceId, 'dev-a');
    assert.equal(msgsA.some((m) => m.type === 'config.sync'), false);

    // pet_move_to_device: Hub delegates cross-device transfer to source via fx.choreography
    const moveTool = hub.tools().find((t) => t.name === 'pet_move_to_device');
    assert.ok(moveTool);
    const outcome = (await moveTool.handler({ device: 'LapB' }, { role: 'main', log: fakeHost.log })) as { text: string; failed?: boolean };
    assert.equal(outcome.failed, undefined);
    assert.ok(outcome.text.includes('LapB'));
    const runMsg = msgsA.find((m) => m.type === 'fx.choreography' && m.mode === 'run') as {
      runId?: string;
      requireAllReady?: boolean;
      steps?: Array<{ deviceId: string; phase?: string; presenceAfter?: string; ensureWindow?: boolean }>;
    } | undefined;
    assert.ok(runMsg && typeof runMsg.runId === 'string');
    assert.equal(runMsg.requireAllReady, true);
    assert.equal(runMsg.steps?.[0]?.deviceId, 'dev-a');
    assert.equal(runMsg.steps?.[0]?.phase, 'out');
    assert.equal(runMsg.steps?.[0]?.presenceAfter, 'absent');
    assert.equal(runMsg.steps?.[1]?.deviceId, 'dev-b');
    assert.equal(runMsg.steps?.[1]?.phase, 'in');
    assert.equal(runMsg.steps?.[1]?.ensureWindow, true);
    assert.equal(runMsg.steps?.[1]?.presenceAfter, 'present');

    // Rollback when choreography fails (target device not ready): Hub restores presence on LapB
    const tokC = hub.issuePairingToken('SilentC').token;
    const wsC = new WebSocket(`ws://127.0.0.1:${hubPort}/edge/ws`, { headers: { authorization: `Bearer ${tokC}` } });
    await new Promise<void>((r) => wsC.once('open', () => r()));
    cleanups.push(() => { try { wsC.close(); } catch { /* ignore */ } });
    let welcomedC = false;
    wsC.on('message', (raw) => {
      const m = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
      if (m.type === 'server.welcome') welcomedC = true;
    });
    wsC.send(JSON.stringify({
      type: 'client.hello',
      protocolVersion: 4,
      deviceId: 'dev-c',
      deviceAlias: 'SilentC',
      pairingToken: tokC,
      platform: 'win32',
      worlds: [{ worldId: 'desktop-pet', label: '桌宠', tools: [] }],
      packIds: [],
    }));
    await waitUntil(() => welcomedC, 2000);

    const beforeBackCount = msgsB.filter((m) => m.type === 'pet.presence' && m.visible === true).length;
    const failRes = await hub.movePetToDevice('SilentC', { transferTimeoutMs: 120 });
    assert.equal(failRes.ok, false);
    assert.ok(failRes.text.includes('保留在'));
    const afterBackCount = msgsB.filter((m) => m.type === 'pet.presence' && m.visible === true).length;
    assert.equal(afterBackCount, beforeBackCount + 1);
  });

  it('attaches PetTransitionController to PetServer.http and injects prehide CSS + transition script into /pet', async () => {
    const srv = createServer((req, res) => {
      if (req.url === '/pet') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end('<!doctype html><html><body><div id="figureLayer"></div></body></html>');
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    cleanups.push(() => new Promise<void>((r) => srv.close(() => r())));
    const port = (srv.address() as { port: number }).port;

    const ctl = new PetTransitionController();
    cleanups.push(() => ctl.detach());
    assert.equal(ctl.attachToWorld({ server: { http: srv } }), true);
    ctl.prepareTeleportIn(true);

    const petRes = await fetch(`http://127.0.0.1:${port}/pet`);
    assert.equal(petRes.status, 200);
    const html = await petRes.text();
    assert.ok(html.includes('id="coopanion-edge-prehide"'));
    assert.ok(html.includes('#figureLayer,#bubble{opacity:0!important;visibility:hidden!important;}'));
    assert.ok(html.includes('<script src="/edge/boot.js" defer></script>'));
    assert.ok(html.includes('<script src="/edge/pet-transition.js" defer></script>'));
    // 严格遵守上游 PAGE_CSP (default-src 'self')：严禁注入无 src 的内联 <script>
    assert.equal(/<script(?![^>]*\bsrc=)[^>]*>/i.test(html), false);

    await ctl.reset();
    const afterReset = await (await fetch(`http://127.0.0.1:${port}/pet`)).text();
    assert.ok(!afterReset.includes('id="coopanion-edge-prehide"'));

    const jsRes = await fetch(`http://127.0.0.1:${port}/edge/pet-transition.js`);
    assert.equal(jsRes.status, 200);
    const js = await jsRes.text();
    assert.ok(js.includes('__coopanionEdgePetTransition'));
    assert.ok(js.includes('teleport-out'));
    assert.ok(js.includes('teleport-in'));
  });

  it('enforces fail-closed fixed admin token whitelist (remote-hub-admin-tokens.json) for issueToken/revokeToken/deleteToken/triggerUpdate', async () => {
    const { runWithCallerEdgeToken } = await import('../packages/cortico-world-remote-hub/src/world.ts');
    const dir = mkdtempSync(join(tmpdir(), 'coopanion-admin-tok-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const fakeHost = new FakeHost();
    const hub = new RemoteHubWorld({
      config: {
        enabled: true,
        edgeHost: '127.0.0.1',
        edgePort: 0,
        reconnectGraceMs: 5000,
        toolReconnectWaitMs: 1000,
        toolTimeoutMs: 5000,
        outputRouting: 'follow-input',
      },
      dataDir: dir,
    });
    await hub.start(fakeHost);
    cleanups.push(() => hub.stop());

    const issued = hub.issuePairingToken('TestDev');
    const invoke = hub.webUi!('zh')!.invoke!;

    // 1. Without config file: fail-closed (both anonymous/proxy browser and arbitrary token rejected)
    const listNoFile = (await invoke('devices', 'list', [])) as { canRevoke: boolean };
    assert.equal(listNoFile.canRevoke, false);
    await assert.rejects(() => invoke('devices', 'issueToken', ['Unauthorized']), /无签发权限/);
    await assert.rejects(() => invoke('devices', 'revokeToken', [issued.id!]), /无吊销权限/);
    await assert.rejects(() => invoke('diagnostics', 'triggerUpdate', ['edge-v0.2.99']), /无触发更新权限/);

    // 2. Manually write remote-hub-admin-tokens.json
    writeFileSync(
      join(dir, 'remote-hub-admin-tokens.json'),
      JSON.stringify({ adminTokens: ['cpk_fixed_admin_001'] }, null, 2),
      'utf8',
    );

    // Non-admin token still read-only
    const listOther = (await runWithCallerEdgeToken('cpk_other_device', () => invoke('devices', 'list', []))) as { canRevoke: boolean };
    assert.equal(listOther.canRevoke, false);
    await assert.rejects(
      () => runWithCallerEdgeToken('cpk_other_device', () => invoke('devices', 'issueToken', ['OtherDev'])),
      /无签发权限/,
    );
    await assert.rejects(
      () => runWithCallerEdgeToken('cpk_other_device', () => invoke('devices', 'revokeToken', [issued.id!])),
      /无吊销权限/,
    );
    await assert.rejects(
      () => runWithCallerEdgeToken('cpk_other_device', () => invoke('diagnostics', 'triggerUpdate', ['edge-v0.2.99'])),
      /无触发更新权限/,
    );

    // Whitelisted fixed admin token can issue, revoke, delete & triggerUpdate
    const listAdmin = (await runWithCallerEdgeToken('cpk_fixed_admin_001', () => invoke('devices', 'list', []))) as { canRevoke: boolean };
    assert.equal(listAdmin.canRevoke, true);
    const issuedByAdmin = (await runWithCallerEdgeToken('cpk_fixed_admin_001', () => invoke('devices', 'issueToken', ['AdminIssued']))) as { id?: string; token?: string };
    assert.ok(issuedByAdmin.id && issuedByAdmin.token);
    const updRes = (await runWithCallerEdgeToken('cpk_fixed_admin_001', () => invoke('diagnostics', 'triggerUpdate', ['edge-v0.2.99']))) as { ok: boolean; status: string };
    assert.equal(updRes.status, 'disabled');
    const revRes = (await runWithCallerEdgeToken('cpk_fixed_admin_001', () => invoke('devices', 'revokeToken', [issued.id!]))) as { ok: boolean };
    assert.equal(revRes.ok, true);
    const delRes = (await runWithCallerEdgeToken('cpk_fixed_admin_001', () => invoke('devices', 'deleteToken', [issued.id!]))) as { ok: boolean };
    assert.equal(delRes.ok, true);
  });

  it('wakes pet on an online fallback device and pushes deferred device_offline event evaluated at consumption time', async () => {
    const fakeHost = new FakeHost();
    const deferredQueue: Array<{ type: string; render: () => unknown }> = [];
    fakeHost.pushDeferred = ((spec: { type: string; render: () => unknown }) => {
      deferredQueue.push(spec);
    }) as typeof fakeHost.pushDeferred;

    const hub = new RemoteHubWorld({
      config: {
        enabled: true,
        edgeHost: '127.0.0.1',
        edgePort: 0,
        reconnectGraceMs: 5000,
        disconnectFailoverMs: 60,
        toolReconnectWaitMs: 1000,
        toolTimeoutMs: 5000,
        outputRouting: 'follow-input',
        petPresenceMode: 'single',
      },
    });
    await hub.start(fakeHost);
    cleanups.push(() => hub.stop());
    const hubPort = hub.gateway.getPort();

    const tokA = hub.issuePairingToken('DeskA').token;
    const tokB = hub.issuePairingToken('LapB').token;
    const msgsB: Array<Record<string, unknown>> = [];

    const connectDev = async (token: string, deviceId: string, alias: string, bucket?: Array<Record<string, unknown>>) => {
      const ws = new WebSocket(`ws://127.0.0.1:${hubPort}/edge/ws`, { headers: { authorization: `Bearer ${token}` } });
      await new Promise<void>((r) => ws.once('open', () => r()));
      cleanups.push(() => { try { ws.close(); } catch { /* ignore */ } });
      let welcomed = false;
      ws.on('message', (raw) => {
        const m = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
        bucket?.push(m);
        if (m.type === 'server.welcome') welcomed = true;
        if (m.type === 'pet.presence' && typeof m.requestId === 'string') {
          ws.send(JSON.stringify({ type: 'pet.presence_ack', requestId: m.requestId, ok: true }));
        }
      });
      ws.send(JSON.stringify({
        type: 'client.hello',
        protocolVersion: 4,
        deviceId,
        deviceAlias: alias,
        pairingToken: token,
        platform: 'win32',
        worlds: [{ worldId: 'desktop-pet', label: '桌宠', tools: [] }],
        packIds: [],
      }));
      await waitUntil(() => welcomed, 2000);
      return ws;
    };

    const wsA = await connectDev(tokA, 'dev-a', 'DeskA');
    await connectDev(tokB, 'dev-b', 'LapB', msgsB);
    await waitUntil(() => msgsB.some((m) => m.type === 'pet.presence' && m.visible === false), 2000);

    // DeskA disconnects -> within ~60ms, LapB should receive pet.presence(visible=true, withEffect=true) and Hub should enqueue deferred device_offline
    wsA.close();
    await waitUntil(() => msgsB.some((m) => m.type === 'pet.presence' && m.visible === true && m.withEffect === true), 2000);
    await waitUntil(() => deferredQueue.some((d) => d.type === 'remote_hub.device_offline'), 2000);

    // 1. 持续离线时消费：返回实时掉线 + 自动唤醒至 LapB 的文案
    const offlineSpec = deferredQueue.shift()!;
    const renderedOffline = await Promise.resolve(offlineSpec.render());
    assert.equal(typeof renderedOffline, 'string');
    assert.ok((renderedOffline as string).includes('DeskA'));
    assert.ok((renderedOffline as string).includes('LapB'));

    // 2. DeskA 重新上线后再断线（此时活跃桌宠在 LapB，不会触发 failover），消费前重连上线 -> render() 返回 null 蒸发
    const wsA2 = await connectDev(tokA, 'dev-a', 'DeskA');
    wsA2.close();
    await waitUntil(() => deferredQueue.some((d) => d.type === 'remote_hub.device_offline'), 2000);
    await connectDev(tokA, 'dev-a', 'DeskA');
    const reconnectedSpec = deferredQueue.shift()!;
    const renderedReconnected = await Promise.resolve(reconnectedSpec.render());
    assert.equal(renderedReconnected, null);
  });

  it('syncs desktop-pet chat events silently to peer devices via chat.sync and broadcasts turn.end to all devices', async () => {
    const fakeHost = new FakeHost();
    const hub = new RemoteHubWorld({
      config: {
        enabled: true,
        edgeHost: '127.0.0.1',
        edgePort: 0,
        reconnectGraceMs: 5000,
        toolReconnectWaitMs: 1000,
        toolTimeoutMs: 5000,
        outputRouting: 'follow-input',
      },
    });
    await hub.start(fakeHost);
    cleanups.push(() => hub.stop());
    const hubPort = hub.gateway.getPort();

    const tokA = hub.issuePairingToken('DeskA').token;
    const tokB = hub.issuePairingToken('LapB').token;
    const msgsA: Array<Record<string, unknown>> = [];
    const msgsB: Array<Record<string, unknown>> = [];

    const connectDev = async (token: string, deviceId: string, alias: string, bucket: Array<Record<string, unknown>>) => {
      const ws = new WebSocket(`ws://127.0.0.1:${hubPort}/edge/ws`, { headers: { authorization: `Bearer ${token}` } });
      await new Promise<void>((r) => ws.once('open', () => r()));
      cleanups.push(() => { try { ws.close(); } catch { /* ignore */ } });
      let welcomed = false;
      ws.on('message', (raw) => {
        const m = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
        bucket.push(m);
        if (m.type === 'server.welcome') welcomed = true;
      });
      ws.send(JSON.stringify({
        type: 'client.hello',
        protocolVersion: 4,
        deviceId,
        deviceAlias: alias,
        pairingToken: token,
        platform: 'win32',
        worlds: [{ worldId: 'desktop-pet', label: '桌宠', tools: [] }],
        packIds: [],
      }));
      await waitUntil(() => welcomed, 2000);
      return ws;
    };

    const wsA = await connectDev(tokA, 'dev-a', 'DeskA', msgsA);
    await connectDev(tokB, 'dev-b', 'LapB', msgsB);

    // Device A pushes a user message and a pet_say self record
    wsA.send(JSON.stringify({
      type: 'event.push',
      deviceId: 'dev-a',
      seq: 1,
      trigger: 'wake',
      envelope: {
        type: 'desktop-pet.message',
        ts: new Date().toISOString(),
        source: 'desktop-pet',
        origin: 'external',
        text: '你好呀',
        meta: { text: '你好呀', via: 'chat' },
      },
    }));
    wsA.send(JSON.stringify({
      type: 'event.push',
      deviceId: 'dev-a',
      seq: 2,
      trigger: 'piggyback',
      envelope: {
        type: 'desktop-pet.self',
        ts: new Date().toISOString(),
        source: 'desktop-pet',
        origin: 'internal',
        text: '哈喽！',
        deliver: false,
        meta: { kind: 'say', beats: [{ text: '哈喽！' }] },
      },
    }));

    // Device B receives both chat.sync frames; Device A does NOT echo back to itself
    await waitUntil(() => msgsB.filter((m) => m.type === 'chat.sync').length >= 2, 2000);
    assert.equal(msgsA.some((m) => m.type === 'chat.sync'), false);

    // onTurnEnded broadcasts turn.end to ALL online devices (both A and B)
    hub.onTurnEnded();
    await waitUntil(() => msgsA.some((m) => m.type === 'turn.end') && msgsB.some((m) => m.type === 'turn.end'), 2000);
  });

  it('auto-discovers single-file transitions & effects with x/y/effectId ack and zero upstream JS interception', async () => {
    const tmpDataDir = mkdtempSync(join(tmpdir(), 'pet-fx-user-'));
    cleanups.push(() => rmSync(tmpDataDir, { recursive: true, force: true }));
    const customTransDir = join(tmpDataDir, 'fx', 'transitions');
    mkdirSync(customTransDir, { recursive: true });
    writeFileSync(
      join(customTransDir, 'custom_spark.js'),
      'window.__coopanionRegisterTransition({ id: "custom_spark", weight: 10, playOut() {}, playIn() {} });\n',
      'utf8',
    );
    const customFxDir = join(tmpDataDir, 'fx', 'effects');
    mkdirSync(customFxDir, { recursive: true });
    writeFileSync(
      join(customFxDir, 'custom_glow.js'),
      'window.__coopanionRegisterEffect({ id: "custom_glow", play() {} });\n',
      'utf8',
    );

    const origFrameStub = '/* upstream figure-frame untouched */';
    const srv = createServer((req, res) => {
      if (req.url === '/pet') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end('<!doctype html><html><body><div id="figureLayer"></div></body></html>');
        return;
      }
      if (req.url === '/web/figure-frame.js') {
        res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' });
        res.end(origFrameStub);
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    cleanups.push(() => new Promise<void>((r) => srv.close(() => r())));
    const port = (srv.address() as { port: number }).port;

    const ctl = new PetTransitionController(tmpDataDir);
    cleanups.push(() => ctl.detach());
    assert.equal(ctl.attachToWorld({ server: { http: srv } }), true);

    const petHtml = await (await fetch(`http://127.0.0.1:${port}/pet`)).text();
    assert.ok(petHtml.includes('<script src="/edge/pet-transition.js" defer></script>'));
    assert.ok(petHtml.includes('/edge/transitions/phantom_dash.js'));
    assert.ok(petHtml.includes('/edge/transitions/stardust_stream.js'));
    assert.ok(petHtml.includes('/edge/transitions/cyber_glitch.js'));
    assert.ok(petHtml.includes('/edge/transitions/real_dust_warp.js'));
    assert.ok(petHtml.includes('/edge/transitions/gravity_singularity.js'));
    assert.ok(petHtml.includes('/edge/transitions/custom_spark.js'));
    assert.ok(petHtml.includes('<script src="/edge/pet-effects.js" defer></script>'));
    assert.ok(petHtml.includes('/edge/effects/custom_glow.js'));

    // Upstream JS files are completely untouched (zero monkey-patching)
    const frameJs = await (await fetch(`http://127.0.0.1:${port}/web/figure-frame.js`)).text();
    assert.equal(frameJs, origFrameStub);

    const dustJs = await (await fetch(`http://127.0.0.1:${port}/edge/transitions/real_dust_warp.js`)).text();
    assert.ok(dustJs.includes("id: 'real_dust_warp'"));
    assert.ok(dustJs.includes('c.submitPass('));

    const fxJs = await (await fetch(`http://127.0.0.1:${port}/edge/pet-effects.js`)).text();
    assert.ok(fxJs.includes('window.__coopanionRegisterEffect'));
    assert.ok(!fxJs.includes('figure-register'));

    const manifest = ctl.getTransitionManifest();
    const dustMeta = manifest.find((m) => m.id === 'real_dust_warp');
    assert.ok(dustMeta, 'builtin real_dust_warp should be parsed into static transitionManifest');
    assert.equal(dustMeta.weight, 13);
    assert.equal(dustMeta.renderer, 'webgl2');
    assert.equal(dustMeta.fallbackEffectId, 'cyber_glitch');
    assert.equal(dustMeta.durationMs, 2250);
    assert.deepEqual(dustMeta.scenes, ['perch', 'transfer']);
  });

  it('orchestrates fx.choreography select + parallel run for syncMode=parallel rituals', async () => {
    const fakeHost = new FakeHost();
    const hub = new RemoteHubWorld({
      config: {
        enabled: true,
        edgeHost: '127.0.0.1',
        edgePort: 0,
        reconnectGraceMs: 5000,
        toolReconnectWaitMs: 1000,
        toolTimeoutMs: 5000,
        outputRouting: 'follow-input',
        petPresenceMode: 'single',
      },
    });
    await hub.start(fakeHost);
    cleanups.push(() => hub.stop());
    const hubPort = hub.gateway.getPort();

    const tokA = hub.issuePairingToken('PC-Leader').token;
    const tokB = hub.issuePairingToken('Phone-Peer').token;

    const ritualManifest = [
      { id: 'stardust_stream', weight: 45, scenes: ['perch', 'transfer'] },
      {
        id: 'arcane_ritual',
        weight: 0,
        scenes: ['transfer'],
        syncMode: 'parallel',
        durationMs: 4200,
        prepareTimeoutMs: 18000,
      },
    ];

    const logA: Array<Record<string, unknown>> = [];
    const logB: Array<Record<string, unknown>> = [];

    const connectDev = async (token: string, deviceId: string, alias: string, sink: Array<Record<string, unknown>>) => {
      const ws = new WebSocket(`ws://127.0.0.1:${hubPort}/edge/ws`, { headers: { authorization: `Bearer ${token}` } });
      await new Promise<void>((r) => ws.once('open', () => r()));
      cleanups.push(() => { try { ws.close(); } catch { /* ignore */ } });
      let welcomed = false;
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
        if (msg.type === 'server.welcome') welcomed = true;
        if (msg.type === 'pet.presence' && typeof msg.requestId === 'string') {
          sink.push({ type: 'pet.presence', visible: msg.visible, withEffect: msg.withEffect });
          ws.send(JSON.stringify({ type: 'pet.presence_ack', requestId: msg.requestId, ok: true }));
        }
        if (msg.type === 'fx.choreography' && typeof msg.requestId === 'string') {
          sink.push({
            type: 'fx.choreography',
            mode: msg.mode,
            runId: msg.runId,
            effectId: msg.effectId,
            peerEffectIds: msg.peerEffectIds,
            durationMs: msg.durationMs,
            guardMs: msg.guardMs,
            prepareTimeoutMs: msg.prepareTimeoutMs,
            requireAllReady: msg.requireAllReady,
            steps: msg.steps,
          });
          if (msg.mode === 'select') {
            ws.send(JSON.stringify({
              type: 'fx.choreography_ack',
              requestId: msg.requestId,
              ok: true,
              effectId: 'arcane_ritual',
              syncMode: 'parallel',
              durationMs: 4200,
              prepareTimeoutMs: 18000,
            }));
          } else {
            ws.send(JSON.stringify({
              type: 'fx.choreography_ack',
              requestId: msg.requestId,
              ok: true,
              ...(typeof msg.effectId === 'string' ? { effectId: msg.effectId } : {}),
            }));
          }
        }
      });
      ws.send(JSON.stringify({
        type: 'client.hello',
        protocolVersion: 4,
        deviceId,
        deviceAlias: alias,
        pairingToken: token,
        platform: 'win32',
        worlds: [{ worldId: 'desktop-pet', label: '桌宠', tools: [] }],
        packIds: [],
        transitionManifest: ritualManifest,
      }));
      await waitUntil(() => welcomed, 2000);
      return ws;
    };

    await connectDev(tokA, 'dev-leader', 'PC-Leader', logA);
    await connectDev(tokB, 'dev-peer', 'Phone-Peer', logB);
    await waitUntil(() => logB.some((m) => m.type === 'pet.presence' && m.visible === false), 2000);

    // 清空连接初期的 hide 日志
    logA.length = 0;
    logB.length = 0;

    const res = await hub.movePetToDevice('Phone-Peer', { effectId: 'arcane_ritual' });
    assert.equal(res.ok, true);

    // Hub 仅向源端（Leader）下发 select + run 编排，由源端 FxSyncCoordinator 经 PeerChannel 编排目标端
    assert.equal(logA[0]?.type, 'fx.choreography');
    assert.equal(logA[0]?.mode, 'select');
    assert.deepEqual(logA[0]?.peerEffectIds, ['stardust_stream', 'arcane_ritual']);
    assert.equal(logA[1]?.type, 'fx.choreography');
    assert.equal(logA[1]?.mode, 'run');
    assert.equal(logA[1]?.effectId, 'arcane_ritual');
    assert.equal(logA[1]?.durationMs, 4200);
    assert.equal(logA[1]?.guardMs, 20);
    assert.equal(logA[1]?.prepareTimeoutMs, 12000);
    assert.equal(logA[1]?.requireAllReady, true);
    const steps = logA[1]?.steps as Array<{ deviceId: string; offsetMs: number; phase?: string; ensureWindow?: boolean; presenceAfter?: string }>;
    assert.equal(steps[0]?.deviceId, 'dev-leader');
    assert.equal(steps[0]?.offsetMs, 0);
    assert.equal(steps[0]?.phase, 'out');
    assert.equal(steps[0]?.presenceAfter, 'absent');
    assert.equal(steps[1]?.deviceId, 'dev-peer');
    assert.equal(steps[1]?.offsetMs, 0);
    assert.equal(steps[1]?.phase, 'in');
    assert.equal(steps[1]?.ensureWindow, true);
    assert.equal(steps[1]?.presenceAfter, 'present');
    assert.equal(logB.length, 0);
  });

  it('filters strict 192.168 /24 same-subnet peers and runs star-topology causal LAN sync + binary transfer with fallback', async () => {
    const filtered = filterAllowedLanEndpoints(
      ['192.168.1.10'],
      [
        { ip: '192.168.1.25', port: 40001 },
        { ip: '192.168.56.1', port: 40002 },
        { ip: '10.0.0.5', port: 40003 },
        { ip: '172.17.0.2', port: 40004 },
        { ip: '169.254.1.2', port: 40005 },
      ],
      { sameSubnetOnly: true },
    );
    assert.deepEqual(filtered, [{ ip: '192.168.1.25', port: 40001 }]);
    assert.equal(hasSharedLanRoute([{ ip: '192.168.1.10', port: 1 }], [{ ip: '192.168.1.99', port: 2 }], { requireSameSubnet24: true }), true);
    assert.equal(hasSharedLanRoute([{ ip: '192.168.1.10', port: 1 }], [{ ip: '192.168.2.99', port: 2 }], { requireSameSubnet24: true }), false);

    const signals: Array<{ from: string; type: string; payload: unknown }> = [];
    const binaries: Array<{ from: string; meta: Record<string, unknown>; text: string }> = [];
    const lanTmpDir = mkdtempSync(join(tmpdir(), 'coopanion-lan-v2-'));
    cleanups.push(() => rmSync(lanTmpDir, { recursive: true, force: true }));

    const leader = new LanDirectTransport({ deviceId: 'dev-leader', allowLoopbackForTest: true, probeTimeoutMs: 250 });
    const peerOnline = new LanDirectTransport({ deviceId: 'dev-peer-1', allowLoopbackForTest: true });
    assert.equal(await leader.start(), true);
    assert.equal(await peerOnline.start(), true);
    cleanups.push(() => leader.stop());
    cleanups.push(() => peerOnline.stop());

    const leaderChan = new PeerChannel({
      deviceId: 'dev-leader',
      dataDir: join(lanTmpDir, 'leader'),
      lanDirect: leader,
      sendToHub: () => false,
      isHubConnected: () => false,
    });
    const peerChan = new PeerChannel({
      deviceId: 'dev-peer-1',
      dataDir: join(lanTmpDir, 'peer'),
      lanDirect: peerOnline,
      sendToHub: () => false,
      isHubConnected: () => false,
    });
    const peerPlayed: Array<{ runId: string; phase?: string; startAfterMs: number }> = [];
    const leaderCoord = new FxSyncCoordinator({
      deviceId: 'dev-leader',
      peerChannel: leaderChan,
      onLocalPrepare: async () => true,
      onLocalPlay: () => {},
    });
    const peerCoord = new FxSyncCoordinator({
      deviceId: 'dev-peer-1',
      peerChannel: peerChan,
      onLocalPrepare: async () => true,
      onLocalPlay: (req) => { peerPlayed.push({ runId: req.runId, phase: req.phase, startAfterMs: req.startAfterMs }); },
    });
    cleanups.push(() => {
      leaderCoord.dispose();
      peerCoord.dispose();
      leaderChan.stop();
      peerChan.stop();
    });

    const ritualPeer = peerChan.scope('ritual');
    ritualPeer.onSignal((ev) => { signals.push({ from: ev.fromDeviceId, type: ev.signalType, payload: ev.payload }); });
    ritualPeer.onBlob((ev) => {
      binaries.push({ from: ev.fromDeviceId, meta: ev.meta, text: readFileSync(ev.tempFilePath, 'utf8') });
    });

    const sessionId = 'lan_test_sess';
    const keyMat = {
      keyId: 'lk_test_1',
      sessionKeyBase64: Buffer.alloc(32, 0x31).toString('base64'),
      expiresAt: Date.now() + 60_000,
    };
    peerChan.registerPeerSessionKey('dev-leader', keyMat);

    // 1) 未授权首帧 HMAC 鉴权必须被 4401 拒绝（且 URL 不含明文 token）
    const peerEp = peerOnline.getEndpoints()[0];
    const closeCode = await new Promise<number>((resolve) => {
      const badWs = new WebSocket(`ws://${peerEp.ip}:${peerEp.port}/lan`);
      badWs.once('open', () => {
        badWs.send(JSON.stringify({ type: 'lan.auth', sessionId, fromDeviceId: 'dev-leader', nonce: 'bad', hmac: 'wrong' }));
      });
      badWs.once('close', (code) => resolve(code));
      badWs.once('error', () => resolve(4401));
    });
    assert.equal(closeCode, 4401);

    // 2) 1 对 2 星型编排：dev-peer-1 同网段成功走 LAN 因果保序，dev-peer-offline 走云端回退
    assert.equal(
      await leaderChan.ensurePeerConnectedWithTicket({ deviceId: 'dev-peer-1', endpoints: peerOnline.getEndpoints(), ...keyMat }, sessionId),
      true,
    );
    assert.equal(
      await leaderChan.ensurePeerConnectedWithTicket({ deviceId: 'dev-peer-offline', endpoints: [{ ip: '192.168.99.88', port: 45678 }], ...keyMat }, sessionId),
      false,
    );
    const runId = 'par_lan_test';
    const syncRes = await leaderCoord.playChoreography({
      runId,
      effectId: 'stardust_stream',
      guardMs: 20,
      prepareTimeoutMs: 200,
      steps: [
        { deviceId: 'dev-leader', offsetMs: 0, phase: 'out' },
        { deviceId: 'dev-peer-1', offsetMs: 0, phase: 'in' },
        { deviceId: 'dev-peer-offline', offsetMs: 0, phase: 'in' },
      ],
    });
    assert.deepEqual(syncRes.lanSyncedDeviceIds, ['dev-peer-1']);
    assert.deepEqual(syncRes.cloudFallbackDeviceIds, ['dev-peer-offline']);

    await waitUntil(() => peerPlayed.length === 1, 2000);
    assert.equal(peerPlayed[0].runId, runId);
    assert.equal(peerPlayed[0].phase, 'in');
    assert.ok(peerPlayed[0].startAfterMs >= 0 && peerPlayed[0].startAfterMs <= 20);

    // 3) 复用加密连接池发送控制信令与二进制直传（为跨设备传文件/照片预留）
    const sigRes = await leaderChan.scope('ritual').sendSignal('dev-peer-1', 'ritual.pulse', { step: 2 }, { allowCloudFallback: false });
    assert.equal(sigRes.ok, true);
    assert.equal(sigRes.via, 'lan');
    const blobRes = await leaderChan.scope('ritual').sendBlob(
      'dev-peer-1',
      { name: 'photo.txt', mime: 'text/plain' },
      Buffer.from('hello-lan'),
      { allowCloudFallback: false },
    );
    assert.equal(blobRes.ok, true);
    assert.equal(blobRes.via, 'lan');
    await waitUntil(() => signals.length === 1 && binaries.length === 1, 2000);
    assert.equal(signals[0]?.type, 'ritual.pulse');
    assert.equal(binaries[0]?.text, 'hello-lan');

    // 4) 验证可编辑 CIDR 与跨子网开关
    assert.equal(matchesIpv4Cidr('10.20.30.40', '10.0.0.0/8'), true);
    assert.equal(matchesIpv4Cidr('100.64.12.3', '100.64.0.0/10'), true);
    assert.equal(matchesIpv4Cidr('192.168.1.5', '10.0.0.0/8'), false);
    const customAllowed = filterAllowedLanEndpoints(
      ['10.1.0.5'],
      [
        { ip: '10.2.0.9', port: 41000 },
        { ip: '100.64.1.8', port: 41001 },
        { ip: '172.16.0.9', port: 41002 },
      ],
      { allowedCidrs: ['10.0.0.0/8', '100.64.0.0/10'], sameSubnetOnly: false },
    );
    assert.deepEqual(customAllowed, [
      { ip: '10.2.0.9', port: 41000 },
      { ip: '100.64.1.8', port: 41001 },
    ]);
  });

  it('serves user sound assets, dispatches cue actions via /edge/pet-transition/act, and exposes local preview route', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'coopanion-fx-sound-'));
    cleanups.push(() => rmSync(tmpDir, { recursive: true, force: true }));
    mkdirSync(join(tmpDir, 'fx', 'assets', 'sfx'), { recursive: true });
    writeFileSync(join(tmpDir, 'fx', 'assets', 'sfx', 'chime.wav'), Buffer.from('RIFF_TEST_WAV'));

    const srv: Server = createServer((_req, res) => {
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
    cleanups.push(() => new Promise<void>((resolve) => srv.close(() => resolve())));
    const port = (srv.address() as { port: number }).port;

    const acted: string[][] = [];
    const ctl = new PetTransitionController(tmpDir);
    ctl.onActRequest((actions) => { acted.push(actions); });
    ctl.setAppearanceProvider(() => ({ figure: 'coo', look: { palette: 'violet' }, soundEnabled: true, soundVolume: 0.7 }));
    cleanups.push(() => ctl.detach());
    assert.equal(ctl.attachToWorld({ server: { http: srv } }), true);

    const soundRes = await fetch(`http://127.0.0.1:${port}/edge/assets/sfx/chime.wav`);
    assert.equal(soundRes.status, 200);
    assert.equal(soundRes.headers.get('content-type'), 'audio/wav');
    assert.equal(await soundRes.text(), 'RIFF_TEST_WAV');

    const snapForbidden = await fetch(`http://127.0.0.1:${port}/edge/screen-snap?scale=0.5`);
    assert.equal(snapForbidden.status, 403);

    // 验证 /edge/boot.js 外链正确下发 screenSnapToken 与彩蛋配置（避免内联 <script> 被上游 PAGE_CSP 拦截）
    const bootRes = await fetch(`http://127.0.0.1:${port}/edge/boot.js`);
    assert.equal(bootRes.status, 200);
    const bootJs = await bootRes.text();
    assert.ok(bootJs.includes(ctl.getScreenSnapToken()));
    assert.ok(bootJs.includes('window.__coopanionFxEasterEgg=true;'));
    assert.ok(bootJs.includes('window.__coopanionUserHideFromCapture=false;'));

    // 跨站或非 same-origin 访问 /edge/boot.js 以及跨站访问 /edge/* 均应 403 拒绝
    const bootCrossSite = await fetch(`http://127.0.0.1:${port}/edge/boot.js`, {
      headers: { 'Sec-Fetch-Site': 'cross-site' },
    });
    assert.equal(bootCrossSite.status, 403);
    const bootNoneFetch = await fetch(`http://127.0.0.1:${port}/edge/boot.js`, {
      headers: { 'Sec-Fetch-Site': 'none' },
    });
    assert.equal(bootNoneFetch.status, 403);
    const assetCrossSite = await fetch(`http://127.0.0.1:${port}/edge/assets/sfx/chime.wav`, {
      headers: { 'Sec-Fetch-Site': 'cross-site' },
    });
    assert.equal(assetCrossSite.status, 403);

    // `/figure-frame` 沙箱 iframe（不透明源）加载 `<script src="/edge/pet-frame-capture.js">` 会带
    // `Sec-Fetch-Site: cross-site` + `Sec-Fetch-Dest: script`，必须放行；但跨站 fetch (`empty`) 仍 403
    const frameCapScript = await fetch(`http://127.0.0.1:${port}/edge/pet-frame-capture.js`, {
      headers: { 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Dest': 'script' },
    });
    assert.equal(frameCapScript.status, 200);
    const frameCapCrossFetch = await fetch(`http://127.0.0.1:${port}/edge/pet-frame-capture.js`, {
      headers: { 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Dest': 'empty' },
    });
    assert.equal(frameCapCrossFetch.status, 403);

    // 模拟不支持截屏的平台（如 macOS/Linux 占位）应返回 204
    ctl.setScreenSnapProvider({
      platform: 'stub-empty',
      supported: false,
      async capture() { return null; },
    });
    const snapEmptyRes = await fetch(`http://127.0.0.1:${port}/edge/screen-snap?scale=0.5`, {
      headers: { 'X-Coopanion-Snap-Token': ctl.getScreenSnapToken() },
    });
    assert.equal(snapEmptyRes.status, 204);

    // 注入 mock provider 校验 query 参数解析与 200 image/bmp 输出
    let capturedReq: Record<string, unknown> | null = null;
    const fakeBmp = Buffer.from('BM_FAKE_PIXEL_DATA');
    ctl.setScreenSnapProvider({
      platform: 'mock',
      supported: true,
      async capture(req) {
        capturedReq = req as unknown as Record<string, unknown>;
        return { contentType: 'image/bmp', body: fakeBmp, width: 640, height: 360 };
      },
    });
    const snapMockRes = await fetch(
      `http://127.0.0.1:${port}/edge/screen-snap?scale=0.50&hide=0&timeout=450&wx=10&wy=20&ww=1280&wh=720`,
      { headers: { 'X-Coopanion-Snap-Token': ctl.getScreenSnapToken() } },
    );
    assert.equal(snapMockRes.status, 200);
    assert.equal(snapMockRes.headers.get('content-type'), 'image/bmp');
    assert.equal(snapMockRes.headers.get('x-snap-width'), '640');
    assert.equal(snapMockRes.headers.get('x-snap-height'), '360');
    assert.deepEqual(Buffer.from(await snapMockRes.arrayBuffer()), fakeBmp);
    assert.deepEqual(capturedReq, {
      scale: 0.5,
      hideOverlay: false,
      timeoutMs: 450,
      rect: { x: 10, y: 20, width: 1280, height: 720 },
    });

    const actRes = await fetch(`http://127.0.0.1:${port}/edge/pet-transition/act`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ actions: ['surprised', 'look_up'] }),
    });
    assert.equal(actRes.status, 204);
    assert.deepEqual(acted, [['surprised', 'look_up']]);

    const prevRes = await fetch(`http://127.0.0.1:${port}/edge/pet-transition/preview`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ effectId: 'arcane_ritual', mode: 'out' }),
    });
    assert.equal(prevRes.status, 200);
    const prevJson = (await prevRes.json()) as { ok: boolean };
    assert.equal(prevJson.ok, true);
  });

  it('uses CSS DOM instant-hide on PC screenCapture, restores before blob decode, skips prehide/Android/user-hide, and never calls petHost.hideFromCapture', async () => {
    const coreFiles = [
      'packages/coopanion-edge/web/core/fx-core.js',
      'packages/coopanion-edge/web/core/fx-canvas.js',
      'packages/coopanion-edge/web/core/fx-capture.js',
      'packages/coopanion-edge/web/core/fx-scheduler.js',
    ].map((rel) => readFileSync(join(process.cwd(), rel), 'utf8'));
    const runScenario = async (opts: {
      prehide?: boolean;
      userHideFromCapture?: boolean;
      android?: boolean;
      hideOverlay?: boolean;
      layerOpacity?: string;
    }) => {
      const elements = new Map<string, { id: string; hidden?: boolean; style: Record<string, string>; remove: () => void }>();
      const addEl = (id: string, style: Record<string, string> = {}, hidden = false) => {
        const el = {
          id,
          hidden,
          style,
          remove() {
            elements.delete(id);
          },
        };
        elements.set(id, el);
        return el;
      };
      addEl('figureLayer', { opacity: opts.layerOpacity ?? '1' });
      if (opts.prehide) addEl('coopanion-edge-prehide');

      let hideStyleInsertedCount = 0;
      let hideStylePresentDuringFetch = false;
      let hideStylePresentDuringBlob = false;
      let hideFromCaptureCalls = 0;
      let rafCalls = 0;

      const rootStyleMap = new Map<string, string>();
      const doc = {
        head: {
          appendChild(node: { id?: string; remove?: () => void }) {
            if (node.id === 'coopanion-edge-snap-hide') {
              hideStyleInsertedCount += 1;
              elements.set(node.id, node as never);
            }
          },
        },
        documentElement: {
          style: {
            setProperty(k: string, v: string) { rootStyleMap.set(k, v); },
            removeProperty(k: string) { rootStyleMap.delete(k); },
            getPropertyValue(k: string) { return rootStyleMap.get(k) ?? ''; },
          },
        },
        getElementById(id: string) { return elements.get(id) ?? null; },
        querySelector() { return null; },
        querySelectorAll() { return []; },
        createElement(tag: string) {
          const el: { tagName: string; id: string; textContent: string; style: Record<string, string>; remove: () => void } = {
            tagName: tag.toUpperCase(),
            id: '',
            textContent: '',
            style: {},
            remove() {
              if (el.id) elements.delete(el.id);
            },
          };
          return el;
        },
      };

      const sandbox: Record<string, unknown> = {
        document: doc,
        navigator: {},
        AbortController,
        setTimeout,
        clearTimeout,
        requestAnimationFrame: (cb: () => void) => {
          rafCalls += 1;
          setTimeout(cb, 0);
          return rafCalls;
        },
        cancelAnimationFrame: () => {},
        addEventListener: () => {},
        removeEventListener: () => {},
        getComputedStyle: (el: { style?: Record<string, string> }) => ({
          display: el?.style?.display || 'block',
          visibility: el?.style?.visibility || 'visible',
          opacity: el?.style?.opacity ?? '1',
        }),
        createImageBitmap: async () => ({ width: 320, height: 180, close() {} }),
        fetch: async () => {
          hideStylePresentDuringFetch = elements.has('coopanion-edge-snap-hide');
          return {
            status: 200,
            async blob() {
              hideStylePresentDuringBlob = elements.has('coopanion-edge-snap-hide');
              return { size: 64 };
            },
          };
        },
        petHost: {
          hideFromCapture() {
            hideFromCaptureCalls += 1;
          },
        },
        CoopanionNative: opts.android ? {} : undefined,
        __coopanionUserHideFromCapture: Boolean(opts.userHideFromCapture),
        __coopanionRenderCapabilities: { '2d': true, webgl: false, webgl2: false, webgpu: false },
        screenX: 0,
        screenY: 0,
        innerWidth: 1920,
        innerHeight: 1080,
        devicePixelRatio: 1,
      };
      sandbox.window = sandbox;

      for (const code of coreFiles) {
        runInNewContext(code, sandbox);
      }
      const core = sandbox.__coopanionFxCore as {
        captureScreenBackdrop: (o?: Record<string, unknown>) => Promise<{ width: number; height: number; close: () => void } | null>;
      };
      const cap = await core.captureScreenBackdrop({
        scale: 0.5,
        hideOverlay: opts.hideOverlay,
      });
      assert.ok(cap && cap.width === 320 && cap.height === 180);
      cap.close();
      return {
        hideStyleInsertedCount,
        hideStylePresentDuringFetch,
        hideStylePresentDuringBlob,
        hideStyleRemainingAfter: elements.has('coopanion-edge-snap-hide'),
        hideFromCaptureCalls,
        rafCalls,
      };
    };

    // 1. PC 正常可见态：DOM 瞬隐在 fetch 期间生效，fetch 返回后、blob 解码前即恢复，且绝不触碰 petHost.hideFromCapture
    const pcVisible = await runScenario({});
    assert.equal(pcVisible.hideFromCaptureCalls, 0);
    assert.equal(pcVisible.hideStyleInsertedCount, 1);
    assert.equal(pcVisible.hideStylePresentDuringFetch, true);
    assert.equal(pcVisible.hideStylePresentDuringBlob, false);
    assert.equal(pcVisible.hideStyleRemainingAfter, false);
    assert.equal(pcVisible.rafCalls, 2);

    // 2. PC 入场 prehide 态：自动跳过 DOM 瞬隐，0 额外等待
    const pcPrehide = await runScenario({ prehide: true, hideOverlay: true });
    assert.equal(pcPrehide.hideFromCaptureCalls, 0);
    assert.equal(pcPrehide.hideStyleInsertedCount, 0);
    assert.equal(pcPrehide.rafCalls, 0);

    // 3. PC 用户已常开 window.hideFromCapture：自动跳过 DOM 瞬隐
    const pcUserHide = await runScenario({ userHideFromCapture: true });
    assert.equal(pcUserHide.hideFromCaptureCalls, 0);
    assert.equal(pcUserHide.hideStyleInsertedCount, 0);
    assert.equal(pcUserHide.rafCalls, 0);

    // 4. Android 端（存在 CoopanionNative）：跳过 JS DOM 瞬隐，交给原生 OverlayWindowController
    const androidVisible = await runScenario({ android: true });
    assert.equal(androidVisible.hideFromCaptureCalls, 0);
    assert.equal(androidVisible.hideStyleInsertedCount, 0);
    assert.equal(androidVisible.rafCalls, 0);

    // 5. 显式 hideOverlay: false：不隐藏
    const noHide = await runScenario({ hideOverlay: false });
    assert.equal(noHide.hideFromCaptureCalls, 0);
    assert.equal(noHide.hideStyleInsertedCount, 0);
    assert.equal(noHide.rafCalls, 0);
  });

  it('fires LAN choreography go only after prepare/ready barrier and cancels on requireAllReady failure', async () => {
    // 1) FxSyncCoordinator 两阶段 prepare/ready 屏障 + requireAllReady 失败取消验证
    const leaderLogs: string[] = [];
    const peerLogs: string[] = [];
    const readyTmpDir = mkdtempSync(join(tmpdir(), 'coopanion-ready-v2-'));
    cleanups.push(() => rmSync(readyTmpDir, { recursive: true, force: true }));
    const leader = new LanDirectTransport({
      deviceId: 'dev-leader-ready',
      allowLoopbackForTest: true,
      onLog: (line) => leaderLogs.push(line),
    });
    const peer = new LanDirectTransport({
      deviceId: 'dev-peer-ready',
      allowLoopbackForTest: true,
      onLog: (line) => peerLogs.push(line),
    });
    assert.equal(await leader.start(), true);
    assert.equal(await peer.start(), true);
    cleanups.push(() => leader.stop());
    cleanups.push(() => peer.stop());

    const leaderChan = new PeerChannel({
      deviceId: 'dev-leader-ready',
      dataDir: join(readyTmpDir, 'leader'),
      lanDirect: leader,
      sendToHub: () => false,
      isHubConnected: () => false,
    });
    const peerChan = new PeerChannel({
      deviceId: 'dev-peer-ready',
      dataDir: join(readyTmpDir, 'peer'),
      lanDirect: peer,
      sendToHub: () => false,
      isHubConnected: () => false,
    });

    let allowPeerReady!: () => void;
    let peerPrepareShouldFail = false;
    const peerPrepareGate = new Promise<void>((r) => { allowPeerReady = r; });
    const playedRuns: string[] = [];
    const cancelledRuns: string[] = [];

    const leaderCoord = new FxSyncCoordinator({
      deviceId: 'dev-leader-ready',
      peerChannel: leaderChan,
      onLocalPrepare: async () => true,
      onLocalPlay: (req) => { playedRuns.push(`leader:${req.runId}`); },
      onLocalCancel: (runId) => { cancelledRuns.push(`leader:${runId}`); },
      onLog: (line) => leaderLogs.push(line),
    });
    const peerCoord = new FxSyncCoordinator({
      deviceId: 'dev-peer-ready',
      peerChannel: peerChan,
      onLocalPrepare: async () => {
        if (peerPrepareShouldFail) return false;
        await peerPrepareGate;
        return true;
      },
      onLocalPlay: (req) => { playedRuns.push(`peer:${req.runId}`); },
      onLocalCancel: (runId) => { cancelledRuns.push(`peer:${runId}`); },
      onLog: (line) => peerLogs.push(line),
    });
    cleanups.push(() => {
      leaderCoord.dispose();
      peerCoord.dispose();
      leaderChan.stop();
      peerChan.stop();
    });

    const sessionId = 'lan_ready_sess';
    const keyMat = {
      keyId: 'lk_ready_1',
      sessionKeyBase64: Buffer.alloc(32, 0x32).toString('base64'),
      expiresAt: Date.now() + 60_000,
    };
    peerChan.registerPeerSessionKey('dev-leader-ready', keyMat);
    assert.equal(
      await leaderChan.ensurePeerConnectedWithTicket({ deviceId: 'dev-peer-ready', endpoints: peer.getEndpoints(), ...keyMat }, sessionId),
      true,
    );

    // 阶段 1：Peer 尚未 ready 前绝不发射 play
    const runPromise = leaderCoord.playChoreography({
      runId: 'xfer_ready_1',
      effectId: 'stardust_stream',
      guardMs: 20,
      prepareTimeoutMs: 1400,
      requireAllReady: true,
      steps: [
        { deviceId: 'dev-leader-ready', offsetMs: 0, phase: 'out' },
        { deviceId: 'dev-peer-ready', offsetMs: 0, phase: 'in', ensureWindow: true },
      ],
    });
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(playedRuns.length, 0);

    // 阶段 2：放行 Peer ready 后双端收到 play
    allowPeerReady();
    const okRes = await runPromise;
    assert.equal(okRes.ok, true);
    assert.deepEqual(okRes.lanSyncedDeviceIds, ['dev-peer-ready']);
    await waitUntil(() => playedRuns.length === 2, 1500);

    // 阶段 3：requireAllReady=true 且 Peer prepare 返回 false 时中止并触发 cancel
    peerPrepareShouldFail = true;
    const failRes = await leaderCoord.playChoreography({
      runId: 'xfer_ready_fail',
      effectId: 'stardust_stream',
      guardMs: 20,
      prepareTimeoutMs: 500,
      requireAllReady: true,
      steps: [
        { deviceId: 'dev-leader-ready', offsetMs: 0, phase: 'out' },
        { deviceId: 'dev-peer-ready', offsetMs: 0, phase: 'in', ensureWindow: true },
      ],
    });
    assert.equal(failRes.ok, false);
    assert.deepEqual(failRes.failedDeviceIds, ['dev-peer-ready']);
    assert.ok(cancelledRuns.includes('leader:xfer_ready_fail'));
    assert.equal(playedRuns.some((r) => r.includes('xfer_ready_fail')), false);
  });

  it('parses multi-variant WebGL2 transition metadata with renderer/fallbackEffectId and passes panel movePetToDevice effectId', async () => {
    // 1) 验证单文件多注册 + COMMON_SPEC 展开 + renderer/fallbackEffectId 静态解析
    const ritualSrc = `
      const COMMON_SPEC = {
        weight: 2,
        scenes: ['transfer'],
        syncMode: 'parallel',
        durationMs: 14000,
        prepareTimeoutMs: 28000,
        renderer: 'webgl2',
        fallbackEffectId: ['arcane_ritual', 'portal_beam'],
      };
      window.__coopanionRegisterTransition({ ...COMMON_SPEC, id: 'celestial_symphony_kitten' });
      window.__coopanionRegisterTransition({ ...COMMON_SPEC, id: 'celestial_symphony_whale' });
      window.__coopanionRegisterTransition({ ...COMMON_SPEC, id: 'celestial_symphony' });
    `;
    const metas = parseStaticTransitionMetas(ritualSrc);
    assert.equal(metas.length, 3);
    assert.deepEqual(
      metas.map((m) => m.id),
      ['celestial_symphony_kitten', 'celestial_symphony_whale', 'celestial_symphony'],
    );
    for (const m of metas) {
      assert.equal(m.syncMode, 'parallel');
      assert.equal(m.durationMs, 14000);
      assert.equal(m.prepareTimeoutMs, 28000);
      assert.equal(m.renderer, 'webgl2');
      assert.deepEqual(m.fallbackEffectId, ['arcane_ritual', 'portal_beam']);
    }

    // 2) 验证 Hub panels.devices.movePetToDevice 透传可选 effectId 与 list 返回 availableEffects
    const tmpDir = mkdtempSync(join(tmpdir(), 'coopanion-panel-fx-'));
    cleanups.push(() => rmSync(tmpDir, { recursive: true, force: true }));
    const hub = new RemoteHubWorld({
      config: {
        enabled: true,
        edgeHost: '127.0.0.1',
        edgePort: 0,
        petPresenceMode: 'single',
      },
      dataDir: tmpDir,
    });
    const fakeHost = new FakeHost();
    await hub.start(fakeHost as unknown as WorldHost);
    cleanups.push(() => hub.stop());
    const port = hub.gateway.getPort();
    const { token: tokA } = hub.issuePairingToken('Android-A');
    const { token: tokB } = hub.issuePairingToken('Android-B');

    const observedEffects: string[] = [];
    const connectMockDevice = async (token: string, deviceId: string, alias: string, supportedWebgl2: boolean) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/edge/ws`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      await new Promise<void>((resolve, reject) => {
        ws.once('open', () => resolve());
        ws.once('error', reject);
      });
      cleanups.push(() => ws.close());
      ws.on('message', (raw) => {
        const msg = JSON.parse(String(raw)) as Record<string, unknown>;
        if (msg.type === 'pet.presence' && typeof msg.requestId === 'string') {
          ws.send(JSON.stringify({ type: 'pet.presence_ack', requestId: msg.requestId, ok: true }));
        }
        if (msg.type === 'fx.choreography' && typeof msg.requestId === 'string') {
          const mode = String(msg.mode ?? '');
          if (typeof msg.effectId === 'string') observedEffects.push(`${deviceId}:${mode}:${msg.effectId}`);
          if (mode === 'select') {
            ws.send(
              JSON.stringify({
                type: 'fx.choreography_ack',
                requestId: msg.requestId,
                ok: true,
                effectId: typeof msg.effectId === 'string' ? msg.effectId : 'celestial_symphony',
                syncMode: 'parallel',
                durationMs: 1200,
              }),
            );
          } else {
            ws.send(JSON.stringify({ type: 'fx.choreography_ack', requestId: msg.requestId, ok: true }));
          }
        }
      });
      ws.send(
        JSON.stringify({
          type: 'client.hello',
          protocolVersion: 4,
          deviceId,
          deviceAlias: alias,
          pairingToken: token,
          platform: 'android',
          worlds: [{ worldId: 'desktop-pet', label: '桌宠', tools: [] }],
          packIds: [],
          transitionManifest: [
            {
              id: 'celestial_symphony',
              weight: 2,
              scenes: ['transfer'],
              syncMode: 'parallel',
              durationMs: 1200,
              renderer: 'webgl2',
              fallbackEffectId: 'celestial_symphony_2d',
              supported: supportedWebgl2,
            },
            {
              id: 'celestial_symphony_2d',
              weight: 0,
              scenes: ['transfer'],
              syncMode: 'parallel',
              durationMs: 1200,
              supported: true,
            },
          ],
        }),
      );
      return ws;
    };

    await connectMockDevice(tokA, 'dev-android-a', 'Android-A', true);
    await connectMockDevice(tokB, 'dev-android-b', 'Android-B', true);
    await waitUntil(() => hub.listDevices().filter((d) => d.status === 'online').length === 2, 3000);

    const panel = hub.webUi();
    assert.ok(panel?.invoke);
    const listRes = (await panel.invoke('devices', 'list', [])) as {
      availableEffects?: Array<{ id: string; renderer?: string; fallbackEffectId?: string | string[] }>;
    };
    assert.ok(listRes.availableEffects?.some((e) => e.id === 'celestial_symphony' && e.renderer === 'webgl2'));

    const moveRes = (await panel.invoke('devices', 'movePetToDevice', [
      'dev-android-b',
      'left',
      'celestial_symphony',
    ])) as { ok?: boolean };
    assert.equal(moveRes.ok, true);
    assert.ok(observedEffects.includes('dev-android-a:select:celestial_symphony'));
    assert.ok(observedEffects.includes('dev-android-a:run:celestial_symphony'));

    // 3) 验证 playTeleportIn 未显式传 durationMs 时不覆盖为 500ms，显式传入时正常透传
    const ssePayloads: Array<Record<string, unknown>> = [];
    const petSrv: Server = createServer((_req, res) => { res.writeHead(404).end(); });
    await new Promise<void>((resolve) => petSrv.listen(0, '127.0.0.1', () => resolve()));
    cleanups.push(() => new Promise<void>((resolve) => petSrv.close(() => resolve())));
    const petPort = (petSrv.address() as { port: number }).port;
    const ctl = new PetTransitionController();
    cleanups.push(() => ctl.detach());
    assert.equal(ctl.attachToWorld({ server: { http: petSrv } }), true);

    const ac = new AbortController();
    cleanups.push(() => ac.abort());
    const sseRes = await fetch(`http://127.0.0.1:${petPort}/edge/pet-transition/stream`, { signal: ac.signal });
    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    void (async () => {
      let buf = '';
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          const parts = buf.split('\n\n');
          buf = parts.pop() ?? '';
          for (const part of parts) {
            const line = part.trim();
            if (!line.startsWith('data: ')) continue;
            const cmd = JSON.parse(line.slice(6)) as Record<string, unknown>;
            ssePayloads.push(cmd);
            if (typeof cmd.id === 'string' && cmd.id) {
              await fetch(`http://127.0.0.1:${petPort}/edge/pet-transition/ack?id=${encodeURIComponent(cmd.id)}`, {
                method: 'POST',
              });
            }
          }
        }
      } catch { /* stream aborted on cleanup */ }
    })();
    await waitUntil(() => ctl.hasConnectedClient(), 2000);
    await ctl.playTeleportIn({ x: 0.5 });
    await ctl.playTeleportIn({ x: 0.5, durationMs: 1200 });
    assert.equal(ssePayloads.length, 2);
    assert.equal('durationMs' in ssePayloads[0], false);
    assert.equal(ssePayloads[1].durationMs, 1200);
  });

  it('PeerChannel LAN-first with cloud fallback, size/ENOSPC guard, World injection, and FxSyncService', async () => {
    const dirA = mkdtempSync(join(tmpdir(), 'peer-a-'));
    const dirB = mkdtempSync(join(tmpdir(), 'peer-b-'));
    const dirHub = mkdtempSync(join(tmpdir(), 'peer-hub-'));
    cleanups.push(() => {
      rmSync(dirA, { recursive: true, force: true });
      rmSync(dirB, { recursive: true, force: true });
      rmSync(dirHub, { recursive: true, force: true });
    });

    const hub = new RemoteHubWorld({
      config: { edgeHost: '127.0.0.1', edgePort: 0 },
      dataDir: dirHub,
    });
    const fakeHost = new FakeHost();
    await hub.start(fakeHost as unknown as WorldHost);
    cleanups.push(() => hub.stop());
    const edgePort = hub.gateway.getPort();

    const tokA = hub.issuePairingToken('peer-a');
    const tokB = hub.issuePairingToken('peer-b');

    const lanA = new LanDirectTransport({ deviceId: 'dev-a', allowLoopbackForTest: true });
    const lanB = new LanDirectTransport({ deviceId: 'dev-b', allowLoopbackForTest: true });
    assert.equal(await lanA.start(), true);
    assert.equal(await lanB.start(), true);
    cleanups.push(() => lanA.stop());
    cleanups.push(() => lanB.stop());

    let peerA!: PeerChannel;
    let peerB!: PeerChannel;
    let fakeDiskAvailB: number | null = null;

    const wsA = new EdgeWsClient({
      hubWsUrl: `ws://127.0.0.1:${edgePort}/edge/ws`,
      hubHttpUrl: `http://127.0.0.1:${edgePort}`,
      deviceId: 'dev-a',
      deviceAlias: 'PeerA',
      pairingToken: tokA.token,
      outbox: new WalOutbox({ filePath: join(dirA, 'outbox.jsonl') }),
      collectWorlds: async () => [],
      getLanEndpoints: () => lanA.getEndpoints(),
      onMessage: (msg) => { peerA.handleHubMessage(msg); },
    });
    const wsB = new EdgeWsClient({
      hubWsUrl: `ws://127.0.0.1:${edgePort}/edge/ws`,
      hubHttpUrl: `http://127.0.0.1:${edgePort}`,
      deviceId: 'dev-b',
      deviceAlias: 'PeerB',
      pairingToken: tokB.token,
      outbox: new WalOutbox({ filePath: join(dirB, 'outbox.jsonl') }),
      collectWorlds: async () => [],
      getLanEndpoints: () => lanB.getEndpoints(),
      onMessage: (msg) => { peerB.handleHubMessage(msg); },
    });

    peerA = new PeerChannel({
      deviceId: 'dev-a',
      dataDir: dirA,
      lanDirect: lanA,
      sendToHub: (m) => wsA.send(m),
      isHubConnected: () => wsA.isConnected(),
    });
    peerB = new PeerChannel({
      deviceId: 'dev-b',
      dataDir: dirB,
      lanDirect: lanB,
      sendToHub: (m) => wsB.send(m),
      isHubConnected: () => wsB.isConnected(),
      getAvailableDiskBytes: () => fakeDiskAvailB,
    });
    cleanups.push(() => { peerA.stop(); peerB.stop(); wsA.stop(); wsB.stop(); });

    wsA.start();
    wsB.start();
    await waitUntil(() => wsA.isConnected() && wsB.isConnected(), 3000);

    // 1) 同局域网优先走 LAN 直连
    const gotSignals: Array<{ via: string; payload: unknown }> = [];
    peerB.onSignal('test_svc', (ev) => { gotSignals.push({ via: ev.via, payload: ev.payload }); });
    const sigRes = await peerA.sendSignal('dev-b', 'test_svc', 'ping', { n: 1 });
    assert.equal(sigRes.ok, true);
    assert.equal(sigRes.via, 'lan');
    await waitUntil(() => gotSignals.length === 1, 2000);
    assert.equal(gotSignals[0].via, 'lan');

    // 2) 接收端默认阈值拒绝 & ENOSPC 首片预检熔断
    const gotBlobs: Array<{ via: string; len: number }> = [];
    peerB.onBlob('limited_svc', (ev) => { gotBlobs.push({ via: ev.via, len: ev.totalBytes }); }, { maxLanBytes: 128 });
    const tooBigRes = await peerA.sendBlob('dev-b', 'limited_svc', { name: 'big.bin' }, new Uint8Array(256));
    assert.equal(tooBigRes.ok, false);
    assert.equal(tooBigRes.code, 'SIZE_LIMIT');
    assert.equal(gotBlobs.length, 0);

    fakeDiskAvailB = 1024; // 远小于 >1MB + 50MB 安全余量
    peerB.onBlob('disk_svc', () => {}, { maxLanBytes: Infinity });
    const enospcRes = await peerA.sendBlob('dev-b', 'disk_svc', { name: 'huge.bin' }, new Uint8Array(1_200_000));
    assert.equal(enospcRes.ok, false);
    assert.equal(enospcRes.code, 'ENOSPC');
    fakeDiskAvailB = null;

    // 3) FxSyncService 端到端自动增量同步（A 新增自定义特效 -> B 自动校验 SHA-256 落盘）
    const fxA = new FxSyncService({ dataDir: dirA, peerChannel: peerA });
    const syncedOnB: string[] = [];
    const fxB = new FxSyncService({
      dataDir: dirB,
      peerChannel: peerB,
      requireJsTofu: false,
      onFilesUpdated: (files) => {
        syncedOnB.push(...files.map((f) => `${f.deleted ? 'DEL:' : ''}${f.kind}/${f.name}:${f.via}`));
      },
    });
    fxA.start();
    fxB.start();
    cleanups.push(() => { fxA.stop(); fxB.stop(); });

    const sampleScript = "window.__coopanionRegisterTransition({ id: 'nebula_jump', durationMs: 650, play() {} });\n";
    writeFileSync(join(dirA, 'fx', 'transitions', 'nebula_jump.js'), sampleScript, 'utf8');
    await fxA.syncWithPeer('dev-b', true);
    await waitUntil(() => syncedOnB.length === 1, 3000);
    assert.equal(syncedOnB[0], 'transitions/nebula_jump.js:lan');
    assert.equal(readFileSync(join(dirB, 'fx', 'transitions', 'nebula_jump.js'), 'utf8'), sampleScript);

    // 3b) A 端直接从目录删除该特效文件 -> 墓碑同步触发 B 端自动删除且不会复活
    rmSync(join(dirA, 'fx', 'transitions', 'nebula_jump.js'));
    await new Promise((r) => setTimeout(r, 20));
    await fxA.syncWithPeer('dev-b', true);
    await waitUntil(() => syncedOnB.length === 2, 3000);
    assert.equal(syncedOnB[1], 'DEL:transitions/nebula_jump.js:lan');
    assert.equal(existsSync(join(dirB, 'fx', 'transitions', 'nebula_jump.js')), false);
    assert.equal(existsSync(join(dirA, 'fx', 'transitions', 'nebula_jump.js')), false);

    // 4) 断开 LAN 后自动降级走云端 Hub 中转
    await lanA.stop();
    await lanB.stop();
    const cloudSig = await peerA.sendSignal('dev-b', 'test_svc', 'ping2', { n: 2 });
    assert.equal(cloudSig.ok, true);
    assert.equal(cloudSig.via, 'cloud');
    await waitUntil(() => gotSignals.length === 2, 2000);
    assert.equal(gotSignals[1].via, 'cloud');

    // 5) ProxyWorldHost 零侵入向本机 World 插件注入隔离命名空间的 host.peerChannel
    const proxyHost = new ProxyWorldHost({
      deviceId: 'dev-a',
      outbox: new WalOutbox({ filePath: join(dirA, 'proxy-outbox.jsonl') }),
      sendToHub: (m) => wsA.send(m),
      isConnected: () => wsA.isConnected(),
      getSessionEpoch: () => 1,
      peerChannel: peerA,
    });
    const scopedHost = proxyHost.createWorldHost('my-plugin') as WorldHost & { peerChannel?: ScopedPeerChannel };
    assert.equal(scopedHost.peerChannel?.service, 'world:my-plugin');

    // 6) 验证 /figure-frame HTML 零侵入注入 pet-frame-capture.js 且静态脚本可读
    const frameSrv: Server = createServer((req, res) => {
      if ((req.url || '').startsWith('/figure-frame')) {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end('<!doctype html><html><body><canvas></canvas></body></html>');
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => frameSrv.listen(0, '127.0.0.1', () => resolve()));
    cleanups.push(() => new Promise<void>((resolve) => frameSrv.close(() => resolve())));
    const framePort = (frameSrv.address() as { port: number }).port;
    const frameCtl = new PetTransitionController(dirA);
    cleanups.push(() => frameCtl.detach());
    assert.equal(frameCtl.attachToWorld({ server: { http: frameSrv } }), true);
    const frameHtml = await (await fetch(`http://127.0.0.1:${framePort}/figure-frame?pack=coo`)).text();
    assert.ok(frameHtml.includes('/edge/pet-frame-capture.js'));
    const captureJsRes = await fetch(`http://127.0.0.1:${framePort}/edge/pet-frame-capture.js`);
    assert.equal(captureJsRes.status, 200);
    assert.ok((await captureJsRes.text()).includes('createImageBitmap'));
  });

  it('PetTransitionController 实时注入：增删特效文件通过 SSE 推送 reload-scripts 并支持 dispose 卸载', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'coopanion-hotfx-'));
    const transDir = join(tmpDir, 'fx', 'transitions');
    mkdirSync(transDir, { recursive: true });
    const srv: Server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><html><body></body></html>');
    });
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
    const port = (srv.address() as { port: number }).port;
    const ctl = new PetTransitionController(tmpDir);
    assert.equal(ctl.attachToWorld({ server: { http: srv } }), true);

    const sseAc = new AbortController();
    const received: Array<{ action?: string; changes?: Array<{ kind: string; op: string; file: string }> }> = [];
    const sseRes = await fetch(`http://127.0.0.1:${port}/edge/pet-transition/stream`, { signal: sseAc.signal });
    assert.equal(sseRes.status, 200);
    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    const pump = (async () => {
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          const frames = buf.split('\n\n');
          buf = frames.pop() ?? '';
          for (const f of frames) {
            const line = f.split('\n').find((l) => l.startsWith('data: '));
            if (line) received.push(JSON.parse(line.slice(6)));
          }
        }
      } catch { /* aborted on cleanup */ }
    })();

    const waitForEvent = async (pred: (ev: typeof received[number]) => boolean) => {
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline) {
        const hit = received.find(pred);
        if (hit) return hit;
        await new Promise((r) => setTimeout(r, 25));
      }
      throw new Error(`timeout waiting SSE event; received=${JSON.stringify(received)}`);
    };

    try {
      const hotFile = join(transDir, 'hot_demo.js');
      writeFileSync(
        hotFile,
        `(() => { window.__coopanionRegisterTransition({ id: 'hot_demo', weight: 10, scenes: ['transfer'], dispose() {} }); })();`,
      );
      ctl.invalidateManifest();

      const upsertEv = await waitForEvent(
        (ev) => ev.action === 'reload-scripts' && Boolean(ev.changes?.some((c) => c.op === 'upsert' && c.file === 'hot_demo.js')),
      );
      assert.equal(upsertEv.changes?.[0]?.kind, 'transitions');

      rmSync(hotFile, { force: true });
      ctl.invalidateManifest();

      const removeEv = await waitForEvent(
        (ev) => ev.action === 'reload-scripts' && Boolean(ev.changes?.some((c) => c.op === 'remove' && c.file === 'hot_demo.js')),
      );
      assert.equal(removeEv.changes?.[0]?.kind, 'transitions');

      const transJs = await (await fetch(`http://127.0.0.1:${port}/edge/pet-transition.js`)).text();
      assert.ok(transJs.includes('disposeEffectIdsForFile') && !transJs.includes('new EventSource'));
      const fxBusJs = await (await fetch(`http://127.0.0.1:${port}/edge/core/fx-bus.js`)).text();
      assert.ok(fxBusJs.includes('reload-scripts') && fxBusJs.includes('new EventSource'));
      const fxCoreJs = await (await fetch(`http://127.0.0.1:${port}/edge/core/fx-core.js`)).text();
      assert.ok(fxCoreJs.includes('registerEngine'));
      const fxCaptureJs = await (await fetch(`http://127.0.0.1:${port}/edge/core/fx-capture.js`)).text();
      assert.ok(fxCaptureJs.includes('capturePetBitmap'));
      assert.ok(fxCaptureJs.includes('coopanion-edge-snap-hide') && !fxCaptureJs.includes('petHost.hideFromCapture'));
      const gl2Js = await (await fetch(`http://127.0.0.1:${port}/edge/engines/webgl2.js`)).text();
      assert.ok(
        gl2Js.includes('createProgram')
          && gl2Js.includes('createTextureFromBitmap')
          && gl2Js.includes('releaseOwner')
          && gl2Js.includes('beforePass')
          && gl2Js.includes('setBlend'),
      );
      const c2dJs = await (await fetch(`http://127.0.0.1:${port}/edge/engines/canvas2d.js`)).text();
      assert.ok(
        c2dJs.includes('ensureReady')
          && c2dJs.includes('clearRects')
          && !c2dJs.includes('requestAnimationFrame')
          && c2dJs.includes("registerEngine('2d'"),
      );
      assert.ok(!gl2Js.includes('requestAnimationFrame') && gl2Js.includes('beginFrame'));
      const fxJs = await (await fetch(`http://127.0.0.1:${port}/edge/pet-effects.js`)).text();
      assert.ok(fxJs.includes('applyHotChange') && fxJs.includes('submitPass') && fxJs.includes('params'));

      // 验证 /pet HTML 自动按 core/fx-*.js -> engines/* -> pet-transition -> pet-effects 顺序注入
      const petHtml = await (await fetch(`http://127.0.0.1:${port}/pet`)).text();
      const iCore = petHtml.indexOf('/edge/core/fx-core.js');
      const iCanvas = petHtml.indexOf('/edge/core/fx-canvas.js');
      const iCapture = petHtml.indexOf('/edge/core/fx-capture.js');
      const iSched = petHtml.indexOf('/edge/core/fx-scheduler.js');
      const iBus = petHtml.indexOf('/edge/core/fx-bus.js');
      const iGl2 = petHtml.indexOf('/edge/engines/webgl2.js');
      const iTrans = petHtml.indexOf('/edge/pet-transition.js');
      const iEffects = petHtml.indexOf('/edge/pet-effects.js');
      assert.ok(iCore > 0 && iCanvas > iCore && iCapture > iCanvas && iSched > iCapture && iBus > iSched && iGl2 > iBus && iTrans > iGl2 && iEffects > iTrans);

      // 验证插件自带 fx/effects/ 目录自动发现 + host.petFx 参数化透传
      const pluginFxDir = join(tmpDir, 'plugin-recycle', 'fx');
      mkdirSync(join(pluginFxDir, 'effects'), { recursive: true });
      writeFileSync(
        join(pluginFxDir, 'effects', 'recycle_fireball.js'),
        `(() => { window.__coopanionRegisterEffect({ id: 'recycle_fireball', play(c) {} }); })();`,
      );
      ctl.addExtraFxDir(pluginFxDir);
      await waitForEvent(
        (ev) => ev.action === 'reload-scripts' && Boolean(ev.changes?.some((c) => c.kind === 'effects' && c.op === 'upsert' && c.file === 'recycle_fireball.js')),
      );
      const fxHost = new PetFxHost({
        deviceId: 'test-dev',
        playEffect: (opts) => ctl.playFx(opts),
        stopEffect: (runId) => ctl.dispatchFx({ op: 'stop', id: runId }),
        listEffects: () => ctl.listEffectIds(),
      });
      const petFx = fxHost.scope('world:recycle-test');
      assert.ok(petFx.listEffects().includes('recycle_fireball'));
      const playRes = await petFx.play({ effectId: 'recycle_fireball', x: 0.65, y: 0.85, params: { fileName: 'old.zip', power: 2 } });
      assert.equal(playRes.ok, true);
      const fxEv = await waitForEvent((ev) => ev.action === 'fx' && (ev as { cmd?: { effectId?: string } }).cmd?.effectId === 'recycle_fireball');
      assert.equal((fxEv as { cmd?: { params?: { fileName?: string } } }).cmd?.params?.fileName, 'old.zip');
    } finally {
      sseAc.abort();
      await pump;
      ctl.detach();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('fuses select-effect runId preheat and protects single-pet presence during 3-device transfers', async () => {
    const hub = new RemoteHubWorld({
      config: {
        enabled: true,
        edgeHost: '127.0.0.1',
        edgePort: 0,
        reconnectGraceMs: 5000,
        toolReconnectWaitMs: 1000,
        toolTimeoutMs: 5000,
        outputRouting: 'follow-input',
        petPresenceMode: 'single',
      },
    });
    await hub.start(new FakeHost());
    cleanups.push(() => hub.stop());
    const port = hub.gateway.getPort();

    const tokA = hub.issuePairingToken('PC-A').token;
    const tokB = hub.issuePairingToken('Phone-B').token;
    const tokC = hub.issuePairingToken('Tablet-C').token;

    const observedA: Array<Record<string, unknown>> = [];
    const observedB: Array<Record<string, unknown>> = [];
    const observedC: Array<Record<string, unknown>> = [];
    let releaseExitA: (() => void) | undefined;
    const exitAStarted = new Promise<void>((resolve) => {
      releaseExitA = resolve;
    });
    let allowExitFinish: (() => void) | undefined;
    const exitAGate = new Promise<void>((resolve) => {
      allowExitFinish = resolve;
    });

    const connectDev = async (
      token: string,
      deviceId: string,
      alias: string,
      log: Array<Record<string, unknown>>,
      onTransfer: (ws: WebSocket, msg: Record<string, unknown>) => void,
    ) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/edge/ws`, { headers: { authorization: `Bearer ${token}` } });
      cleanups.push(() => { try { ws.close(); } catch { /* ignore */ } });
      await new Promise<void>((resolve, reject) => {
        ws.once('open', () => resolve());
        ws.once('error', reject);
      });
      let welcomed = false;
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
        if (msg.type === 'server.welcome') welcomed = true;
        if (msg.type === 'fx.choreography' || msg.type === 'pet.presence') {
          log.push(msg);
          onTransfer(ws, msg);
        }
      });
      ws.send(JSON.stringify({
        type: 'client.hello',
        protocolVersion: 4,
        deviceId,
        deviceAlias: alias,
        pairingToken: token,
        platform: 'win32',
        worlds: [{ worldId: 'desktop-pet', label: '桌宠', tools: [] }],
        packIds: [],
        transitionManifest: [{ id: 'celestial_symphony', weight: 10, scenes: ['transfer'], syncMode: 'parallel', durationMs: 600, supported: true }],
      }));
      await waitUntil(() => welcomed, 2000);
      return ws;
    };

    await connectDev(tokA, 'dev-a', 'PC-A', observedA, (ws, msg) => {
      if (msg.type === 'pet.presence') {
        ws.send(JSON.stringify({ type: 'pet.presence_ack', requestId: msg.requestId, ok: true }));
        return;
      }
      if (msg.mode === 'select') {
        ws.send(JSON.stringify({
          type: 'fx.choreography_ack',
          requestId: msg.requestId,
          ok: true,
          effectId: 'celestial_symphony',
          syncMode: 'parallel',
          durationMs: 600,
        }));
        return;
      }
      if (msg.mode === 'run') {
        releaseExitA?.();
        void exitAGate.then(() => {
          ws.send(JSON.stringify({ type: 'fx.choreography_ack', requestId: msg.requestId, ok: true }));
        });
        return;
      }
      ws.send(JSON.stringify({ type: 'fx.choreography_ack', requestId: msg.requestId, ok: true }));
    });

    await connectDev(tokB, 'dev-b', 'Phone-B', observedB, (ws, msg) => {
      if (msg.type === 'pet.presence') {
        ws.send(JSON.stringify({ type: 'pet.presence_ack', requestId: msg.requestId, ok: true }));
      } else {
        ws.send(JSON.stringify({ type: 'fx.choreography_ack', requestId: msg.requestId, ok: true }));
      }
    });

    // 启动 A -> B 并行编排，在 run 进行中让第三台设备 C 上线，验证不会抢占活跃桌宠且 C 收到 hide
    const movePromise = hub.movePetToDevice('dev-b', { effectId: 'celestial_symphony' });
    await exitAStarted;

    await connectDev(tokC, 'dev-c', 'Tablet-C', observedC, (ws, msg) => {
      ws.send(JSON.stringify({ type: 'pet.presence_ack', requestId: msg.requestId, ok: true }));
    });
    await waitUntil(() => observedC.some((m) => m.type === 'pet.presence' && m.visible === false), 1500);
    assert.equal(observedC.some((m) => m.type === 'pet.presence' && m.visible === true), false);

    allowExitFinish?.();
    const moveRes = await movePromise;
    assert.equal(moveRes.ok, true);

    // 验证 select 与 run 共享同一个 runId
    const selCmd = observedA.find((m) => m.type === 'fx.choreography' && m.mode === 'select');
    const runCmd = observedA.find((m) => m.type === 'fx.choreography' && m.mode === 'run');
    assert.equal(typeof selCmd?.runId, 'string');
    assert.equal(runCmd?.runId, selCmd?.runId);
  });

  it('setPetFxMode keeps hidden desktop pet hidden and only reloads visible window', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'coopanion-fx-mode-'));
    cleanups.push(() => rmSync(tmpDir, { recursive: true, force: true }));
    const state = await loadOrCreateEdgeStateAsync(tmpDir);
    const calls: string[] = [];
    let petStatus = { connected: true, inWindow: true, onDesktop: false };

    const host = new DesktopPetHost({
      dataDir: tmpDir,
      state,
      proxyHost: {
        mountWorld: async () => {},
        unmountWorld: async () => {},
      } as unknown as ProxyWorldHost,
      getLanguage: () => 'zh',
      isConnected: () => false,
      isGuideRunning: () => false,
      shouldMount: true,
      persistState: async () => {},
      pushLog: () => {},
      scheduleCapabilitiesUpdate: () => {},
      triggerGuide: async () => {},
    });

    (host as unknown as { world: Record<string, unknown> }).world = {
      petState: () => petStatus,
      webUi: () => ({
        invoke: async (_panel: string, method: string) => {
          calls.push(method);
          return petStatus;
        },
      }),
    };

    // 1. 桌宠已隐藏但后台窗口存活：关闭旧隐藏窗，绝不调用 openWindow 弹出来
    await host.setPetFxMode('2d');
    assert.deepEqual(calls, ['closeWindow']);

    // 2. 单宠已移至其他设备（无窗口进程）：静默生效，完全不触碰窗口
    calls.length = 0;
    petStatus = { connected: false, inWindow: false, onDesktop: false };
    await host.setPetFxMode('off');
    assert.deepEqual(calls, []);

    // 3. 桌宠正在桌面显示：原地 closeWindow -> openWindow 重载生效
    calls.length = 0;
    petStatus = { connected: true, inWindow: true, onDesktop: true };
    await host.setPetFxMode('full');
    assert.deepEqual(calls, ['closeWindow', 'openWindow']);

    // 4. restart() 统一走 mount({ openWindow: false })，仅在重启前处于桌面显示态时经 summonPet 播传送入场
    const mountOpts: Array<{ openWindow?: boolean } | undefined> = [];
    const summonCalls: Array<{ source: string; withEffect?: boolean }> = [];
    (host as unknown as { mount: (opts?: { openWindow?: boolean }) => Promise<void> }).mount = async (opts) => {
      mountOpts.push(opts);
      (host as unknown as { world: Record<string, unknown> }).world = { petState: () => petStatus };
    };
    (host as unknown as { summonPet: (spec: { source: string; withEffect?: boolean }) => Promise<{ ok: boolean }> }).summonPet = async (spec) => {
      summonCalls.push({ source: spec.source, withEffect: spec.withEffect });
      return { ok: true };
    };
    petStatus = { connected: true, inWindow: true, onDesktop: false };
    await host.restart();
    assert.deepEqual(mountOpts, [{ openWindow: false }]);
    assert.deepEqual(summonCalls, []);

    mountOpts.length = 0;
    summonCalls.length = 0;
    petStatus = { connected: true, inWindow: true, onDesktop: true };
    (host as unknown as { world: Record<string, unknown> }).world = { petState: () => ({ connected: true, inWindow: true, onDesktop: true }) };
    await host.restart();
    assert.deepEqual(mountOpts, [{ openWindow: false }]);
    assert.deepEqual(summonCalls, [{ source: 'local_boot', withEffect: true }]);
  });

  it('supports easterEgg transition field and live toggle (skips random, allows explicit)', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'coopanion-easter-egg-'));
    cleanups.push(() => rmSync(tmpDir, { recursive: true, force: true }));
    const transDir = join(tmpDir, 'fx', 'transitions');
    mkdirSync(transDir, { recursive: true });
    writeFileSync(
      join(transDir, 'egg_test.js'),
      `(() => {
        const COMMON = { scenes: ['transfer'], syncMode: 'parallel', weight: 100, easterEgg: true };
        window.__coopanionRegisterTransition({ ...COMMON, id: 'egg_ritual', name: '彩蛋测试' });
        window.__coopanionRegisterTransition({ id: 'normal_hop', name: '普通测试', scenes: ['transfer'], weight: 10 });
      })();`,
      'utf8',
    );

    const parsed = parseStaticTransitionMetas(readFileSync(join(transDir, 'egg_test.js'), 'utf8'));
    assert.equal(parsed.find((e) => e.id === 'egg_ritual')?.easterEgg, true);
    assert.equal(parsed.find((e) => e.id === 'normal_hop')?.easterEgg, undefined);

    const ctl = new PetTransitionController(tmpDir);
    const eggOn = ctl.getTransitionManifest().find((e) => e.id === 'egg_ritual');
    assert.equal(eggOn?.weight, 100);
    assert.equal(eggOn?.easterEgg, true);

    ctl.setEasterEggEnabled(false);
    const eggOff = ctl.getTransitionManifest().find((e) => e.id === 'egg_ritual');
    assert.equal(eggOff?.weight, 0);
    assert.equal(eggOff?.easterEgg, true);

    // 限制候选池为 egg_ritual + normal_hop：关闭彩蛋时随机抽选必不中彩蛋，但显式指定允许命中
    for (let i = 0; i < 8; i += 1) {
      const picked = await ctl.selectEffect({ peerEffectIds: ['egg_ritual', 'normal_hop'] });
      assert.equal(picked.effectId, 'normal_hop');
    }
    const explicit = await ctl.selectEffect({
      peerEffectIds: ['egg_ritual', 'normal_hop'],
      effectId: 'egg_ritual',
    });
    assert.equal(explicit.effectId, 'egg_ritual');
  });

  it('DesktopPetHost.getCurrentAppearance extracts figure/look from PetSkin object and sounds.volume', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'coopanion-appearance-'));
    cleanups.push(() => rmSync(tmpDir, { recursive: true, force: true }));
    const state = await loadOrCreateEdgeStateAsync(tmpDir);
    state.localWorldConfigs['desktop-pet'] = {
      skin: {
        figure: 'kitten',
        scheme: 'chatgpt',
        palette: 'mint',
        head: 'none',
        colors: { head: { main: 'body', acc: 'eye' } },
      },
      looks: [],
      sound: true,
      sounds: { volume: 65, move: true },
      window: { hideFromCapture: true },
    };

    const host = new DesktopPetHost({
      dataDir: tmpDir,
      state,
      proxyHost: {
        mountWorld: async () => {},
        unmountWorld: async () => {},
      } as unknown as ProxyWorldHost,
      getLanguage: () => 'zh',
      isConnected: () => false,
      isGuideRunning: () => false,
      shouldMount: false,
      persistState: async () => {},
      pushLog: () => {},
      scheduleCapabilitiesUpdate: () => {},
      triggerGuide: async () => {},
    });

    // 1. 未挂载时可回退读取 state.localWorldConfigs['desktop-pet'] 中的 PetSkin 对象与 sounds.volume
    const fromState = host.getCurrentAppearance();
    assert.equal(fromState.figure, 'kitten');
    assert.deepEqual(fromState.look, {
      scheme: 'chatgpt',
      palette: 'mint',
      head: 'none',
      colors: { head: { main: 'body', acc: 'eye' } },
    });
    assert.equal(fromState.soundEnabled, true);
    assert.equal(fromState.soundVolume, 0.65);
    assert.equal(fromState.hideFromCapture, true);

    // 2. 挂载后实时读取 this.cfg，验证切换形象、音量为 0 及云端同步更新
    (host as unknown as { cfg: Record<string, unknown> }).cfg = {
      skin: { figure: 'whale', scheme: 'original', palette: 'ocean' },
      looks: [],
      sound: false,
      sounds: { volume: 0 },
      window: { hideFromCapture: false },
    };
    const fromCfg = host.getCurrentAppearance();
    assert.equal(fromCfg.figure, 'whale');
    assert.deepEqual(fromCfg.look, { scheme: 'original', palette: 'ocean' });
    assert.equal(fromCfg.soundEnabled, false);
    assert.equal(fromCfg.soundVolume, 0);
    assert.equal(fromCfg.hideFromCapture, false);

    // 3. 仅保留标准 sounds.volume，缺省回退默认音量 0.85
  });

  it('supports Phase 1 LAN v2 AES-256-GCM encryption, concurrent single-frame binary, key revocation, PeerChannel RPC/broadcast, and Hub relay limits', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'coopanion-phase1-'));
    cleanups.push(() => rmSync(tmpDir, { recursive: true, force: true }));

    // 1) LAN v2 AES-256-GCM + 并发单帧二进制零串帧 + key_revoke 立即断连
    const receivedBins: Array<{ idx: number; body: string }> = [];
    const lanA = new LanDirectTransport({ deviceId: 'dev-a', allowLoopbackForTest: true, probeTimeoutMs: 300 });
    const lanB = new LanDirectTransport({
      deviceId: 'dev-b',
      allowLoopbackForTest: true,
      probeTimeoutMs: 300,
      onBinary: (_from, meta, data) => {
        receivedBins.push({ idx: Number(meta.idx), body: Buffer.from(data).toString('utf8') });
      },
    });
    assert.equal(await lanA.start(), true);
    assert.equal(await lanB.start(), true);
    cleanups.push(() => lanA.stop());
    cleanups.push(() => lanB.stop());

    const keyMaterial = {
      keyId: 'pair_key_test_1',
      sessionKeyBase64: Buffer.alloc(32, 0x5a).toString('base64'),
      expiresAt: Date.now() + 24 * 60 * 60 * 1000,
    };
    lanB.registerSessionKey('dev-a', keyMaterial);
    const connected = await lanA.ensurePeerConnected({ deviceId: 'dev-b', endpoints: lanB.getEndpoints(), ...keyMaterial }, 'sess_enc');
    assert.equal(connected, true);
    assert.equal(lanA.isPeerConnected('dev-b'), true);

    // 连续并发发送 20 个不同长度的二进制帧，验证单帧封包 + AES-GCM 不串帧不乱序
    for (let i = 0; i < 20; i++) {
      const payload = `frame-${i}-${'x'.repeat((i + 1) * 17)}`;
      assert.equal(lanA.sendBinary('dev-b', { idx: i }, Buffer.from(payload), 1), true);
    }
    await waitUntil(() => receivedBins.length === 20, 3000);
    for (let i = 0; i < 20; i++) {
      assert.equal(receivedBins[i]?.idx, i);
      assert.equal(receivedBins[i]?.body, `frame-${i}-${'x'.repeat((i + 1) * 17)}`);
    }

    // 吊销会话密钥后连接立即断开
    lanA.revokePeerSessionKey({ deviceId: 'dev-b', keyId: keyMaterial.keyId });
    assert.equal(lanA.isPeerConnected('dev-b'), false);
    await waitUntil(() => !lanB.isPeerConnected('dev-a'), 1500);

    // 2) PeerChannel RPC (request/handleRequest) + broadcastSignal/broadcastBlob + CHUNK_MISMATCH
    const lanC = new LanDirectTransport({ deviceId: 'dev-c', allowLoopbackForTest: true, probeTimeoutMs: 300 });
    const lanD = new LanDirectTransport({ deviceId: 'dev-d', allowLoopbackForTest: true, probeTimeoutMs: 300 });
    assert.equal(await lanC.start(), true);
    assert.equal(await lanD.start(), true);
    cleanups.push(() => lanC.stop());
    cleanups.push(() => lanD.stop());

    const chanC = new PeerChannel({
      deviceId: 'dev-c',
      dataDir: join(tmpDir, 'c'),
      lanDirect: lanC,
      sendToHub: () => false,
      isHubConnected: () => false,
    });
    const chanD = new PeerChannel({
      deviceId: 'dev-d',
      dataDir: join(tmpDir, 'd'),
      lanDirect: lanD,
      sendToHub: () => false,
      isHubConnected: () => false,
    });
    cleanups.push(() => {
      chanC.stop();
      chanD.stop();
    });

    lanD.registerSessionKey('dev-c', keyMaterial);
    assert.equal(await lanC.ensurePeerConnected({ deviceId: 'dev-d', endpoints: lanD.getEndpoints(), ...keyMaterial }, 'sess_rpc'), true);

    const pluginC = chanC.scope('my_plugin');
    const pluginD = chanD.scope('my_plugin');
    pluginD.handleRequest('sum', async (req) => {
      const p = req.payload as { a: number; b: number };
      return { total: p.a + p.b, from: req.fromDeviceId };
    });

    const rpcOk = await pluginC.request<{ total: number; from: string }>('dev-d', 'sum', { a: 19, b: 23 }, { allowCloudFallback: false });
    assert.equal(rpcOk.ok, true);
    assert.equal(rpcOk.via, 'lan');
    assert.deepEqual(rpcOk.data, { total: 42, from: 'dev-c' });

    const rpcMissing = await pluginC.request('dev-d', 'unknown_method', {}, { allowCloudFallback: false });
    assert.equal(rpcMissing.ok, false);
    assert.equal(rpcMissing.code, 'METHOD_NOT_FOUND');

    const bcSignals: unknown[] = [];
    const bcBlobs: string[] = [];
    pluginD.onSignal((ev) => { bcSignals.push(ev.payload); });
    pluginD.onBlob((ev) => { bcBlobs.push(readFileSync(ev.tempFilePath, 'utf8')); });

    const bcSigRes = await pluginC.broadcastSignal('ping_all', { n: 7 }, { targetDeviceIds: ['dev-d'], allowCloudFallback: false });
    assert.equal(bcSigRes['dev-d']?.ok, true);
    const bcBlobRes = await pluginC.broadcastBlob({ name: 'a.bin' }, Buffer.from('broadcast-ok'), { targetDeviceIds: ['dev-d'], allowCloudFallback: false });
    assert.equal(bcBlobRes['dev-d']?.ok, true);
    await waitUntil(() => bcSignals.length === 1 && bcBlobs.length === 1, 2000);
    assert.deepEqual(bcSignals[0], { n: 7 });
    assert.equal(bcBlobs[0], 'broadcast-ok');

    // 乱序 chunk 必须触发 CHUNK_MISMATCH 拒绝
    const hubAborts: Array<{ transferId: string; reason?: string }> = [];
    const chanStrict = new PeerChannel({
      deviceId: 'dev-strict',
      dataDir: join(tmpDir, 'strict'),
      sendToHub: (msg) => {
        if (msg.type === 'peer.relay_abort') hubAborts.push({ transferId: msg.transferId, reason: msg.reason });
        return true;
      },
      isHubConnected: () => true,
    });
    cleanups.push(() => chanStrict.stop());
    chanStrict.scope('strict_svc').onBlob(() => {});
    chanStrict.handleHubMessage({
      type: 'peer.relay_chunk',
      fromDeviceId: 'dev-sender',
      transferId: 'xfer_bad_order',
      service: 'strict_svc',
      meta: {},
      chunkIndex: 1,
      totalChunks: 2,
      totalBytes: 8,
      dataBase64: Buffer.from('abcd').toString('base64'),
    });
    assert.equal(hubAborts.length, 1);
    assert.equal(hubAborts[0]?.transferId, 'xfer_bad_order');
    assert.equal(hubAborts[0]?.reason, 'CHUNK_MISMATCH');

    // 3) HubPeerRelay: 24h 会话密钥签发 + revokePairingToken 广播 peer.key_revoke + relay_chunk 限流
    const hubDir = join(tmpDir, 'hub');
    mkdirSync(hubDir, { recursive: true });
    const hub = new RemoteHubWorld({
      dataDir: hubDir,
      config: { edgePort: 0 },
    });
    const fakeHost = new FakeHost();
    await hub.start(fakeHost);
    cleanups.push(() => hub.stop());

    const edgePort = hub.gateway.getPort();
    const tok1 = hub.issuePairingToken('Edge-One', 'hub-dev-1').token;
    const tok2 = hub.issuePairingToken('Edge-Two', 'hub-dev-2').token;

    const msgs1: Array<Record<string, unknown>> = [];
    const ws1 = new EdgeWsClient({
      hubWsUrl: `ws://127.0.0.1:${edgePort}/edge/ws`,
      hubHttpUrl: `http://127.0.0.1:${edgePort}`,
      pairingToken: tok1,
      deviceId: 'hub-dev-1',
      deviceAlias: 'Edge-One',
      outbox: new WalOutbox({ filePath: join(tmpDir, 'outbox1.jsonl') }),
      collectWorlds: async () => [],
      getLanEndpoints: () => [{ ip: '192.168.1.11', port: 41001 }],
      onMessage: (m) => { msgs1.push(m as unknown as Record<string, unknown>); },
    });
    const ws2 = new EdgeWsClient({
      hubWsUrl: `ws://127.0.0.1:${edgePort}/edge/ws`,
      hubHttpUrl: `http://127.0.0.1:${edgePort}`,
      pairingToken: tok2,
      deviceId: 'hub-dev-2',
      deviceAlias: 'Edge-Two',
      outbox: new WalOutbox({ filePath: join(tmpDir, 'outbox2.jsonl') }),
      collectWorlds: async () => [],
      getLanEndpoints: () => [{ ip: '192.168.1.12', port: 41002 }],
      onMessage: () => {},
    });
    cleanups.push(() => {
      ws1.stop();
      ws2.stop();
    });
    ws1.start();
    ws2.start();
    await waitUntil(() => ws1.isConnected() && ws2.isConnected(), 3000);

    // 请求 LAN 会话票据，验证下发 24h 会话密钥材料
    ws1.send({ type: 'peer.lan_session_req', requestId: 'req_k1', targetDeviceId: 'hub-dev-2' });
    await waitUntil(
      () => msgs1.some((m) => m.type === 'peer.lan_session_res' && m.requestId === 'req_k1'),
      2000,
    );
    const lanSessRes = msgs1.find((m) => m.type === 'peer.lan_session_res' && m.requestId === 'req_k1') as {
      ok?: boolean;
      peer?: { keyId?: string; sessionKeyBase64?: string; expiresAt?: number };
    };
    assert.equal(lanSessRes.ok, true);
    assert.ok(lanSessRes.peer?.keyId && lanSessRes.peer?.sessionKeyBase64 && (lanSessRes.peer?.expiresAt ?? 0) > Date.now());

    // 超限 peer.relay_chunk (>2MB) 必须触发 RELAY_LIMIT_EXCEEDED
    ws1.send({
      type: 'peer.relay_chunk',
      targetDeviceId: 'hub-dev-2',
      transferId: 'xfer_too_big',
      service: 'test',
      meta: {},
      chunkIndex: 0,
      totalChunks: 1,
      totalBytes: 3 * 1024 * 1024,
      dataBase64: 'A'.repeat(2 * 1024 * 1024 + 64),
    });
    await waitUntil(
      () => msgs1.some((m) => m.type === 'peer.relay_abort' && m.transferId === 'xfer_too_big'),
      2000,
    );
    const limitAbort = msgs1.find((m) => m.type === 'peer.relay_abort' && m.transferId === 'xfer_too_big') as { reason?: string };
    assert.equal(limitAbort.reason, 'RELAY_LIMIT_EXCEEDED');

    // 吊销 hub-dev-2 配对令牌 -> hub-dev-1 必须收到 peer.key_revoke
    const revoked = hub.revokePairingToken(tok2);
    assert.equal(revoked, true);
    await waitUntil(
      () => msgs1.some((m) => m.type === 'peer.key_revoke' && m.deviceId === 'hub-dev-2'),
      2000,
    );
    const revokeMsg = msgs1.find((m) => m.type === 'peer.key_revoke' && m.deviceId === 'hub-dev-2') as { keyId?: string };
    assert.equal(revokeMsg.keyId, lanSessRes.peer?.keyId);
  });

  it('supports Phase 2 PetFxHost scoped isolation, 3-tier visibility, schema-free 16KB event bus, pet control lock, and keepWindowAlive transitions', () => {
    const dispatched: Array<Record<string, unknown>> = [];
    const keepAliveChanges: boolean[] = [];
    const fxHost = new PetFxHost({
      deviceId: 'dev-pc-1',
      dispatchToRenderer: (cmd) => { dispatched.push(cmd); },
      onKeepWindowAliveChanged: (v) => { keepAliveChanges.push(v); },
    });

    const pluginA = fxHost.scope('world:farm');
    const pluginB = fxHost.scope('world:water-gun');

    // 1) 三档可见性：ghost 隐身 / solid 匿名占位 / semantic 暴露完整元数据
    pluginA.upsertScene({
      sceneId: 'clock_hud',
      effectId: 'clock',
      visibility: 'ghost',
      layout: { x: 10, y: 10, width: 80, height: 30 },
    });
    pluginA.upsertScene({
      sceneId: 'box_solid',
      effectId: 'crate',
      visibility: 'solid',
      collider: { x: 100, y: 200, w: 60, h: 60 },
    });
    pluginA.upsertScene({
      sceneId: 'pond_semantic',
      effectId: 'pond',
      visibility: 'semantic',
      keepWindowAlive: true,
      asWindow: true,
      kind: 'water_pool',
      label: '小池塘',
      tags: ['water', 'fish'],
      collider: { x: 300, y: 400, w: 180, h: 90 },
    });

    const visible = pluginB.listScenes();
    assert.equal(visible.length, 2);
    const solid = visible.find((s) => s.sceneId === 'box_solid');
    assert.equal(solid?.visibility, 'solid');
    assert.equal('ownerId' in (solid ?? {}), false);
    const sem = visible.find((s) => s.sceneId === 'pond_semantic');
    assert.equal(sem?.visibility, 'semantic');
    if (sem && sem.visibility === 'semantic') {
      assert.equal(sem.ownerId, 'world:farm');
      assert.deepEqual(sem.tags, ['water', 'fish']);
    }
    assert.deepEqual(keepAliveChanges, [true]);

    // 2) 跨插件越权修改必须被拒绝
    assert.equal(pluginB.patchScene('pond_semantic', { state: { hacked: true } }), null);
    assert.equal(pluginB.removeScene('pond_semantic'), false);

    // 3) 无 Schema 透明事件总线：允许任意物理/黑洞自定义 JSON，拒绝 ghost 与 >16KB 负载
    const receivedEvents: Array<{ sceneId: string; type: string; payload: unknown }> = [];
    pluginA.onSceneEvent((ev) => {
      receivedEvents.push({ sceneId: ev.sceneId, type: ev.type, payload: ev.payload });
    });

    const ghostRes = pluginB.emitSceneEvent('clock_hud', 'hit', { power: 5 });
    assert.equal(ghostRes.ok, false);
    assert.equal(ghostRes.code, 'GHOST_SCENE');

    const bigRes = pluginB.emitSceneEvent('pond_semantic', 'blackhole', { blob: 'x'.repeat(17 * 1024) });
    assert.equal(bigRes.ok, false);
    assert.equal(bigRes.code, 'PAYLOAD_TOO_LARGE');

    const okRes = pluginB.emitSceneEvent('pond_semantic', 'blackhole.pull', { mass: 999, radius: 320, center: [120, 240] });
    assert.equal(okRes.ok, true);
    assert.equal(receivedEvents.length, 1);
    assert.equal(receivedEvents[0]?.type, 'blackhole.pull');
    assert.deepEqual(receivedEvents[0]?.payload, { mass: 999, radius: 320, center: [120, 240] });

    // 4) 桌宠控制权互斥锁与非连续事件
    const petEvents: string[] = [];
    pluginB.onPetEvent('interrupted', (ev) => { petEvents.push(`${ev.type}:${ev.reason ?? ''}`); });
    assert.equal(pluginA.tryAcquirePetControl(5000), true);
    assert.equal(pluginB.tryAcquirePetControl(5000), false);
    assert.equal(pluginB.setPetOffset(10, 20), false);
    assert.equal(pluginA.setPetOffset(12, -8), true);
    assert.equal(fxHost.getPetState().offsetX, 12);
    fxHost.notifyPetLifecycleEvent('interrupted', { reason: 'user_drag' });
    assert.equal(fxHost.getPetState().controllerOwnerId, null);
    assert.deepEqual(petEvents, ['interrupted:user_drag']);

    // 5) 插件停用/卸载自动清理全部场景并触发 keepWindowAlive=false
    const cleared = fxHost.cleanupOwner('world:farm');
    assert.equal(cleared, 3);
    assert.equal(fxHost.hasKeepWindowAliveScenes(), false);
    assert.deepEqual(keepAliveChanges, [true, false]);
    assert.ok(dispatched.some((d) => d.op === 'scene-clear' && d.ownerId === 'world:farm'));
  });

  it('supports Phase 3.1 FxSyncService plugin namespace purge, _ephemeral LRU pull, and JS TOFU confirmation with 30-min memory trust', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'coopanion-phase31-'));
    cleanups.push(() => rmSync(tmpDir, { recursive: true, force: true }));
    const dirA = join(tmpDir, 'devA');
    const dirB = join(tmpDir, 'devB');
    mkdirSync(dirA, { recursive: true });
    mkdirSync(dirB, { recursive: true });

    const lanA = new LanDirectTransport({ deviceId: 'dev-p31-a', allowLoopbackForTest: true, probeTimeoutMs: 300 });
    const lanB = new LanDirectTransport({ deviceId: 'dev-p31-b', allowLoopbackForTest: true, probeTimeoutMs: 300 });
    assert.equal(await lanA.start(), true);
    assert.equal(await lanB.start(), true);
    cleanups.push(() => lanA.stop());
    cleanups.push(() => lanB.stop());

    const chanA = new PeerChannel({ deviceId: 'dev-p31-a', dataDir: dirA, lanDirect: lanA, sendToHub: () => false, isHubConnected: () => false });
    const chanB = new PeerChannel({ deviceId: 'dev-p31-b', dataDir: dirB, lanDirect: lanB, sendToHub: () => false, isHubConnected: () => false });
    cleanups.push(() => { chanA.stop(); chanB.stop(); });

    const keyP31 = { keyId: 'lk_p31', sessionKeyBase64: Buffer.alloc(32, 0x33).toString('base64'), expiresAt: Date.now() + 60_000 };
    lanB.registerSessionKey('dev-p31-a', keyP31);
    assert.equal(await lanA.ensurePeerConnected({ deviceId: 'dev-p31-b', endpoints: lanB.getEndpoints(), ...keyP31 }, 'sess_p31'), true);

    const stagedReviews: string[] = [];
    const fxA = new FxSyncService({ dataDir: dirA, peerChannel: chanA, ephemeralMaxFiles: 4 });
    const fxB = new FxSyncService({
      dataDir: dirB,
      peerChannel: chanB,
      requireJsTofu: true,
      onPendingJsReview: (r) => { stagedReviews.push(r.reviewId); },
      ephemeralMaxFiles: 4,
    });
    fxA.start();
    fxB.start();
    cleanups.push(() => { fxA.stop(); fxB.stop(); });

    // 1) _ephemeral/<sha256> 存储、按需补拉与 LRU 淘汰（上限 4 个）
    const eph = fxA.storeEphemeralAsset(Buffer.from('dynamic-photo-1'), 'png');
    const pulled = await fxB.pullEphemeralAsset('dev-p31-a', eph.sha256);
    assert.ok(pulled && existsSync(pulled));
    assert.equal(readFileSync(pulled, 'utf8'), 'dynamic-photo-1');
    for (let i = 0; i < 6; i++) {
      fxA.storeEphemeralAsset(Buffer.from(`lru-item-${i}`), 'png');
    }

    // 2) 插件只读 fx/ 命名空间注册与卸载清理
    const pluginSrcDir = join(tmpDir, 'plug-fx');
    mkdirSync(join(pluginSrcDir, 'effects'), { recursive: true });
    writeFileSync(join(pluginSrcDir, 'effects', 'sprout.js'), 'globalThis.__coopanionRegisterEffect({ id: "sprout" });', 'utf8');
    const ns = fxA.registerPluginFxDir('farm-world', pluginSrcDir);
    assert.equal(ns, 'p_farm-world');
    assert.equal(existsSync(join(dirA, 'fx', 'effects', 'p_farm-world', 'sprout.js')), true);
    await fxA.unregisterPluginFxDir('farm-world');
    assert.equal(existsSync(join(dirA, 'fx', 'effects', 'p_farm-world', 'sprout.js')), false);

    // 3) 可执行 .js TOFU 暂存确认 + 30 分钟内存信任窗口 + 撤销
    const jsBytes = Buffer.from('globalThis.__coopanionRegisterEffect({ id: "spark_v1" });', 'utf8');
    const sendRes1 = await chanA.scope('fx_sync').sendBlob(
      'dev-p31-b',
      { kind: 'effects', name: 'spark_v1.js', sha256: createHash('sha256').update(jsBytes).digest('hex'), mtimeMs: Date.now() },
      jsBytes,
      { allowCloudFallback: false },
    );
    assert.equal(sendRes1.ok, true);
    await waitUntil(() => stagedReviews.length === 1, 2000);
    assert.equal(existsSync(join(dirB, 'fx', 'effects', 'spark_v1.js')), false);

    assert.equal(fxB.approvePendingJs(stagedReviews[0], { trustDeviceMinutes: 30 }), true);
    assert.equal(existsSync(join(dirB, 'fx', 'effects', 'spark_v1.js')), true);
    assert.equal(fxB.isDeviceTrusted('dev-p31-a'), true);

    const jsBytes2 = Buffer.from('globalThis.__coopanionRegisterEffect({ id: "spark_v2" });', 'utf8');
    await chanA.scope('fx_sync').sendBlob(
      'dev-p31-b',
      { kind: 'effects', name: 'spark_v2.js', sha256: createHash('sha256').update(jsBytes2).digest('hex'), mtimeMs: Date.now() },
      jsBytes2,
      { allowCloudFallback: false },
    );
    await waitUntil(() => existsSync(join(dirB, 'fx', 'effects', 'spark_v2.js')), 2000);
    assert.equal(stagedReviews.length, 1);

    fxB.revokeDeviceTrust('dev-p31-a');
    assert.equal(fxB.isDeviceTrusted('dev-p31-a'), false);

    // 4) TOFU 拒绝持久化：拒绝后再次同步与重启均不重弹且不删对端，仅当对端改出新 SHA-256 才重新弹窗
    const rejectFileA = join(dirA, 'fx', 'effects', 'reject_once.js');
    mkdirSync(join(dirA, 'fx', 'effects'), { recursive: true });
    writeFileSync(rejectFileA, 'globalThis.__coopanionRegisterEffect({ id: "reject_v1" });', 'utf8');
    await fxA.syncWithPeer('dev-p31-b');
    await waitUntil(() => stagedReviews.length === 2, 2000);
    assert.equal(fxB.rejectPendingJs(stagedReviews[1]), true);
    assert.equal(existsSync(join(dirB, 'fx', 'effects', 'reject_once.js')), false);
    assert.equal(existsSync(rejectFileA), true);

    await fxA.syncWithPeer('dev-p31-b');
    await fxB.syncWithPeer('dev-p31-a');
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(stagedReviews.length, 2);
    assert.equal(fxB.listPendingJsReviews().length, 0);

    fxB.stop();
    const fxB2 = new FxSyncService({
      dataDir: dirB,
      peerChannel: chanB,
      requireJsTofu: true,
      onPendingJsReview: (r) => { stagedReviews.push(r.reviewId); },
      ephemeralMaxFiles: 4,
    });
    fxB2.start();
    cleanups.push(() => fxB2.stop());
    await fxA.syncWithPeer('dev-p31-b');
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(stagedReviews.length, 2);

    writeFileSync(rejectFileA, 'globalThis.__coopanionRegisterEffect({ id: "reject_v2" });', 'utf8');
    await fxA.syncWithPeer('dev-p31-b');
    await waitUntil(() => stagedReviews.length === 3, 2000);
    assert.equal(fxB2.listPendingJsReviews().length, 1);
  });

  it('supports Phase 3.2 SceneSyncService cross-device placement, monotonic rev, offline cache, cross-device scene events, and optional scene-sense plugin', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'coopanion-phase32-'));
    cleanups.push(() => rmSync(tmpDir, { recursive: true, force: true }));
    const dirA = join(tmpDir, 'devA');
    const dirB = join(tmpDir, 'devB');
    mkdirSync(dirA, { recursive: true });
    mkdirSync(dirB, { recursive: true });

    const lanA = new LanDirectTransport({ deviceId: 'dev-s-a', allowLoopbackForTest: true, probeTimeoutMs: 300 });
    const lanB = new LanDirectTransport({ deviceId: 'dev-s-b', allowLoopbackForTest: true, probeTimeoutMs: 300 });
    assert.equal(await lanA.start(), true);
    assert.equal(await lanB.start(), true);
    cleanups.push(() => lanA.stop());
    cleanups.push(() => lanB.stop());

    const chanA = new PeerChannel({ deviceId: 'dev-s-a', dataDir: dirA, lanDirect: lanA, sendToHub: () => false, isHubConnected: () => false });
    const chanB = new PeerChannel({ deviceId: 'dev-s-b', dataDir: dirB, lanDirect: lanB, sendToHub: () => false, isHubConnected: () => false });
    cleanups.push(() => { chanA.stop(); chanB.stop(); });

    const keyS32 = { keyId: 'lk_s32', sessionKeyBase64: Buffer.alloc(32, 0x34).toString('base64'), expiresAt: Date.now() + 60_000 };
    lanB.registerSessionKey('dev-s-a', keyS32);
    assert.equal(await lanA.ensurePeerConnected({ deviceId: 'dev-s-b', endpoints: lanB.getEndpoints(), ...keyS32 }, 'sess_s32'), true);

    let syncA!: SceneSyncService;
    let syncB!: SceneSyncService;
    const hostA = new PetFxHost({
      deviceId: 'dev-s-a',
      onSceneMutated: (op, payload) => { void syncA.handleLocalMutation(op, payload); },
      onRemoteSceneEvent: (env, targetDeviceId) => { void syncA.forwardSceneEvent(env, targetDeviceId); },
    });
    const hostB = new PetFxHost({
      deviceId: 'dev-s-b',
      onSceneMutated: (op, payload) => { void syncB.handleLocalMutation(op, payload); },
      onRemoteSceneEvent: (env, targetDeviceId) => { void syncB.forwardSceneEvent(env, targetDeviceId); },
    });

    syncA = new SceneSyncService({ deviceId: 'dev-s-a', dataDir: dirA, peerChannel: chanA, petFxHost: hostA });
    syncB = new SceneSyncService({ deviceId: 'dev-s-b', dataDir: dirB, peerChannel: chanB, petFxHost: hostB });
    syncA.start();
    syncB.start();
    cleanups.push(() => { syncA.stop(); syncB.stop(); });

    // 1) A 上创建指定投放给 dev-s-b 的语义场景，B 在后台无窗状态仍自动落盘 scenes-cache.json
    const farmA = hostA.scope('world:farm');
    const receivedOnA: Array<{ type: string; payload: unknown }> = [];
    farmA.onSceneEvent((ev) => { receivedOnA.push({ type: ev.type, payload: ev.payload }); });

    farmA.upsertScene({
      sceneId: 'garden_plot_1',
      effectId: 'garden',
      placement: { deviceId: 'dev-s-b' },
      anchor: 'viewport',
      visibility: 'semantic',
      kind: 'farm_plot',
      label: '胡萝卜菜地',
      tags: ['plant', 'water'],
      state: { stage: 2 },
    });

    await waitUntil(() => hostB.getScene('garden_plot_1')?.rev === 1, 2000);
    assert.equal(existsSync(join(dirB, 'scenes-cache.json')), true);

    // 2) B 端插件跨设备发送透明事件 -> 经 SceneSyncService 路由回 ownerDeviceId (dev-s-a)
    const waterB = hostB.scope('world:water-gun');
    const emitRes = waterB.emitSceneEvent('garden_plot_1', 'water_splash', { volume: 35, force: 12 });
    assert.equal(emitRes.ok, true);
    await waitUntil(() => receivedOnA.length === 1, 2000);
    assert.equal(receivedOnA[0]?.type, 'water_splash');
    assert.deepEqual(receivedOnA[0]?.payload, { volume: 35, force: 12 });

    // 3) 可选官方感知插件 scene-sense 消费 listScenes() 暴露单一 pet_look_around 工具
    const senseWorld = createSceneSenseWorld({ petFx: hostB.scope('world:scene-sense') });
    const tools = senseWorld.tools();
    assert.equal(tools.length, 1);
    assert.equal(tools[0]?.name, 'pet_look_around');
    const lookRaw = await tools[0].handler({ tag: 'plant' }, {} as never);
    const lookParsed = JSON.parse(String(lookRaw)) as { count: number; scenes: Array<{ sceneId: string }> };
    assert.equal(lookParsed.count, 1);
    assert.equal(lookParsed.scenes[0]?.sceneId, 'garden_plot_1');

    // 4) 重启冷启动后，离线只读缓存 scenes-cache.json 自动恢复到新的 PetFxHost
    const hostB2 = new PetFxHost({ deviceId: 'dev-s-b' });
    const syncB2 = new SceneSyncService({ deviceId: 'dev-s-b', dataDir: dirB, peerChannel: chanB, petFxHost: hostB2 });
    syncB2.start();
    cleanups.push(() => syncB2.stop());
    assert.equal(hostB2.getScene('garden_plot_1')?.label, '胡萝卜菜地');
  });

  it('supports Phase 4 offline UDP discovery with local PSK HMAC auth, rogue rejection, and zero-Hub encrypted LAN direct connection', async () => {
    const psk = 'coopanion-local-router-psk-2026';
    const gotSignals: Array<{ from: string; type: string; payload: unknown }> = [];
    const lanA = new LanDirectTransport({ deviceId: 'dev-off-a', allowLoopbackForTest: true, probeTimeoutMs: 300 });
    const lanB = new LanDirectTransport({
      deviceId: 'dev-off-b',
      allowLoopbackForTest: true,
      probeTimeoutMs: 300,
      onSignal: (from, type, payload) => { gotSignals.push({ from, type, payload }); },
    });
    assert.equal(await lanA.start(), true);
    assert.equal(await lanB.start(), true);
    cleanups.push(() => lanA.stop());
    cleanups.push(() => lanB.stop());

    const discA = new LanOfflineDiscovery({
      deviceId: 'dev-off-a',
      alias: 'Offline-A',
      psk,
      multicastAddress: '127.0.0.1',
      port: 0,
      getLanEndpoints: () => lanA.getEndpoints(),
    });
    const discB = new LanOfflineDiscovery({
      deviceId: 'dev-off-b',
      alias: 'Offline-B',
      psk,
      multicastAddress: '127.0.0.1',
      port: 0,
      getLanEndpoints: () => lanB.getEndpoints(),
    });
    const rogue = new LanOfflineDiscovery({
      deviceId: 'dev-rogue',
      alias: 'Rogue',
      psk: 'wrong-psk',
      multicastAddress: '127.0.0.1',
      port: 0,
      getLanEndpoints: () => [{ ip: '127.0.0.1', port: 59999 }],
    });
    assert.equal(await discA.start(), true);
    assert.equal(await discB.start(), true);
    assert.equal(await rogue.start(), true);
    cleanups.push(() => discA.stop());
    cleanups.push(() => discB.stop());
    cleanups.push(() => rogue.stop());

    // B 与 Rogue 均向 A 发送 UDP 信标：A 必须接收 B 且静默丢弃错误 PSK 的 Rogue
    discB.broadcastBeacon([{ host: '127.0.0.1', port: discA.getPort() }]);
    rogue.broadcastBeacon([{ host: '127.0.0.1', port: discA.getPort() }]);
    await waitUntil(() => discA.getDiscoveredPeers().some((p) => p.deviceId === 'dev-off-b'), 2000);
    assert.equal(discA.getDiscoveredPeers().some((p) => p.deviceId === 'dev-rogue'), false);

    // 零云端 Hub 参与：直接通过本地 PSK 派生离线加密会话票据建立 AES-256-GCM LAN 直连
    const ticket = discA.buildOfflinePeerTicket('dev-off-b');
    assert.ok(ticket);
    const keyB = deriveOfflinePskSessionKey(psk, 'dev-off-b', 'dev-off-a');
    lanB.registerSessionKey('dev-off-a', keyB);

    const ok = await lanA.ensurePeerConnected(ticket.peer, ticket.sessionId);
    assert.equal(ok, true);
    assert.equal(lanA.sendSignal('dev-off-b', 'offline.ping', { mode: 'psk-direct' }, 0), true);
    await waitUntil(() => gotSignals.length === 1, 2000);
    assert.equal(gotSignals[0]?.type, 'offline.ping');
    assert.deepEqual(gotSignals[0]?.payload, { mode: 'psk-direct' });
  });

  it('P0: Hub rejects mismatched protocolVersion with PROTOCOL_UNSUPPORTED and EdgeWsClient stops reconnecting', async () => {
    const hub = new RemoteHubWorld({ config: { edgeHost: '127.0.0.1', edgePort: 0 } });
    const fakeHost = new FakeHost();
    await hub.start(fakeHost);
    cleanups.push(async () => {
      await hub.stop();
    });

    const port = hub.gateway.getPort();
    const pairing = hub.issuePairingToken('proto-check');

    // 1. Raw client sending wrong protocolVersion gets server.error(PROTOCOL_UNSUPPORTED) + close 4003
    const rawResult = await new Promise<{ code?: string; closeCode: number }>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/edge/ws`, {
        headers: { Authorization: `Bearer ${pairing.token}` },
      });
      let errorCode: string | undefined;
      const timer = setTimeout(() => reject(new Error('timeout waiting for protocol rejection')), 3000);
      ws.on('open', () => {
        ws.send(
          JSON.stringify({
            type: 'client.hello',
            protocolVersion: 999,
            deviceId: 'dev-bad-proto',
            deviceAlias: 'BadProto',
            pairingToken: pairing.token,
            platform: 'win32',
            worlds: [],
            packIds: [],
          }),
        );
      });
      ws.on('message', (data) => {
        const msg = JSON.parse(data.toString('utf8')) as { type?: string; code?: string };
        if (msg.type === 'server.error') errorCode = msg.code;
      });
      ws.on('close', (closeCode) => {
        clearTimeout(timer);
        resolve({ code: errorCode, closeCode });
      });
      ws.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });
    assert.equal(rawResult.code, 'PROTOCOL_UNSUPPORTED');
    assert.equal(rawResult.closeCode, 4003);

    // 2. EdgeWsClient receiving mismatched server.welcome.protocolVersion halts reconnect and fires callback
    const mockServer = createServer();
    const wss = new (await import('ws')).WebSocketServer({ server: mockServer });
    wss.on('connection', (sock) => {
      sock.on('message', () => {
        sock.send(
          JSON.stringify({
            type: 'server.welcome',
            protocolVersion: 999,
            sessionEpoch: 1,
            assignedAlias: 'Mock',
            reconnectGraceMs: 1000,
          }),
        );
      });
    });
    await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
    const mockAddr = mockServer.address() as { port: number };
    cleanups.push(async () => {
      wss.close();
      await new Promise<void>((resolve) => mockServer.close(() => resolve()));
    });

    const outboxDir = mkdtempSync(join(tmpdir(), 'edge-proto-outbox-'));
    cleanups.push(() => rmSync(outboxDir, { recursive: true, force: true }));
    const outbox = new WalOutbox({ filePath: join(outboxDir, 'outbox.jsonl') });
    let incompatibleInfo: { code: string; message: string; serverProtocolVersion?: number } | null = null;
    const client = new EdgeWsClient({
      hubWsUrl: `ws://127.0.0.1:${mockAddr.port}/edge/ws`,
      hubHttpUrl: `http://127.0.0.1:${mockAddr.port}`,
      deviceId: 'dev-proto-client',
      deviceAlias: 'ProtoClient',
      pairingToken: 'tok_mock',
      outbox,
      collectWorlds: async () => [],
      onMessage: () => {},
      onProtocolIncompatible: (info) => {
        incompatibleInfo = info;
      },
    });
    cleanups.push(() => client.stop());
    client.start();
    await waitUntil(() => incompatibleInfo !== null, 3000);
    assert.equal(incompatibleInfo!.code, 'PROTOCOL_UNSUPPORTED');
    assert.equal(incompatibleInfo!.serverProtocolVersion, 999);
    assert.ok(client.getDiagnostics().protocolIncompatibleReason);
    assert.equal(client.getDiagnostics().reconnectAttempts, 0);
  });

  it('P0: edge-state.json and remote-hub-cache.json enforce schemaVersion and archive legacy files', async () => {
    // 1. edge-state.json without schemaVersion -> archived to .legacy.bak & fresh state written with schemaVersion
    const stateDir = mkdtempSync(join(tmpdir(), 'edge-schema-state-'));
    cleanups.push(() => rmSync(stateDir, { recursive: true, force: true }));
    writeFileSync(
      join(stateDir, 'edge-state.json'),
      JSON.stringify({ deviceId: 'old-dev', deviceAlias: 'Old', remoteCoreUrl: 'http://old.local' }),
      'utf8',
    );
    const loaded = loadOrCreateEdgeState(stateDir);
    assert.notEqual(loaded.deviceId, 'old-dev');
    assert.equal(existsSync(join(stateDir, 'edge-state.json.legacy.bak')), true);
    const persisted = JSON.parse(readFileSync(join(stateDir, 'edge-state.json'), 'utf8')) as { schemaVersion?: number };
    assert.equal(persisted.schemaVersion, EDGE_STATE_SCHEMA_VERSION);

    // 2. remote-hub-cache.json without schemaVersion -> archived to .legacy.bak & ignored
    const hubDir = mkdtempSync(join(tmpdir(), 'edge-schema-hub-'));
    cleanups.push(() => rmSync(hubDir, { recursive: true, force: true }));
    writeFileSync(
      join(hubDir, 'remote-hub-cache.json'),
      JSON.stringify({
        savedAt: new Date().toISOString(),
        devices: [],
        sharedConfigs: { 'desktop-pet': { config: { user: 'Stale' }, revision: 99 } },
      }),
      'utf8',
    );
    const hub = new RemoteHubWorld({ dataDir: hubDir, config: { edgeHost: '127.0.0.1', edgePort: 0 } });
    assert.equal(existsSync(join(hubDir, 'remote-hub-cache.json.legacy.bak')), true);
    assert.deepEqual(hub.getSharedWorldConfigs(), {});
    hub.issuePairingToken('trigger-save');
    const savedCache = JSON.parse(readFileSync(join(hubDir, 'remote-hub-cache.json'), 'utf8')) as {
      schemaVersion?: number;
    };
    assert.equal(savedCache.schemaVersion, REMOTE_HUB_CACHE_SCHEMA_VERSION);
  });

  it('P1: config-split accounts for every top-level field of upstream desktop-pet defaults', () => {
    const shared = BUILTIN_WORLD_SHARED_FIELDS['desktop-pet'];
    const local = BUILTIN_WORLD_KNOWN_LOCAL_FIELDS['desktop-pet'];
    const unclassified = Object.keys(DESKTOP_PET_DEFAULTS).filter((k) => !shared.has(k) && !local.has(k));
    assert.deepEqual(
      unclassified,
      [],
      `Upstream desktop-pet added unclassified top-level config fields: ${unclassified.join(', ')}`,
    );
  });

  it('P1: BFF intercepted upstream /api/* routes still exist in vendor/cortico/src/web/server.ts', () => {
    const upstreamServerSrc = readFileSync(join(process.cwd(), 'vendor/cortico/src/web/server.ts'), 'utf8');
    const interceptedRoutes = [
      '/api/capabilities',
      '/api/theme',
      '/api/status',
      '/api/webui/manifest',
      '/api/worlds',
      '/api/worlds/activation',
      '/api/worlds/restart',
      '/api/worlds/visibility',
      '/api/extensions',
      '/api/extensions/install',
      '/api/extensions/uninstall',
      '/api/config',
      '/api/sessions',
    ];
    const missing = interceptedRoutes.filter((route) => !upstreamServerSrc.includes(`'${route}'`));
    assert.deepEqual(
      missing,
      [],
      `Upstream vendor/cortico/src/web/server.ts no longer declares BFF-intercepted routes: ${missing.join(', ')}`,
    );
    assert.ok(
      upstreamServerSrc.includes('app.get(WEBUI_LAMPS_ROUTE,'),
      'Upstream vendor/cortico/src/web/server.ts no longer declares WEBUI_LAMPS_ROUTE (/api/webui/lamps)',
    );
  });

  it('FxSyncCoordinator orchestrates 3-device meteor relay with prepare/ready barrier, RTT-compensated offsetMs, and fx-scheduler startAfterMs', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'edge-fx-choreo-'));
    cleanups.push(() => rmSync(tmpDir, { recursive: true, force: true }));

    const lanPc = new LanDirectTransport({ deviceId: 'dev-pc', port: 0, bindHost: '127.0.0.1', allowLoopbackForTest: true });
    const lanPhone = new LanDirectTransport({ deviceId: 'dev-phone', port: 0, bindHost: '127.0.0.1', allowLoopbackForTest: true });
    const lanTablet = new LanDirectTransport({ deviceId: 'dev-tablet', port: 0, bindHost: '127.0.0.1', allowLoopbackForTest: true });
    await Promise.all([lanPc.start(), lanPhone.start(), lanTablet.start()]);
    cleanups.push(async () => {
      await Promise.all([lanPc.stop(), lanPhone.stop(), lanTablet.stop()]);
    });

    const chanPc = new PeerChannel({ deviceId: 'dev-pc', dataDir: join(tmpDir, 'pc'), lanDirect: lanPc, sendToHub: () => false, isHubConnected: () => false });
    const chanPhone = new PeerChannel({ deviceId: 'dev-phone', dataDir: join(tmpDir, 'phone'), lanDirect: lanPhone, sendToHub: () => false, isHubConnected: () => false });
    const chanTablet = new PeerChannel({ deviceId: 'dev-tablet', dataDir: join(tmpDir, 'tablet'), lanDirect: lanTablet, sendToHub: () => false, isHubConnected: () => false });

    const keyPhone = { keyId: 'k_phone', sessionKeyBase64: Buffer.alloc(32, 0x41).toString('base64'), expiresAt: Date.now() + 60_000 };
    const keyTablet = { keyId: 'k_tablet', sessionKeyBase64: Buffer.alloc(32, 0x42).toString('base64'), expiresAt: Date.now() + 60_000 };
    chanPhone.registerPeerSessionKey('dev-pc', keyPhone);
    chanTablet.registerPeerSessionKey('dev-pc', keyTablet);
    assert.equal(await chanPc.ensurePeerConnectedWithTicket({ deviceId: 'dev-phone', endpoints: lanPhone.getEndpoints(), ...keyPhone }, 'sess-phone'), true);
    assert.equal(await chanPc.ensurePeerConnectedWithTicket({ deviceId: 'dev-tablet', endpoints: lanTablet.getEndpoints(), ...keyTablet }, 'sess-tablet'), true);

    const preparedBy: string[] = [];
    const played: Array<{ deviceId: string; effectId: string; startAfterMs: number; params?: Record<string, unknown> }> = [];

    const coordPc = new FxSyncCoordinator({
      deviceId: 'dev-pc',
      peerChannel: chanPc,
      onLocalPrepare: async () => { preparedBy.push('dev-pc'); return true; },
      onLocalPlay: (req) => { played.push({ deviceId: 'dev-pc', effectId: req.effectId, startAfterMs: req.startAfterMs, params: req.params }); },
    });
    const coordPhone = new FxSyncCoordinator({
      deviceId: 'dev-phone',
      peerChannel: chanPhone,
      onLocalPrepare: async () => { await new Promise((r) => setTimeout(r, 15)); preparedBy.push('dev-phone'); return true; },
      onLocalPlay: (req) => { played.push({ deviceId: 'dev-phone', effectId: req.effectId, startAfterMs: req.startAfterMs, params: req.params }); },
    });
    const coordTablet = new FxSyncCoordinator({
      deviceId: 'dev-tablet',
      peerChannel: chanTablet,
      onLocalPrepare: async () => { await new Promise((r) => setTimeout(r, 25)); preparedBy.push('dev-tablet'); return true; },
      onLocalPlay: (req) => { played.push({ deviceId: 'dev-tablet', effectId: req.effectId, startAfterMs: req.startAfterMs, params: req.params }); },
    });
    cleanups.push(() => {
      coordPc.dispose();
      coordPhone.dispose();
      coordTablet.dispose();
      chanPc.stop();
      chanPhone.stop();
      chanTablet.stop();
    });

    const result = await coordPc.playChoreography({
      runId: 'meteor_3dev_1',
      effectId: 'meteor_streak',
      durationMs: 800,
      guardMs: 25,
      prepareTimeoutMs: 1000,
      params: { yNorm: 0.3, angleDeg: 12, seed: 42 },
      steps: [
        { deviceId: 'dev-pc', offsetMs: 0, params: { entry: 'left', exit: 'right' } },
        { deviceId: 'dev-phone', offsetMs: 800, params: { entry: 'left', exit: 'right' } },
        { deviceId: 'dev-tablet', offsetMs: 1400, params: { entry: 'left', exit: 'right' } },
      ],
    });

    assert.equal(result.ok, true);
    assert.deepEqual([...result.readyDeviceIds].sort(), ['dev-pc', 'dev-phone', 'dev-tablet']);
    assert.deepEqual([...result.lanSyncedDeviceIds].sort(), ['dev-phone', 'dev-tablet']);
    await waitUntil(() => played.length === 3, 2000);

    const pPc = played.find((p) => p.deviceId === 'dev-pc')!;
    const pPhone = played.find((p) => p.deviceId === 'dev-phone')!;
    const pTablet = played.find((p) => p.deviceId === 'dev-tablet')!;
    assert.equal(pPc.effectId, 'meteor_streak');
    assert.equal(pPhone.params?.seed, 42);
    assert.equal(pTablet.params?.yNorm, 0.3);
    assert.ok(pPhone.startAfterMs - pPc.startAfterMs >= 780 && pPhone.startAfterMs - pPc.startAfterMs <= 820);
    assert.ok(pTablet.startAfterMs - pPc.startAfterMs >= 1380 && pTablet.startAfterMs - pPc.startAfterMs <= 1420);
  });

  it('split FX core modules execute setPetMask (wipe/radial/dissolve) and sceneScheduler render without missing lerp/utils references', () => {
    const coreFiles = [
      'packages/coopanion-edge/web/core/fx-core.js',
      'packages/coopanion-edge/web/core/fx-canvas.js',
      'packages/coopanion-edge/web/core/fx-capture.js',
      'packages/coopanion-edge/web/core/fx-scheduler.js',
      'packages/coopanion-edge/web/engines/canvas2d.js',
    ].map((rel) => readFileSync(join(process.cwd(), rel), 'utf8'));

    const layerStyle: Record<string, string> = {};
    const figureLayer = { id: 'figureLayer', style: layerStyle, parentNode: null as unknown, nextSibling: null };
    const makeFakeCtx = () => ({
      save() {},
      restore() {},
      clearRect() {},
      setTransform() {},
      beginPath() {},
      rect() {},
      clip() {},
      createImageData: (w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4) }),
      putImageData() {},
    });
    const bodyChildren: Array<Record<string, unknown>> = [];
    const doc = {
      body: {
        firstChild: null as unknown,
        appendChild(el: Record<string, unknown>) {
          el.parentNode = doc.body;
          el.isConnected = true;
          bodyChildren.push(el);
          return el;
        },
        insertBefore(el: Record<string, unknown>) {
          el.parentNode = doc.body;
          el.isConnected = true;
          bodyChildren.unshift(el);
          return el;
        },
      },
      hidden: false,
      addEventListener: () => {},
      getElementById: (id: string) => (id === 'figureLayer' ? figureLayer : null),
      querySelector: () => null,
      createElement: (tag: string) => ({
        tagName: tag.toUpperCase(),
        id: '',
        width: 0,
        height: 0,
        style: {} as Record<string, string>,
        isConnected: false,
        getContext: () => makeFakeCtx(),
        toDataURL: () => 'data:image/png;base64,AA==',
      }),
    };
    let pendingRaf: ((now: number) => void) | null = null;
    const sandbox: Record<string, unknown> = {
      document: doc,
      navigator: {},
      performance: { now: () => 1000 },
      setTimeout,
      clearTimeout,
      requestAnimationFrame: (cb: (now: number) => void) => {
        pendingRaf = cb;
        return 1;
      },
      cancelAnimationFrame: () => {
        pendingRaf = null;
      },
      addEventListener: () => {},
      removeEventListener: () => {},
      innerWidth: 1280,
      innerHeight: 720,
      devicePixelRatio: 1,
      __coopanionRenderCapabilities: { '2d': true, webgl: false, webgl2: false, webgpu: false },
    };
    sandbox.window = sandbox;

    for (const code of coreFiles) {
      runInNewContext(code, sandbox);
    }

    const core = sandbox.__coopanionFxCore as {
      setPetMask: (spec: Record<string, unknown> | null) => void;
      createSceneScheduler: (resolver: (id: string) => unknown) => {
        upsertScene: (spec: Record<string, unknown>) => boolean;
        listScenes: () => Array<{ sceneId: string; circuitTripped: boolean }>;
      };
    };

    const rect = { x: 400, y: 300, width: 160, height: 180 };
    core.setPetMask({ type: 'wipe', dir: 'up', mode: 'hide', progress: 0.5, rect });
    assert.ok(layerStyle.maskImage.includes('linear-gradient'));
    core.setPetMask({ type: 'radial', mode: 'hide', invert: true, progress: 0.5, rect });
    assert.ok(layerStyle.maskImage.includes('radial-gradient'));
    core.setPetMask({ type: 'dissolve', dir: 'up', mode: 'reveal', progress: 0.5, rect });
    assert.ok(layerStyle.maskImage.includes('url('));
    core.setPetMask(null);
    assert.equal(layerStyle.maskImage, '');

    let receivedUtils = false;
    const sched = core.createSceneScheduler(() => ({
      render(arg: { utils?: { lerp?: unknown } }) {
        receivedUtils = Boolean(arg.utils && typeof arg.utils.lerp === 'function');
      },
    }));
    sched.upsertScene({ sceneId: 'clock_1', effectId: 'clock', layer: 'front', layout: { x: 0.5, y: 0.5, w: 120, h: 120 } });
    assert.ok(pendingRaf, 'upsertScene should schedule a frame via unified scheduler');
    (pendingRaf as (now: number) => void)(1000);
    assert.equal(receivedUtils, true);
    assert.equal(sched.listScenes()[0]?.circuitTripped, false);
  });

  it('pet-transition orchestrates blink transitions (without playPerch) serially on perch with commitPerch and target pos', async () => {
    const webDir = join(process.cwd(), 'packages', 'coopanion-edge', 'web');
    const files = [
      join(webDir, 'core', 'fx-core.js'),
      join(webDir, 'core', 'fx-canvas.js'),
      join(webDir, 'core', 'fx-capture.js'),
      join(webDir, 'core', 'fx-scheduler.js'),
      join(webDir, 'core', 'fx-bus.js'),
      join(webDir, 'pet-transition.js'),
    ].map((p) => readFileSync(p, 'utf8'));

    const layerStyle: Record<string, string> = {};
    const postedToFigure: Array<Record<string, unknown>> = [];
    const ackUrls: string[] = [];
    const messageListeners: Array<(e: { data: unknown }) => void> = [];
    const figureFrame = {
      contentWindow: {
        postMessage(msg: Record<string, unknown>) {
          postedToFigure.push(msg);
          const state = msg && typeof msg === 'object' ? (msg.state as Record<string, unknown> | undefined) : undefined;
          const done = state && typeof state === 'object' ? (state.perchFxDone as Record<string, unknown> | undefined) : undefined;
          if (done && done.phase === 'commit') {
            setTimeout(() => {
              for (const fn of messageListeners) {
                fn({
                  data: {
                    t: 'frame',
                    layout: {
                      x: 1120,
                      box: { x: 1050, y: 260, w: 140, h: 140 },
                      facing: -1,
                      mode: 'climb',
                      side: 'right',
                    },
                  },
                });
              }
            }, 10);
          }
        },
      },
    };
    const fakeLayer = {
      style: layerStyle,
      isConnected: true,
      parentNode: { insertBefore() {}, appendChild() {} },
      querySelector: (sel: string) => (sel.includes('iframe') ? figureFrame : null),
    };
    const sandbox: Record<string, unknown> = {
      console,
      Math,
      Number,
      String,
      Boolean,
      Array,
      Object,
      Map,
      Set,
      Promise,
      Date,
      RegExp,
      JSON,
      URL,
      Error,
      setTimeout: (fn: (...args: unknown[]) => void, ms?: number) => {
        const t = setTimeout(fn, ms);
        t.unref?.();
        return t;
      },
      clearTimeout,
      setInterval: (fn: (...args: unknown[]) => void, ms?: number) => {
        const t = setInterval(fn, ms);
        t.unref?.();
        return t;
      },
      clearInterval,
      performance: { now: () => Date.now() },
      requestAnimationFrame: (cb: (t: number) => void) => {
        const t = setTimeout(() => cb(Date.now()), 8);
        t.unref?.();
        return t;
      },
      cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
      addEventListener: (ev: string, fn: (e: { data: unknown }) => void) => {
        if (ev === 'message') messageListeners.push(fn);
      },
      removeEventListener: () => {},
      EventSource: class FakeEventSource {
        close() {}
      },
      fetch: async (url: string) => {
        if (String(url).includes('/ack')) {
          ackUrls.push(String(url));
        }
        return { ok: true, status: 200, json: async () => ({}) };
      },
      document: {
        readyState: 'complete',
        documentElement: { style: { setProperty() {}, removeProperty() {}, getPropertyValue() { return ''; } } },
        body: { appendChild() {}, querySelectorAll: () => [] },
        head: { appendChild() {} },
        getElementById: (id: string) => (id === 'figureLayer' ? fakeLayer : null),
        querySelector: (sel: string) => (sel === '#figureLayer iframe' ? figureFrame : null),
        querySelectorAll: () => [],
        createElement: () => ({ style: {}, getContext: () => null, remove() {} }),
      },
      innerWidth: 1280,
      innerHeight: 720,
      devicePixelRatio: 1,
      __coopanionRenderCapabilities: { '2d': true, webgl: false, webgl2: false, webgpu: false },
    };
    sandbox.window = sandbox;
    sandbox.globalThis = sandbox;

    for (const code of files) {
      runInNewContext(code, sandbox);
    }

    const calls: Array<{ phase: string; xPx: number; form: string; tiltDeg: number }> = [];
    const register = sandbox.__coopanionRegisterTransition as (def: Record<string, unknown>) => void;
    register({
      id: 'blink_test',
      name: '闪烁测试',
      weight: 10,
      scenes: ['perch', 'transfer'],
      durationMs: 220,
      playOut(c: { pos: { xPx: number; form: string; tiltDeg: number }; submitLogic: (spec: { tick: (p: number) => boolean }) => void }) {
        calls.push({ phase: 'out', xPx: c.pos.xPx, form: c.pos.form, tiltDeg: c.pos.tiltDeg });
        c.submitLogic({ tick: () => true });
      },
      playIn(c: { pos: { xPx: number; form: string; tiltDeg: number }; submitLogic: (spec: { tick: (p: number) => boolean }) => void }) {
        calls.push({ phase: 'in', xPx: c.pos.xPx, form: c.pos.form, tiltDeg: c.pos.tiltDeg });
        c.submitLogic({ tick: () => true });
      },
    });

    const manifest = (sandbox.__coopanionGetTransitionManifest as () => Array<{ id: string; hasPerch?: boolean }>)();
    const meta = manifest.find((m) => m.id === 'blink_test');
    assert.equal(meta?.hasPerch, true);

    const dispatch = sandbox.__coopanionTransition as (cmd: Record<string, unknown>) => void;
    dispatch({
      id: 'cmd-perch-blink',
      action: 'teleport-out',
      scene: 'perch',
      effectId: 'blink_test',
      x: 260,
      y: 660,
      toX: 1120,
      toY: 400,
      toForm: 'hang_right',
      seq: 7,
      durationMs: 220,
    });

    await new Promise((r) => setTimeout(r, 900));

    assert.equal(calls.length, 2);
    assert.equal(calls[0]?.phase, 'out');
    assert.equal(calls[1]?.phase, 'in');
    assert.equal(calls[1]?.xPx, 1120);
    assert.equal(calls[1]?.form, 'hang_right');
    assert.equal(calls[1]?.tiltDeg, -28);

    const perchPhases = postedToFigure
      .map((m) => (m.state as Record<string, unknown> | undefined)?.perchFxDone as { phase?: string; seq?: number } | undefined)
      .filter((x): x is { phase?: string; seq?: number } => Boolean(x))
      .map((x) => `${x.phase}:${x.seq}`);
    assert.deepEqual(perchPhases, ['commit:7', 'in:7']);
    assert.equal(ackUrls.length, 1);
    assert.ok(ackUrls[0]?.includes('effectId=blink_test'));
  });

  it('ProxyWorldHost decouples local store cursor from persisted outbox.seq so chat.sync and local events never collide', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'edge-cursor-'));
    try {
    const outbox = new WalOutbox({ filePath: join(dir, 'edge-outbox.jsonl') });
    const sent: Array<Record<string, unknown>> = [];
    const settledCursors: number[] = [];
    const syncedEvents: Array<{ cursor: number; type: string; text: string }> = [];

    const proxy = new ProxyWorldHost({
      deviceId: 'edge-pc-1',
      outbox,
      sendToHub: (msg) => {
        sent.push(msg as unknown as Record<string, unknown>);
        return true;
      },
      isConnected: () => true,
      getSessionEpoch: () => 1,
      onChatSync: (ev) => {
        syncedEvents.push({ cursor: ev.cursor, type: ev.type, text: ev.text });
      },
    });

    const host = await proxy.mountWorld({
      id: 'desktop-pet',
      async start() {},
      async stop() {},
      envPromptVars: () => null,
      tools: () => [],
      onEventsSettled: (events) => {
        for (const e of events) settledCursors.push(e.cursor);
      },
    });

    // 1. 回填云端历史（小 cursor 区间）
    proxy.hydrateRecentEvents([
      { cursor: 1431, type: 'desktop-pet.message', ts: '2026-12-15T04:50:00Z', source: 'desktop-pet', origin: 'external', text: '旧消息', meta: { text: '旧消息', via: 'chat' } },
      { cursor: 1434, type: 'desktop-pet.self', ts: '2026-12-15T04:50:10Z', source: 'desktop-pet', origin: 'external', text: '旧回复', meta: { kind: 'say', beats: [{ text: '旧回复' }] } },
    ]);

    // 2. 本机推送一条 activity（outbox.seq 为 15 位大整数，不应污染 store cursor）
    const act1 = await host.pushEvent(
      { type: 'desktop-pet.self', source: 'desktop-pet', ts: '2026-12-15T04:51:00Z', text: '做了:end_turn', meta: { kind: 'activity', steps: ['end_turn'], ms: 40 } },
      { deliver: false },
    );
    assert.equal(act1.cursor, 1435);
    assert.ok((sent[0]?.seq as number) > 1_000_000_000_000);

    // 3. 收到远端手机通过 chat.sync 发来的用户消息与 ask
    await proxy.handleHubMessage({
      type: 'chat.sync',
      sourceDeviceId: 'android-phone-1',
      sourceAlias: 'Android 手机',
      event: {
        cursor: 1436,
        type: 'desktop-pet.message',
        source: 'desktop-pet',
        ts: '2026-12-15T04:51:10Z',
        text: '你再问一遍',
        meta: { via: 'chat', text: '你再问一遍', deviceId: 'android-phone-1' },
      },
    });
    await proxy.handleHubMessage({
      type: 'chat.sync',
      sourceDeviceId: 'android-phone-1',
      sourceAlias: 'Android 手机',
      event: {
        cursor: 1438,
        type: 'desktop-pet.self',
        source: 'desktop-pet',
        ts: '2026-12-15T04:51:20Z',
        text: '要看我挑的这个吗?',
        meta: { kind: 'ask', askId: 'ask_1', question: '要看我挑的这个吗?', options: ['好', '换一个'], own: true, deviceId: 'android-phone-1' },
      },
    });

    // 4. 本机再推一条用户消息和一条 activity，绝不能与 1436/1438 撞车覆写
    const localMsg = await host.pushEvent(
      { type: 'desktop-pet.message', source: 'desktop-pet', ts: '2026-12-15T04:51:30Z', text: '本机发的消息', meta: { via: 'chat', text: '本机发的消息' } },
      { trigger: 'preempt' },
    );
    const localMsgSeq = sent[1]?.seq as number;
    const act2 = await host.pushEvent(
      { type: 'desktop-pet.self', source: 'desktop-pet', ts: '2026-12-15T04:51:35Z', text: '做了:end_turn', meta: { kind: 'activity', steps: ['end_turn'], ms: 50 } },
      { deliver: false },
    );

    // 5. event.ack 回来仍能准确结算本机用户消息
    await proxy.handleHubMessage({ type: 'event.ack', ackSeq: localMsgSeq, assignedCursor: 1440 });
    assert.deepEqual(settledCursors, [localMsg.cursor]);

    const stored = host.store.range({ source: 'desktop-pet', limit: 20 });
    const cursors = stored.map((e) => e.cursor);
    assert.equal(new Set(cursors).size, cursors.length, 'all cursors must be unique');
    for (let i = 1; i < cursors.length; i++) {
      assert.ok(cursors[i]! > cursors[i - 1]!, `cursors must strictly increase: ${cursors.join(',')}`);
    }
    assert.ok(stored.some((e) => e.type === 'desktop-pet.message' && (e.meta as Record<string, unknown>)?.text === '你再问一遍'));
    assert.ok(stored.some((e) => e.type === 'desktop-pet.message' && (e.meta as Record<string, unknown>)?.text === '本机发的消息'));
    assert.equal(syncedEvents.length, 2);
    assert.ok(act2.cursor > localMsg.cursor);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('DesktopPetHost activates remote chat.sync pet_ask for clicking and submits desktop-pet.answer', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'edge-remote-ask-'));
    try {
    const state = loadOrCreateEdgeState(dir);
    const outbox = new WalOutbox();
    const pushedEvents: Array<Record<string, unknown>> = [];
    const proxy = new ProxyWorldHost({
      deviceId: state.deviceId,
      outbox,
      sendToHub: (msg) => {
        pushedEvents.push(msg as unknown as Record<string, unknown>);
        return true;
      },
      isConnected: () => true,
      getSessionEpoch: () => 1,
    });
    const petHost = new DesktopPetHost({
      dataDir: dir,
      state,
      proxyHost: proxy,
      shouldMount: false,
      getLanguage: () => 'zh',
      isConnected: () => true,
      isGuideRunning: () => false,
      scheduleCapabilitiesUpdate: () => {},
      triggerGuide: async () => {},
      onPushSharedConfig: () => {},
      persistState: async () => {},
      pushLog: () => {},
    });

    const broadcasted: Array<Record<string, unknown>> = [];
    const fakeWorldHost = proxy.createWorldHost('desktop-pet');
    (petHost as unknown as { world: unknown; worldHost: WorldHost }).world = {
      id: 'desktop-pet',
      chat: { broadcast: (frame: Record<string, unknown>) => broadcasted.push(frame) },
    };
    (petHost as unknown as { worldHost: WorldHost }).worldHost = fakeWorldHost;

    // 1. 收到其他设备的 pet_ask 同步
    petHost.pushSilentChatSync({
      cursor: 1448,
      type: 'desktop-pet.self',
      ts: '2026-12-15T04:55:19Z',
      text: '视频好看吗?',
      meta: { kind: 'ask', askId: 'ask_1797281719147', question: '视频好看吗?', options: ['好看', '一般', '没看'], own: true, deviceId: 'android-phone-1' },
    });

    assert.equal(petHost.getRemoteOpenAskId(), 'ask_1797281719147');
    assert.equal(broadcasted[0]?.t, 'item');
    assert.deepEqual(broadcasted[1], { t: 'ask', askId: 'ask_1797281719147' });

    // 2. 用户在 PC 对话页点击第 1 个选项
    const handled = await petHost.answerRemoteAsk({ t: 'answer', askId: 'ask_1797281719147', index: 0 });
    assert.equal(handled, true);
    assert.equal(petHost.getRemoteOpenAskId(), null);

    // 应广播关闭 ask + 推送 answer item，并向 Hub 推送 desktop-pet.answer 事件
    assert.deepEqual(broadcasted[2], { t: 'ask', askId: null });
    assert.equal(broadcasted[3]?.t, 'item');
    assert.equal((broadcasted[3]?.item as Record<string, unknown>)?.kind, 'answer');
    assert.equal((broadcasted[3]?.item as Record<string, unknown>)?.index, 0);

    const hubEvent = pushedEvents.find((m) => m.type === 'event.push')?.envelope as Record<string, unknown> | undefined;
    assert.equal(hubEvent?.type, 'desktop-pet.answer');
    assert.deepEqual(hubEvent?.meta, { askId: 'ask_1797281719147', index: 0 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('LanDirectTransport exposes connected peers snapshot with ping RTT and edge-setup panel surfaces them', async () => {
    const lanA = new LanDirectTransport({ deviceId: 'dev-a', allowLoopbackForTest: true, port: 0 });
    const lanB = new LanDirectTransport({ deviceId: 'dev-b', allowLoopbackForTest: true, port: 0 });
    await lanA.start();
    await lanB.start();
    try {
      const sessionKeyBase64 = Buffer.alloc(32, 0x42).toString('base64');
      const keyMat = { keyId: 'k_lan_ui_1', sessionKeyBase64, expiresAt: Date.now() + 60_000 };
      lanA.registerSessionKey('dev-b', keyMat);
      lanB.registerSessionKey('dev-a', keyMat);

      const epB = lanB.getEndpoints()[0]!;
      const ok = await lanA.ensurePeerConnected(
        { deviceId: 'dev-b', endpoints: [epB], keyId: keyMat.keyId, sessionKeyBase64, expiresAt: keyMat.expiresAt },
        'sess_ui_probe',
      );
      assert.equal(ok, true);
      assert.equal(lanA.sendSignal('dev-b', 'ui_probe', { hello: 1 }, 0), true);

      const peersA = lanA.getConnectedPeers();
      const peersB = lanB.getConnectedPeers();
      assert.equal(peersA.length, 1);
      assert.equal(peersB.length, 1);
      assert.equal(peersA[0]?.deviceId, 'dev-b');
      assert.equal(peersA[0]?.direction, 'outbound');
      assert.equal(peersB[0]?.deviceId, 'dev-a');
      assert.equal(peersB[0]?.direction, 'inbound');
      assert.equal(peersB[0]?.ip, '127.0.0.1');
      assert.ok((peersB[0]?.port ?? 0) > 0);
      assert.equal(peersA[0]?.lastRttMs, null);

      const pinged = await lanA.pingConnectedPeers(500);
      assert.equal(pinged.length, 1);
      assert.equal(typeof pinged[0]?.lastRttMs, 'number');
      assert.ok((pinged[0]?.lastRttMs ?? -1) >= 0);

      const dir = mkdtempSync(join(tmpdir(), 'edge-setup-lan-'));
      try {
        const state = loadOrCreateEdgeState(dir);
        const res = await invokeEdgeSetupPanel('state', [], {
          state,
          ipcBridge: { request: async () => null } as never,
          getDiagnostics: () => ({
            state: 'connected',
            deviceId: state.deviceId,
            deviceAlias: state.deviceAlias,
            sessionEpoch: 1,
            reconnectAttempts: 0,
            outboxSize: 0,
            outboxBytes: 0,
            lastRttMs: 20,
            lastConnectedAt: new Date().toISOString(),
          }),
          getLanStatus: () => ({
            enabled: lanA.isEnabled(),
            localEndpoints: lanA.getEndpoints().map((e) => ({ ip: e.ip, port: e.port })),
            peers: lanA.getConnectedPeers().map((p) => ({ ...p, deviceAlias: 'Android 手机' })),
          }),
          pingLanPeers: async () => ({
            enabled: lanA.isEnabled(),
            localEndpoints: lanA.getEndpoints().map((e) => ({ ip: e.ip, port: e.port })),
            peers: (await lanA.pingConnectedPeers(500)).map((p) => ({ ...p, deviceAlias: 'Android 手机' })),
          }),
          readRecentLogs: () => [],
          saveSetup: async () => {},
          scheduleOfflineGuideCheck: () => {},
        });
        assert.equal(res.status, 200);
        const body = res.body as { lan?: { enabled: boolean; peers: Array<{ deviceId: string; deviceAlias?: string; lastRttMs: number | null }> } };
        assert.equal(body.lan?.enabled, true);
        assert.equal(body.lan?.peers.length, 1);
        assert.equal(body.lan?.peers[0]?.deviceAlias, 'Android 手机');
        assert.equal(typeof body.lan?.peers[0]?.lastRttMs, 'number');
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    } finally {
      await lanA.stop();
      await lanB.stop();
    }
  });

  it('DesktopPetHost keeps openAsk alive across pet_say and closes only on answer, new ask, or user message (BOARD #13)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'edge-ask-lifecycle-'));
    try {
      const state = loadOrCreateEdgeState(dir);
      const proxy = new ProxyWorldHost({
        deviceId: state.deviceId,
        outbox: new WalOutbox(),
        sendToHub: () => true,
        isConnected: () => true,
        getSessionEpoch: () => 1,
      });
      const petHost = new DesktopPetHost({
        dataDir: dir,
        state,
        proxyHost: proxy,
        shouldMount: false,
        getLanguage: () => 'zh',
        isConnected: () => true,
        isGuideRunning: () => false,
        scheduleCapabilitiesUpdate: () => {},
        triggerGuide: async () => {},
        onPushSharedConfig: () => {},
        persistState: async () => {},
        pushLog: () => {},
      });
      const broadcasted: Array<Record<string, unknown>> = [];
      (petHost as unknown as { world: unknown }).world = {
        id: 'desktop-pet',
        chat: { broadcast: (frame: Record<string, unknown>) => broadcasted.push(frame) },
      };

      // 1. 收到远端 ask 后紧跟一句 pet_say：不应关闭 openAsk
      petHost.pushSilentChatSync({
        cursor: 100,
        type: 'desktop-pet.self',
        ts: '2026-12-15T05:00:00Z',
        text: '选一个吧',
        meta: { kind: 'ask', askId: 'ask_keep_1', question: '选一个吧', options: ['A', 'B'], own: true, deviceId: 'android-1' },
      });
      petHost.pushSilentChatSync({
        cursor: 101,
        type: 'desktop-pet.self',
        ts: '2026-12-15T05:00:02Z',
        text: '你试着点一下',
        meta: { kind: 'say', beats: [{ text: '你试着点一下' }], deviceId: 'android-1' },
      });
      assert.equal(petHost.getRemoteOpenAskId(), 'ask_keep_1');
      assert.equal(broadcasted.some((f) => f.t === 'ask' && f.askId === null), false);

      // 2. 用户在另一设备主动发新消息 -> 结单并广播 askId: null
      petHost.pushSilentChatSync({
        cursor: 102,
        type: 'desktop-pet.message',
        ts: '2026-12-15T05:00:05Z',
        text: '算了不选了',
        meta: { via: 'chat', text: '算了不选了', deviceId: 'android-1' },
      });
      assert.equal(petHost.getRemoteOpenAskId(), null);
      assert.deepEqual(broadcasted.at(-1), { t: 'ask', askId: null });

      // 3. 历史恢复：ask 之后跟了 say 仍应恢复；跟了用户 message 则不恢复
      petHost.syncRemoteOpenAskFromHistory([
        { cursor: 200, type: 'desktop-pet.self', ts: '2026-12-15T05:01:00Z', source: 'desktop-pet', origin: 'external', text: 'Q', meta: { kind: 'ask', askId: 'ask_hist_1', question: 'Q', options: ['1'], own: true } },
        { cursor: 201, type: 'desktop-pet.self', ts: '2026-12-15T05:01:02Z', source: 'desktop-pet', origin: 'external', text: '补一句', meta: { kind: 'say', beats: [{ text: '补一句' }] } },
      ]);
      assert.equal(petHost.getRemoteOpenAskId(), 'ask_hist_1');

      petHost.syncRemoteOpenAskFromHistory([
        { cursor: 200, type: 'desktop-pet.self', ts: '2026-12-15T05:01:00Z', source: 'desktop-pet', origin: 'external', text: 'Q', meta: { kind: 'ask', askId: 'ask_hist_1', question: 'Q', options: ['1'], own: true } },
        { cursor: 201, type: 'desktop-pet.self', ts: '2026-12-15T05:01:02Z', source: 'desktop-pet', origin: 'external', text: '补一句', meta: { kind: 'say', beats: [{ text: '补一句' }] } },
        { cursor: 202, type: 'desktop-pet.message', ts: '2026-12-15T05:01:05Z', source: 'desktop-pet', origin: 'external', text: '用户新发言', meta: { via: 'chat', text: '用户新发言' } },
      ]);
      assert.equal(petHost.getRemoteOpenAskId(), null);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('Edge pushDeferred sends event.defer and renders lazily at Hub consumption via event.render_req/res', async () => {
    const fakeHost = new FakeHost();
    const deferredQueue: Array<{ type: string; render: () => unknown }> = [];
    fakeHost.pushDeferred = ((spec: { type: string; render: () => unknown }) => {
      deferredQueue.push(spec);
    }) as typeof fakeHost.pushDeferred;

    const hub = new RemoteHubWorld({
      config: {
        enabled: true,
        edgeHost: '127.0.0.1',
        edgePort: 0,
        reconnectGraceMs: 5000,
        toolReconnectWaitMs: 1000,
        toolTimeoutMs: 5000,
      },
    });
    await hub.start(fakeHost);
    cleanups.push(() => hub.stop());
    const hubPort = hub.gateway.getPort();
    const token = hub.issuePairingToken('SensorPC').token;

    const outbox = new WalOutbox();
    let wsClient: EdgeWsClient | null = null;
    const proxy = new ProxyWorldHost({
      deviceId: 'dev-sensor-1',
      outbox,
      sendToHub: (msg) => wsClient?.send(msg) ?? false,
      isConnected: () => wsClient?.isConnected() ?? false,
      getSessionEpoch: () => wsClient?.getSessionEpoch() ?? 0,
    });

    const sensorHost = await proxy.mountWorld({
      id: 'sensor-world',
      async start() {},
      async stop() {},
      envPromptVars: () => null,
      tools: () => [],
    });

    wsClient = new EdgeWsClient({
      hubWsUrl: `ws://127.0.0.1:${hubPort}/edge/ws`,
      hubHttpUrl: `http://127.0.0.1:${hubPort}`,
      deviceId: 'dev-sensor-1',
      deviceAlias: 'SensorPC',
      pairingToken: token,
      outbox,
      collectWorlds: () => proxy.collectWorldDescriptors(),
      onMessage: (msg) => {
        void proxy.handleHubMessage(msg);
      },
    });
    wsClient.start();
    cleanups.push(() => wsClient?.stop());
    await waitUntil(() => wsClient!.isConnected(), 3000);

    // 1. 插件调用 pushDeferred：在线时不立即执行 render()
    let renderCalls = 0;
    let liveValue = 'initial';
    sensorHost.pushDeferred(
      {
        type: 'sensor.snapshot',
        origin: 'internal',
        render: () => {
          renderCalls += 1;
          return liveValue === 'evaporate'
            ? null
            : { text: `状态=${liveValue}`, blobs: [{ bytes: new Uint8Array([1, 2, 3]), mime: 'image/png', name: 'snap.png', fallbackText: 'snap.png' }] };
        },
      },
      { trigger: 'piggyback' },
    );

    await waitUntil(() => deferredQueue.length === 1, 2000);
    assert.equal(renderCalls, 0, 'render() must not run eagerly while online');

    // 2. 消费边界才拉取最新状态，且透传 blobs
    liveValue = 'latest-42';
    const first = deferredQueue.shift()!;
    const rendered = (await Promise.resolve(first.render())) as { text: string; blobs?: Array<{ bytes: Uint8Array; mime: string }> } | null;
    assert.equal(renderCalls, 1);
    assert.ok(rendered && typeof rendered === 'object');
    assert.equal(rendered.text, '[Device: SensorPC] 状态=latest-42');
    assert.equal(rendered.blobs?.length, 1);
    assert.deepEqual(Array.from(rendered.blobs![0]!.bytes), [1, 2, 3]);

    // 3. render() 返回 null 时消费期自动蒸发
    liveValue = 'evaporate';
    sensorHost.pushDeferred(
      {
        type: 'sensor.snapshot',
        origin: 'internal',
        render: () => null,
      },
      { trigger: 'piggyback' },
    );
    await waitUntil(() => deferredQueue.length === 1, 2000);
    const second = deferredQueue.shift()!;
    assert.equal(await Promise.resolve(second.render()), null);
  });

  it('pet-action-scheduler decouples pet-action channel, arbitrates priorities, and enforces mutually-exclusive 3-tier fallback (BOARD #14)', () => {
    const fxBusCode = readFileSync(join(process.cwd(), 'packages/coopanion-edge/web/core/fx-bus.js'), 'utf8');
    const actionSchedCode = readFileSync(join(process.cwd(), 'packages/coopanion-edge/web/core/pet-action-scheduler.js'), 'utf8');

    const acted: string[][] = [];
    const poses: Array<Record<string, unknown> | null> = [];
    const jobs: Array<{ id: string; tick: (p: number) => boolean; onDone?: () => void }> = [];
    const acked: string[] = [];

    const core = {
      triggerAct: (words: string[]) => acted.push(Array.from(words)),
      setPetPose: (pose: Record<string, unknown> | null) => poses.push(pose ? { ...pose } : null),
      scheduler: {
        submitLogic: (spec: { id: string; tick: (p: number) => boolean; onDone?: () => void }) => {
          jobs.push(spec);
          return () => {
            const idx = jobs.indexOf(spec);
            if (idx >= 0) jobs.splice(idx, 1);
          };
        },
      },
    };
    const sandbox: Record<string, unknown> = {
      window: null as unknown,
      console,
      setTimeout,
      clearTimeout,
      Date,
      fetch: async (url: string) => {
        const m = String(url).match(/[?&]id=([^&]+)/);
        if (m) acked.push(decodeURIComponent(m[1]));
        return { ok: true };
      },
    };
    sandbox.window = sandbox;
    (sandbox as { __coopanionFxCore?: unknown }).__coopanionFxCore = core;

    runInNewContext(fxBusCode, sandbox);
    runInNewContext(actionSchedCode, sandbox);

    const actions = sandbox.__coopanionPetActions as {
      play: (cmd: Record<string, unknown>) => Record<string, unknown>;
      stop: (id?: string) => boolean;
      clear: () => void;
      registerPoseDriver: (driver: Record<string, unknown>) => () => void;
      getActive: () => { id: string; intent: string; priority: number; tier: number } | null;
    };
    const dispatch = sandbox.__coopanionTransition as (cmd: Record<string, unknown>) => void;

    assert.ok(actions && typeof actions.play === 'function');

    // 1. 无 poseDriver 时：带 fallbackWord 的 wave 走 Tier 2，不走 Tier 3
    const rWave = actions.play({ intent: 'wave', durationMs: 400 });
    assert.equal(rWave.accepted, true);
    assert.equal(rWave.tier, 2);
    assert.deepEqual(acted, [['wave']]);
    assert.equal(poses.length, 0);

    // 2. 低优先级动作无法打断当前活跃动作；同优先级 ifIdle 被拒绝
    const rLow = actions.play({ intent: 'think', priority: 1, durationMs: 400 });
    assert.equal(rLow.accepted, false);
    assert.equal(rLow.reason, 'lower-priority');
    const rBusy = actions.play({ intent: 'cheer', priority: 5, ifIdle: true, durationMs: 400 });
    assert.equal(rBusy.accepted, false);
    assert.equal(rBusy.reason, 'busy');

    // 3. 高优先级 point(dx, dy) 通过 fx-bus 独立通道抢占，走 Tier 3 外层倾斜，且结束时归零
    dispatch({ action: 'pet-action', id: 'act_bus_1', intent: 'point', params: { dx: 1, dy: -0.5 }, durationMs: 300 });
    assert.equal(actions.getActive()?.intent, 'point');
    assert.equal(actions.getActive()?.tier, 3);
    assert.equal(jobs.length, 1);
    jobs[0]!.tick(0.5);
    assert.ok(poses.length >= 1 && poses.at(-1) && typeof (poses.at(-1) as { rotateDeg?: number }).rotateDeg === 'number');
    jobs[0]!.onDone?.();
    assert.equal(poses.at(-1), null);
    assert.ok(acked.includes('act_bus_1'));

    // 4. 注册 Tier 1 骨骼驱动：命中时只跑 Tier 1，绝不叠加 Tier 2/3；被抢占时调用 cancel
    let driverCancelled = 0;
    const playedDriver: Array<{ intent: string; figureId: string }> = [];
    const unregister = actions.registerPoseDriver({
      name: 'android-custom-pose',
      getFigureId: () => 'kitten',
      supports: (intent: string, figureId: string) => figureId === 'kitten' && (intent === 'point' || intent === 'wave'),
      play: (ctx: { intent: string; figureId: string }) => {
        playedDriver.push({ intent: ctx.intent, figureId: ctx.figureId });
        return () => { driverCancelled += 1; };
      },
    });
    const prevActedLen = acted.length;
    const prevPosesLen = poses.length;
    const rTier1 = actions.play({ intent: 'wave', priority: 8, durationMs: 500 });
    assert.equal(rTier1.accepted, true);
    assert.equal(rTier1.tier, 1);
    assert.equal(acted.length, prevActedLen, 'Tier 1 hit must not also invoke Tier 2 triggerAct');
    assert.equal(poses.length, prevPosesLen, 'Tier 1 hit must not also invoke Tier 3 setPetPose');
    assert.deepEqual(playedDriver, [{ intent: 'wave', figureId: 'kitten' }]);

    // 高优先级抢占时应取消前一条 Tier 1 驱动
    const rPreempt = actions.play({ intent: 'point', priority: 10, durationMs: 500 });
    assert.equal(rPreempt.accepted, true);
    assert.equal(rPreempt.tier, 1);
    assert.equal(driverCancelled, 1);

    // 卸载驱动并清理定时器，防止句柄泄漏
    actions.clear();
    unregister();
  });

  it('PetFxHost acquires and releases temporary overlay via PetWindowAdapter only when ensureWindow is true on closed window', async () => {
    const events: string[] = [];
    const playedOpts: Array<{ id?: string; effectId?: string; wait?: boolean }> = [];
    let windowOpen = false;
    const fxHost = new PetFxHost({
      deviceId: 'dev-fx-absent',
      windowAdapter: {
        isWindowOpen: () => windowOpen,
        getStandX: () => null,
        preparePetEntryWindow: async () => true,
        cancelPreparedEntryWindow: () => {},
        acquireTemporaryOverlay: async (runId) => {
          events.push(`acquire:${runId}`);
          windowOpen = true;
          return true;
        },
        releaseTemporaryOverlay: async (runId) => {
          events.push(`release:${runId}`);
          windowOpen = false;
        },
        beginPetExit: () => 1,
        completePetExit: async () => {},
        summonPetForChoreography: async () => {},
      },
      playEffect: async (opts) => {
        events.push(`play:${opts.id}`);
        playedOpts.push({ id: opts.id, effectId: opts.effectId, wait: opts.wait });
        return { ok: true, id: opts.id ?? 'run' };
      },
    });

    const api = fxHost.scope('world:demo');
    // 1. 未传 ensureWindow 时不拉起临时透明窗
    await api.play({ id: 'fx_skip', effectId: 'confetti', durationMs: 300 });
    assert.deepEqual(events, ['play:fx_skip']);
    assert.equal(playedOpts[0]?.wait, undefined);

    // 2. ensureWindow: true 且当前无窗口时自动拉起临时窗、等待播完并回收
    await api.play({ id: 'fx_force', effectId: 'confetti', durationMs: 300, ensureWindow: true });
    assert.deepEqual(events, ['play:fx_skip', 'acquire:fx_force', 'play:fx_force', 'release:fx_force']);
    assert.equal(playedOpts[1]?.wait, true);
    assert.equal(windowOpen, false);
    fxHost.dispose();
  });

  it('enforces 16KB sanitizeFxParams guard, dispatches pet-offset to renderer, and arbitrates playActions via pet-action-scheduler', () => {
    // 1. sanitizeFxParams: 接受 plain object、剔除非有限数值与原型键、拒绝非对象与 >16KB 载荷
    const ok = sanitizeFxParams({ x: 0.42, y: Number.NaN, mood: 'excited', constructor: 'bad' });
    assert.deepEqual(ok, { x: 0.42, mood: 'excited' });
    assert.equal(sanitizeFxParams(['not-plain']), undefined);
    assert.equal(sanitizeFxParams(new Date()), undefined);
    assert.equal(sanitizeFxParams({ big: 'x'.repeat(17 * 1024) }), undefined);

    // 2. PetFxHost.setPetOffset 校验互斥锁并向渲染层派发 { op: 'pet-offset', dx, dy }
    const rendered: Array<Record<string, unknown>> = [];
    const fxHost = new PetFxHost({
      deviceId: 'dev-offset',
      dispatchToRenderer: (cmd) => { rendered.push(cmd); },
    });
    const scopeA = fxHost.scope('world:a');
    const scopeB = fxHost.scope('world:b');
    assert.equal(scopeA.tryAcquirePetControl(5_000), true);
    assert.equal(scopeB.setPetOffset(10, 20), false);
    assert.equal(rendered.length, 0);
    assert.equal(scopeA.setPetOffset(12, -8), true);
    assert.deepEqual(rendered, [{ op: 'pet-offset', dx: 12, dy: -8 }]);
    fxHost.dispose();

    // 3. pet-action-scheduler.playActions 统一仲裁 c.act() 优先级并直调 postPetAct
    const posted: string[][] = [];
    const schedSrc = readFileSync(join(process.cwd(), 'packages/coopanion-edge/web/core/pet-action-scheduler.js'), 'utf8');
    const sandbox: Record<string, unknown> = {
      setTimeout,
      clearTimeout,
      Date,
      console,
      window: {} as Record<string, unknown>,
    };
    (sandbox.window as Record<string, unknown>).__coopanionFxCore = {
      postPetAct: (acts: string[]) => { posted.push(acts); },
      setPetPose: () => {},
      bus: { onAction: () => {}, ack: () => {} },
    };
    runInNewContext(schedSrc, sandbox);
    const sched = (sandbox.window as {
      __coopanionPetActions: {
        playActions: (actions: string[], opts?: Record<string, unknown>) => { accepted: boolean; reason?: string; tier?: number };
        clear: () => void;
      };
    }).__coopanionPetActions;

    const r1 = sched.playActions(['happy', 'jump'], { priority: 6, nonInterruptible: true, durationMs: 500 });
    assert.equal(r1.accepted, true);
    assert.equal(r1.tier, 2);
    assert.deepEqual(posted, [['happy', 'jump']]);

    // 同优先级非抢占被拒，高优先级可抢占
    const rLow = sched.playActions(['wave'], { priority: 6 });
    assert.equal(rLow.accepted, false);
    assert.equal(rLow.reason, 'busy');
    const rHigh = sched.playActions(['surprised'], { priority: 9 });
    assert.equal(rHigh.accepted, true);
    assert.deepEqual(posted, [['happy', 'jump'], ['surprised']]);
    sched.clear();
  });

  it('supports edge blob ?thumb=1 cache and 410 full-size retention cap', async () => {
    const coreBlobs = new Map<string, { bytes: Uint8Array; mime: string }>([
      ['log:img-1', { bytes: Buffer.from('FULL_IMG_1'), mime: 'image/png' }],
      ['log:img-2', { bytes: Buffer.from('FULL_IMG_2'), mime: 'image/png' }],
    ]);
    let transformCalls = 0;
    const gw = new RemoteHubEdgeGateway({
      host: '127.0.0.1',
      port: 0,
      maxRemoteImageCount: 1,
      maxRemoteImageAgeMs: 0,
      validatePairingToken: (t) => (t === 'tok-thumb' ? { token: t, deviceId: 'dev-a', label: 'A', createdAt: '', revoked: false } : null),
      getActiveSessionEpoch: () => 3,
      resolveCoreBlob: (h) => coreBlobs.get(h) ?? null,
      thumbnailTransform: async (bytes) => {
        transformCalls++;
        return { bytes: Buffer.concat([Buffer.from('THUMB:'), Buffer.from(bytes)]), mime: 'image/webp', transformed: true };
      },
      onSocketConnected: () => {},
      onSocketMessage: () => {},
      onSocketClosed: () => {},
    });
    const port = await gw.start();
    cleanups.push(() => gw.stop());

    gw.authorizeHandleForSession('dev-a', 3, 'log:img-1');
    gw.authorizeHandleForSession('dev-a', 3, 'log:img-2');
    gw.recordChatImageHandle('log:img-1', 1000);
    gw.recordChatImageHandle('log:img-2', 2000);

    const headers = { authorization: 'Bearer tok-thumb', 'x-session-epoch': '3' };
    // 较早的 img-1 超过 maxRemoteImageCount=1，拉原图返回 410，但 ?thumb=1 仍正常返回 200 并走缓存
    const expiredFull = await fetch(`http://127.0.0.1:${port}/edge/blobs/${encodeURIComponent('log:img-1')}`, { headers });
    assert.equal(expiredFull.status, 410);
    const expiredBody = (await expiredFull.json()) as { error?: string };
    assert.equal(expiredBody.error, 'remote_image_expired');

    const thumb1 = await fetch(`http://127.0.0.1:${port}/edge/blobs/${encodeURIComponent('log:img-1')}?thumb=1`, { headers });
    assert.equal(thumb1.status, 200);
    assert.equal(thumb1.headers.get('content-type'), 'image/webp');
    assert.equal(thumb1.headers.get('x-blob-thumb'), '1');
    assert.equal(await thumb1.text(), 'THUMB:FULL_IMG_1');

    // 第二次请求命中 thumbCache，不再重复调用 thumbnailTransform
    const thumb1Cached = await fetch(`http://127.0.0.1:${port}/edge/blobs/${encodeURIComponent('log:img-1')}?thumb=1`, { headers });
    assert.equal(thumb1Cached.status, 200);
    assert.equal(transformCalls, 1);

    // 最新的 img-2 原图在窗口内，返回 200
    const latestFull = await fetch(`http://127.0.0.1:${port}/edge/blobs/${encodeURIComponent('log:img-2')}`, { headers });
    assert.equal(latestFull.status, 200);
    assert.equal(await latestFull.text(), 'FULL_IMG_2');
  });

  it('prefetches blobHandles before sync host.blob() in ProxyWorldHost and propagates chat.sync blobs', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'coopanion-proxy-blob-'));
    cleanups.push(() => rmSync(tmpDir, { recursive: true, force: true }));
    const outbox = new WalOutbox({ filePath: join(tmpDir, 'outbox.jsonl') });
    const sent: EdgeToHubMessage[] = [];
    const syncedEvents: EventEnvelope[] = [];
    let downloadedCount = 0;

    const proxy = new ProxyWorldHost({
      deviceId: 'dev-pc',
      outbox,
      getSessionEpoch: () => 1,
      sendToHub: (m) => {
        sent.push(m);
        return true;
      },
      isConnected: () => true,
      blobTransport: {
        upload: async () => 'edge:up',
        download: async (handle) => {
          downloadedCount++;
          if (handle === 'mem:pic1') {
            return { bytes: Buffer.from('PNG_BYTES'), mime: 'image/png' };
          }
          return null;
        },
      },
      onChatSync: (ev) => {
        syncedEvents.push(ev);
      },
    });

    let mountedHost: WorldHost | null = null;
    await proxy.mountWorld({
      id: 'desktop-pet',
      start: async (h) => {
        mountedHost = h;
      },
      stop: async () => {},
      tools: () => [
        {
          name: 'pet_say',
          description: 'say',
          tags: ['speak'],
          parameters: { type: 'object', properties: {} },
          handler: async (args) => {
            const imgs = Array.isArray(args.images) ? (args.images as string[]) : [];
            const got = mountedHost?.blob(imgs[0]);
            if (!got) return { text: 'imageMissing', failed: true };
            return { text: `ok:${got.mime}:${Buffer.from(got.bytes).toString('utf8')}` };
          },
        },
      ],
      envPromptVars: async () => ({}),
    });

    proxy.handleHubMessage({
      type: 'tool.invoke',
      callId: 'c_img_1',
      sessionEpoch: 1,
      deadlineMs: Date.now() + 5_000,
      worldId: 'desktop-pet',
      toolName: 'pet_say',
      args: { script: '', images: ['mem:pic1'] },
      blobHandles: ['mem:pic1'],
    });

    await waitUntil(() => sent.some((m) => m.type === 'tool.outcome' && m.callId === 'c_img_1'), 2000);
    const outcome = sent.find((m) => m.type === 'tool.outcome' && m.callId === 'c_img_1') as Extract<EdgeToHubMessage, { type: 'tool.outcome' }>;
    assert.equal(outcome.outcome.failed, undefined);
    assert.equal(outcome.outcome.text, 'ok:image/png:PNG_BYTES');
    assert.equal(downloadedCount, 1);

    // chat.sync 携带的 blobs 必须透传到 EventEnvelope
    proxy.handleHubMessage({
      type: 'chat.sync',
      sourceDeviceId: 'dev-phone',
      sourceAlias: 'Phone',
      event: {
        cursor: 42,
        type: 'desktop-pet.self',
        source: 'desktop-pet',
        ts: new Date().toISOString(),
        text: '',
        meta: { kind: 'say', beats: [] },
        blobs: [{ handle: 'log:sync-1', mime: 'image/webp', name: 'cat.webp' }],
      },
    });
    assert.equal(syncedEvents.length, 1);
    assert.equal(syncedEvents[0].blobs?.length, 1);
    assert.equal(syncedEvents[0].blobs?.[0]?.handle, 'log:sync-1');
    assert.equal(syncedEvents[0].blobs?.[0]?.mime, 'image/webp');
  });

  it('annotates absent pet device alias in Hub tool outcomes and syncs desktop-pet.self image blobs to peers', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'coopanion-hub-img-'));
    cleanups.push(() => rmSync(tmpDir, { recursive: true, force: true }));

    const coreBlobs = new Map<string, { bytes: Uint8Array; mime: string }>([
      ['mem:draw1', { bytes: Buffer.from('DRAW_IMAGE_BYTES'), mime: 'image/png' }],
    ]);
    let nextCursor = 10;
    const pushedEvents: Array<{ type: string; blobs?: unknown[] }> = [];

    const hub = new RemoteHubWorld({
      config: {
        edgeHost: '127.0.0.1',
        edgePort: 0,
        reconnectGraceMs: 5_000,
        toolReconnectWaitMs: 1_000,
        toolTimeoutMs: 5_000,
        outputRouting: 'follow-input',
        petPresenceMode: 'single',
        activePetDeviceId: 'dev-a',
      },
    });

    const mockHost = {
      log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {}, child: () => mockHost.log },
      dataDir: tmpDir,
      blob: (h: string) => coreBlobs.get(h) ?? null,
      pushEvent: async (ev: { type: string; blobs?: Array<{ bytes?: Uint8Array; mime?: string; name?: string }> }) => {
        pushedEvents.push(ev);
        const cursor = ++nextCursor;
        const storedBlobs = (ev.blobs ?? []).map((b, i) => {
          const handle = `log:${cursor}:${i}`;
          if (b.bytes && b.mime) coreBlobs.set(handle, { bytes: b.bytes, mime: b.mime });
          return { handle, mime: b.mime ?? 'image/png', ...(b.name ? { name: b.name } : {}) };
        });
        return { cursor, blobs: storedBlobs };
      },
      store: { read: async () => [], latestCursor: () => nextCursor },
      modelFacts: { accepts: () => true },
      notifyToolsChanged: () => {},
      notifyPromptsChanged: () => {},
    } as unknown as WorldHost;

    await hub.start(mockHost);
    cleanups.push(() => hub.stop());
    const port = hub.gateway.getPort();

    const tokA = hub.issuePairingToken('Android 手机-1').token;
    const tokB = hub.issuePairingToken('Android 手机-2').token;

    const peerMsgsA: HubToEdgeMessage[] = [];
    const peerMsgsB: HubToEdgeMessage[] = [];
    const connectClient = async (token: string, deviceId: string, alias: string, inbox: HubToEdgeMessage[]) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/edge/ws`, { headers: { authorization: `Bearer ${token}` } });
      cleanups.push(() => ws.close());
      let epoch = 0;
      await new Promise<void>((resolve, reject) => {
        ws.once('open', resolve);
        ws.once('error', reject);
      });
      ws.on('message', (raw) => {
        const msg = JSON.parse(String(raw)) as HubToEdgeMessage;
        inbox.push(msg);
        if (msg.type === 'server.welcome') epoch = msg.sessionEpoch;
        if (msg.type === 'tool.invoke') {
          const replyText =
            msg.toolName === 'pet_say'
              ? '已记录到对话（桌宠当前不在本机）'
              : msg.toolName === 'pet_act'
                ? '桌宠当前不在本机'
                : 'ok';
          ws.send(
            JSON.stringify({
              type: 'tool.outcome',
              callId: msg.callId,
              sessionEpoch: msg.sessionEpoch,
              outcome: { text: replyText },
            }),
          );
        }
      });
      ws.send(
        JSON.stringify({
          type: 'client.hello',
          protocolVersion: 4,
          deviceId,
          deviceAlias: alias,
          pairingToken: token,
          platform: 'android',
          worlds: [
            {
              worldId: 'desktop-pet',
              label: 'Desktop Pet',
              tools: [
                { name: 'pet_say', description: 'say', parameters: { type: 'object', properties: { script: { type: 'string' } } }, schemaHash: 'h_say' },
                { name: 'pet_act', description: 'act', parameters: { type: 'object', properties: { actions: { type: 'array' } } }, schemaHash: 'h_act' },
              ],
            },
          ],
          packIds: [],
        }),
      );
      await waitUntil(() => epoch > 0, 2000);
      return { ws, getEpoch: () => epoch };
    };

    const devA = await connectClient(tokA, 'dev-a', 'Android 手机-1', peerMsgsA);
    const devB = await connectClient(tokB, 'dev-b', 'Android 手机-2', peerMsgsB);

    // 1) 单端模式桌宠在 dev-a，工具落在 dev-b 时，Hub 自动将回执补齐为「（桌宠当前在「Android 手机-1」）」
    const tools = hub.tools();
    const sayTool = tools.find((t) => t.name === 'pet_say')!;
    const actTool = tools.find((t) => t.name === 'pet_act')!;
    const sayOut = await sayTool.handler({ device: 'Android 手机-2', script: 'hello' }, { role: 'main', log: mockHost.log, callId: 'c1' });
    assert.equal((sayOut as { text: string }).text, '[Device: Android 手机-2] 已记录到对话（桌宠当前在「Android 手机-1」）（对话已同步）');
    const actOut = await actTool.handler({ device: 'Android 手机-2', actions: ['wave'] }, { role: 'main', log: mockHost.log, callId: 'c2' });
    assert.equal((actOut as { text: string }).text, '[Device: Android 手机-2] 未执行（桌宠当前在「Android 手机-1」）');

    // 2) dev-b 上报 desktop-pet.self (say) 带 mem:draw1 句柄 -> Hub 直接读 Core 固化并随 chat.sync 授权给 dev-a
    devB.ws.send(
      JSON.stringify({
        type: 'event.push',
        deviceId: 'dev-b',
        seq: 1,
        trigger: 'piggyback',
        envelope: {
          type: 'desktop-pet.self',
          ts: new Date().toISOString(),
          source: 'desktop-pet',
          origin: 'external',
          text: '',
          deliver: false,
          meta: { kind: 'say', beats: [] },
          blobs: [{ handle: 'mem:draw1', mime: 'image/png', name: 'draw.png', fallbackText: '[图片: draw.png]' }],
        },
      }),
    );

    await waitUntil(() => peerMsgsA.some((m) => m.type === 'chat.sync' && m.event.type === 'desktop-pet.self'), 2000);
    const syncMsg = peerMsgsA.find((m) => m.type === 'chat.sync' && m.event.type === 'desktop-pet.self') as Extract<HubToEdgeMessage, { type: 'chat.sync' }>;
    assert.equal(syncMsg.event.blobs?.length, 1);
    const syncedHandle = syncMsg.event.blobs![0].handle;
    assert.ok(syncedHandle.startsWith('log:'));

    // dev-a 已被自动授权，可直接拉取该图片
    const dlRes = await fetch(`http://127.0.0.1:${port}/edge/blobs/${encodeURIComponent(syncedHandle)}?thumb=1`, {
      headers: { authorization: `Bearer ${tokA}`, 'x-session-epoch': String(devA.getEpoch()) },
    });
    assert.equal(dlRes.status, 200);
    assert.equal(await dlRes.text(), 'DRAW_IMAGE_BYTES');
  });

  it('authorizes historical desktop-pet chat images on demand across restarts while keeping non-chat blobs 403', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'coopanion-hub-hist-img-'));
    cleanups.push(() => rmSync(tmpDir, { recursive: true, force: true }));

    const oldChatTs = new Date(Date.now() - 40 * 24 * 60 * 60_000).toISOString();
    const recentChatTs = new Date().toISOString();
    const coreBlobs = new Map<string, { bytes: Uint8Array; mime: string }>([
      ['log:3:0', { bytes: Buffer.from('OLD_CHAT_IMG'), mime: 'image/png' }],
      ['log:4:0', { bytes: Buffer.from('RECENT_CHAT_IMG'), mime: 'image/png' }],
      ['log:5:0', { bytes: Buffer.from('CUA_PRIVATE_SCREENSHOT'), mime: 'image/png' }],
    ]);
    const storedEvents = new Map<number, Record<string, unknown>>([
      [
        3,
        {
          cursor: 3,
          type: 'desktop-pet.self',
          ts: oldChatTs,
          source: 'desktop-pet',
          origin: 'external',
          text: '',
          deliver: false,
          blobs: [{ handle: 'log:3:0', mime: 'image/png', name: 'old.png', fallbackText: '[图片]' }],
        },
      ],
      [
        4,
        {
          cursor: 4,
          type: 'desktop-pet.message',
          ts: recentChatTs,
          source: 'desktop-pet',
          origin: 'external',
          text: 'hi',
          deliver: true,
          blobs: [{ handle: 'log:4:0', mime: 'image/png', name: 'recent.png', fallbackText: '[图片]' }],
        },
      ],
      [
        5,
        {
          cursor: 5,
          type: 'screen.capture',
          ts: recentChatTs,
          source: 'desktop-control',
          origin: 'external',
          text: '',
          deliver: false,
          blobs: [{ handle: 'log:5:0', mime: 'image/png', name: 'cua.png', fallbackText: '[截屏]' }],
        },
      ],
    ]);

    const hub = new RemoteHubWorld({
      config: {
        edgeHost: '127.0.0.1',
        edgePort: 0,
        reconnectGraceMs: 5_000,
        toolReconnectWaitMs: 1_000,
        toolTimeoutMs: 5_000,
      },
    });
    const mockHost = {
      log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {}, child: () => mockHost.log },
      dataDir: tmpDir,
      blob: (h: string) => coreBlobs.get(h) ?? null,
      pushEvent: async () => ({ cursor: 6, blobs: [] }),
      store: {
        get: (cursor: number) => storedEvents.get(cursor),
        latestCursor: () => 5,
        range: () => [...storedEvents.values()],
        around: () => [],
        grep: () => [],
      },
      modelFacts: { accepts: () => true },
      notifyToolsChanged: () => {},
      notifyPromptsChanged: () => {},
    } as unknown as WorldHost;

    await hub.start(mockHost);
    cleanups.push(() => hub.stop());
    const port = hub.gateway.getPort();
    const tok = hub.issuePairingToken('Android-Hist').token;

    const ws = new WebSocket(`ws://127.0.0.1:${port}/edge/ws`, { headers: { authorization: `Bearer ${tok}` } });
    cleanups.push(() => ws.close());
    let epoch = 0;
    await new Promise<void>((resolve, reject) => {
      ws.once('open', resolve);
      ws.once('error', reject);
    });
    ws.on('message', (raw) => {
      const msg = JSON.parse(String(raw)) as HubToEdgeMessage;
      if (msg.type === 'server.welcome') epoch = msg.sessionEpoch;
    });
    ws.send(
      JSON.stringify({
        type: 'client.hello',
        protocolVersion: 4,
        deviceId: 'dev-hist',
        deviceAlias: 'Android-Hist',
        pairingToken: tok,
        platform: 'android',
        worlds: [{ worldId: 'desktop-pet', label: 'Desktop Pet', tools: [] }],
        packIds: [],
      }),
    );
    await waitUntil(() => epoch > 0, 2000);

    const headers = { authorization: `Bearer ${tok}`, 'x-session-epoch': String(epoch) };

    // 1) 未经过 chat.sync 的近期历史聊天图可直接拉取缩略图与原图
    const recentThumb = await fetch(`http://127.0.0.1:${port}/edge/blobs/${encodeURIComponent('log:4:0')}?thumb=1`, { headers });
    assert.equal(recentThumb.status, 200);
    assert.equal(await recentThumb.text(), 'RECENT_CHAT_IMG');
    const recentOrig = await fetch(`http://127.0.0.1:${port}/edge/blobs/${encodeURIComponent('log:4:0')}`, { headers });
    assert.equal(recentOrig.status, 200);

    // 2) 超过 30 天的历史聊天图：缩略图 200，原图按原事件时间返回 410
    const oldThumb = await fetch(`http://127.0.0.1:${port}/edge/blobs/${encodeURIComponent('log:3:0')}?thumb=1`, { headers });
    assert.equal(oldThumb.status, 200);
    const oldOrig = await fetch(`http://127.0.0.1:${port}/edge/blobs/${encodeURIComponent('log:3:0')}`, { headers });
    assert.equal(oldOrig.status, 410);

    // 3) 非聊天事件（CUA 截屏）仍严格 403
    const cuaRes = await fetch(`http://127.0.0.1:${port}/edge/blobs/${encodeURIComponent('log:5:0')}?thumb=1`, { headers });
    assert.equal(cuaRes.status, 403);
  });

  it('allows video/mp4 upload and isolates localOnlyMedia blobs from peer chat.sync and PC hydration', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'coopanion-hub-local-media-'));
    cleanups.push(() => rmSync(tmpDir, { recursive: true, force: true }));

    const coreBlobs = new Map<string, { bytes: Uint8Array; mime: string }>();
    const storedEvents = new Map<number, Record<string, unknown>>();
    let nextCursor = 20;

    const hub = new RemoteHubWorld({
      config: {
        edgeHost: '127.0.0.1',
        edgePort: 0,
        reconnectGraceMs: 5_000,
        toolReconnectWaitMs: 1_000,
        toolTimeoutMs: 5_000,
      },
    });
    const mockHost = {
      log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {}, child: () => mockHost.log },
      dataDir: tmpDir,
      blob: (h: string) => coreBlobs.get(h) ?? null,
      pushEvent: async (ev: { type: string; ts?: string; text?: string; meta?: Record<string, unknown>; blobs?: Array<{ bytes?: Uint8Array; mime?: string; name?: string }> }) => {
        const cursor = ++nextCursor;
        const storedBlobs = (ev.blobs ?? []).map((b, i) => {
          const handle = `log:${cursor}:${i}`;
          if (b.bytes && b.mime) coreBlobs.set(handle, { bytes: b.bytes, mime: b.mime });
          return { handle, mime: b.mime ?? 'application/octet-stream', ...(b.name ? { name: b.name } : {}) };
        });
        storedEvents.set(cursor, { cursor, ...ev, blobs: storedBlobs });
        return { cursor, blobs: storedBlobs };
      },
      store: {
        get: (cursor: number) => storedEvents.get(cursor),
        latestCursor: () => nextCursor,
        range: () => [...storedEvents.values()],
        around: () => [],
        grep: () => [],
      },
      modelFacts: { accepts: () => true },
      notifyToolsChanged: () => {},
      notifyPromptsChanged: () => {},
    } as unknown as WorldHost;

    await hub.start(mockHost);
    cleanups.push(() => hub.stop());
    const port = hub.gateway.getPort();
    const tokA = hub.issuePairingToken('Phone-A').token;
    const tokB = hub.issuePairingToken('PC-B').token;

    const peerMsgsB: HubToEdgeMessage[] = [];
    const connect = async (token: string, deviceId: string, alias: string, inbox?: HubToEdgeMessage[]) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/edge/ws`, { headers: { authorization: `Bearer ${token}` } });
      cleanups.push(() => ws.close());
      let epoch = 0;
      await new Promise<void>((resolve, reject) => {
        ws.once('open', resolve);
        ws.once('error', reject);
      });
      ws.on('message', (raw) => {
        const msg = JSON.parse(String(raw)) as HubToEdgeMessage;
        inbox?.push(msg);
        if (msg.type === 'server.welcome') epoch = msg.sessionEpoch;
      });
      ws.send(
        JSON.stringify({
          type: 'client.hello',
          protocolVersion: 4,
          deviceId,
          deviceAlias: alias,
          pairingToken: token,
          platform: 'android',
          worlds: [{ worldId: 'desktop-pet', label: 'Desktop Pet', tools: [] }],
          packIds: [],
        }),
      );
      await waitUntil(() => epoch > 0, 2000);
      return { ws, getEpoch: () => epoch };
    };

    const devA = await connect(tokA, 'dev-a', 'Phone-A');
    const devB = await connect(tokB, 'dev-b', 'PC-B', peerMsgsB);

    // 1) video/mp4 上传白名单放行
    const upVid = await fetch(`http://127.0.0.1:${port}/edge/blobs`, {
      method: 'POST',
      headers: { authorization: `Bearer ${tokA}`, 'content-type': 'video/mp4', 'x-blob-name': 'clip.mp4' },
      body: Buffer.from('FAKE_MP4_BYTES'),
    });
    assert.equal(upVid.status, 200);
    const vidJson = (await upVid.json()) as { handle: string };
    assert.ok(vidJson.handle.startsWith('edge:'));

    // 2) Phone-A 上报带 localOnlyMedia: true 的图片+文字事件 -> Core 收到 blobs，但 PC-B 的 chat.sync 不含 blobs 且拉图 403
    const upImg = await fetch(`http://127.0.0.1:${port}/edge/blobs`, {
      method: 'POST',
      headers: { authorization: `Bearer ${tokA}`, 'content-type': 'image/png', 'x-blob-name': 'local.png' },
      body: Buffer.from('LOCAL_ONLY_PNG'),
    });
    assert.equal(upImg.status, 200);
    const imgJson = (await upImg.json()) as { handle: string };

    devA.ws.send(
      JSON.stringify({
        type: 'event.push',
        deviceId: 'dev-a',
        seq: 1,
        trigger: 'flush',
        envelope: {
          type: 'desktop-pet.message',
          ts: new Date().toISOString(),
          source: 'desktop-pet',
          origin: 'external',
          text: '看看这张图',
          deliver: true,
          meta: { via: 'chat', text: '看看这张图', localOnlyMedia: true },
          blobs: [{ handle: imgJson.handle, mime: 'image/png', name: 'local.png', fallbackText: '[图片]' }],
        },
      }),
    );

    await waitUntil(() => peerMsgsB.some((m) => m.type === 'chat.sync' && m.event.type === 'desktop-pet.message'), 2000);
    const syncEv = peerMsgsB.find((m) => m.type === 'chat.sync' && m.event.type === 'desktop-pet.message') as Extract<HubToEdgeMessage, { type: 'chat.sync' }>;
    assert.equal(syncEv.event.blobs, undefined);
    assert.equal(syncEv.event.text, '看看这张图');

    // Core 侧确实收到了 blob，但 PC-B 无法通过 /edge/blobs 拉取
    const saved = storedEvents.get(21) as { blobs?: Array<{ handle: string }> } | undefined;
    assert.equal(saved?.blobs?.length, 1);
    const savedHandle = saved!.blobs![0].handle;
    const peerDl = await fetch(`http://127.0.0.1:${port}/edge/blobs/${encodeURIComponent(savedHandle)}?thumb=1`, {
      headers: { authorization: `Bearer ${tokB}`, 'x-session-epoch': String(devB.getEpoch()) },
    });
    assert.equal(peerDl.status, 403);

    // 3) ProxyWorldHost.hydrateRecentEvents 过滤远端 localOnlyMedia 纯语音/纯图并剥离文字消息的 blobs
    const outboxDir = mkdtempSync(join(tmpdir(), 'coopanion-proxy-local-media-'));
    cleanups.push(() => rmSync(outboxDir, { recursive: true, force: true }));
    const outbox = new WalOutbox({ filePath: join(outboxDir, 'outbox.json') });
    const proxy = new ProxyWorldHost({
      deviceId: 'dev-b',
      outbox,
      sendToHub: () => true,
      isConnected: () => true,
      getSessionEpoch: () => 1,
    });
    let mountedHost: WorldHost | null = null;
    await proxy.mountWorld({
      id: 'desktop-pet',
      start: async (h) => {
        mountedHost = h;
      },
      stop: async () => {},
      tools: () => [],
      envPromptVars: async () => ({}),
    });
    proxy.hydrateRecentEvents([
      {
        cursor: 100,
        type: 'desktop-pet.speech',
        ts: new Date().toISOString(),
        source: 'desktop-pet',
        origin: 'external',
        text: '[Device: Phone-A] [语音]',
        meta: { via: 'voice', deviceId: 'dev-a', localOnlyMedia: true },
        blobs: [{ handle: 'log:100:0', mime: 'audio/wav', fallbackText: '[语音]' }],
      } as unknown as EventEnvelope,
      {
        cursor: 101,
        type: 'desktop-pet.message',
        ts: new Date().toISOString(),
        source: 'desktop-pet',
        origin: 'external',
        text: '[Device: Phone-A] 帮我看下',
        meta: { via: 'chat', text: '帮我看下', deviceId: 'dev-a', localOnlyMedia: true },
        blobs: [{ handle: 'log:101:0', mime: 'image/png', fallbackText: '[图片]' }],
      } as unknown as EventEnvelope,
    ]);
    const hydrated = mountedHost!.store.range({});
    assert.equal(hydrated.length, 1);
    assert.equal(hydrated[0].cursor, 101);
    assert.equal(hydrated[0].blobs, undefined);
  });

  it('suppresses one-shot desktop-pet.figure echo after applyCloudSharedConfig while allowing failures and manual switches', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'coopanion-figure-suppress-'));
    try {
      const outbox = new WalOutbox({ filePath: join(dir, 'outbox.jsonl') });
      const sent: Array<Record<string, unknown>> = [];
      const localPushed: string[] = [];
      const petState = loadOrCreateEdgeState(dir);
      const petHost = new DesktopPetHost({
        dataDir: dir,
        state: petState,
        proxyHost: null as unknown as ProxyWorldHost,
        shouldMount: false,
        getLanguage: () => 'zh',
        isConnected: () => true,
        isGuideRunning: () => false,
        persistState: async () => {},
        scheduleCapabilitiesUpdate: () => {},
        triggerGuide: async () => {},
        pushLog: () => {},
        getDeclaredSharedFields: () => undefined,
      });
      // Seed internal cfg so applyCloudSharedConfig updates desktop-pet skin
      (petHost as unknown as { cfg: Record<string, unknown> }).cfg = { skin: { figure: 'coo' } };

      const proxy = new ProxyWorldHost({
        deviceId: 'dev-edge-1',
        outbox,
        sendToHub: (msg) => {
          sent.push(msg as unknown as Record<string, unknown>);
          return true;
        },
        isConnected: () => true,
        getSessionEpoch: () => 1,
        shouldSuppressUpload: (worldId, eventType, meta) =>
          worldId === 'desktop-pet' && petHost.consumeCloudFigureSyncSuppress(eventType, meta),
        onLocalEventPushed: (_worldId, eventType) => {
          localPushed.push(eventType);
        },
      });
      let host: WorldHost | null = null;
      await proxy.mountWorld({
        id: 'desktop-pet',
        start: async (h) => { host = h; },
        stop: async () => {},
        tools: () => [],
        envPromptVars: async () => ({}),
      });

      // Cloud pushes skin.figure = 'ginka'
      petHost.applyCloudSharedConfig('desktop-pet', { skin: { figure: 'ginka' } });

      // 1. Load failure must NEVER be suppressed
      await host!.pushEvent({
        type: 'desktop-pet.figure',
        source: 'desktop-pet',
        ts: new Date().toISOString(),
        text: '[figure] ginka failed',
        meta: { figure: { kind: 'failed', name: { id: 'ginka', zh: 'Ginka' }, reason: 'boom' } },
      });
      assert.equal(sent.length, 1);

      // 2. Passive sync echo matching 'ginka' MUST be suppressed (not uploaded to Hub)
      await host!.pushEvent({
        type: 'desktop-pet.figure',
        source: 'desktop-pet',
        ts: new Date().toISOString(),
        text: '[figure] now ginka',
        meta: { figure: { kind: 'figure', name: { id: 'ginka', zh: 'Ginka' } } },
      });
      assert.equal(sent.length, 1);
      assert.equal(localPushed.length, 2);

      // 3. Subsequent manual switch to 'ginka' after one-shot consumption MUST upload normally
      await host!.pushEvent({
        type: 'desktop-pet.figure',
        source: 'desktop-pet',
        ts: new Date().toISOString(),
        text: '[figure] manual ginka',
        meta: { figure: { kind: 'figure', name: { id: 'ginka', zh: 'Ginka' } } },
      });
      assert.equal(sent.length, 2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('triggerRemoteSelfUpdate forwards x-coopanion-edge-token header and target tag', async () => {
    let seenUrl = '';
    let seenToken = '';
    let seenBody = '';
    const srv: Server = createServer((req, res) => {
      seenUrl = req.url ?? '';
      seenToken = String(req.headers['x-coopanion-edge-token'] ?? '');
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        seenBody = Buffer.concat(chunks).toString('utf8');
        res.statusCode = 200;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ ok: true, status: 'started', targetTag: 'edge-v0.2.29' }));
      });
    });
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
    const addr = srv.address();
    assert.ok(addr && typeof addr === 'object');
    try {
      const resp = await triggerRemoteSelfUpdate(
        {
          remoteCoreUrl: `http://127.0.0.1:${addr.port}`,
          pairingToken: '  tok_test_edge_update_123  ',
        },
        'edge-v0.2.29',
      );
      assert.equal(seenUrl, '/api/webui/providers/world%3Aremote-hub/panels/diagnostics/triggerUpdate');
      assert.equal(seenToken, 'tok_test_edge_update_123');
      assert.deepEqual(JSON.parse(seenBody), { args: ['edge-v0.2.29'] });
      assert.deepEqual(resp, { ok: true, status: 'started', targetTag: 'edge-v0.2.29' });
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });

  it('emits full manifest desktop-pet.figure on manual switch when local pet window is disconnected, and skips when connected', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'coopanion-headless-figure-'));
    try {
      const outbox = new WalOutbox({ filePath: join(dir, 'outbox.jsonl') });
      const sent: Array<{ envelope?: { type?: string; text?: string; meta?: Record<string, unknown> } }> = [];
      let petConnected = false;
      const petState = loadOrCreateEdgeState(dir);
      const petHost = new DesktopPetHost({
        dataDir: dir,
        state: petState,
        proxyHost: null as unknown as ProxyWorldHost,
        shouldMount: false,
        getLanguage: () => 'zh',
        isConnected: () => true,
        isGuideRunning: () => false,
        persistState: async () => {},
        scheduleCapabilitiesUpdate: () => {},
        triggerGuide: async () => {},
        pushLog: () => {},
        getDeclaredSharedFields: () => undefined,
      });

      const proxy = new ProxyWorldHost({
        deviceId: 'dev-pc-1',
        outbox,
        sendToHub: (msg) => {
          sent.push(msg as unknown as { envelope?: { type?: string; text?: string; meta?: Record<string, unknown> } });
          return true;
        },
        isConnected: () => true,
        getSessionEpoch: () => 1,
        shouldSuppressUpload: (worldId, eventType, meta) =>
          worldId === 'desktop-pet' && petHost.consumeCloudFigureSyncSuppress(eventType, meta),
      });

      let host: WorldHost | null = null;
      await proxy.mountWorld({
        id: 'desktop-pet',
        start: async (h) => { host = h; },
        stop: async () => {},
        tools: () => [],
        envPromptVars: async () => ({}),
      });

      const internal = petHost as unknown as {
        cfg: Record<string, unknown>;
        worldHost: WorldHost | null;
        world: Record<string, unknown>;
      };
      internal.cfg = { skin: { figure: 'whale', scheme: 'original' } };
      internal.worldHost = host;
      internal.world = {
        petState: () => ({ connected: petConnected, inWindow: petConnected, onDesktop: petConnected }),
        packs: () => [
          {
            id: 'my-fox-girl',
            manifest: {
              name: { zh: '九尾狐', en: 'Fox Girl' },
              about: { zh: '银发狐耳少女', en: 'Silver-haired fox girl' },
              axes: [
                {
                  id: 'outfit',
                  name: { zh: '服装', en: 'Outfit' },
                  options: [
                    { id: 'winter', name: { zh: '冬日大衣', en: 'Winter Coat' } },
                    { id: 'summer', name: { zh: '夏日浴衣', en: 'Yukata' } },
                  ],
                },
              ],
              presets: [
                { id: 'winter', pick: { outfit: 'winter' } },
                { id: 'summer', pick: { outfit: 'summer' } },
              ],
            },
          },
        ],
      };

      // Simulate stale cloud sync suppression for 'my-fox-girl' while window is closed
      petHost.applyCloudSharedConfig('desktop-pet', { skin: { figure: 'my-fox-girl', scheme: 'winter' } });
      internal.cfg = { skin: { figure: 'whale', scheme: 'original' } };

      // 1. Manual switch to third-party figure while pet window is disconnected -> emits full manifest figure event
      petHost.saveConfigGroup('world:desktop-pet', {
        'worlds.desktop-pet.skin.figure': 'my-fox-girl',
        'worlds.desktop-pet.skin.scheme': 'winter',
      });
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(sent.length, 1);
      assert.equal(sent[0].envelope?.type, 'desktop-pet.figure');
      assert.equal(sent[0].envelope?.text, '[figure] 你现在的样子:九尾狐,银发狐耳少女(服装:冬日大衣)。');
      assert.deepEqual(sent[0].envelope?.meta, {
        figure: { kind: 'figure', name: { zh: '九尾狐', en: 'Fox Girl', id: 'my-fox-girl' } },
      });

      // 2. Manual dress switch on same figure while disconnected -> emits kind='dress'
      petHost.saveConfigGroup('world:desktop-pet', {
        'worlds.desktop-pet.skin.scheme': 'summer',
      });
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(sent.length, 2);
      assert.equal(sent[1].envelope?.text, '[figure] 你现在的样子:九尾狐,银发狐耳少女(服装:夏日浴衣)。');
      assert.deepEqual(sent[1].envelope?.meta, {
        figure: { kind: 'dress', name: { zh: '九尾狐', en: 'Fox Girl', id: 'my-fox-girl' } },
      });

      // 3. When local pet window IS connected, do NOT emit duplicate fallback (native onFigure handles it)
      petConnected = true;
      petHost.saveConfigGroup('world:desktop-pet', {
        'worlds.desktop-pet.skin.scheme': 'winter',
      });
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(sent.length, 2);

      // 4. Re-opening the pet window arms suppression for the current figure so initial onFigure does not ghost-emit,
      //    while a subsequent manual switch or load failure still passes through
      await (petHost as unknown as { openPetWindow: (r: 'summon') => Promise<string> }).openPetWindow('summon');
      await host!.pushEvent({
        type: 'desktop-pet.figure',
        source: 'desktop-pet',
        ts: new Date().toISOString(),
        text: '[figure] ghost on window appear',
        meta: { figure: { kind: 'figure', name: { id: 'my-fox-girl', zh: '九尾狐' } } },
      });
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(sent.length, 2);

      // 5. Scheme-only cloud shared config update (no skin.figure in patch) still arms suppression for current figure
      petHost.applyCloudSharedConfig('desktop-pet', { skin: { scheme: 'summer' } });
      await host!.pushEvent({
        type: 'desktop-pet.figure',
        source: 'desktop-pet',
        ts: new Date().toISOString(),
        text: '[figure] dress echo after scheme-only sync',
        meta: { figure: { kind: 'dress', name: { id: 'my-fox-girl', zh: '九尾狐' } } },
      });
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(sent.length, 2);

      // 6. Cold-start vocab-only desktop-pet.figure (no meta.figure) right after openPetWindow is also suppressed
      await (petHost as unknown as { openPetWindow: (r: 'summon') => Promise<string> }).openPetWindow('summon');
      await host!.pushEvent({
        type: 'desktop-pet.figure',
        source: 'desktop-pet',
        ts: new Date().toISOString(),
        text: '[figure] 词表变了。新增或样子变了的:...',
        meta: {},
      });
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(sent.length, 2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('deduplicates redundant desktop-pet.figure echoes in RemoteHubWorld while allowing dress changes and failures', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'coopanion-hub-figure-dedup-'));
    const port = 17960 + Math.floor(Math.random() * 200);
    const hub = new RemoteHubWorld({
      dataDir: dir,
      config: { edgeHost: '127.0.0.1', edgePort: port },
    });
    const pushedToCore: Array<{ type: string; text?: string; meta?: Record<string, unknown> }> = [];
    let cursorSeq = 1;
    const fakeCoreHost = {
      pushEvent: async (ev: { type: string; text?: string; meta?: Record<string, unknown> }) => {
        pushedToCore.push(ev);
        return { cursor: cursorSeq++, ...ev };
      },
      store: { latestCursor: () => cursorSeq - 1, range: () => [] },
      blob: () => null,
      log: { info: () => {}, warn: () => {}, error: () => {} },
    } as unknown as WorldHost;

    await hub.start(fakeCoreHost);
    try {
      const sentA: Array<Record<string, unknown>> = [];
      const sentB: Array<Record<string, unknown>> = [];
      const sockA = {
        deviceId: 'dev-a',
        send: (m: Record<string, unknown>) => sentA.push(m),
      } as unknown as Parameters<typeof hub['handleEdgeMessage']>[0];
      const sockB = {
        deviceId: 'dev-b',
        send: (m: Record<string, unknown>) => sentB.push(m),
      } as unknown as Parameters<typeof hub['handleEdgeMessage']>[0];

      const internal = hub as unknown as {
        handleEdgeMessage: (s: unknown, m: unknown) => Promise<void> | void;
      };

      // 1. Device A pushes config (whale:winter) + desktop-pet.figure -> delivered to Core
      await internal.handleEdgeMessage(sockA, {
        type: 'config.push',
        worldId: 'desktop-pet',
        sharedConfig: { skin: { figure: 'whale', scheme: 'winter' } },
      });
      await internal.handleEdgeMessage(sockA, {
        type: 'event.push',
        deviceId: 'dev-a',
        seq: 1,
        trigger: 'debounce',
        envelope: {
          type: 'desktop-pet.figure',
          source: 'desktop-pet',
          ts: new Date().toISOString(),
          text: '[figure] 你现在的样子:鲸鱼(冬日)。',
          meta: { figure: { kind: 'figure', name: { id: 'whale', zh: '鲸鱼' } } },
        },
      });
      assert.equal(pushedToCore.length, 1);

      // 2. Device B echoes same whale:winter -> Hub drops it (does NOT push to Core) and still ACKs WAL
      await internal.handleEdgeMessage(sockB, {
        type: 'event.push',
        deviceId: 'dev-b',
        seq: 1,
        trigger: 'debounce',
        envelope: {
          type: 'desktop-pet.figure',
          source: 'desktop-pet',
          ts: new Date().toISOString(),
          text: '[figure] You now look like this: Whale (Winter).',
          meta: { figure: { kind: 'figure', name: { id: 'whale', en: 'Whale' } } },
        },
      });
      assert.equal(pushedToCore.length, 1);
      assert.ok(sentB.some((m) => m.type === 'event.ack' && m.ackSeq === 1));

      // 2b. Device B sends vocab-only desktop-pet.figure (no meta.figure) while shared skin is still whale:winter -> Hub drops it
      await internal.handleEdgeMessage(sockB, {
        type: 'event.push',
        deviceId: 'dev-b',
        seq: 2,
        trigger: 'debounce',
        envelope: {
          type: 'desktop-pet.figure',
          source: 'desktop-pet',
          ts: new Date().toISOString(),
          text: '[figure] 词表变了。新增或样子变了的:...',
          meta: {},
        },
      });
      assert.equal(pushedToCore.length, 1);
      assert.ok(sentB.some((m) => m.type === 'event.ack' && m.ackSeq === 2));

      // 3. Device A switches dress on same figure (whale:summer) -> delivered to Core
      await internal.handleEdgeMessage(sockA, {
        type: 'config.push',
        worldId: 'desktop-pet',
        sharedConfig: { skin: { figure: 'whale', scheme: 'summer' } },
      });
      await internal.handleEdgeMessage(sockA, {
        type: 'event.push',
        deviceId: 'dev-a',
        seq: 2,
        trigger: 'debounce',
        envelope: {
          type: 'desktop-pet.figure',
          source: 'desktop-pet',
          ts: new Date().toISOString(),
          text: '[figure] 你现在的样子:鲸鱼(夏日)。',
          meta: { figure: { kind: 'dress', name: { id: 'whale', zh: '鲸鱼' } } },
        },
      });
      assert.equal(pushedToCore.length, 2);

      // 4. Load failure (kind: 'failed') is NEVER deduplicated
      await internal.handleEdgeMessage(sockB, {
        type: 'event.push',
        deviceId: 'dev-b',
        seq: 3,
        trigger: 'flush',
        envelope: {
          type: 'desktop-pet.figure',
          source: 'desktop-pet',
          ts: new Date().toISOString(),
          text: '[figure] whale failed',
          meta: { figure: { kind: 'failed', name: { id: 'whale' }, reason: 'corrupt' } },
        },
      });
      assert.equal(pushedToCore.length, 3);
    } finally {
      await hub.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('pushes piggyback deferred remote_hub.pet_moved only on panel cross-device moves, deduplicating chained and round-trip moves', async () => {
    const fakeHost = new FakeHost();
    const deferredQueue: Array<{ type: string; trigger?: string; render: () => unknown }> = [];
    fakeHost.pushDeferred = ((spec: { type: string; render: () => unknown }, opts?: { trigger?: string }) => {
      deferredQueue.push({ type: spec.type, trigger: opts?.trigger, render: spec.render });
    }) as typeof fakeHost.pushDeferred;

    const hub = new RemoteHubWorld({
      config: {
        enabled: true,
        edgeHost: '127.0.0.1',
        edgePort: 0,
        reconnectGraceMs: 5000,
        toolReconnectWaitMs: 1000,
        toolTimeoutMs: 5000,
        outputRouting: 'follow-input',
        petPresenceMode: 'single',
      },
    });
    await hub.start(fakeHost);
    cleanups.push(() => hub.stop());
    const hubPort = hub.gateway.getPort();

    const connectDev = async (token: string, deviceId: string, alias: string) => {
      const ws = new WebSocket(`ws://127.0.0.1:${hubPort}/edge/ws`, { headers: { authorization: `Bearer ${token}` } });
      await new Promise<void>((r) => ws.once('open', () => r()));
      cleanups.push(() => { try { ws.close(); } catch { /* ignore */ } });
      let welcomed = false;
      ws.on('message', (raw) => {
        const m = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
        if (m.type === 'server.welcome') welcomed = true;
        if (m.type === 'pet.presence' && typeof m.requestId === 'string') {
          ws.send(JSON.stringify({ type: 'pet.presence_ack', requestId: m.requestId, ok: true }));
        }
        if (m.type === 'fx.choreography' && typeof m.requestId === 'string') {
          ws.send(JSON.stringify({ type: 'fx.choreography_ack', requestId: m.requestId, ok: true, runId: m.runId }));
        }
      });
      ws.send(JSON.stringify({
        type: 'client.hello',
        protocolVersion: 4,
        deviceId,
        deviceAlias: alias,
        pairingToken: token,
        platform: 'win32',
        worlds: [{ worldId: 'desktop-pet', label: '桌宠', tools: [] }],
        packIds: [],
      }));
      await waitUntil(() => welcomed, 2000);
      return ws;
    };

    const tokA = hub.issuePairingToken('DeskA').token;
    const tokB = hub.issuePairingToken('PhoneB').token;
    const tokC = hub.issuePairingToken('TabC').token;
    await connectDev(tokA, 'dev-a', 'DeskA');
    await connectDev(tokB, 'dev-b', 'PhoneB');
    await connectDev(tokC, 'dev-c', 'TabC');

    const panel = hub.webUi();
    assert.ok(panel.invoke);
    const invokePanel = panel.invoke;

    // 1. 面板连点 A -> B -> C：仅在消费期产出 1 条最终落点消息，第 2 条自动蒸发
    const r1 = (await invokePanel('devices', 'movePetToDevice', ['PhoneB'])) as { ok: boolean };
    assert.equal(r1.ok, true);
    const r2 = (await invokePanel('devices', 'movePetToDevice', ['TabC'])) as { ok: boolean };
    assert.equal(r2.ok, true);

    assert.equal(deferredQueue.length, 2);
    assert.equal(deferredQueue[0]!.type, 'remote_hub.pet_moved');
    assert.equal(deferredQueue[0]!.trigger, 'piggyback');
    const rendered1 = deferredQueue.map((d) => d.render()).filter((t) => t !== null);
    deferredQueue.length = 0;
    assert.equal(rendered1.length, 1);
    assert.equal(rendered1[0], '[Device: TabC] 用户已手动将桌宠从「DeskA」移至「TabC」。');

    // 2. 面板折返 C -> B -> C：消费期全部返回 null 蒸发
    assert.equal(((await invokePanel('devices', 'movePetToDevice', ['PhoneB'])) as { ok: boolean }).ok, true);
    assert.equal(((await invokePanel('devices', 'movePetToDevice', ['TabC'])) as { ok: boolean }).ok, true);
    const rendered2 = deferredQueue.map((d) => d.render()).filter((t) => t !== null);
    deferredQueue.length = 0;
    assert.equal(rendered2.length, 0);

    // 3. 传送失败（目标不在线）与同设备演示（C -> C）都不入队
    const failRes = (await invokePanel('devices', 'movePetToDevice', ['MissingDev'])) as { ok: boolean };
    assert.equal(failRes.ok, false);
    const sameRes = (await invokePanel('devices', 'movePetToDevice', ['TabC'])) as { ok: boolean };
    assert.equal(sameRes.ok, true);
    assert.equal(deferredQueue.length, 0);

    // 4. AI 工具调用 pet_move_to_device（C -> A）不入队，但会同步基线供后续手动移动使用
    const moveTool = hub.tools().find((t) => t.name === 'pet_move_to_device');
    assert.ok(moveTool);
    const toolOut = await moveTool.handler({ device: 'DeskA' }, {} as never);
    assert.equal(typeof toolOut === 'object' && toolOut !== null ? toolOut.failed : undefined, undefined);
    assert.equal(deferredQueue.length, 0);

    // 紧接着手动 A -> B，应以 DeskA 作为起点报出
    assert.equal(((await invokePanel('devices', 'movePetToDevice', ['PhoneB'])) as { ok: boolean }).ok, true);
    const rendered3 = deferredQueue.map((d) => d.render()).filter((t) => t !== null);
    deferredQueue.length = 0;
    assert.equal(rendered3.length, 1);
    assert.equal(rendered3[0], '[Device: PhoneB] 用户已手动将桌宠从「DeskA」移至「PhoneB」。');
  });

  it('R3: computeSharedConfigBackfill skips empty devices, isolates local-only fields, and supports third-party worlds', () => {
    assert.deepEqual(computeSharedConfigBackfill('desktop-pet', {}, {}), {});
    assert.deepEqual(computeSharedConfigBackfill('desktop-pet', undefined, undefined), {});
    const persisted = {
      user: '老大', touch: { enabled: true }, selfAdjust: 'default', roam: { enabled: true },
      skin: { figure: 'kitten', look: 'classic' }, cua: { enabled: true }, window: { scale: 1.5 },
    };
    const cloudShared = { roam: { enabled: false }, user: '' };
    assert.deepEqual(computeSharedConfigBackfill('desktop-pet', persisted, cloudShared), {
      user: '老大', touch: { enabled: true }, selfAdjust: 'default', skin: { figure: 'kitten', look: 'classic' },
    });
    assert.deepEqual(
      computeSharedConfigBackfill('desktop-pet', persisted, { ...cloudShared, skin: { figure: 'whale' } }),
      { user: '老大', touch: { enabled: true }, selfAdjust: 'default' },
    );
    const thirdPartyMissing = computeSharedConfigBackfill(
      'pet-farm',
      { farmTheme: 'spring', autoWater: true, localCachePath: 'C:/tmp' },
      { farmTheme: 'autumn' },
      { explicitSharedFields: new Set(['farmTheme', 'autoWater']) },
    );
    assert.deepEqual(thirdPartyMissing, { autoWater: true });
  });

  it('R3: server.welcome sends sharedConfigRevisions and config.push enforces expectedRevision with conflict sync', async () => {
    const fakeHost = new FakeHost();
    const tmpDir = mkdtempSync(join(tmpdir(), 'hub-r3-rev-'));
    const hub = new RemoteHubWorld({
      dataDir: tmpDir,
      config: { enabled: true, edgeHost: '127.0.0.1', edgePort: 0, reconnectGraceMs: 5000, toolReconnectWaitMs: 1000, toolTimeoutMs: 5000, outputRouting: 'follow-input', petPresenceMode: 'all' },
    });
    await hub.start(fakeHost as unknown as WorldHost);
    const port = hub.gateway.getPort();
    const { token: tokA } = hub.issuePairingToken('Device-A');
    const { token: tokB } = hub.issuePairingToken('Device-B');
    const msgsA: Array<Record<string, unknown>> = [];
    const msgsB: Array<Record<string, unknown>> = [];
    const connectDev = async (token: string, deviceId: string, alias: string, out: Array<Record<string, unknown>>) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/edge/ws`, { headers: { authorization: `Bearer ${token}` } });
      await new Promise<void>((res, rej) => { ws.once('open', () => res()); ws.once('error', rej); });
      ws.on('message', (raw) => { try { out.push(JSON.parse(String(raw)) as Record<string, unknown>); } catch {} });
      ws.send(JSON.stringify({ type: 'client.hello', protocolVersion: 4, deviceId, deviceAlias: alias, pairingToken: token, platform: 'win32', worlds: [], packIds: [] }));
      await waitUntil(() => out.some((m) => m.type === 'server.welcome'), 2000);
      return ws;
    };
    const wsA = await connectDev(tokA, 'dev-r3-a', 'PC-A', msgsA);
    const wsB = await connectDev(tokB, 'dev-r3-b', 'PC-B', msgsB);
    try {
      const welcomeA = msgsA.find((m) => m.type === 'server.welcome') as { sharedConfigRevisions?: Record<string, number> };
      assert.deepEqual(welcomeA.sharedConfigRevisions, {});
      wsA.send(JSON.stringify({ type: 'config.push', worldId: 'desktop-pet', sharedConfig: { touch: { enabled: true }, user: '老大' }, expectedRevision: 0 }));
      await waitUntil(() => msgsB.some((m) => m.type === 'config.sync' && m.revision === 1), 2000);
      assert.equal(msgsA.some((m) => m.type === 'config.sync'), false);
      wsB.send(JSON.stringify({ type: 'config.push', worldId: 'desktop-pet', sharedConfig: { user: '冲突覆盖尝试' }, expectedRevision: 0 }));
      await waitUntil(() => msgsB.some((m) => m.type === 'config.sync' && m.reason === 'conflict' && m.revision === 1), 2000);
      const conflictSync = msgsB.find((m) => m.type === 'config.sync' && m.reason === 'conflict') as { sharedConfig?: Record<string, unknown>; revision?: number };
      assert.equal(conflictSync.revision, 1);
      assert.equal(conflictSync.sharedConfig?.user, '老大');
      assert.equal(hub.getSharedWorldConfigs()['desktop-pet']?.user, '老大');
      wsB.send(JSON.stringify({ type: 'config.push', worldId: 'desktop-pet', sharedConfig: { selfAdjust: 'default' }, expectedRevision: 1 }));
      await waitUntil(() => msgsA.some((m) => m.type === 'config.sync' && m.revision === 2), 2000);
      assert.equal(hub.getSharedWorldConfigs()['desktop-pet']?.selfAdjust, 'default');
      assert.equal(hub.getSharedWorldConfigs()['desktop-pet']?.user, '老大');
      const { token: tokC } = hub.issuePairingToken('Device-C');
      const msgsC: Array<Record<string, unknown>> = [];
      const wsC = await connectDev(tokC, 'dev-r3-c', 'PC-C', msgsC);
      const welcomeC = msgsC.find((m) => m.type === 'server.welcome') as { sharedConfigRevisions?: Record<string, number> };
      assert.deepEqual(welcomeC.sharedConfigRevisions, { 'desktop-pet': 2 });
      wsC.close();
    } finally {
      wsA.close(); wsB.close(); await hub.stop(); rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('envPromptVars deduplicates unanimous placeholders, sinks differing vars per device, compacts empty-var plugins, and emits global multi-device rules once', async () => {
    // 1. Edge ProxyWorldHost 必须原样上报模板与完整 envVars（不做本地预渲染）
    const tmpDir = mkdtempSync(join(tmpdir(), 'edge-envprompt-'));
    const outbox = new WalOutbox({ filePath: join(tmpDir, 'outbox.json') });
    const proxy = new ProxyWorldHost({
      deviceId: 'dev-raw',
      outbox,
      sendToHub: () => true,
      isConnected: () => true,
      getSessionEpoch: () => 1,
    });
    await proxy.mountWorld(
      {
        id: 'desktop-pet',
        start: async () => {},
        stop: async () => {},
        tools: () => [],
        envPromptVars: () => ({ 'pet.user': '船长', 'pet.voice': '已开启', 'pet.cua': '支持桌面点击' }),
      },
      {
        label: 'Desktop Pet',
        staticEnvPrompt: '你好{{pet.user}}，语音输入{{pet.voice}}。\n\n{{pet.cua}}',
      },
    );
    const [rawDesc] = await proxy.collectWorldDescriptors();
    assert.equal(rawDesc.staticEnvPrompt, '你好{{pet.user}}，语音输入{{pet.voice}}。\n\n{{pet.cua}}');
    assert.deepEqual(rawDesc.envVars, { 'pet.user': '船长', 'pet.voice': '已开启', 'pet.cua': '支持桌面点击' });

    // 2. Hub 端统一渲染：一致占位符入正文、差异占位符（独立行/行内）下沉、{{name | fallback}}、无变量插件紧凑单行、全局规范仅一次
    const fakeHost = new FakeHost();
    const hub = new RemoteHubWorld({
      dataDir: tmpDir,
      config: {
        enabled: true,
        edgeHost: '127.0.0.1',
        edgePort: 0,
        reconnectGraceMs: 5000,
        toolReconnectWaitMs: 1000,
        toolTimeoutMs: 5000,
        outputRouting: 'follow-input',
        petPresenceMode: 'all',
      },
    });
    await hub.start(fakeHost as unknown as WorldHost);
    const port = hub.gateway.getPort();
    const openSockets: WebSocket[] = [];
    const connectRaw = async (
      token: string,
      deviceId: string,
      alias: string,
      platform: string,
      worlds: Array<{ worldId: string; staticEnvPrompt?: string; envVars?: Record<string, string> }>,
    ): Promise<void> => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/edge/ws`, {
        headers: { authorization: `Bearer ${token}` },
      });
      openSockets.push(ws);
      await new Promise<void>((resolve, reject) => {
        ws.once('open', () => resolve());
        ws.once('error', (e) => reject(e));
      });
      const welcomed = new Promise<void>((resolve) => {
        ws.on('message', (d) => {
          const m = JSON.parse(String(d)) as { type: string };
          if (m.type === 'server.welcome') resolve();
        });
      });
      ws.send(JSON.stringify({
        type: 'client.hello',
        protocolVersion: 4,
        deviceId,
        deviceAlias: alias,
        pairingToken: token,
        platform,
        worlds: worlds.map((w) => ({
          worldId: w.worldId,
          label: w.worldId,
          tools: [],
          ...(w.staticEnvPrompt ? { staticEnvPrompt: w.staticEnvPrompt } : {}),
          ...(w.envVars ? { envVars: w.envVars } : {}),
        })),
        packIds: [],
      }));
      await welcomed;
    };

    try {
      const petTemplate = [
        '## 桌宠',
        '称呼：{{pet.user}}，问候：{{pet.greeting | 你好呀}}，语音输入{{pet.voice}}。',
        '',
        '{{pet.cua}}',
      ].join('\n');

      const { token: tokPc } = hub.issuePairingToken('PC');
      await connectRaw(tokPc, 'dev-ep-pc', 'PC', 'win32', [
        {
          worldId: 'desktop-pet',
          staticEnvPrompt: petTemplate,
          envVars: {
            'pet.user': '船长',
            'pet.greeting': '',
            'pet.voice': '已开启',
            'pet.cua': '### 桌面操控\n支持截图与点击',
            mouseX: '999',
          },
        },
        {
          worldId: 'pet-farm',
          staticEnvPrompt: '## 农场\n你可以种菜与浇水。',
          envVars: {},
        },
      ]);

      // 单设备时：所有占位符均一致直接渲染进正文，无 [多设备调度规范]
      const singleSummary = hub.envPromptVars()!['remoteHub.summary'];
      assert.ok(singleSummary.includes('称呼：船长，问候：你好呀，语音输入已开启。'));
      assert.ok(singleSummary.includes('### 桌面操控\n支持截图与点击'));
      assert.ok(singleSummary.includes('运行设备：PC（win32）'));
      assert.ok(!singleSummary.includes('[多设备调度规范]'));
      assert.ok(!singleSummary.includes('mouseX'));

      // 接入第二台设备（Android）：pet.user/pet.greeting 一致，pet.voice/pet.cua 有差异；pet-farm 两端均无额外 envVars
      const { token: tokPhone } = hub.issuePairingToken('Android 手机');
      await connectRaw(tokPhone, 'dev-ep-phone', 'Android 手机', 'android', [
        {
          worldId: 'desktop-pet',
          staticEnvPrompt: petTemplate,
          envVars: {
            'pet.user': '船长',
            'pet.greeting': '',
            'pet.voice': '未开启',
            'pet.cua': '',
          },
        },
        {
          worldId: 'pet-farm',
          staticEnvPrompt: '## 农场\n你可以种菜与浇水。',
          envVars: {},
        },
      ]);

      const multiSummary = hub.envPromptVars()!['remoteHub.summary'];
      // 1) 一致占位符填入正文，不重复出现在设备行
      assert.ok(multiSummary.includes('称呼：船长，问候：你好呀，语音输入（见下方各设备）。'));
      assert.ok(!multiSummary.includes('pet.user:'));
      assert.ok(!multiSummary.includes('pet.greeting:'));
      // 2) 独立行差异占位符 {{pet.cua}} 从正文移除并下沉至 PC 行下；行内 {{pet.voice}} 下沉至两台设备行下
      assert.ok(!multiSummary.includes('{{pet.cua}}'));
      assert.ok(!multiSummary.includes('{{pet.voice}}'));
      assert.ok(multiSummary.includes('### 运行设备（desktop-pet）'));
      assert.ok(multiSummary.includes('- **[PC]**（win32）：pet.voice: 已开启\n  - pet.cua:\n    ### 桌面操控\n    支持截图与点击'));
      assert.ok(multiSummary.includes('- **[Android 手机]**（android）：pet.voice: 未开启'));
      // 3) 无额外 envVars 的 pet-farm 走紧凑单行，不展开 ### 运行设备（pet-farm）
      assert.ok(multiSummary.includes('运行设备：PC（win32）、Android 手机（android）'));
      assert.ok(!multiSummary.includes('### 运行设备（pet-farm）'));
      // 4) 全局 [多设备调度规范] 全篇仅出现 1 次，且精准限定工具参数包含 device 的多端扩展
      assert.equal(multiSummary.split('[多设备调度规范]').length - 1, 1);
      assert.ok(multiSummary.includes('工具参数包含 `device`'));
      assert.equal(multiSummary.split('[设备动态上下线说明]').length - 1, 1);
    } finally {
      for (const ws of openSockets) ws.close();
      await hub.stop();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('Edge Pet Guide onboarding name skip', () => {
  it('skips askName dialog and marks onboarded when cloud already synced a custom user name', async () => {
    const dialogs: string[] = [];
    let onboarded = false;
    let savedName = '阿明';
    await runEdgePetGuide({
      getPet: () => ({
        petState: () => ({ connected: true }),
        dialog: (d) => {
          dialogs.push(d.text);
          return { answer: Promise.resolve({ alt: true }), close() {} };
        },
      }),
      getLanguage: () => 'zh',
      isPaired: () => true,
      isConnected: () => true,
      isRemoteModelReady: async () => true,
      getUserName: () => savedName,
      setUserName: (n) => { savedName = n; },
      openSettings: () => {},
      markOnboarded: async () => { onboarded = true; },
      isManual: false,
      pushLog: () => {},
    });
    assert.equal(dialogs.length, 0);
    assert.equal(onboarded, true);

    // 手动触发引导时仍允许弹出改名气泡
    await runEdgePetGuide({
      getPet: () => ({
        petState: () => ({ connected: true }),
        dialog: (d) => {
          dialogs.push(d.text);
          return { answer: Promise.resolve({ text: '新名字' }), close() {} };
        },
      }),
      getLanguage: () => 'zh',
      isPaired: () => true,
      isConnected: () => true,
      isRemoteModelReady: async () => true,
      getUserName: () => savedName,
      setUserName: (n) => { savedName = n; },
      openSettings: () => {},
      markOnboarded: async () => { onboarded = true; },
      isManual: true,
      pushLog: () => {},
    });
    assert.equal(dialogs.length, 2);
    assert.equal(savedName, '新名字');

    // 未同步自定义名字（空或默认占位符）时，自动引导正常询问称呼
    const emptyDialogs: string[] = [];
    let emptyOnboarded = false;
    await runEdgePetGuide({
      getPet: () => ({
        petState: () => ({ connected: true }),
        dialog: (d) => {
          emptyDialogs.push(d.text);
          return { answer: Promise.resolve({ alt: true }), close() {} };
        },
      }),
      getLanguage: () => 'zh',
      isPaired: () => true,
      isConnected: () => true,
      isRemoteModelReady: async () => true,
      getUserName: () => '伙伴',
      setUserName: () => {},
      openSettings: () => {},
      markOnboarded: async () => { emptyOnboarded = true; },
      isManual: false,
      pushLog: () => {},
    });
    assert.equal(emptyDialogs.length, 2);
    assert.equal(emptyOnboarded, true);
  });
});

describe('Edge local blob preview (edge-local:<sha256>)', () => {
  it('ProxyWorldHost.pushEvent 立即附带内容寻址 edge-local:<sha256> 附件并可由 getLocalBlob 读取', async () => {
    const outbox = new WalOutbox();
    const proxy = new ProxyWorldHost({
      deviceId: 'dev-local-blob',
      outbox,
      sendToHub: () => true,
      isConnected: () => true,
      getSessionEpoch: () => 1,
    });
    const host = proxy.createWorldHost('desktop-pet');
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
    const expectedHandle = `edge-local:${createHash('sha256').update(pngBytes).digest('hex')}`;

    const env1 = await host.pushEvent({
      type: 'desktop-pet.message',
      source: 'desktop-pet',
      ts: new Date().toISOString(),
      text: '看这张图',
      blobs: [{ bytes: pngBytes, mime: 'image/png', name: 'shot.png', fallbackText: '[图片]' }],
    });
    assert.equal(env1.blobs?.length, 1);
    assert.equal(env1.blobs?.[0]?.handle, expectedHandle);
    assert.equal(env1.blobs?.[0]?.mime, 'image/png');
    assert.equal(env1.blobs?.[0]?.name, 'shot.png');
    assert.equal(env1.blobs?.[0]?.fallbackText, '[图片]');

    // eventStore 中也即时可见，且重复发同一张图复用相同内容指纹
    const stored = host.store.get(env1.cursor);
    assert.equal(stored?.blobs?.[0]?.handle, expectedHandle);
    const env2 = await host.pushEvent({
      type: 'desktop-pet.message',
      source: 'desktop-pet',
      ts: new Date().toISOString(),
      text: '再发一次同图',
      blobs: [{ bytes: pngBytes, mime: 'image/png', fallbackText: '[图片]' }],
    });
    assert.equal(env2.blobs?.[0]?.handle, expectedHandle);

    const cached = proxy.getLocalBlob(expectedHandle);
    assert.ok(cached);
    assert.equal(cached.mime, 'image/png');
    assert.deepEqual(Array.from(cached.bytes), Array.from(pngBytes));

    // 非法格式或非本地前缀拒绝读取
    assert.equal(proxy.getLocalBlob('edge-local:short'), null);
    assert.equal(proxy.getLocalBlob('log:remote123.png'), null);
  });

  it('PetBffRouter /api/blob 拦截 edge-local:<sha256> 命中返 200 安全头、未命中返 404 不转远端、log: 照常透传', async () => {
    const remoteHits: string[] = [];
    const remoteSrv: Server = createServer((req, res) => {
      remoteHits.push(req.url ?? '');
      if (req.url?.startsWith('/api/blob?handle=log%3Aremote123.png')) {
        res.writeHead(200, { 'content-type': 'image/jpeg' });
        res.end(Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });
    await new Promise<void>((r) => remoteSrv.listen(0, '127.0.0.1', r));
    const remotePort = (remoteSrv.address() as { port: number }).port;

    const outbox = new WalOutbox();
    const proxy = new ProxyWorldHost({
      deviceId: 'dev-bff-blob',
      outbox,
      sendToHub: () => true,
      isConnected: () => true,
      getSessionEpoch: () => 1,
    });
    const host = proxy.createWorldHost('desktop-pet');
    const imgBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 9, 8, 7, 6]);
    const env = await host.pushEvent({
      type: 'desktop-pet.message',
      source: 'desktop-pet',
      ts: new Date().toISOString(),
      text: '测试本地图片',
      blobs: [{ bytes: imgBytes, mime: 'image/png', fallbackText: '[图片]' }],
    });
    const localHandle = env.blobs![0]!.handle;

    const bff = new EdgeBffServer({
      port: 0,
      getRemoteCoreUrl: () => `http://127.0.0.1:${remotePort}`,
      listLocalWorlds: () => [],
      getLocalWorldConfig: () => ({}),
      getLocalBlob: (handle) => proxy.getLocalBlob(handle),
      saveLocalWorldConfig: () => {},
      resolveExtensionMeta: async (spec) => ({ spec, kind: 'world' }),
      installLocalWorld: async () => ({ ok: true }),
      setLocalWorldEnabled: async () => true,
      uninstallLocalWorld: async () => true,
      getWorldInstallTarget: () => 'local',
      setWorldInstallTarget: () => {},
      getDiagnostics: () => ({
        state: 'connected',
        deviceId: 'dev-bff-blob',
        deviceAlias: 'TestPC',
        sessionEpoch: 1,
        reconnectAttempts: 0,
        outboxSize: 0,
        outboxBytes: 0,
        lastRttMs: 10,
        lastConnectedAt: new Date().toISOString(),
        lastDisconnectedAt: null,
        lastDisconnectReason: null,
      }),
    });
    const bffPort = await bff.start();

    try {
      // 1. GET 命中本地缓存：200 + 完整安全头，不触发远端请求
      const hitRes = await fetch(`http://127.0.0.1:${bffPort}/api/blob?handle=${encodeURIComponent(localHandle)}`);
      assert.equal(hitRes.status, 200);
      assert.equal(hitRes.headers.get('content-type'), 'image/png');
      assert.equal(hitRes.headers.get('content-security-policy'), 'sandbox');
      assert.equal(hitRes.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(hitRes.headers.get('cache-control'), 'private, max-age=31536000, immutable');
      const hitBody = new Uint8Array(await hitRes.arrayBuffer());
      assert.deepEqual(Array.from(hitBody), Array.from(imgBytes));

      // 2. HEAD 命中返回 200 + content-length，无响应体
      const headRes = await fetch(`http://127.0.0.1:${bffPort}/api/blob?handle=${encodeURIComponent(localHandle)}`, {
        method: 'HEAD',
      });
      assert.equal(headRes.status, 200);
      assert.equal(headRes.headers.get('content-length'), String(imgBytes.byteLength));
      assert.equal((await headRes.arrayBuffer()).byteLength, 0);

      // 3. 未命中的合法 64-hex 本地句柄 & 非法格式本地句柄均返 404 且绝不透传远端
      const missingHandle = `edge-local:${'0'.repeat(64)}`;
      const missRes = await fetch(`http://127.0.0.1:${bffPort}/api/blob?handle=${encodeURIComponent(missingHandle)}`);
      assert.equal(missRes.status, 404);
      const badRes = await fetch(`http://127.0.0.1:${bffPort}/api/blob?handle=${encodeURIComponent('edge-local:../etc/passwd')}`);
      assert.equal(badRes.status, 404);
      assert.equal(remoteHits.length, 0);

      // 4. 普通云端 log: 句柄照常代理至远端 Core
      const remoteRes = await fetch(`http://127.0.0.1:${bffPort}/api/blob?handle=${encodeURIComponent('log:remote123.png')}`);
      assert.equal(remoteRes.status, 200);
      assert.equal(remoteRes.headers.get('content-type'), 'image/jpeg');
      assert.deepEqual(Array.from(new Uint8Array(await remoteRes.arrayBuffer())), [0xff, 0xd8, 0xff, 0xd9]);
      assert.equal(remoteHits.length, 1);
    } finally {
      await bff.stop();
      await new Promise<void>((r) => remoteSrv.close(() => r()));
    }
  });
});
