<!-- Owner: packages/coopanion-edge/src/entry.ts, packages/cortico-world-remote-hub/src/world.ts. -->
# Coopanion 端云分离与多端协同架构说明

本文档面向开发者与维护者，说明 Coopanion 端云分离架构的核心不变量、端云通信与多端协同机制、代码目录边界及验证门禁。关于浏览器端特效开发规范，另见 [`docs/PET_FX_DEV_GUIDE.md`](PET_FX_DEV_GUIDE.md)。

## 1. 架构总览与核心不变量

在不修改上游内核与控制台源码的前提下，Coopanion 通过独立 Workspace 包实现端云分离与多端协同：云端运行无头 Cortico Core 与 `cortico-world-remote-hub`，本地运行轻量 Electron 桌宠客户端（`coopanion-edge`）或 Android 客户端，并通过协议 v4 互联。

1. **本地零 Agent 化**
   - `COOPANION_MODE=edge` 下本地仅启动 `packages/coopanion-edge/src/entry.ts`，不加载 `core/`、`WakeBus`、`MainLoop`、`EventStore`、`Cormini` 或 `cortico-provider-coo`。
   - `scripts/pack-edge.ts` 在构建产物阶段执行静态符号扫描，阻断 Agent 模块残留；`pet/address-shim.ts` 为上游 `desktop-pet` 提供零依赖 `plainRemote()` 垫片，确保 Edge 产物彻底不含 `cortico-provider-coo`。

2. **双端口隔离与独立鉴权**
   - **远端 Core 管理面（默认 `127.0.0.1:7788`）**：处理配置、API Key、记忆与管理面板，开启 WebUI 密码时由 `cortico_session` Cookie 鉴权。
   - **远端 Hub 边缘网关（默认 `127.0.0.1:7789`）**：由 `cortico-world-remote-hub` 独立拉起，仅接受 `DevicePairingToken`，承接 `/edge/ws` 与 `/edge/blobs`（显式拒绝 `/api/*`，返回 `403`）。
   - **单端口 TLS 反代（`deploy/proxy.mjs`，默认 `6185/TCP`）**：统一终结 TLS 并按路径前缀分流（`/edge/*` → `7789`，其余 → `7788`）。

3. **凭据加密与远端 WebUI 认证**
   - `app/edge-ipc.cjs` 独立承载 Edge 专属 Electron IPC（`edge:safe-storage-encrypt/decrypt`、`edge:confirm-world-install`、`edge:confirm-fx-js-tofu`、`edge:pick-ca-cert`），降低对 `app/main.cjs` 的上游冲突面。
   - `edge-state.ts` 经 Electron `safeStorage` 将 `pairingToken` 与 `remoteWebUiPassword` 加密保存至 `edge-state.json`（无 Electron 或 keyring 不可用时降级明文）。
   - `remote-auth.ts` 自动通过 `POST /api/auth/login` 换取并缓存 `cortico_session` Cookie；密码缺失或无效时，BFF 剥离 `X-Cortico-Auth` 响应头并降级为本机侧栏。

4. **配置分层（Split-Write）与换装回声抑制**
   - 本地 BFF 对配置写入做字段级拆分：`desktop-pet` 内置共享白名单，以及三方插件通过 `package.json` `cortico.sharedConfigFields` 或 schema `x-edge-scope: "shared"` 声明的字段归 `shared`，经 `config.push` → Hub（带单调 `revision` 防倒灌）广播 `config.sync` 同步至其余在线设备；未知字段与敏感字段（`cua`、`asr`、`mic`、快捷键、本地路径等）始终归 `local` 仅落盘本机。
   - 手动切换装扮时（含本地桌宠窗口未打开的场景）会按 manifest 上报 `desktop-pet.figure`；窗口重开、云端 `config.sync` 回放与词表静默刷新场景均在 Edge 与 Hub 双侧抑制/按形象键去重（`resolveFigureDedupKey`），仅加载失败事件（`kind: 'failed'`）永不拦截。

