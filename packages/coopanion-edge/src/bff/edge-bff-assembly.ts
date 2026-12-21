import type { WebSocket } from 'ws';
import type { Language } from '../../../../vendor/cortico/src/core/language.ts';
import type { World } from '../../../../vendor/cortico/src/core/types.ts';
import { EdgeBffServer, type InstallChoice } from './bff.ts';
import {
  buildEdgeSetupManifestProvider,
  invokeEdgeSetupPanel,
  serveEdgeSetupAsset,
  type EdgeAdvancedPayload,
  type EdgeLanDiagnostics,
  type EdgeSetupPayload,
} from './edge-setup-handler.ts';
import type { RemoteWebUiAuthSession } from './remote-auth.ts';
import { adaptWebSocketToWebUiStream } from './webui-stream.ts';
import { normalizeEdgeLanguage, type PersistedEdgeState } from '../core/edge-state.ts';
import type { EdgeIpcBridge } from '../core/ipc-bridge.ts';
import type { LocalExtensionSubsystem } from '../core/local-market.ts';
import type { ProxyWorldHost } from '../core/proxy-host.ts';
import type { EdgeConnectionDiagnostics, EdgeWsClient } from '../core/ws-client.ts';
import type { DesktopPetHost } from '../pet/desktop-pet-host.ts';
import type { PendingJsReview } from '../fx/fx-sync.ts';

export interface EdgeBffAssemblyDeps {
  port: number;
  state: PersistedEdgeState;
  remoteAuth: RemoteWebUiAuthSession;
  proxyHost: ProxyWorldHost;
  desktopPetHost: DesktopPetHost;
  localExtensions: LocalExtensionSubsystem;
  ipcBridge: EdgeIpcBridge;
  getWsClient: () => EdgeWsClient | null;
  getCurrentLanguage: () => Language;
  resolveLocalWorldByPageId: (pageId: string) => World | null;
  persistState: () => Promise<void>;
  scheduleCapabilitiesUpdate: () => void;
  pushSharedConfigToHub: (worldId: string, sharedPatch: Record<string, unknown>) => void;
  getDiagnostics: () => EdgeConnectionDiagnostics;
  getLanStatus?: () => EdgeLanDiagnostics;
  pingLanPeers?: () => Promise<EdgeLanDiagnostics>;
  readRecentLogs: (tail: number) => string[];
  pushLog: (line: string) => void;
  onDegradedBoot: () => void;
  saveSetupPayload: (payload: EdgeSetupPayload) => Promise<void>;
  saveAdvancedPayload: (payload: EdgeAdvancedPayload) => Promise<void>;
  listPendingFxReviews?: () => PendingJsReview[];
  approvePendingFxReview?: (reviewId: string, trustDeviceMinutes?: number) => boolean;
  rejectPendingFxReview?: (reviewId: string) => boolean;
  scheduleOfflineGuideCheck: (delayMs?: number) => void;
}

/**
 * 装配本机 BFF 聚合网关（从 `entry.ts` 拆出的子域装配工厂）。
 */
