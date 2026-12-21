import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { WebSocket } from 'ws';
import { sendBodyError, sendJson } from './http/security.ts';
import { PetBffRouter } from './pet/pet-bff-router.ts';
import { parseInstallSpecModifier } from './pet/routes/extension-routes.ts';
import type { RemoteWebUiAuthSession } from './remote-auth.ts';
import type { EdgeConnectionDiagnostics, TlsTrustConfig } from '../core/ws-client.ts';
import { EDGE_LANGUAGE_OPTIONS, type WorldInstallTarget } from '../core/edge-state.ts';

export { EDGE_LANGUAGE_OPTIONS, PetBffRouter, parseInstallSpecModifier };
export type { WorldInstallTarget };
export type InstallChoice = 'local' | 'remote' | 'cancel';

export interface LocalWorldInfo {
  id: string;
  label: string;
  enabled: boolean;
  kind: 'world';
  preflightError?: string | null;
  localConfig: Record<string, unknown>;
  tools?: string[];
  lamps?: unknown[];
  badges?: unknown[];
}

export interface InstallPackageMetadata {
  spec: string;
  kind: 'world' | 'provider' | 'bot' | 'unknown';
  name?: string;
}

export interface EdgeBffOptions {
  /** 回环端口，默认 7788（与正式版 Coopanion 控制台一致）。 */
  port?: number;
  host?: string;
  /** 远端 Core 管理 WebUI 基址（如 `https://core.example.com`）。 */
  getRemoteCoreUrl: () => string | null;
  /** TLS 信任配置（自定义 CA / SHA-256 固定）。 */
  getTlsConfig?: () => TlsTrustConfig | undefined;
  /** 本机当前配对令牌（供远端 Hub 校验固定管理员白名单吊销权限）。 */
  getPairingToken?: () => string | null;
  /** 返回本机已挂载的 World，用于聚合与生命周期路由。 */
  listLocalWorlds: () => LocalWorldInfo[];
  /** 读取某个 World 已落盘的本机私有配置。 */
  getLocalWorldConfig: (worldId: string) => Record<string, unknown>;
  /** 读取本机暂存的本地事件附件（`edge-local:<sha256>`）。 */
  getLocalBlob?: (handle: string) => { bytes: Uint8Array; mime: string } | null;
  /** 保存本机私有配置字段，并热应用到本机 World。 */
  saveLocalWorldConfig: (worldId: string, localPatch: Record<string, unknown>) => Promise<void> | void;
  /** 在安装门禁之前解析扩展的 manifest.kind。 */
  resolveExtensionMeta: (spec: string) => Promise<InstallPackageMetadata>;
  /** 在本机安装 `kind: "world"` 扩展，并发出 `client.capabilities_update`。 */
  installLocalWorld: (
    spec: string,
    opts?: { path?: string; version?: string },
  ) => Promise<{ ok: boolean; worldId?: string; message?: string; result?: string; restartRequired?: boolean }>;
  /** 本机已安装的 npm/link 扩展记录，供 `GET /api/extensions` 使用。 */
  listLocalExtensions?: () => Array<Record<string, unknown>>;
  /** 启停本机已安装的 World，并发出 `client.capabilities_update`。 */
  setLocalWorldEnabled: (worldId: string, enabled: boolean) => Promise<boolean>;
  /** 就地重启本机已安装的 World（仅限本设备）。 */
  restartLocalWorld?: (worldId: string) => Promise<{ ok: boolean; result: string }>;
  /** 判断 `worldId` 是否属于本 Edge 设备（即使当前处于停用状态）。 */
  isKnownLocalWorld?: (worldId: string) => boolean;
  /** 卸载本机已安装的 World，并发出 `client.capabilities_update`。 */
  uninstallLocalWorld: (worldId: string) => Promise<boolean>;
  /** 当前记住的安装目标偏好（`ask` | `local` | `remote`）。 */
  getWorldInstallTarget: () => WorldInstallTarget;
  /** 更新记住的安装目标偏好。 */
  setWorldInstallTarget: (target: WorldInstallTarget) => void;
  /**
   * 从 `console/` 安装 `world` 扩展时，弹出 Electron 原生模态框（`dialog.showMessageBox`）。
   * 没有活跃的设置窗口句柄时返回 `null`（外部浏览器场景的降级路径）。
   */
  confirmWorldInstall?: (meta: InstallPackageMetadata) => Promise<{ choice: InstallChoice; remember: boolean } | null>;
  /** 返回 `/edge/diag` 用的边缘连接与 Outbox 诊断数据。 */
  getDiagnostics: () => EdgeConnectionDiagnostics;
  /** 返回 `/edge/diag` 用的近期本机 `edge.log` 行。 */
  readLocalLogs?: (tailLines?: number) => string[];
  /** 可选：远端 Core WebUI 密码登录会话管理器。 */
  remoteAuth?: RemoteWebUiAuthSession;
  /** 可选：本机桌宠静态路由处理（`/figure-frame`、`/packs/*`、`/web/*`）。 */
  handleLocalStatic?: (req: IncomingMessage, res: ServerResponse) => boolean | Promise<boolean>;
  /** 可选：本机 World 的 WebUI 面板调用入口（如 `world:desktop-pet`）。 */
  invokeLocalPanel?: (
    pageId: string,
    panelId: string,
    method: string,
    args: unknown[],
  ) => Promise<{ handled: boolean; status?: number; body?: unknown }>;
  /** 可选：本机 World 的 WebUI manifest provider，合并进 `/api/webui/manifest`。 */
  getLocalManifestProviders?: () => Promise<Array<Record<string, unknown>>> | Array<Record<string, unknown>>;
  /** 可选：本机扩展的 WebUI 静态资源服务（如 `/assets/edge-local/...`）。 */
  handleLocalAsset?: (pathname: string, res: ServerResponse) => boolean;
  /** 可选：读取本机 `companion` 配置组（language、autoUpdate、telemetry、contextRing）。 */
  getLocalCompanionConfig?: () => Record<string, unknown>;
  /** 可选：写入本机 `companion` 配置组。 */
  saveLocalCompanionConfig?: (values: Record<string, unknown>) => Promise<void> | void;
  /** 可选：额外的本机 World 配置组（如 `world:desktop-pet`、`world:desktop-pet:sound`），合并进 `GET /api/config`。 */
  getLocalConfigGroups?: () => Array<Record<string, unknown>>;
  /** 可选：经 `POST /api/config`（`{ group, values }`）写本机 World 配置组；本机处理了则返回 true。 */
  saveLocalConfigGroup?: (groupId: string, values: Record<string, unknown>) => Promise<boolean> | boolean;
  /** 可选：本机系统原生路径选择器（`POST /api/path-picker`），避免转发给无显示器的远端 Linux Core。 */
  pickLocalPath?: (options: Record<string, unknown>) => Promise<string | null>;
  /** 可选：本机扩展市场处理（搜索、包详情、registry、index-base、github/vote/comments），避免绕远端 Core 代理。 */
  handleLocalMarketRequest?: (
    method: string,
    pathname: string,
    searchParams: URLSearchParams,
    body: Record<string, unknown> | undefined,
    language: string,
  ) => Promise<{ handled: boolean; status?: number; body?: unknown }>;
  /** 可选：本机 World WebUI 的 WebSocket 流处理（如 `/ws/providers/world:desktop-pet/panels/chat`）。 */
  handleLocalPanelStream?: (pageId: string, panelId: string, ws: WebSocket, language?: string) => boolean;
  /** 可选：本机日志文件的兜底路径。 */
  logFilePath?: string;
  /** 可选：边缘 WS 的实时连接状态；为 false 时启动类接口立即降级为本地 UI。 */
  isHubConnected?: () => boolean;
  /** 可选：BFF 在离线时返回降级本地 UI 时触发的回调。 */
  onDegradedBoot?: () => void;
  /** 可选：获取第三方 World 自主声明的可共享字段集合。 */
  getDeclaredSharedFields?: (worldId: string) => ReadonlySet<string> | undefined;
  /** 可选：将本机写入的共享字段经 WS `config.push` 同步给远端 Hub 广播。 */
  onPushSharedConfig?: (worldId: string, sharedPatch: Record<string, unknown>) => void;
}