5. **在线设备路由、单宠存在态与延迟渲染上报**
   - `RemoteHubWorld` 维护 90 秒离线宽限期（`reconnectGraceMs`）与冷启动缓存（`remote-hub-cache.json`），保持 `ENV_PROMPT.md` 静态以保护 Prompt Cache。
   - `HubToolRouter` 在调用期实时解析在线设备，合并多端同名工具并按 `schemaHash` 隔离冲突，暴露 `list_edge_devices` 与 `pet_move_to_device`。
   - `HubPetOrchestrator` 统一管理 `petPresenceMode`（`single` / `all`）、断线防抖自动迁移（Failover）与 `movePetToDevice` 跨端传送编排：
     - 跨端传送通过 `fx.choreography` / `fx.choreography_ack` 交由源端 `FxSyncCoordinator` 统筹（源端超时/息屏未响应编排时自动降级直连目标端拉起）；
     - 区分调用来源 `triggerSource`（`'tool' | 'panel' | 'internal'`）：管理面板（WebUI / 安卓主页）手动跨端传送成功后登记 `trigger: 'piggyback'` 的延迟渲染事件 `remote_hub.pet_moved`，不主动唤醒模型，消费期通过 `lastReportedPetDeviceId` 现场比对实现连点合并、折返原地蒸发与断线 Failover 对齐；AI 自己调用 `pet_move_to_device` 仅同步基线而不重复上报。

6. **大媒体上传与多端隔离**
   - `edge-gateway.ts` 支持通用附件（`25MB`）与 `video/*` 视频上传（上限 `100MB`，缓存池 `512MB`，10 分钟孤儿 GC），`GET /edge/blobs/:handle` 实施会话级白名单防越权。
   - 支持 `localOnlyMedia` 跨端隔离、桌宠发图缩略图/历史图按需鉴权与 `410` 留存语义；`hub/image-resize.ts` 负责图片尺寸规整。

7. **加密局域网直连、多端特效同步与浏览器 V2 特效引擎**
   - `LanDirectTransport`（配合 `lan-crypto-v2.ts` 与 `lan-network-selector.ts`）提供首帧 HMAC-SHA256 鉴权、24h 会话密钥 HKDF/`AES-256-GCM` 加密、单调序号防重放与 `[4B][JSON][BIN]` 单帧封包；公网/Hub 不可达时由 `LanOfflineDiscovery` 通过带 PSK 签名的 UDP/组播信标离线互发现。
   - `PeerChannel` 封装 LAN 优先 + 云端 `HubPeerRelay` 自动降级，提供 `sendSignal`/`sendBlob`、双向 RPC 与扇出广播，并注入本机插件（`host.peerChannel`）。
   - `FxSyncService` 同步 `<dataDir>/fx/{transitions,effects,assets}`，对插件资产实施 `p_<pluginId>` 只读命名空间隔离，支持 `_ephemeral/<sha256>` 动态图按需补拉与 LRU 淘汰，并对接收到的 `.js` 特效脚本强制执行 SHA-256 TOFU 原生弹窗/设置页审核（含 30 分钟同设备信任窗口，以及按 SHA-256 本机持久化拒绝记录避免同版本重弹）。
   - `PetFxHost` 与 `SceneSyncService` 维护边缘常驻场景表（`ghost`/`solid`/`semantic` 三档可见性、`collider` 碰撞体、16KB 无 Schema 透明事件总线、`ensureWindow` 临时透明窗与 `scenes-cache.json` 只读缓存）。
   - 浏览器端采用三层 V2 架构：`web/core/` + `web/engines/` 维护 4 槽位物理画布（`behind`/`front` × `2d`/`webgl2`）、唯一主 rAF 调度器（`fx-scheduler.js`）与独立宠物动作仲裁器（`pet-action-scheduler.js`），上层由平级的 `pet-transition.js` 与 `pet-effects.js` 驱动，支持 `off`/`2d`/`full` 三档渲染策略。

8. **零修改 `console/` 与本机扩展自治**
   - 原版控制台经本地 BFF（`127.0.0.1:7788`）透明代理；BFF 将本机 World 与 `world:edge-setup` 并入 `/api/webui/manifest`。
   - 本机扩展市场（`local-market.ts`）直接复用上游 `ExtensionMarket` / `ExtensionManager` / `loadExtensions`，按 `worldInstallTarget`（`ask` / `local` / `remote`）与 `remote:` 修饰符分流安装目标，并拦截本机 World 的启停、重启与可见性切换。

## 2. 代码边界与模块清单

### 2.1 上游零修改区
以下目录保持与上游一致、不直接修改：
- `vendor/cortico/`
- `core/`
- `console/`
- `packages/cortico-world-desktop-pet/`
- `packages/cortico-provider-coo/`