export function createEdgeBffServer(deps: EdgeBffAssemblyDeps): EdgeBffServer {
  const {
    port,
    state,
    remoteAuth,
    proxyHost,
    desktopPetHost,
    localExtensions,
    ipcBridge,
    getWsClient,
    getCurrentLanguage,
    resolveLocalWorldByPageId,
    persistState,
    scheduleCapabilitiesUpdate,
    pushSharedConfigToHub,
    getDiagnostics,
    getLanStatus,
    pingLanPeers,
    readRecentLogs,
    pushLog,
    onDegradedBoot,
    saveSetupPayload,
    saveAdvancedPayload,
    listPendingFxReviews,
    approvePendingFxReview,
    rejectPendingFxReview,
    scheduleOfflineGuideCheck,
  } = deps;

  return new EdgeBffServer({
    port,
    getRemoteCoreUrl: () => state.remoteCoreUrl || null,
    getTlsConfig: () => (state.pinnedSha256 || state.caPath ? { pinnedSha256: state.pinnedSha256, caPath: state.caPath } : undefined),
    getPairingToken: () => state.pairingToken || null,
    remoteAuth,
    isHubConnected: () => getWsClient()?.isConnected() ?? false,
    onDegradedBoot,
    listLocalWorlds: () => {
      const mountedList: Array<{
        id: string;
        label: string;
        enabled: boolean;
        kind: 'world';
        preflightError: string | null;
        localConfig: Record<string, unknown>;
        tools: string[];
        lamps: Array<{ label: string; state: string; hint?: string }>;
        badges: Array<{ label: string; value: string | number; tone?: 'on' | 'off' | 'plain' }>;
      }> = proxyHost.listMountedWorlds().map((w) => {
        const mounted = resolveLocalWorldByPageId(`world:${w.id}`);
        const decl = mounted?.webUi?.(getCurrentLanguage());
        return {
          id: w.id,
          label: w.label,
          enabled: true,
          kind: 'world' as const,
          preflightError: w.preflightError ?? null,
          localConfig: state.localWorldConfigs[w.id] ?? {},
          tools: mounted?.tools().map((t) => t.name) ?? [],
          lamps: decl?.lamps ?? [],
          badges: decl?.badges ?? [],
        };
      });
      const seen = new Set(mountedList.map((w) => w.id));
      if (desktopPetHost.canMount && !seen.has('desktop-pet')) {
        seen.add('desktop-pet');
        mountedList.push({
          id: 'desktop-pet',
          label: '桌宠',
          enabled: false,
          kind: 'world',
          preflightError: null,
          localConfig: state.localWorldConfigs['desktop-pet'] ?? {},
          tools: [],
          lamps: [],
          badges: [],
        });
      }
      for (const rec of localExtensions.listRecords()) {
        const wId = typeof rec.worldId === 'string' ? rec.worldId : '';
        if (!wId || rec.loaded !== true || seen.has(wId)) continue;
        seen.add(wId);
        mountedList.push({
          id: wId,
          label: typeof rec.label === 'string' && rec.label ? rec.label : wId,
          enabled: false,
          kind: 'world',
          preflightError: null,
          localConfig: state.localWorldConfigs[wId] ?? {},
          tools: [],
          lamps: [],
          badges: [],
        });
      }
      return mountedList;
    },
    listLocalExtensions: () => localExtensions.listRecords(),
    getLocalWorldConfig: (worldId) => state.localWorldConfigs[worldId] ?? {},
    getLocalBlob: (handle) => proxyHost.getLocalBlob(handle),
    saveLocalWorldConfig: (worldId, localPatch) => {
      state.localWorldConfigs[worldId] = { ...(state.localWorldConfigs[worldId] ?? {}), ...localPatch };
      void persistState();
      scheduleCapabilitiesUpdate();
    },
    resolveExtensionMeta: async (spec) => {
      const lower = spec.toLowerCase();
      if (lower.includes('provider')) return { spec, kind: 'provider' };
      if (lower.includes('bot')) return { spec, kind: 'bot' };
      return { spec, kind: 'world' };
    },
    installLocalWorld: (spec, installOpts) => localExtensions.install(spec, installOpts),
    isKnownLocalWorld: (worldId) => {
      if (worldId === 'desktop-pet') return Boolean(desktopPetHost.getWorld()) || desktopPetHost.canMount;
      if (localExtensions.mountedWorlds.has(worldId)) return true;
      return localExtensions.listRecords().some((r) => r.worldId === worldId || r.name === worldId);
    },
    setLocalWorldEnabled: async (worldId, enabled) => {
      pushLog(`[world] setLocalWorldEnabled ${worldId}=${enabled}`);
      state.localWorldConfigs[worldId] = { ...(state.localWorldConfigs[worldId] ?? {}), enabled };
      await persistState();
      if (worldId === 'desktop-pet') {
        if (!enabled) await desktopPetHost.unmount();
        else if (!desktopPetHost.getWorld()) await desktopPetHost.mount();
      } else {
        if (!enabled) {
          await proxyHost.unmountWorld(worldId).catch(() => {});
          localExtensions.mountedWorlds.delete(worldId);
        } else if (!localExtensions.mountedWorlds.has(worldId)) {
          await localExtensions.mountInstalledWorlds();
        }
      }
      await getWsClient()?.sendCapabilitiesUpdate();
      return true;
    },
    restartLocalWorld: async (worldId) => {
      pushLog(`[world] restartLocalWorld ${worldId}`);
      if (worldId === 'desktop-pet') {
        const res = await desktopPetHost.restart();
        await getWsClient()?.sendCapabilitiesUpdate();
        return res;
      }
      if (localExtensions.mountedWorlds.has(worldId) || localExtensions.listRecords().some((r) => r.worldId === worldId)) {
        await proxyHost.unmountWorld(worldId).catch(() => {});
        localExtensions.mountedWorlds.delete(worldId);
        state.localWorldConfigs[worldId] = { ...(state.localWorldConfigs[worldId] ?? {}), enabled: true };
        await persistState();
        await localExtensions.mountInstalledWorlds();
        await getWsClient()?.sendCapabilitiesUpdate();
        const ok = localExtensions.mountedWorlds.has(worldId);
        return { ok, result: ok ? `本机 World「${worldId}」已重启` : `本机 World「${worldId}」重启失败` };
      }
      return { ok: false, result: `未找到本机 World：${worldId}` };
    },
    uninstallLocalWorld: (worldIdOrPkg) => localExtensions.uninstall(worldIdOrPkg),
    getWorldInstallTarget: () => state.worldInstallTarget,
    setWorldInstallTarget: (target) => {
      state.worldInstallTarget = target;
      void persistState();
    },
    confirmWorldInstall:
      typeof process.send === 'function'
        ? (meta) => ipcBridge.request<{ choice: InstallChoice; remember: boolean }>('edge:confirm-world-install', { spec: meta.spec, name: meta.name ?? meta.spec })
        : undefined,
    pickLocalPath:
      typeof process.send === 'function'
        ? (options) => ipcBridge.request<string>('edge:pick-path', options)
        : undefined,
    handleLocalMarketRequest: (method, pathname, searchParams, body, rawLang) =>
      localExtensions.handleMarketRequest(method, pathname, searchParams, body, rawLang),
    getDiagnostics,
    readLocalLogs: (tail) => readRecentLogs(tail ?? 200),
    getLocalCompanionConfig: () => ({
      language: getCurrentLanguage(),
      'companion.telemetry': state.companionConfig?.['companion.telemetry'] === true,
      'companion.autoUpdate': state.companionConfig?.['companion.autoUpdate'] !== false,
      'companion.contextRing': state.companionConfig?.['companion.contextRing'] === true,
    }),
    saveLocalCompanionConfig: (values) => {
      const prevLang = getCurrentLanguage();
      const next: Record<string, unknown> = { ...(state.companionConfig ?? {}), ...values };
      if (typeof values.language === 'string') next.language = normalizeEdgeLanguage(values.language);
      state.companionConfig = next;
      void persistState();
      const nextLang = normalizeEdgeLanguage(next.language ?? prevLang);
      if (nextLang !== prevLang && typeof process.send === 'function') {
        process.send({ type: 'companion:language', language: nextLang });
      }
      if (typeof values['companion.autoUpdate'] === 'boolean' && typeof process.send === 'function') {
        process.send({ type: 'companion:auto-update', enabled: values['companion.autoUpdate'] });
      }
    },
    getLocalConfigGroups: () => desktopPetHost.getConfigGroups(),
    saveLocalConfigGroup: (groupId, values) => desktopPetHost.saveConfigGroup(groupId, values),
    getDeclaredSharedFields: (worldId) => localExtensions.getDeclaredSharedFields(worldId),
    onPushSharedConfig: pushSharedConfigToHub,
    invokeLocalPanel: async (pageId, panelId, method, args) => {
      if (pageId === 'world:edge-setup' && (panelId === 'connection' || panelId === 'advanced')) {
        return invokeEdgeSetupPanel(method, args, {
          state,
          ipcBridge,
          getDiagnostics,
          getRemoteAuthStatus: () => remoteAuth.getStatus(),
          getLanStatus,
          pingLanPeers,
          readRecentLogs,
          saveSetup: saveSetupPayload,
          saveAdvanced: saveAdvancedPayload,
          listPendingFxReviews,
          approvePendingFxReview,
          rejectPendingFxReview,
          scheduleOfflineGuideCheck,
        });
      }
      const targetWorld = resolveLocalWorldByPageId(pageId);
      if (!targetWorld) return { handled: false };
      const decl = targetWorld.webUi?.(getCurrentLanguage());
      if (!decl?.invoke) return { handled: true, status: 404, body: { error: 'Panel invoke unavailable' } };
      try {
        const result = (await decl.invoke(panelId, method, args)) ?? {};
        const panelDecl = decl.panels?.find((p) => p.id === panelId);
        const isReadOnlyMethod = Array.isArray(panelDecl?.getMethods) && panelDecl.getMethods.includes(method);
        if (!isReadOnlyMethod) {
          scheduleCapabilitiesUpdate();
        }
        return { handled: true, status: 200, body: result };
      } catch (err) {
        return { handled: true, status: 500, body: { error: err instanceof Error ? err.message : String(err) } };
      }
    },
    handleLocalPanelStream: (pageId, panelId, ws: WebSocket, lang?: string) => {
      const targetWorld = resolveLocalWorldByPageId(pageId);
      if (!targetWorld) return false;
      const decl = targetWorld.webUi?.(lang ? normalizeEdgeLanguage(lang) : getCurrentLanguage());
      if (!decl?.stream) return false;
      const rawStream = adaptWebSocketToWebUiStream(ws);
      if (pageId === 'world:desktop-pet' && panelId === 'chat') {
        decl.stream(panelId, {
          get open() {
            return rawStream.open;
          },
          send(data: string) {
            const openAskId = desktopPetHost.getRemoteOpenAskId();
            if (openAskId) {
              try {
                const parsed = JSON.parse(data) as Record<string, unknown>;
                if (parsed && parsed.t === 'init' && !parsed.askId) {
                  parsed.askId = openAskId;
                  rawStream.send(JSON.stringify(parsed));
                  return;
                }
                // 上游 pet_say 会提前发 `{ t: 'ask', askId: null }`；在未回答/未发新消息前抑制该清空帧
                if (parsed && parsed.t === 'ask' && parsed.askId === null) {
                  return;
                }
              } catch { /* fall through */ }
            }
            rawStream.send(data);
          },
          close(reason?: string) {
            rawStream.close(reason);
          },
          onMessage(cb: (text: string) => void) {
            rawStream.onMessage((text) => {
              const openAskId = desktopPetHost.getRemoteOpenAskId();
              if (openAskId) {
                try {
                  const parsed = JSON.parse(text) as Record<string, unknown>;
                  if (parsed && parsed.t === 'answer' && parsed.askId === openAskId) {
                    if (desktopPetHost.hasLocalActiveAsk(openAskId)) {
                      cb(text);
                      return;
                    }
                    void desktopPetHost.answerRemoteAsk(parsed);
                    return;
                  }
                } catch { /* fall through */ }
              }
              cb(text);
            });
          },
          onClose(cb: () => void) {
            rawStream.onClose(cb);
          },
        });
        return true;
      }
      decl.stream(panelId, rawStream);
      return true;
    },
    getLocalManifestProviders: () => {
      const providers: Array<Record<string, unknown>> = [];
      const lang = getCurrentLanguage();
      const petProvider = desktopPetHost.buildManifestProvider(lang);
      if (petProvider) providers.push(petProvider);
      for (const [wId, entry] of localExtensions.mountedWorlds.entries()) {
        const decl = entry.world.webUi?.(lang);
        if (!decl) continue;
        providers.push({
          id: `world:${wId}`,
          kind: 'world',
          label: decl.label || entry.label,
          availability: 'active',
          lamps: decl.lamps ?? [],
          badges: decl.badges ?? [],
          panels: decl.panels ?? [],
          configGroups: [`world:${wId}`],
          declared: false,
          agentVisible: true,
          prefixDrifted: false,
          ...(entry.webUiJs
            ? {
                client: {
                  js: `/assets/edge-local/${encodeURIComponent(wId)}/webui.js`,
                  ...(entry.webUiCss ? { css: `/assets/edge-local/${encodeURIComponent(wId)}/webui.css` } : {}),
                },
              }
            : {}),
        });
      }
      providers.push(buildEdgeSetupManifestProvider(state, getWsClient()?.isConnected() ?? false, remoteAuth.getStatus()));
      return providers;
    },
    handleLocalAsset: (pathname, res) => {
      if (serveEdgeSetupAsset(pathname, res)) return true;
      if (desktopPetHost.serveAsset(pathname, res)) return true;
      const match = pathname.match(/^\/assets\/edge-local\/([^/]+)\/webui\.(js|css)$/);
      if (match) {
        const entry = localExtensions.mountedWorlds.get(decodeURIComponent(match[1]));
        const bytes = match[2] === 'js' ? entry?.webUiJs : entry?.webUiCss;
        if (bytes) {
          res.writeHead(200, {
            'content-type': match[2] === 'js' ? 'text/javascript; charset=utf-8' : 'text/css; charset=utf-8',
            'cache-control': 'no-cache',
          });
          res.end(bytes);
          return true;
        }
      }
      return false;
    },
  });
}