/**
 * 本机单宠 BFF 服务端：
 * - 监听本地回环端口（默认 `127.0.0.1:7788`），请求与 WebSocket Upgrade 统一委托给 `PetBffRouter`。
 */
export class EdgeBffServer {
  readonly router: PetBffRouter;
  private readonly host: string;
  private readonly requestedPort: number;
  private server: Server | null = null;
  private boundPort = 0;

  constructor(opts: EdgeBffOptions) {
    this.router = new PetBffRouter(opts);
    this.host = opts.host ?? '127.0.0.1';
    this.requestedPort = opts.port ?? 7788;
  }

  async start(): Promise<number> {
    if (this.server) return this.boundPort;
    const srv = createServer((req, res) => {
      void this.router.handleRequest(req, res, this.host, this.boundPort).catch((err) => {
        if (!res.headersSent) {
          if (!sendBodyError(res, err)) {
            sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
          }
        }
      });
    });
    srv.on('upgrade', (req, socket, head) => {
      this.router.handleUpgrade(req, socket, head, this.host, this.boundPort);
    });
    this.server = srv;
    await new Promise<void>((resolve, reject) => {
      srv.once('error', reject);
      srv.listen(this.requestedPort, this.host, () => {
        srv.off('error', reject);
        resolve();
      });
    });
    const addr = srv.address();
    this.boundPort = typeof addr === 'object' && addr ? addr.port : this.requestedPort;
    return this.boundPort;
  }

  async stop(): Promise<void> {
    this.router.dispose();
    if (!this.server) return;
    const srv = this.server;
    this.server = null;
    this.boundPort = 0;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }

  getPort(): number {
    return this.boundPort;
  }

}