### 2.2 宿主、构建与 CI
| 文件 | 职责 |
| :--- | :--- |
| `app/core-host.cjs` | `COOPANION_MODE=edge` 下 fork `packages/coopanion-edge/src/entry.ts`、写 `edge.log`、注入 `COOPANION_SAFE_STORAGE=1` 并透传 Edge IPC |
| `app/edge-ipc.cjs` | Edge 专属 Electron IPC 处理器（扩展安装确认、特效 JS TOFU 审核弹窗、CA 证书选择、`safeStorage` 加解密） |
| `app/main.cjs` | 放行 `/edge/*` 路径、挂载 `registerEdgeIpc()` 与 Edge 自动更新 IPC，托盘菜单与上游保持一致 |
| `scripts/stage.ts` | 云端/常规构建时裁切 `vendor/cortico` → `build/cortico/` 并打包全部 WebUI 与 `remote-hub` 面板 |
| `scripts/stage-edge.ts` | 白名单提取 `vendor/cortico` 契约与扩展解析器并构建 `build/edge/` |
| `scripts/pack-edge.ts` | 组装 `build/edge-app/` 并执行零 Agent 残留静态扫描断言 |
| `scripts/pack-edge-installer.ts` | 扁平安装依赖、打包 Edge 客户端安装包并校验原生依赖与 `desktop-pet`/`koffi` 加载 |
| `electron-builder.edge.yml` | Edge 客户端打包配置（Windows NSIS/zip、macOS dmg/zip、Linux AppImage/deb） |
| `.github/workflows/ci.yml` | 跨平台运行 `typecheck:edge`、`test:edge`、`test:fx-ci` 与 `pack:edge` 回归门禁 |
| `.github/workflows/release-edge.yml` / `sync-upstream-edge.yml` | 默认构建 Windows 预发布版（支持单平台过滤与 `SHA256SUMS.txt` 汇总），定时同步上游并触发发版 |
| `package.json` / `tsconfig.edge.json` | 维护 `start:cloud`、`dev:edge`、`build:edge`、`pack:edge`、`typecheck:edge`、`test:edge`、`test:fx-ci` 等脚本与独立 TS 编译配置 |

### 2.3 `packages/coopanion-edge/`（PC Edge 客户端与浏览器 V2 特效引擎）
| 模块 / 文件 | 职责 |
| :--- | :--- |
| `src/entry.ts` | Edge 进程总装配入口：IPC 桥接、WS 建连/重连恢复、BFF 与各子系统启动 |
| `src/core/{protocol,outbox,config-split,proxy-host,ws-client,edge-state,ipc-bridge,local-market}.ts` | v4 协议定义、WAL 环形 Outbox、配置 Split-Write、Cortico `WorldHost` 代理（64KB Blob 分流与并发调度）、严格 TLS WebSocket 客户端、加密状态持久化、主进程 IPC 桥与本机扩展市场 |
| `src/bff/{bff,edge-bff-assembly,remote-auth,webui-stream,edge-setup-handler,edge-setup-panel}.ts` + `http/{remote-client,security,static-assets}.ts` + `pet/{pet-bff-router,types}.ts` + `pet/routes/{boot,extension,local-panel,world-config}-routes.ts` | `127.0.0.1:7788` 分层 BFF 网关、远端 HTTP/WebUI 密码会话代理、扩展聚合分流及原生「远端连接 / 高级设置」面板 |
| `src/pet/{desktop-pet-host,edge-guide,address-shim}.ts` | 本机 `desktop-pet` 宿主控制、共享配置同步、`pet.presence` / `keepWindowAlive` 窗管适配器、轻量化新手引导与 `plainRemote()` 垫片 |
| `src/fx/{pet-transition,pet-fx-host,fx-sync-coordinator,fx-sync,scene-sync,screen-snap}.ts` | 零侵入挂接 `/pet` HTTP 服务与热重载、Edge 特效宿主与常驻场景表、多端演出协调器、资产同步与 JS TOFU 审核、常驻场景跨端同步、Windows GDI 轻量桌面抓帧 |
| `src/transport/{lan-direct,lan-offline-discovery,peer-channel}.ts` + `lan/{lan-crypto-v2,lan-network-selector}.ts` | 加密局域网直连总线 v2、私网网卡优选、离线 UDP/组播 PSK 发现与统一 `PeerChannel` 通道 |
| `web/core/*`、`web/engines/*`、`web/pet-*.js`、`web/transitions/*` | 浏览器端 V2 4 槽位画布与唯一主 rAF 调度器、动作仲裁器、Canvas2D/WebGL2 引擎、无污染抓帧、`pet-transition`/`pet-effects` 调度器与内置转场脚本 |

