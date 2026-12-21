<!-- Owner: packages/cortico-world-remote-hub/src/world.ts, packages/cortico-world-remote-hub/src/edge-gateway.ts. -->
# `cortico-world-remote-hub`

挂载于远端 Cortico Core 的标准 `World` 扩展（`api: 6`），负责多台 `coopanion-edge` 客户端的接入鉴权、工具合并、设备路由与 WebUI 管理面板。

## 核心组件

- `src/edge-gateway.ts`：独立边缘接入 HTTP/WSS 服务（默认端口 `7789`，物理隔离 Core Admin 端口 `7788`），承接 `DevicePairingToken` 鉴权的 `/edge/ws` 与 `/edge/blobs`（含 25MB 限制、MIME 白名单、10 分钟孤儿 GC 与按会话作用域放行读取）。
- `src/world.ts`：`RemoteHubWorld` 门面实现，负责设备连接与 90s 离线宽限期、`event.push`/`event.defer`/`event.render_req`、`[Device: <alias>]` 回执锚点、分块 `ENV_PROMPT.md`、`outputTap` 多端路由防重及装配 `src/hub/*` 子控制器。
- `src/hub/`：拆分后的 6 个职责子模块——`state-store.ts`（令牌/管理员白名单/共享配置与冷启动缓存）、`pet-orchestrator.ts`（`pet.presence` 存在态对账、断线自动迁移与 `fx.choreography` 跨端编排）、`tool-router.ts`（多端同名工具合并、`schemaHash` 隔离与实时设备路由）、`webui-routes.ts`（`webUi()` 面板路由与 `AsyncLocalStorage` 管理员令牌中间件）、`self-update.ts`（Release 标签自更新与重启）、`peer-relay.ts`（跨端发现、24h 配对会话密钥与中转限流）。
- `src/webui/client.ts`：运行在原版 `console/` 内的管理面板前端（设备列表与配对码、三段式诊断、远端扩展直装入口），由 `scripts/build-webui.mjs` 打包至 `dist/webui.js`。
