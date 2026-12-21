/**
 * 无 Agent 的独立边缘 World 宿主入口（`COOPANION_MODE=edge`）。
 *
 * 重要（3.1.1 与 7.1 节）：
 * 本入口严禁导入 `core/`，也不得导入 `vendor/cortico/src/core/` 里的任何调度/记忆引擎
 * （MainLoop、WakeBus、EventStore、Cormini、cortico-provider-coo）。
 */
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Language } from '../../../vendor/cortico/src/core/language.ts';
import type { World } from '../../../vendor/cortico/src/core/types.ts';
import type { EdgeBffServer, InstallChoice, WorldInstallTarget } from './bff/bff.ts';
import { createEdgeBffServer } from './bff/edge-bff-assembly.ts';
import { DesktopPetHost } from './pet/desktop-pet-host.ts';
import { PetFxHost } from './fx/pet-fx-host.ts';
import { PetTransitionController } from './fx/pet-transition.ts';
import { SceneSyncService } from './fx/scene-sync.ts';
import { FxSyncService } from './fx/fx-sync.ts';
import { LanDirectTransport } from './transport/lan-direct.ts';
import { LanOfflineDiscovery } from './transport/lan-offline-discovery.ts';
import { PeerChannel } from './transport/peer-channel.ts';
import { runEdgePetGuide } from './pet/edge-guide.ts';
import {
  applyEdgeSetupPayload,
  type EdgeAdvancedPayload,
  type EdgeSetupPayload,
} from './bff/edge-setup-handler.ts';
import {
  loadOrCreateEdgeStateAsync,
  normalizeEdgeLanguage,
  normalizePetFxJsTofu,
  saveEdgeStateAsync,
  type PersistedEdgeState,
  type SecretCodec,
} from './core/edge-state.ts';
import { EdgeIpcBridge } from './core/ipc-bridge.ts';
import { computeSharedConfigBackfill } from './core/config-split.ts';
import { LocalExtensionSubsystem } from './core/local-market.ts';
import { WalOutbox } from './core/outbox.ts';
import { compareSemver } from './core/protocol.ts';
import { ProxyWorldHost, type BlobTransport } from './core/proxy-host.ts';
import { RemoteWebUiAuthSession } from './bff/remote-auth.ts';
import { checkRemoteModelReady, fetchRecentDevicePetEvents, fetchRemoteBotDisplayName, triggerRemoteSelfUpdate } from './bff/http/remote-client.ts';
import { EdgeWsClient, type EdgeConnectionDiagnostics } from './core/ws-client.ts';

export type { PersistedEdgeState };

const REMOTE_UPDATE_GRACE_MS = 600_000;

function readLocalClientVersion(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  for (const rel of ['../../../package.json', '../../package.json', '../package.json']) {
    const candidate = resolve(here, rel);
    if (!existsSync(candidate)) continue;
    try {
      const parsed = JSON.parse(readFileSync(candidate, 'utf8')) as { name?: unknown; version?: unknown };
      if ((parsed.name === 'coopanion' || parsed.name === 'coopanion-edge-client') && typeof parsed.version === 'string' && parsed.version.trim()) {
        return parsed.version.trim();
      }
    } catch { /* ignore */ }
  }
  return '';
}