### 2.4 `packages/cortico-world-remote-hub/`（云端多端枢纽）
| 模块 / 文件 | 职责 |
| :--- | :--- |
| `src/edge-gateway.ts` | 独立边缘接入 HTTP/WSS 网关（`7789`）、`/edge/blobs` 上传下载（通用 25MB / 视频 100MB / 512MB 缓存池）与孤儿 GC |
| `src/world.ts` | Cortico `World` 门面：设备生命周期、90s 离线宽限期、`event.push`/`event.defer`/`event.render_req`、`desktop-pet.figure` 跨端去重、`[Device: ...]` 锚点与 `outputTap` 路由 |
| `src/hub/state-store.ts` | 配对 Token 生命周期、Fail-Closed 管理员固定令牌白名单、共享配置 `revision` 对账与 `remote-hub-cache.json` 持久化 |
| `src/hub/pet-orchestrator.ts` | `pet.presence` 与 `fx.choreography` 编排、`single`/`all` 对账、断线 Failover、`movePetToDevice` 及面板手动移动的 `piggyback` 延迟渲染上报（`remote_hub.pet_moved`） |
| `src/hub/tool-router.ts` | 多端工具合并、`schemaHash` 冲突隔离、实时在线路由、离线宽限期等待、Blob 会话授权及 `list_edge_devices` / `pet_move_to_device` |
| `src/hub/peer-relay.ts` | 设备间 LAN 信息交换、24h 配对会话密钥签发/吊销广播（`peer.key_revoke`）与云端中转限流 |
| `src/hub/webui-routes.ts`、`src/webui/{client.ts,styles.css}` | `devices` / `diagnostics` / `logs` 管理面板路由与无 `innerHTML` 前端 bundle（`scripts/build-webui.mjs` 构建） |
| `src/hub/self-update.ts`、`src/hub/image-resize.ts`、`src/ENV_PROMPT.md` | Release 标签远程自更新控制、图片规整与静态设备路由环境提示词 |

### 2.5 `deploy/` 与辅助子包
| 模块 / 文件 | 职责 |
| :--- | :--- |
| `deploy/boot-cloud.ts` / `cloud-companion.ts` | 无头云端 Core 启动与装配：复用 `vendor/cortico` 与 `core/` 无桌宠模块，内置启用 `cortico-world-remote-hub`（防误关、免软链） |
| `deploy/proxy.mjs` / `init-admin-token.mjs` / `update-remote.mjs` | 单端口 TLS 终止分流代理（`6185` → `7789`/`7788`）、首次部署管理员配对令牌初始化脚本与云端自更新脚本 |
| `packages/coopanion-fx-lab/` | 独立特效实验室（CLI、Electron 真机/无头运行器、`--ci` 极速烟雾回归、多端联合调试与插件 API 探针） |
| `packages/coopanion-scene-sense/` | 轻量常驻场景感知示例扩展包 |
| `tests/edge-contract.test.ts` | 覆盖 v4 协议、多端路由、BFF 分流与鉴权、共享配置同步、换装去重、单宠传送与 `remote_hub.pet_moved` 延迟渲染、LAN 加密直连、`PeerChannel`、`PetFxHost`、`FxSyncService`（含 TOFU）与 `SceneSyncService` 的端云契约测试集 |

## 3. 验证门禁

```bash
corepack pnpm run typecheck:edge
corepack pnpm run test:edge
corepack pnpm run test:fx-ci
corepack pnpm run pack:edge
corepack pnpm run typecheck
```

## 4. 已知边界

1. **`RemoteHubWorld` 宿主钩子**：`deploy/boot-cloud.ts` 已接入 `onReloadPrefix`；`measureLlmLatencyMs` 未接入，诊断页 LLM 延迟显示 `—`。
2. **发版平台与签名**：`release-edge` 与 `sync-upstream-edge` 默认仅构建 Windows 预发布版（其他平台可通过工作流手动指定）；macOS 产物采用 ad-hoc 签名（`identity: "-"`）。
3. **本机设置项范围**：`companion.telemetry` 在 Edge 模式下仅保存在本机状态中，不控制远端 Core；未声明标准 `configGroups` 的本机第三方 World 不自动生成标准配置表单。
4. **桌宠特效与素材边界**：浏览器端特效仅向 `/pet` 与 `/figure-frame` HTML 末尾注入同源 `<script defer>`，不拦截或修改任何上游 `/web/*.js`；内置角色贴图（`whale/`、`kitten/`）不在 AGPL 授权范围内，详见 `packages/cortico-world-desktop-pet/THIRD_PARTY_NOTICES.md`。
