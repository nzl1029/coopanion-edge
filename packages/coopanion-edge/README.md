<!-- Owner: packages/coopanion-edge/src/entry.ts, packages/coopanion-edge/src/core/proxy-host.ts, packages/coopanion-edge/src/bff/bff.ts. -->
# `coopanion-edge`

Coopanion 无状态边缘插件宿主包（Edge World Host）。当以 `COOPANION_MODE=edge` 启动时替代 `core/boot.ts`，本地不运行 `WakeBus`、`MainLoop`、`EventStore`、`Cormini` 或任何 LLM Provider。

## 模块结构

- `src/entry.ts`：独立进程入口、Electron IPC 适配与各子系统装配。
- `src/core/proxy-host.ts`：实现 Cortico `WorldHost` 契约，含 64KB Blob 分流、1ms 本地硬件打断、工具并发/互斥调度与离线降级，并向本机插件注入 `host.petFx` 与 `host.peerChannel`。
- `src/core/outbox.ts`：WAL 环形缓冲（`edge-outbox.jsonl`），断线重传且优先保护 `interrupt` 帧。
- `src/core/ws-client.ts`：WSS 长连接客户端（严格 TLS / SHA-256 指纹固定、10s/25s 心跳、指数退避重连、三段式 `diag.ping`）。
- `src/core/config-split.ts`：`shared` / `local` 字段级分类（未知第三方插件默认 `local`，敏感字段始终锁定本机）。
- `src/bff/bff.ts`、`src/bff/http/`（`security.ts` / `remote-client.ts` / `static-assets.ts`）、`src/bff/pet/`（`pet-bff-router.ts` 与 `routes/` 四组路由）及 `src/bff/edge-bff-assembly.ts`：监听 `127.0.0.1:7788` 的本地 BFF 网关与装配层，负责双端聚合、Split-Write、本机 World 生命周期拦截、安装门禁与弹窗确认、SSE 透传及 `/edge/setup` 离线配置页。
- `src/transport/lan-direct.ts`、`src/transport/lan/lan-crypto-v2.ts`、`src/transport/lan/lan-network-selector.ts`、`src/transport/lan-offline-discovery.ts`：加密局域网直连总线（首帧 HMAC-SHA256 鉴权 + HKDF/`AES-256-GCM` 端到端加密 + `[4B][JSON][BIN]` 单帧并发封包 + 3 级 QoS 与 256KB 背压）与无 Hub 离线 UDP/组播发现底座。
- `src/transport/peer-channel.ts`：跨端统一通信通道（LAN 加密优先 + 云端 Hub 自动降级），提供 `sendSignal`/`sendBlob`、双向 RPC（`request`/`handleRequest`）与多端扇出（`broadcastSignal`/`broadcastBlob`）。
- `src/fx/fx-sync-coordinator.ts`：统一跨端演出同步协调器（`PeerChannel.scope('fx_sync_play')`），承载多端时间线编排（`playChoreography`，支持 `offsetMs`、`ensureWindow` 与自定义 `params` 透传）与桌宠传送因果脉冲。
- `src/fx/pet-fx-host.ts`、`src/fx/scene-sync.ts`：边缘端特效编排、常驻场景表与插件隔离宿主（`PetFxHost`，持有 `FxSyncCoordinator` 直接处理 Hub `fx.choreography` 与 `ensureWindow` 无桌宠临时透明覆盖层，支持 `ghost`/`solid`/`semantic` 三档可见性、碰撞体、无 Schema 16KB 事件总线与桌宠控制互斥锁）及跨端场景同步服务（`SceneSyncService`）。
- `src/fx/fx-sync.ts`：基于 `PeerChannel` 的多端特效与素材同步服务，支持插件 `p_<pluginId>` 只读隔离、`_ephemeral/<sha256>` 动态图按需补拉与可执行 `.js` 的 SHA-256 TOFU 确认。
- `src/fx/pet-transition.ts`、`src/pet/desktop-pet-host.ts`、`src/fx/screen-snap.ts`：本机 `desktop-pet` 宿主与零侵入 `/pet` 渲染调度挂接。
- `src/core/local-market.ts`：本机扩展市场与安装器，支持三方插件共享字段声明与卸载钩子。
- `src/core/protocol.ts`：端云双向协议 v4 共享类型与常量（含 `fx.choreography` 与 `pet.presence`）。
- `web/`：浏览器端模块化内核（`core/{fx-core,fx-canvas,fx-capture,fx-scheduler,fx-bus,pet-action-scheduler}.js`）、独立画笔引擎（`engines/{canvas2d,webgl2}.js`）、自注册传送/普通特效库（`transitions/*.js`、`effects/*.js`）。