export async function startEdgeRuntime(opts: { dataDir?: string; port?: number; mountDesktopPet?: boolean } = {}): Promise<{
  port: number;
  proxyHost: ProxyWorldHost;
  bff: EdgeBffServer;
  wsClient: EdgeWsClient | null;
  stop: () => Promise<void>;
}> {
  const dataDir = opts.dataDir || process.env.CORTICO_HOME || join(process.cwd(), 'build', 'edge-data');
  mkdirSync(dataDir, { recursive: true });

  const ipcBridge = new EdgeIpcBridge(120_000);
  let stateRef: PersistedEdgeState | null = null;
  let stopFn: (() => Promise<void>) | null = null;
  let downloadedUpdateVersion: string | null = null;
  let preUpdateSyncFn: ((version: string) => Promise<void>) | null = null;
  let persistChain: Promise<void> = Promise.resolve();

  const useSafeStorage =
    typeof process.send === 'function' &&
    (Boolean((process.versions as Record<string, string | undefined>).electron) || process.env.COOPANION_SAFE_STORAGE === '1');

  const secretCodec: SecretCodec | undefined = useSafeStorage
    ? {
        encrypt: async (values) => {
          const res = await ipcBridge.request<{ available?: boolean; encrypted?: Record<string, string> }>(
            'edge:safe-storage-encrypt',
            { values },
            5_000,
          );
          return res?.available && res.encrypted ? res.encrypted : null;
        },
        decrypt: async (values) => {
          const res = await ipcBridge.request<{ available?: boolean; decrypted?: Record<string, string> }>(
            'edge:safe-storage-decrypt',
            { values },
            5_000,
          );
          return res?.available && res.decrypted ? res.decrypted : null;
        },
      }
    : undefined;

  const persistState = (): Promise<void> => {
    if (!stateRef) return Promise.resolve();
    const snapshot = stateRef;
    persistChain = persistChain
      .then(() => saveEdgeStateAsync(dataDir, snapshot, secretCodec))
      .catch(() => { /* ignore transient write errors */ });
    return persistChain;
  };

  if (typeof process.on === 'function') {
    process.on('message', (raw: unknown) => {
      const msg = raw as {
        type?: string;
        id?: string;
        choice?: InstallChoice;
        action?: 'approve' | 'reject' | 'later';
        trustDevice?: boolean;
        remember?: boolean;
        target?: WorldInstallTarget;
        path?: string | null;
        available?: boolean;
        encrypted?: Record<string, string>;
        decrypted?: Record<string, string>;
      };
      if (msg?.type === 'edge:confirm-world-install-reply' && msg.id) {
        ipcBridge.resolveReply(msg.id, msg.choice ? { choice: msg.choice, remember: !!msg.remember } : null);
      } else if (msg?.type === 'edge:confirm-fx-js-tofu-reply' && msg.id) {
        ipcBridge.resolveReply(msg.id, msg.action ? { action: msg.action, trustDevice: !!msg.trustDevice } : null);
      } else if (msg?.type === 'edge:pick-path-reply' && msg.id) {
        ipcBridge.resolveReply(msg.id, typeof msg.path === 'string' ? msg.path : null);
      } else if (msg?.type === 'edge:safe-storage-encrypt-reply' && msg.id) {
        ipcBridge.resolveReply(msg.id, { available: !!msg.available, encrypted: msg.encrypted });
      } else if (msg?.type === 'edge:safe-storage-decrypt-reply' && msg.id) {
        ipcBridge.resolveReply(msg.id, { available: !!msg.available, decrypted: msg.decrypted });
      } else if (msg?.type === 'edge:set-install-target' && msg.target && stateRef) {
        stateRef.worldInstallTarget = msg.target;
        void persistState();
      } else if (msg?.type === 'companion:update') {
        const step = (msg as { step?: { phase?: unknown; version?: unknown } | null }).step;
        downloadedUpdateVersion =
          step && step.phase === 'ready' && typeof step.version === 'string' && step.version.trim()
            ? step.version.trim()
            : null;
      } else if (msg?.type === 'companion:shutdown') {
        void (async () => {
          if (downloadedUpdateVersion && preUpdateSyncFn) {
            const ver = downloadedUpdateVersion;
            downloadedUpdateVersion = null;
            await Promise.race([
              preUpdateSyncFn(ver).catch(() => {}),
              new Promise<void>((r) => setTimeout(r, 3_500)),
            ]);
          }
          if (stopFn) await stopFn();
        })().finally(() => process.exit(0));
      }
    });
  }

  const state = await loadOrCreateEdgeStateAsync(dataDir, secretCodec);
  stateRef = state;
  const remoteAuth = new RemoteWebUiAuthSession({
    getRemoteCoreUrl: () => state.remoteCoreUrl || null,
    getPassword: () => state.remoteWebUiPassword || null,
    getTlsConfig: () => (state.pinnedSha256 || state.caPath ? { pinnedSha256: state.pinnedSha256, caPath: state.caPath } : undefined),
  });
  const outbox = new WalOutbox({ filePath: join(dataDir, 'edge-outbox.jsonl') });
  const recentLogs: string[] = [];
  const pushLog = (line: string) => {
    const entry = `${new Date().toISOString()} ${line}`;
    recentLogs.push(entry);
    if (recentLogs.length > 500) recentLogs.shift();
  };
  const getCurrentLanguage = (): Language =>
    normalizeEdgeLanguage(state.companionConfig?.language ?? process.env.COOPANION_SYSTEM_LANGUAGE);

  let wsClient: EdgeWsClient | null = null;
  let blobTransportCache: { client: EdgeWsClient; transport: BlobTransport } | null = null;
  const getBlobTransport = (): BlobTransport | null => {
    if (!wsClient) return null;
    if (!blobTransportCache || blobTransportCache.client !== wsClient) {
      blobTransportCache = { client: wsClient, transport: wsClient.createBlobTransport() };
    }
    return blobTransportCache.transport;
  };

  let capsSyncTimer: ReturnType<typeof setTimeout> | null = null;
  const scheduleCapabilitiesUpdate = (): void => {
    if (capsSyncTimer) clearTimeout(capsSyncTimer);
    capsSyncTimer = setTimeout(() => {
      capsSyncTimer = null;
      void wsClient?.sendCapabilitiesUpdate({ onlyIfChanged: true }).catch((err) => {
        pushLog(`[edge:warn] capabilities sync failed: ${err instanceof Error ? err.message : String(err)}`);
      });
    }, 200);
  };

  const lanDirect = new LanDirectTransport({
    deviceId: state.deviceId,
    ...(state.lanAllowedCidrs?.length ? { allowedCidrs: state.lanAllowedCidrs } : {}),
    ...(typeof state.lanSameSubnetOnly === 'boolean' ? { sameSubnetOnly: state.lanSameSubnetOnly } : {}),
    onLog: pushLog,
  });
  await lanDirect.start();

  const offlinePsk = (process.env.COOPANION_LAN_PSK || state.pairingToken || '').trim();
  // 离线 UDP 组播发现默认关闭，仅在显式设置 COOPANION_LAN_OFFLINE_DISCOVERY=1 时按需启用
  const offlineDiscovery =
    process.env.COOPANION_LAN_OFFLINE_DISCOVERY === '1' && offlinePsk
      ? new LanOfflineDiscovery({
          deviceId: state.deviceId,
          alias: state.deviceAlias,
          psk: offlinePsk,
          getLanEndpoints: () => lanDirect.getEndpoints(),
          onLog: pushLog,
        })
      : null;
  const syncOfflineDiscoveryState = (hubConnected: boolean): void => {
    if (!offlineDiscovery) return;
    if (hubConnected) {
      void offlineDiscovery.stop();
    } else {
      void offlineDiscovery.start();
    }
  };

  const peerChannel = new PeerChannel({
    deviceId: state.deviceId,
    dataDir,
    lanDirect,
    ...(offlineDiscovery ? { offlineDiscovery } : {}),
    sendToHub: (msg) => wsClient?.send(msg) ?? false,
    isHubConnected: () => wsClient?.isConnected() ?? false,
    onLog: pushLog,
  });

  let sceneSync: SceneSyncService | null = null;
  const transition = new PetTransitionController(dataDir);
  const petFxHost: PetFxHost = new PetFxHost({
    deviceId: state.deviceId,
    transition,
    peerChannel,
    onLog: pushLog,
    onSceneMutated: (op, payload) => {
      void sceneSync?.handleLocalMutation(op, payload);
    },
    onRemoteSceneEvent: (ev, targetDeviceId) => {
      void sceneSync?.forwardSceneEvent(ev, targetDeviceId);
    },
    onKeepWindowAliveChanged: (keepAlive) => {
      void desktopPetHost.handleKeepWindowAliveChanged(keepAlive);
    },
  });

  const proxyHost: ProxyWorldHost = new ProxyWorldHost({
    deviceId: state.deviceId,
    outbox,
    sendToHub: (msg) => wsClient?.send(msg) ?? false,
    isConnected: () => wsClient?.isConnected() ?? false,
    getSessionEpoch: () => wsClient?.getSessionEpoch() ?? 0,
    peerChannel,
    petFxHost,
    onChatSync: (ev) => {
      desktopPetHost.pushSilentChatSync(ev);
    },
    blobTransport: {
      upload: (bytes, mime, name) => {
        const transport = getBlobTransport();
        if (!transport) throw new Error('Edge WS client not initialized');
        return transport.upload(bytes, mime, name);
      },
      download: async (handle) => {
        const transport = getBlobTransport();
        return transport ? transport.download(handle) : null;
      },
    },
    onOfflineInteraction: (_worldId, _eventType, hint) => {
      pushLog(`[offline] ${hint}`);
    },
    shouldSuppressUpload: (worldId, eventType, meta) =>
      worldId === 'desktop-pet' && desktopPetHost.consumeCloudFigureSyncSuppress(eventType, meta),
    onLocalEventPushed: (worldId, eventType, envelope) => {
      if (worldId === 'desktop-pet') {
        desktopPetHost.observeLocalEvent(envelope);
      }
      if (eventType === 'desktop-pet.figure') {
        scheduleCapabilitiesUpdate();
      }
    },
    onLocalToolCompleted: () => {
      scheduleCapabilitiesUpdate();
    },
  });

  const localExtensions = new LocalExtensionSubsystem({
    dataDir,
    state,
    proxyHost,
    getLanguage: getCurrentLanguage,
    saveState: () => { void persistState(); },
    pushLog,
    notifyCapabilitiesChanged: async () => {
      await wsClient?.sendCapabilitiesUpdate();
    },
    peerChannel,
    petFxHost,
    onPluginFxDir: (fxDir, worldId) => {
      fxSync.registerPluginFxDir(worldId, fxDir);
      desktopPetHost.reloadTransitionManifest();
    },
    onPluginCleanup: (_ownerId, worldId) => {
      void fxSync.unregisterPluginFxDir(worldId);
    },
  });

  let guideRunning = false;
  let servedDegradedUi = false;
  let authGuidePrompted = false;
  const clientVersion = readLocalClientVersion();
  let remoteUpdatePending: { targetTag: string; targetVersion: string; startedAt: number } | null =
    state.pendingRemoteUpdate && Date.now() - state.pendingRemoteUpdate.startedAt < REMOTE_UPDATE_GRACE_MS
      ? state.pendingRemoteUpdate
      : null;
  if (state.pendingRemoteUpdate && !remoteUpdatePending) {
    delete state.pendingRemoteUpdate;
    void persistState();
  }
  let attemptedRemoteUpdateTag: string | null = remoteUpdatePending?.targetTag ?? null;
  const lastConfigRevisions = new Map<string, number>();

  const setRemoteUpdatePending = (next: { targetTag: string; targetVersion: string; startedAt: number } | null): void => {
    remoteUpdatePending = next;
    if (next) state.pendingRemoteUpdate = next;
    else delete state.pendingRemoteUpdate;
    void persistState();
  };

  const isRemoteUpdateGraceActive = (): boolean => {
    if (!remoteUpdatePending) return false;
    if (Date.now() - remoteUpdatePending.startedAt < REMOTE_UPDATE_GRACE_MS) return true;
    setRemoteUpdatePending(null);
    return false;
  };

  preUpdateSyncFn = async (rawVersion: string) => {
    const cleanVer = rawVersion.trim().replace(/^edge-/, '').replace(/^v/, '');
    if (!cleanVer || !state.remoteCoreUrl || remoteAuth.isAuthBlocked()) return;
    const targetTag = `edge-v${cleanVer}`;
    if (state.remoteWebUiPassword && !remoteAuth.getCookieHeader()) {
      const ok = await remoteAuth.ensureLoggedIn(3_500);
      if (!ok) return;
    }
    const res = await triggerRemoteSelfUpdate(state, targetTag, remoteAuth);
    if (res?.ok && (res.status === 'started' || res.status === 'in_progress')) {
      setRemoteUpdatePending({ targetTag, targetVersion: cleanVer, startedAt: Date.now() });
      await persistState();
      pushLog(`[update] pre-update sync triggered remote release ${targetTag} (${res.status})`);
    }
  };

  const showPetBubbleNotice = (text: string): void => {
    const pet = desktopPetHost.getWorld() as {
      petState?: () => { connected?: boolean };
      dialog?: (d: { text: string; actions?: string[] }) => unknown;
    } | null;
    if (pet?.dialog && pet.petState?.().connected) {
      try {
        pet.dialog({ text, actions: ['wave'] });
      } catch { /* ignore */ }
    }
  };

  const maybePromptAuthGuide = (): void => {
    if (authGuidePrompted || !remoteAuth.isAuthBlocked()) return;
    authGuidePrompted = true;
    void triggerEdgeGuide(true);
  };

  const triggerEdgeGuide = async (force = false, guideOpts?: { manual?: boolean }): Promise<void> => {
    if (guideRunning || (!force && state.onboarded)) return;
    if (!desktopPetHost.getWorld()) return;
    const isManual = Boolean(guideOpts?.manual);
    guideRunning = true;
    try {
      await runEdgePetGuide({
        getPet: () => desktopPetHost.getWorld(),
        getLanguage: getCurrentLanguage,
        isPaired: () => Boolean(state.hubWsUrl && state.pairingToken),
        isConnected: () => wsClient?.isConnected() ?? false,
        isRemoteAuthBlocked: () => remoteAuth.isAuthBlocked(),
        hasRemoteWebUiPassword: () => remoteAuth.hasPassword(),
        isRemoteModelReady: () => checkRemoteModelReady(state, remoteAuth),
        getUserName: () => desktopPetHost.getUserName(),
        setUserName: (name) => desktopPetHost.setUserName(name),
        openSettings: (path?: string) => process.send?.({ type: 'companion:open', path: path ?? '' }),
        markOnboarded: async () => {
          if (state.onboarded) return;
          state.onboarded = true;
          await persistState();
        },
        isManual,
        skipNamePrompt: !isManual && Boolean(state.onboarded),
        pushLog,
      });
    } catch (err) {
      pushLog(`[guide:warn] ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      guideRunning = false;
    }
  };

  const pushSharedConfigToHub = (worldId: string, sharedConfig: Record<string, unknown>): void => {
    if (!wsClient?.isConnected() || Object.keys(sharedConfig).length === 0) return;
    const expectedRevision = lastConfigRevisions.get(worldId) ?? 0;
    lastConfigRevisions.set(worldId, expectedRevision + 1);
    wsClient.send({ type: 'config.push', worldId, sharedConfig, expectedRevision });
    pushLog(`[config.push] world=${worldId} rev=${expectedRevision} keys=${Object.keys(sharedConfig).join(',')}`);
  };

  const desktopPetHost: DesktopPetHost = new DesktopPetHost({
    dataDir,
    state,
    proxyHost,
    shouldMount: opts.mountDesktopPet ?? Boolean(process.env.CORTICO_DESKTOP_PET_HOST),
    getLanguage: getCurrentLanguage,
    isConnected: () => wsClient?.isConnected() ?? false,
    isGuideRunning: () => guideRunning,
    persistState,
    scheduleCapabilitiesUpdate,
    triggerGuide: (force) => triggerEdgeGuide(force, { manual: true }),
    pushLog,
    onPushSharedConfig: pushSharedConfigToHub,
    getDeclaredSharedFields: (worldId) => localExtensions.getDeclaredSharedFields(worldId),
    transition,
    petFxHost,
  });
  petFxHost.setWindowAdapter(desktopPetHost.createWindowAdapter());

  const deferredTofuIds = new Set<string>();
  let tofuDialogRunning = false;

  const initialRequireJsTofu =
    process.env.COOPANION_FX_JS_TOFU === '0'
      ? false
      : process.env.COOPANION_FX_JS_TOFU === '1'
        ? true
        : normalizePetFxJsTofu(state.petFxJsTofu);

  const fxSync = new FxSyncService({
    dataDir,
    peerChannel,
    requireJsTofu: initialRequireJsTofu,
    onPendingJsReview: () => {
      if (typeof process.send !== 'function' || tofuDialogRunning) return;
      tofuDialogRunning = true;
      void (async () => {
        try {
          while (true) {
            const pending = fxSync.listPendingJsReviews().filter((r) => !deferredTofuIds.has(r.reviewId));
            if (pending.length === 0) break;
            const head = pending[0];
            let fromDeviceName = peerChannel.getKnownPeerAlias(head.fromDeviceId)?.trim() || '';
            if (!fromDeviceName) {
              try {
                const peers = await peerChannel.listPeers(1_500);
                fromDeviceName = peers.find((p) => p.deviceId === head.fromDeviceId)?.alias?.trim() || '';
              } catch { /* ignore */ }
            }
            const reply = await ipcBridge.request<{ action?: 'approve' | 'reject' | 'later'; trustDevice?: boolean }>(
              'edge:confirm-fx-js-tofu',
              {
                reviewId: head.reviewId,
                fromDeviceId: head.fromDeviceId,
                ...(fromDeviceName ? { fromDeviceName } : {}),
                kind: head.kind,
                name: head.name,
                sha256: head.sha256,
                totalPending: pending.length,
              },
            );
            if (!reply || reply.action === 'later') {
              for (const item of pending) deferredTofuIds.add(item.reviewId);
              break;
            }
            if (reply.action === 'approve') {
              fxSync.approvePendingJs(head.reviewId, { trustDeviceMinutes: reply.trustDevice ? 30 : 0 });
            } else if (reply.action === 'reject') {
              fxSync.rejectPendingJs(head.reviewId);
            }
          }
        } finally {
          tofuDialogRunning = false;
        }
      })();
    },
    onFilesUpdated: (files) => {
      const hasScripts = files.some((f) => f.kind === 'transitions' || f.kind === 'effects');
      const assetFiles = files.filter((f) => f.kind === 'assets').map((f) => f.name);
      if (assetFiles.length > 0) {
        desktopPetHost.invalidateAssets(assetFiles);
      }
      if (hasScripts) {
        desktopPetHost.reloadTransitionManifest();
        scheduleCapabilitiesUpdate();
      }
    },
    onLog: pushLog,
  });
  fxSync.start();

  sceneSync = new SceneSyncService({
    deviceId: state.deviceId,
    dataDir,
    peerChannel,
    petFxHost,
    fxSync,
    getActivePetDeviceId: () => (petFxHost.getPetState().present ? state.deviceId : null),
    onLog: pushLog,
  });
  sceneSync.start();

  const hydrateHistoryFromRemote = async (): Promise<void> => {
    const mine = await fetchRecentDevicePetEvents(state, remoteAuth);
    if (mine.length > 0) {
      proxyHost.hydrateRecentEvents(mine);
      desktopPetHost.syncRemoteOpenAskFromHistory(mine);
      pushLog(`[edge] hydrated ${mine.length} recent desktop-pet events for deviceId=${state.deviceId}`);
    }
  };

  const reloadSettingsWindowIfDegraded = (): void => {
    if (!servedDegradedUi || typeof process.send !== 'function') return;
    if (remoteAuth.isAuthBlocked()) return;
    servedDegradedUi = false;
    const currentPort = bff.getPort();
    if (currentPort > 0) {
      process.send({
        type: 'companion:ready',
        port: currentPort,
        dataDir,
        keyMissing: false,
        language: getCurrentLanguage(),
        mode: 'edge',
      });
    }
  };

  const getLanStatus = () => ({
    enabled: lanDirect.isEnabled(),
    localEndpoints: lanDirect.getEndpoints().map((ep) => ({ ip: ep.ip, port: ep.port })),
    peers: lanDirect.getConnectedPeers().map((p) => ({
      ...p,
      ...(peerChannel.getKnownPeerAlias(p.deviceId) ? { deviceAlias: peerChannel.getKnownPeerAlias(p.deviceId) } : {}),
    })),
  });

  const pingLanPeers = async () => {
    const peers = await lanDirect.pingConnectedPeers(500);
    return {
      enabled: lanDirect.isEnabled(),
      localEndpoints: lanDirect.getEndpoints().map((ep) => ({ ip: ep.ip, port: ep.port })),
      peers: peers.map((p) => ({
        ...p,
        ...(peerChannel.getKnownPeerAlias(p.deviceId) ? { deviceAlias: peerChannel.getKnownPeerAlias(p.deviceId) } : {}),
      })),
    };
  };

  const getDiagnostics = (): EdgeConnectionDiagnostics =>
    wsClient?.getDiagnostics() ?? {
      state: 'disconnected',
      deviceId: state.deviceId,
      deviceAlias: state.deviceAlias,
      sessionEpoch: 0,
      reconnectAttempts: 0,
      outboxSize: outbox.size(),
      outboxBytes: outbox.bytes(),
      lastRttMs: null,
      lastConnectedAt: null,
    };

  const connectWs = () => {
    wsClient?.stop();
    wsClient = null;
    if (!state.hubWsUrl || !state.pairingToken) {
      proxyHost.notifyOfflinePhase();
      return;
    }
    const derivedHttp = state.hubHttpUrl || state.hubWsUrl.replace(/^ws/i, 'http').replace(/\/edge\/ws\/?$/, '');
    wsClient = new EdgeWsClient({
      hubWsUrl: state.hubWsUrl,
      hubHttpUrl: derivedHttp,
      deviceId: state.deviceId,
      deviceAlias: state.deviceAlias,
      pairingToken: state.pairingToken,
      outbox,
      tls: state.pinnedSha256 || state.caPath ? { pinnedSha256: state.pinnedSha256, caPath: state.caPath } : undefined,
      collectWorlds: () => proxyHost.collectWorldDescriptors(),
      getTransitionManifest: () => desktopPetHost.getTransitionManifest(),
      getLanEndpoints: () => lanDirect.getEndpoints(),
      onMessage: (msg) => {
        if (peerChannel.handleHubMessage(msg)) {
          return;
        }
        if (msg.type === 'fx.choreography') {
          void petFxHost.handleHubChoreography(msg).then((res) => {
            wsClient?.send({
              type: 'fx.choreography_ack',
              requestId: msg.requestId,
              ok: res.ok,
              ...(res.runId ? { runId: res.runId } : {}),
              ...(res.effectId ? { effectId: res.effectId } : {}),
              ...(res.syncMode ? { syncMode: res.syncMode } : {}),
              ...(typeof res.durationMs === 'number' ? { durationMs: res.durationMs } : {}),
              ...(typeof res.prepareTimeoutMs === 'number' ? { prepareTimeoutMs: res.prepareTimeoutMs } : {}),
              ...(typeof res.x === 'number' ? { x: res.x } : {}),
              ...(typeof res.y === 'number' ? { y: res.y } : {}),
              ...(res.readyDeviceIds ? { readyDeviceIds: res.readyDeviceIds } : {}),
              ...(res.lanSyncedDeviceIds ? { lanSyncedDeviceIds: res.lanSyncedDeviceIds } : {}),
              ...(res.cloudFallbackDeviceIds ? { cloudFallbackDeviceIds: res.cloudFallbackDeviceIds } : {}),
              ...(res.error ? { error: res.error } : {}),
            });
          });
          return;
        }
        if (msg.type === 'pet.presence') {
          void desktopPetHost.handlePetPresence(msg).then((res) => {
            wsClient?.send({
              type: 'pet.presence_ack',
              requestId: msg.requestId,
              ok: res.ok,
              ...(typeof res.x === 'number' ? { x: res.x } : {}),
              ...(typeof res.y === 'number' ? { y: res.y } : {}),
              ...(res.effectId ? { effectId: res.effectId } : {}),
              ...(res.error ? { error: res.error } : {}),
            });
          });
          return;
        }
        return proxyHost.handleHubMessage(msg);
      },
      onWelcome: (msg) => {
        if (bootPetFallbackTimer) {
          clearTimeout(bootPetFallbackTimer);
          bootPetFallbackTimer = null;
        }
        void desktopPetHost.reconcileWelcomePresence(msg.petPresenceMode, msg.activePetDeviceId);
        const cloudRevs =
          msg.sharedConfigRevisions && typeof msg.sharedConfigRevisions === 'object'
            ? msg.sharedConfigRevisions
            : {};
        const knownWorldIds = new Set<string>([
          'desktop-pet',
          ...Object.keys(cloudRevs),
          ...Object.keys(msg.sharedConfigs ?? {}),
          ...localExtensions.mountedWorlds.keys(),
        ]);
        lastConfigRevisions.clear();
        for (const worldId of knownWorldIds) {
          const rev = cloudRevs[worldId];
          lastConfigRevisions.set(worldId, typeof rev === 'number' && Number.isFinite(rev) ? rev : 0);
        }
        if (msg.sharedConfigs && typeof msg.sharedConfigs === 'object') {
          for (const [worldId, cfg] of Object.entries(msg.sharedConfigs)) {
            if (cfg && typeof cfg === 'object') {
              if (!localExtensions.applyCloudSharedConfig(worldId, cfg)) {
                desktopPetHost.applyCloudSharedConfig(worldId, cfg);
              }
            }
          }
        }
        const backfillWorldIds = new Set<string>(['desktop-pet', ...localExtensions.mountedWorlds.keys()]);
        for (const worldId of backfillWorldIds) {
          const missing = computeSharedConfigBackfill(
            worldId,
            state.localWorldConfigs?.[worldId],
            msg.sharedConfigs?.[worldId],
            { explicitSharedFields: localExtensions.getDeclaredSharedFields(worldId) },
          );
          if (Object.keys(missing).length > 0) {
            pushSharedConfigToHub(worldId, missing);
          }
        }
        const welcomeDisplayName = typeof msg.displayName === 'string' ? msg.displayName.trim() : '';
        if (welcomeDisplayName) {
          desktopPetHost.setBotName(welcomeDisplayName);
        } else {
          void fetchRemoteBotDisplayName(state, remoteAuth).then((displayName) => {
            if (displayName) desktopPetHost.setBotName(displayName);
          });
        }
        // 连上 Hub 后触发一次特效文件增量同步（LAN 优先，跨网自动降级云端）
        void fxSync.syncWithAllPeers(true).catch(() => {});
        // 远端版本协同检测：若远端刚完成同步更新并重启上线
        if (remoteUpdatePending && msg.serverVersion && !msg.updateInProgress) {
          if (compareSemver(msg.serverVersion, remoteUpdatePending.targetVersion) >= 0) {
            const doneVer = msg.serverVersion;
            setRemoteUpdatePending(null);
            pushLog(`[update] remote server synced to v${doneVer}`);
            showPetBubbleNotice(`云端大脑已同步更新至 v${doneVer}！`);
          }
        }
        if (msg.updateInProgress) {
          if (!remoteUpdatePending) {
            setRemoteUpdatePending({
              targetTag: clientVersion ? `edge-v${clientVersion}` : '',
              targetVersion: clientVersion || msg.serverVersion || '',
              startedAt: Date.now(),
            });
          }
          return;
        }
        // 本地客户端版本高于远端且远端已开启 Release 联动自更新：经已鉴权的管理端触发远端更新
        if (
          msg.selfUpdateEnabled &&
          clientVersion &&
          msg.serverVersion &&
          compareSemver(clientVersion, msg.serverVersion) > 0
        ) {
          const targetTag = `edge-v${clientVersion}`;
          if (attemptedRemoteUpdateTag !== targetTag && !remoteAuth.isAuthBlocked()) {
            attemptedRemoteUpdateTag = targetTag;
            void (async () => {
              if (state.remoteCoreUrl && state.remoteWebUiPassword && !remoteAuth.getCookieHeader()) {
                const ok = await remoteAuth.ensureLoggedIn(6_000);
                if (!ok) return;
              }
              if (remoteAuth.isAuthBlocked()) return;
              const res = await triggerRemoteSelfUpdate(state, targetTag, remoteAuth);
              if (res?.ok && (res.status === 'started' || res.status === 'in_progress')) {
                setRemoteUpdatePending({ targetTag, targetVersion: clientVersion, startedAt: Date.now() });
                pushLog(`[update] triggered remote release sync to ${targetTag} (${res.status})`);
                showPetBubbleNotice(`本地已更新至 v${clientVersion}，正在同步更新云端大脑，重启完成后会自动重连…`);
              } else if (res?.error) {
                pushLog(`[update:warn] remote self-update skipped: ${res.error}`);
              }
            })();
          }
        }
      },
      onConfigSync: (msg) => {
        const prevRev = lastConfigRevisions.get(msg.worldId) ?? 0;
        const isConflict = msg.reason === 'conflict';
        if (typeof msg.revision === 'number' && Number.isFinite(msg.revision)) {
          if (!isConflict && msg.revision <= prevRev) {
            pushLog(`[config.sync] ignored stale world=${msg.worldId} rev=${msg.revision} <= ${prevRev}`);
            return;
          }
          lastConfigRevisions.set(msg.worldId, msg.revision);
        }
        if (!isConflict && msg.sourceDeviceId && msg.sourceDeviceId === state.deviceId) return;
        pushLog(`[config.sync${isConflict ? ':conflict' : ''}] world=${msg.worldId} rev=${msg.revision}`);
        if (msg.sharedConfig && typeof msg.sharedConfig === 'object') {
          if (!localExtensions.applyCloudSharedConfig(msg.worldId, msg.sharedConfig)) {
            desktopPetHost.applyCloudSharedConfig(msg.worldId, msg.sharedConfig);
          }
        }
      },
      onStateChange: (next) => {
        pushLog(`[ws] state=${next}`);
        syncOfflineDiscoveryState(next === 'connected');
        if (next === 'connected') {
          void (async () => {
            if (state.remoteCoreUrl && state.remoteWebUiPassword) {
              await remoteAuth.ensureLoggedIn(6_000);
            }
            await hydrateHistoryFromRemote();
            if (remoteAuth.isAuthBlocked()) {
              maybePromptAuthGuide();
            } else if (!state.onboarded) {
              void triggerEdgeGuide(false);
            }
            reloadSettingsWindowIfDegraded();
          })();
        } else {
          proxyHost.notifyOfflinePhase();
        }
      },
      onProtocolIncompatible: (info) => {
        pushLog(`[ws:error] protocol incompatible (${info.code}): ${info.message}`);
        showPetBubbleNotice('协议版本与云端不兼容，已停止自动重连，请升级客户端或云端大脑后再试。');
      },
    });
    wsClient.start();
  };

  const resolveLocalWorldByPageId = (pageId: string): World | null => {
    if (pageId === 'world:desktop-pet') return desktopPetHost.getWorld();
    if (pageId.startsWith('world:')) return localExtensions.mountedWorlds.get(pageId.slice('world:'.length))?.world ?? null;
    return null;
  };

  const saveAdvancedPayload = async (payload: EdgeAdvancedPayload): Promise<void> => {
    let dirty = false;
    if (payload.petFxMode !== undefined) {
      state.petFxMode = payload.petFxMode;
      dirty = true;
    }
    if (payload.petFxEasterEgg !== undefined) {
      state.petFxEasterEgg = payload.petFxEasterEgg;
      dirty = true;
    }
    if (payload.petFxJsTofu !== undefined) {
      state.petFxJsTofu = payload.petFxJsTofu;
      dirty = true;
    }
    if (dirty) {
      await persistState();
    }
    if (payload.petFxJsTofu !== undefined) {
      fxSync.setRequireJsTofu(payload.petFxJsTofu);
    }
    if (payload.petFxEasterEgg !== undefined) {
      desktopPetHost.setPetFxEasterEgg(payload.petFxEasterEgg);
    }
    if (payload.petFxMode !== undefined) {
      await desktopPetHost.setPetFxMode(payload.petFxMode);
    }
  };

  const saveSetupPayload = async (payload: EdgeSetupPayload): Promise<void> => {
    applyEdgeSetupPayload(state, payload);
    remoteAuth.reset();
    authGuidePrompted = false;
    await persistState();
    connectWs();
    if (state.remoteCoreUrl && state.remoteWebUiPassword) {
      const ok = await remoteAuth.ensureLoggedIn(6_000);
      if (ok) {
        pushLog('[auth] remote WebUI login succeeded');
        reloadSettingsWindowIfDegraded();
      } else {
        pushLog(`[auth:warn] ${remoteAuth.getStatus().error || 'remote WebUI login failed'}`);
        maybePromptAuthGuide();
      }
    }
  };

  let offlineGuideTimer: ReturnType<typeof setTimeout> | null = null;
  const scheduleOfflineGuideCheck = (delayMs = 3_500): void => {
    if (offlineGuideTimer) clearTimeout(offlineGuideTimer);
    offlineGuideTimer = setTimeout(() => {
      offlineGuideTimer = null;
      if (isRemoteUpdateGraceActive()) {
        scheduleOfflineGuideCheck(15_000);
        return;
      }
      if (!(wsClient?.isConnected() ?? false)) {
        void triggerEdgeGuide(true);
      }
    }, delayMs);
  };

  const bff: EdgeBffServer = createEdgeBffServer({
    port: opts.port ?? Number(process.env.COOPANION_EDGE_PORT || 7788),
    state,
    remoteAuth,
    proxyHost,
    desktopPetHost,
    localExtensions,
    ipcBridge,
    getWsClient: () => wsClient,
    getCurrentLanguage,
    resolveLocalWorldByPageId,
    persistState,
    scheduleCapabilitiesUpdate,
    pushSharedConfigToHub,
    getDiagnostics,
    getLanStatus,
    pingLanPeers,
    readRecentLogs: (tail) => recentLogs.slice(-tail),
    pushLog,
    onDegradedBoot: () => {
      servedDegradedUi = true;
      if (remoteAuth.isAuthBlocked()) {
        maybePromptAuthGuide();
      }
    },
    saveSetupPayload,
    saveAdvancedPayload,
    listPendingFxReviews: () => fxSync.listPendingJsReviews().map((r) => {
      const fromDeviceName = peerChannel.getKnownPeerAlias(r.fromDeviceId)?.trim();
      return fromDeviceName ? { ...r, fromDeviceName } : r;
    }),
    approvePendingFxReview: (reviewId, trustMinutes) => {
      deferredTofuIds.delete(reviewId);
      return fxSync.approvePendingJs(reviewId, trustMinutes ? { trustDeviceMinutes: trustMinutes } : undefined);
    },
    rejectPendingFxReview: (reviewId) => {
      deferredTofuIds.delete(reviewId);
      return fxSync.rejectPendingJs(reviewId);
    },
    scheduleOfflineGuideCheck,
  });

  const port = await bff.start();
  const isPaired = Boolean(state.hubWsUrl && state.pairingToken);
  // 已配对时暂不抢跑开裸窗，等待 Hub 的单桌宠 show/hide 裁决（由 summonPet 统一带 prehide 播传送入场）
  await desktopPetHost.mount({ openWindow: !isPaired });
  await localExtensions.mountInstalledWorlds();
  void hydrateHistoryFromRemote();
  connectWs();
  let bootPetFallbackTimer: ReturnType<typeof setTimeout> | null = null;
  if (!isPaired) {
    syncOfflineDiscoveryState(false);
    void triggerEdgeGuide(true);
  } else {
    scheduleOfflineGuideCheck(3_500);
    bootPetFallbackTimer = setTimeout(() => {
      bootPetFallbackTimer = null;
      void desktopPetHost.ensureOfflineBootWindow();
    }, 2_500);
    bootPetFallbackTimer.unref?.();
  }
  pushLog(`[edge] listening on 127.0.0.1:${port}, deviceId=${state.deviceId}`);

  if (typeof process.send === 'function') {
    const unpaired = !state.hubWsUrl || !state.pairingToken;
    process.send({
      type: 'companion:ready',
      port,
      dataDir,
      keyMissing: unpaired,
      language: getCurrentLanguage(),
      mode: 'edge',
    });
    process.send({
      type: 'companion:auto-update',
      enabled: state.companionConfig?.['companion.autoUpdate'] !== false,
    });
  }

  const stop = async () => {
    if (bootPetFallbackTimer) {
      clearTimeout(bootPetFallbackTimer);
      bootPetFallbackTimer = null;
    }
    if (offlineGuideTimer) {
      clearTimeout(offlineGuideTimer);
      offlineGuideTimer = null;
    }
    if (capsSyncTimer) {
      clearTimeout(capsSyncTimer);
      capsSyncTimer = null;
    }
    await persistChain;
    ipcBridge.dispose();
    sceneSync?.stop();
    fxSync.stop();
    petFxHost.dispose();
    peerChannel.stop();
    wsClient?.stop();
    if (offlineDiscovery) await offlineDiscovery.stop();
    await lanDirect.stop();
    await desktopPetHost.unmount();
    for (const wId of [...localExtensions.mountedWorlds.keys()]) {
      await proxyHost.unmountWorld(wId).catch(() => {});
      localExtensions.mountedWorlds.delete(wId);
    }
    await bff.stop();
  };
  stopFn = stop;

  return { port, proxyHost, bff, wsClient, stop };
}

function isDirectEntry(): boolean {
  if (!process.argv[1]) return false;
  const selfPath = resolve(fileURLToPath(import.meta.url));
  const argvPath = resolve(process.argv[1]);
  return process.platform === 'win32'
    ? selfPath.toLowerCase() === argvPath.toLowerCase()
    : selfPath === argvPath;
}

// 被 app/core-host.cjs fork 时直接运行（`COOPANION_MODE=edge`）
if (isDirectEntry()) {
  void startEdgeRuntime();
}
