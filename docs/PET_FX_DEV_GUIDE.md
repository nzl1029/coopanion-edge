# 桌宠特效开发指南（V2 · PC / Android 通用）

本文档为桌宠特效引擎 V2 唯一开发规范，统一覆盖 **传送特效（`transitions/*.js`）** 与 **通用/插件特效（`effects/*.js`）**。既适合人工编写，也可直接作为完整规范提供给 AI 生成开箱即用的单文件特效。

> **架构铁律（零侵入上游）**
> - 不修改、不拦截任何上游 `/web/*.js`；
> - 动作与表情仅调用当前形象内置词表（`pet_act`），不支持注入自定义骨骼关键帧；
> - 所有特效均为**单文件纯浏览器脚本（单个 IIFE，禁止 `import` / `export` / `require`）**，通过全局注册函数自注册。

## 1. 整体架构与目录约定

### 1.1 三层架构

1. **底层核心与 4 槽位渲染引擎（`web/core/` + `web/engines/`）**
   - `core/fx-core.js`：能力探测、引擎/槽位注册、坐标、桌宠姿态/滤镜/混合模式与通用数学/2D 工具。
   - `core/fx-canvas.js`：**4 槽位物理画布挂载**（`behind` / `front` × `2d` / `webgl2`）与托管活体遮罩。
   - `core/fx-capture.js`：原画抓帧、主色板缓存、静态素材加载、屏幕背景快照与 `prepare` 预热。
   - `core/fx-scheduler.js`：**全页唯一主 rAF 核心调度器**（`core.scheduler`），统一承接 `submitPass` / `submitLogic`，负责 4 槽位脏矩形合并裁剪（2D `clip` / WebGL2 `scissor`）、合帧清绘、上下文恢复与错误熔断，并内置常驻场景管理器 `createSceneScheduler`。
   - `core/fx-bus.js`：单一 SSE 通信总线、ack 回执与热重载队列分发。
   - `core/pet-action-scheduler.js`：独立 `pet-action` 通道与 3 档互斥优先级仲裁。
   - `engines/canvas2d.js`、`engines/webgl2.js`：各自向核心注册 `behind`、`front` 两个独立物理槽位，自身不持有动画循环。
2. **平级上层业务调度器**
   - `pet-transition.js`：**单实例独占传送编排器**（`playOut` / `playIn` / `playPerch`、权重/冷却选型、跨屏同步、落地等待与防闪现托管）。
   - `pet-effects.js`：**多实例并行特效调度器**（`active` Map 多特效同屏并发、`activePasses` 多 Pass 引用计数、常驻场景指令转发与默认粒子回退）。
3. **跨端同步编排（宿主侧）**
   - `src/fx/fx-sync-coordinator.ts`（`FxSyncCoordinator.playChoreography`）经 `PeerChannel.scope('fx_sync_play')` 统一负责多设备齐播（`offsetMs = 0`）与无缝接力（`offsetMs > 0`），按 `fx.prepare` → `fx.ready` 屏障 → LAN RTT 测算 → `fx.go` 发令执行；跨设备传送由 Hub `pet-orchestrator.ts` 根据 `syncMode`（`'serial' | 'parallel'`）编排下发。

`/pet` 页面按 `core/{fx-core,fx-canvas,fx-capture,fx-scheduler,fx-bus,pet-action-scheduler}.js` → `engines/*.js` → `pet-transition.js` → `transitions/*.js` → `pet-effects.js` → `effects/*.js` 顺序自动注入。

### 1.2 目录结构与同名优先级

| 位置 | 用途 | 同名优先级 |
| --- | --- | --- |
| `packages/coopanion-edge/web/{transitions,effects,assets}/` | 内置传送特效与素材（`web/effects/` 默认留空） | 低 |
| `<pluginPkgDir>/fx/{transitions,effects,assets}/` | 已启用的本地/三方 World 插件自带特效与素材 | 中（覆盖内置） |
| `<dataDir>/fx/{transitions,effects,assets}/` | 用户自定义特效与素材（支持多端 `fx_sync` 同步） | **高（覆盖插件与内置）** |

- **命名与素材约束**：脚本名匹配 `/^[A-Za-z0-9._-]+\.js$/`；静态素材放 `fx/assets/`（最多 4 层相对子目录，后缀白名单 `.png/.webp/.jpg/.jpeg/.gif/.svg/.mp3/.ogg/.wav/.m4a/.webm/.json/.bin/.glb/.woff2`），通过 `/edge/assets/<relPath>` 访问。
- **零配置热重载**：增删改 `<dataDir>/fx/{transitions,effects}/*.js` 自动触发 SSE `reload-scripts`，前端空闲时卸载旧脚本（按活跃槽位调用 `dispose(gl)`）、注入新脚本并重报清单，无需重启窗口。
- **文件开头守卫（必须原样保留）**：

```js
// 传送特效（transitions/*.js）
(() => {
  if (typeof globalThis.__coopanionRegisterTransition !== 'function') return;
  // ...
})();

// 通用 / 插件特效（effects/*.js）
(() => {
  if (typeof globalThis.__coopanionRegisterEffect !== 'function') return;
  // ...
})();
```

## 2. 传送特效 vs 通用/插件特效速查

两者共用同一套 4 槽位渲染引擎、`c.submitPass` / `c.submitLogic`、`c.getPrograms` / `c.getPetTex` / `c.getScreenTex` 以及几乎全部 `c.*` 演出 API：

| 维度 | 传送特效（`transitions/*.js`） | 通用 / 插件特效（`effects/*.js`） |
| --- | --- | --- |
| **并发模型** | 单实例独占（新传送打断旧传送） | 多实例同屏并行（同 `id` 才覆盖） |
| **注册入口** | `globalThis.__coopanionRegisterTransition(def)` | `globalThis.__coopanionRegisterEffect(def)` |
| **播放钩子** | `playOut(c)` + `playIn(c)`（可选 `playPerch(c)`） | 单个 `play(c)` |
| **帧提交接口** | `c.submitPass(spec)` / `c.submitLogic(spec)` | `c.submitPass(spec)` / `c.submitLogic(spec)`（内置 `activePasses` 计数，末 Pass 结束才收尾） |
| **清理机制** | `cleanup()` + `dispose(gl)` | `c.setCleanup(fn)` + `dispose(gl)`（DOM/Timer/纹理/Pass 自动回收） |
| **特有能力** | `weight`、`scenes`、`syncMode`、`cooldownMs`、`match`、`cues`、`lockMotion`、`speedPxPerSec`、`toPos`、`commitPerch()` | `c.params`、`c.stopSelf()`、常驻场景、`host.petFx.play({ ..., wait: true })` |

## 3. 公共运行时上下文 `c`

### 3.1 坐标系统（CSS 像素）

坐标对象字段：`xPx` / `feetY`（脚底中心）、`centerY`（身体中心）、`bodyW` / `bodyH`、`xNorm` / `yNorm`（`0..1`）、`bottomPx`、`hasLayout`、`facing`（`1` 右 / `-1` 左）、`form`（`'stand' | 'hang_left' | 'hang_right' | 'climb'`）、`tiltDeg`（`hang_left: +28`、`hang_right: -28`、其余 `0`），以及传送 `toPos` 专属 `facingChanged` / `formChanged`。

- `c.pos`：主锚点坐标；`c.petPos`：桌宠真实物理站位；`c.getLivePos()`：实时重读最新 `petPos`。
- `c.hintPos` / `c.toPos`（仅传送）：外部坐标与同屏终点坐标（单端传送时 `c.toPos` 为 `null`，用到 `toPos` 必须兼容单端分支）。

### 3.2 4 槽位提交接口：`c.submitPass` 与 `c.submitLogic`

| API | 说明 |
| --- | --- |
| `c.submitPass(spec)` | **唯一渲染提交入口**（返回 `cancel()`）。`spec` 字段：<br>• `id?`：Pass 标识（同 `id` 覆盖）；<br>• `engine?`：`'2d' \| 'webgl2'`（缺省取特效 `renderer`）；<br>• `layer?`：`'front' \| 'behind'`（缺省取特效默认层）；<br>• `durationMs?`：时长（默认 `c.ms`，末帧保底 `p = 1`）；<br>• `zIndex?`：同槽位内排序（越大越靠前）；<br>• `bounds?`：`() => { x, y, w, h } \| null`，返回当前帧 CSS 像素包围盒以启用局部脏矩形裁剪；省略或返回 `null` 视为全屏；<br>• `bleed?`：包围盒额外外扩像素；<br>• `startAfterMs?`：延迟起播毫秒数；<br>• `onFirstFrame?` / `onDone?`：首帧与结束回调；<br>• `autoStop?`（仅 `pet-effects.js`）：设为 `false` 时不计入 `activePasses` 自动收尾计数；<br>• `render(frame)`：每帧回调，返回 `false` 提前结束。**严禁在 `render` 内手动全屏 `ctx.clearRect(0,0,w,h)` / `ctx.reset()` 或 `gl.clear(gl.COLOR_BUFFER_BIT)`**（调度器已按脏矩形统一清屏；引擎已在 4 个共享槽位上运行时拦截主画布颜色清屏并打印一次告警，离屏 FBO 与深度/模板清屏照常放行）。<br>**2D 回调参数**：`{ ctx, w, h, dpr, layer, p, dt, elapsed, now, viewport, petRect, dirtyRects }`（`ctx` 已做 `dpr` 缩放，直接按 CSS px 绘制）。<br>**WebGL2 回调参数**：`{ gl, canvas, quadVao, drawQuad, setBlend, glUtils, version, w, h, dpr, layer, p, dt, elapsed, now, viewport, petRect, scissorRect }`。 |
| `c.submitLogic(spec)` | **无画布纯逻辑循环**（仅改姿态/物理，不唤醒任何画布）：`{ id?, durationMs?, startAfterMs?, tick({ p, dt, elapsed, now }), onDone? }`，返回 `cancel()`。 |
| `c.getPrograms(targetLayer?)` | 获取声明式 `shaders` 在目标槽位（`'behind'` / `'front'`）编译后的 Program 表（`{ [name]: { program, u(name), use(), destroy() } } \| null`）。`layer: 'dual'` 需分别取 `'behind'` 与 `'front'`。 |
| `c.getSlot(engineName?, targetLayer?)` / `c.getEngine(name)` / `c.glUtils` / `c.ownGL(res, targetLayer?)` | 访问底层槽位/引擎、WebGL2 编译与纹理工具，以及按槽位托管手动创建的 GPU 资源（热重载/卸载自动释放）。 |
| `c.addAnim(anim)` | 登记 WAAPI 动画（切命令或结束统一 `cancel`）。 |

**局部 `bounds` 与 75% 脏矩形阈值**：
- 4 个物理槽位（`2d:behind`、`2d:front`、`webgl2:behind`、`webgl2:front`）各自独立计算本帧与上一帧（`prevBounds`）的脏矩形并集；
- 当同槽位所有活跃 Pass 都提供 `bounds` 且合并面积 **≤ 视口面积 75%** 时，启用局部清屏与裁剪（2D `clip` / WebGL2 `gl.scissor`）；否则自动切回全屏清屏（纯 JS 合并计算开销微秒级）；
- **推荐写法**：原地特效缓存静态 `bounds`；跟随桌宠或飞行弹道特效在 `bounds()` 闭包中按当前帧坐标动态返回包围盒（位置变动时调度器自动把 `prevBounds` 并入清屏区域，不会留残影）；全屏特效省略 `bounds`。

### 3.3 桌宠物理、姿态、滤镜、混合模式与活体遮罩

| API | 说明 |
| --- | --- |
| `c.setMotionLock(on)` / `c.stopWalk()` | 冻结漫游并禁点 `#figureLayer` / 立即停步（结束自动解除） |
| `c.placePet(x, y?, facing?)` | 真正改变桌宠底层物理落点（支持 CSS px 或 `0..1`，结束后不弹回） |
| `c.levitatePet(x, y)` / `c.dropPet(x?, y?)` | 触发原生 `drag` 浮空锚定 / 释放触发真实重力自由落体与落地动画 |
| `c.setPetPose(pose \| null)` | 叠加 2D/3D 变换与显隐：`{ offsetX, offsetY, translateZ, perspective, rotateX, rotateY, rotateDeg, scale, scaleX, scaleY, opacity, visible, filter }`（以脚底为原点，偏移单位 CSS px 向上为负；自动同步 `--fx-pet-opacity` 联动对话气泡；**严禁直接改 `c.layer.style.opacity`**） |
| `c.setPetFilter(cssOrNull)` / `c.registerSvgFilter(id, innerMarkup, attrs?)` | 托管 CSS 或内联 SVG 滤镜（默认 `x="-30%" y="-30%" width="160%" height="160%"` 防外发光裁边），结束自动清空 |
| `c.setPetBlendMode(modeOrNull)` | 托管 `#figureLayer` 混合模式（透明窗口下仅在角色位于 `behind` 不透明幕布内再切 `multiply`） |
| `c.setPetMask(spec \| null)` | 托管活体遮罩（`wipe` / `radial` / `dissolve` / 原始 CSS 字符串），未擦除部分保持 60fps 活体渲染 |
| `await c.commitPerch()` | **仅传送 `playPerch(c)`**：通知底层切换至终点坐标与形态并等待落位回帧，返回 `{ pos, facing, facingChanged, formChanged, fromForm, toForm, tiltDeg }` |

### 3.4 抓帧、主色板、素材与屏幕快照

| API / 成员 | 说明 |
| --- | --- |
| `c.palette` | 同步立得的主色板（0ms）：`{ primary, secondary, accent, colors: [{ r, g, b }], rgbColors, hexColors }`。**注意**：`primary/secondary/accent` 是 CSS 字符串，数值通道在 `colors[i]` |
| `c.petCap` / `c.getPetTex(targetLayer?)` | 声明 `capture` 后注入 `c.petCap`；WebGL2 纹理通过 `c.getPetTex(targetLayer?)` 按目标槽位惰性上传并托管回收 |
| `c.screenCap` / `c.screenImage` / `c.getScreenTex(targetLayer?)` / `c.screenSize` | 声明 `screenCapture` 后注入单帧屏幕快照；WebGL2 纹理通过 `c.getScreenTex(targetLayer?)` 按槽位惰性上传；macOS/Linux 或抓取失败时注入 `null`，脚本**必须**判空降级 |
| `c.createTexture(gl, bitmap, opts?)` | 手动上传 `ImageBitmap` 到指定 `gl` 上下文并纳入当前特效自动清理 |
| `await c.capturePetBitmap(opts?)` / `await c.captureScreenBackdrop(opts?)` | 中途按需重抓角色原画或屏幕背景（传送与通用特效均可用） |
| `c.assetUrl(relPath)` / `await c.loadImage(relPath, opts?)` / `c.images` / `c.textures` | 静态素材 URL 规范化、按需加载与声明式 `images` 预加载结果 |

> **`screenCapture` 配置项**：支持 `true`、`ScreenCaptureOpts` 或 `{ out?, in?, perch? }`；可选参数：`scale`（`0.25..1.0`，默认 `0.5`）、`timeoutMs`（`100..1500`，默认 `380`）、`hideOverlay`（`in` 默认 `false`，其余 `true`）、`nearest`（默认 `false`）、`flipY`（默认 `false`）、`premultiplyAlpha`（默认 `false`）。

### 3.5 动作、台词、音效与 `c.utils`

- `c.act(actions)`：触发内置动作/表情词表；`c.say(textOrList, sayMs?)`：跟随角色头顶气泡台词；`c.playSound(soundRef, volumeScale?)`：播放 `fx/assets/` 或 URL 音频。
- `c.utils`：`clamp01`、`lerp`、`rnd`、`easeOutCubic`、`easeInOutCubic`、`easeOutQuart`、`PALETTE`、`drawGlowDot`、`drawRippleRing`、`drawSoftBloom`、`drawDiamondStar`。

## 4. 传送特效规范（`transitions/*.js`）

### 4.1 注册字段表（`__coopanionRegisterTransition`）

| 字段 | 必填 | 默认值 / 说明 |
| --- | --- | --- |
| `id` / `name` / `weight` / `scenes` | ✅ | 全局唯一 ID、显示名、权重（`0` 不参与随机）、适用场景 `['perch', 'transfer']` |
| `playOut(c)` / `playIn(c)` | ✅ | 离场与入场钩子（`playOut` 末帧保持角色隐身，`playIn` 结束恢复可见） |
| `playPerch(c)` | 可选 | 仅跨点轨迹/双门重叠型特效实现；未实现且 `scenes` 含 `'perch'` 时自动串行 `playOut → commitPerch → playIn` |
| `cleanup()` / `dispose(gl)` | 可选/按需 | `cleanup()` 递增 `runId` 与清理定时器（**严禁恢复角色可见性**）；`dispose(gl)` 热重载释放模块级资源 |
| `durationMs` / `maxDurationMs` | 建议 | 默认时长（`220–60000`）；`calcDuration(pos, toPos, baseMs, cmd)` 优先级最高；`speedPxPerSec` 仅轨迹类特效声明 |
| `syncMode` / `prepareTimeoutMs` | 可选 | `'serial'`（默认，目标端 `offsetMs = durationMs`）或 `'parallel'`（双端 `offsetMs = 0` 齐播） |
| `renderer` / `layer` / `fallbackEffectId` | 可选 | `'2d' \| 'webgl2'`、`'front' \| 'behind' \| 'dual'`、不支持或同步抛错时的降级 ID 链 |
| `shaders` / `images` / `capture` / `screenCapture` | 可选 | 声明式着色器、素材、原画抓帧与屏幕快照 |
| `lockMotion` / `coordMode` / `cooldownMs` / `easterEgg` / `match` / `cues` | 可选 | 物理锁、锚点模式、冷却、彩蛋标记、形象过滤与动作/台词时间轴 |

> 宿主未开窗时会静态正则提取元信息，请保持 `id`/`weight`/`scenes`/`syncMode`/`durationMs`/`prepareTimeoutMs`/`renderer`/`fallbackEffectId`/`easterEgg` 为**静态字面量**。

### 4.2 传送关键生命周期规则

1. **防闪现托管**：`playOut` 收尾及进入 `playIn` 前调度器自动压住 `opacity: 0`，`cleanup()` 严禁调用 `c.setPetPose(null)`。
2. **入场先切姿势再播特效（两段式起播）**：若希望角色以特定姿势（如 `dizzy` 坐姿）从传送门现身而不先闪一站姿，不要把动作放在 `cues.in` 里与 Pass 同帧触发——在 `playIn(c)` 入口先保持 `c.setPetPose({ opacity: 0 })` 并立刻调用 `c.act([...])`，用定时器等待姿势稳定（如 `500~800ms`，并在 `cleanup()` 清理定时器）后再调 `c.submitPass(...)`。调度器会在 Pass 真正首帧渲染时校准收尾定时器，特效完整播满 `dur` 不被压缩。
3. **同屏 `perch`**：闪烁型无需写 `playPerch`；轨迹/重叠型实现 `playPerch(c)` 时补齐 `capture.perch`、`cues.perch`，起终点分别计算贴边倾角，起点隐身后幂等调用 `c.commitPerch()` 并用回帧 `landed.pos` / `landed.tiltDeg` 更新终点几何。

## 5. 通用特效与插件特效规范（`effects/*.js` & `host.petFx`）

- **注册入口**：`globalThis.__coopanionRegisterEffect({ id, name?, renderer?, layer?, fallbackEffectId?, shaders?, images?, capture?, screenCapture?, play(c), dispose?(gl) })`。
- **专属成员**：`c.id`、`c.ms`（取 `cmd.durationMs`，默认 `1400ms`）、`c.root`（惰性 DOM 容器，纯 Canvas/WebGL2 不访问时零 DOM 开销）、`c.addNode(el)`、`c.addTimer(fn, delayMs)`、`c.setCleanup(fn)`、`c.stopSelf()`。
- **多 Pass 并发收尾**：单个 `play(c)` 提交多个 `c.submitPass(...)`（如 `behind` + `front`）时，调度器按 `activePasses` 计数，仅在最后一个活跃 Pass 结束时才收尾并回执 `wait: true`。
- **插件侧调用**：`host.petFx.play({ effectId, x, y, durationMs, params, ensureWindow?, wait? })`、`stop(runId)`、`clear()`、`list()`、`playChoreography(spec)`；常驻场景通过 `petFx.scope('world:' + def.id)` 调用 `upsertScene` / `patchScene` / `removeScene` / `emitSceneEvent`（详见 `docs/EDGE_ARCHITECTURE.md`）。

## 6. 公共动作与表情词表（37 词）

通用特效仅使用以下内置形象公共交集（全英文 `id`，禁止自造词；`walk`/`run` 长达 12s 慎用）：
- **表情（19 个，0.9s）**：`neutral` | `happy` | `wink` | `love` | `shy` | `surprised` | `angry` | `sad` | `sleepy` | `thinking` | `smug` | `pout` | `worried` | `determined` | `flustered` | `scared` | `excited` | `cry` | `confused`
- **动作（18 个）**：`stand` | `jump` | `hop` | `look` | `turn` | `nod` | `shake` | `spin` | `sit` | `sleep` | `dizzy` | `wave` | `bow` | `shiver` | `flap` | `dance` | `walk` | `run`

## 7. WebGL2 双槽位渲染硬约束

- **双槽位常驻共享**：引擎仅创建 `behind` 与 `front` 两个常驻 WebGL2 上下文。**严禁特效自建 `<canvas>` + `getContext('webgl2')` 或调用 `loseContext()`**。
- **跨槽位资源隔离**：`behind` 与 `front` 为两个独立 GL 上下文，GPU 资源不互通；`layer: 'dual'` 必须分别调用 `c.getPrograms('behind')` / `c.getPrograms('front')` 与 `c.getPetTex('behind')` / `c.getPetTex('front')`。
- **禁止手动清屏主画布**：调度器每帧已按 `scissorRect` 清屏并复位 GL 状态机，脚本内直接 `setBlend('alpha' | 'add' | 'screen')` 并绘制即可；引擎运行时会拦截默认主画布上的 `COLOR_BUFFER_BIT` / `clearBuffer*(COLOR)` 清屏（离屏 FBO 与 `DEPTH_BUFFER_BIT` / `STENCIL_BUFFER_BIT` 正常放行）。
- **预乘 Alpha 与着色器**：`#version 300 es` 必须是首字符；片元必须输出预乘颜色 `oCol = vec4(col * a, a);`；抓帧纹理顶左坐标系传 `{ flipY: false, premultiplyAlpha: true }`；NDC 换算分母必须用 `render` 传入的 CSS 像素 `w` / `h`，严禁用 `canvas.width`。

## 8. V2 标准代码模板

### 模板 A：2D 传送特效（`c.submitPass` + 局部 `bounds`）

```js
/* 传送特效：裂隙吞噬（my_rift） */
(() => {
  if (typeof globalThis.__coopanionRegisterTransition !== 'function') return;

  const draw = (c, isOut) => {
    const { ms, pos, toPos, utils } = c;
    const dual = Boolean(toPos);
    const parts = Array.from({ length: 40 }, (_, i) => ({
      ang: utils.rnd(0, Math.PI * 2),
      dist: utils.rnd(pos.bodyW * 0.3, pos.bodyW * 1.15),
      r: utils.rnd(1.8, 4.6),
      col: utils.PALETTE[i % utils.PALETTE.length],
      delay: utils.rnd(0, 0.22),
    }));

    const maxR = Math.ceil(pos.bodyW * 1.35 + 24);
    const bounds = { x: Math.floor(pos.xPx - maxR), y: Math.floor(pos.centerY - maxR), w: maxR * 2, h: maxR * 2 };

    c.submitPass({
      id: '__transition__:my_rift',
      engine: '2d',
      layer: 'front',
      durationMs: ms,
      bounds: () => (dual && isOut ? null : bounds),
      render: ({ ctx, p }) => {
        const env = Math.sin(p * Math.PI);
        utils.drawSoftBloom(ctx, pos.xPx, pos.centerY, pos.bodyW * (0.45 + p * 0.55), env * 0.65, utils.PALETTE[0]);
        utils.drawRippleRing(ctx, pos.xPx, pos.feetY - 4, p, pos.bodyW * 0.72, 20, utils.PALETTE[1], 0.9);
        for (const s of parts) {
          const lp = utils.clamp01((p - s.delay) / Math.max(0.2, 1 - s.delay));
          if (lp <= 0) continue;
          const k = isOut ? utils.easeOutCubic(lp) : 1 - utils.easeOutCubic(lp);
          utils.drawGlowDot(ctx, pos.xPx + Math.cos(s.ang) * s.dist * k, pos.centerY + Math.sin(s.ang) * s.dist * k * 0.7, s.r, s.col, Math.sin(lp * Math.PI));
        }
        c.setPetFilter(p < 1 ? `brightness(${(1 + env * 0.4).toFixed(2)})` : null);
        c.setPetPose({ opacity: isOut ? 1 - utils.clamp01((p - 0.82) / 0.12) : utils.clamp01((p - 0.15) / 0.5) });
      },
      onDone: () => {
        c.setPetFilter(null);
        c.setPetPose(isOut ? { opacity: 0 } : null);
      },
    });
  };

  globalThis.__coopanionRegisterTransition({
    id: 'my_rift',
    name: '裂隙吞噬',
    weight: 20,
    scenes: ['perch', 'transfer'],
    durationMs: 1200,
    cues: {
      out: [{ at: 0.04, actions: ['surprised', 'hop'], say: ['我先走一步啦~'], sayMs: 1800 }],
      in: [{ at: 0.70, actions: ['wave', 'happy'], say: ['安全抵达！'], sayMs: 1800 }],
    },
    playOut(c) { draw(c, true); },
    playIn(c) { draw(c, false); },
  });
})();
```

### 模板 B：纯逻辑原生物理传送（`c.submitLogic`，零画布开销）

```js
globalThis.__coopanionRegisterTransition({
  id: 'levitate_ascend',
  name: '星轨浮升',
  weight: 0,
  scenes: ['transfer', 'perch'],
  durationMs: 2600,
  lockMotion: true,
  playOut(c) {
    c.submitLogic({
      durationMs: c.ms,
      tick: ({ p }) => { c.setPetPose({ opacity: 1 - p }); },
      onDone: () => { c.setPetPose({ opacity: 0 }); },
    });
  },
  playIn(c) {
    const cx = (window.innerWidth || 1280) * 0.5;
    const groundY = c.petPos.feetY;
    const peakY = Math.max(120, groundY - 180);
    c.placePet(cx);
    c.submitLogic({
      durationMs: c.ms,
      tick: ({ p }) => {
        c.setPetPose({ opacity: c.utils.clamp01(p / 0.2) });
        if (p < 0.82) {
          c.levitatePet(cx, c.utils.lerp(groundY, peakY, c.utils.easeInOutCubic(Math.min(1, p / 0.65))));
        } else {
          c.dropPet();
          return false;
        }
      },
      onDone: () => { c.setPetPose(null); },
    });
  },
});
```

### 模板 C：WebGL2 原生双槽位三明治 + 入场先切姿势再播特效

```js
/* 传送特效：双槽位奇点示例（my_portal_gl2） */
(() => {
  if (typeof globalThis.__coopanionRegisterTransition !== 'function') return;

  const IN_POSE_SETTLE_MS = 800;
  let runId = 0;
  let settleTimer = null;

  const clearTimer = () => {
    if (settleTimer) { clearTimeout(settleTimer); settleTimer = null; }
  };

  function run(c, isOut) {
    const my = ++runId;
    clearTimer();
    const progsBehind = c.getPrograms('behind');
    const progsFront = c.getPrograms('front');
    if (!progsBehind?.portal || !progsFront?.portal) throw new Error('webgl2_unavailable');
    const texFront = isOut ? c.getPetTex('front') : null;
    if (!isOut) c.setPetPose({ opacity: 0 });

    const r = Math.ceil(Math.max(c.pos.bodyW, c.pos.bodyH) * 1.6);
    const bounds = { x: Math.floor(c.pos.xPx - r), y: Math.floor(c.pos.centerY - r), w: r * 2, h: r * 2 };

    let finished = false;
    const finishOnce = () => {
      if (finished || my !== runId) return;
      finished = true;
      c.setPetMask(null);
      c.setPetPose(isOut ? { opacity: 0 } : null);
    };

    const startPasses = () => {
      if (my !== runId) return;
      c.submitPass({
        id: '__transition__:my_portal_behind',
        engine: 'webgl2',
        layer: 'behind',
        durationMs: c.ms,
        bounds: () => bounds,
        render: ({ gl, setBlend, w, h, p, elapsed }) => {
          if (my !== runId) return false;
          setBlend('alpha');
          // drawBack(gl, progsBehind.portal, w, h, p, elapsed * 0.001);
        },
        onDone: finishOnce,
      });
      c.submitPass({
        id: '__transition__:my_portal_front',
        engine: 'webgl2',
        layer: 'front',
        durationMs: c.ms,
        bounds: () => bounds,
        render: ({ gl, setBlend, w, h, p, elapsed }) => {
          if (my !== runId) return false;
          c.setPetPose({ opacity: isOut ? 1 - p : c.utils.clamp01((p - 0.16) / 0.2) });
          setBlend('add');
          // if (texFront) drawPetWarp(gl, progsFront.pet, texFront, ...);
          // drawFront(gl, progsFront.portal, w, h, p, elapsed * 0.001);
        },
        onDone: finishOnce,
      });
    };

    if (isOut) {
      startPasses();
    } else {
      if (typeof c.act === 'function') c.act(['dizzy', 'pout']);
      settleTimer = setTimeout(() => { settleTimer = null; startPasses(); }, IN_POSE_SETTLE_MS);
    }
  }

  globalThis.__coopanionRegisterTransition({
    id: 'my_portal_gl2',
    name: '双槽位奇点',
    weight: 0,
    scenes: ['perch', 'transfer'],
    durationMs: 1200,
    renderer: 'webgl2',
    layer: 'dual',
    fallbackEffectId: 'cyber_glitch',
    shaders: { /* portal: [VS, FS], pet: [VS_PET, FS_PET] */ },
    capture: { out: { padRatio: 0.4, flipY: false, premultiplyAlpha: true } },
    lockMotion: true,
    playOut(c) { run(c, true); },
    playIn(c) { run(c, false); },
    cleanup() { runId += 1; clearTimer(); },
  });
})();
```

### 模板 D：通用 / 插件特效（多实例并发 + 局部 `bounds`）

```js
/* 插件特效：fx/effects/recycle_fireball.js */
(() => {
  if (typeof globalThis.__coopanionRegisterEffect !== 'function') return;

  globalThis.__coopanionRegisterEffect({
    id: 'recycle_fireball',
    name: '火球销毁',
    renderer: 'webgl2',
    layer: 'front',
    shaders: { /* fireball: [VS, FS] */ },
    play(c) {
      const progs = c.getPrograms('front');
      if (!progs?.fireball) throw new Error('webgl2_unavailable');
      const power = Number(c.params.power) || 1;
      const r = Math.ceil(96 * power);
      const bounds = { x: Math.floor(c.pos.xPx - r), y: Math.floor(c.pos.centerY - r), w: r * 2, h: r * 2 };

      c.act(['determined', 'flap']);
      c.submitPass({
        engine: 'webgl2',
        layer: 'front',
        durationMs: c.ms,
        bounds: () => bounds,
        render: ({ gl, setBlend, w, h, p }) => {
          setBlend('add');
          // 按 p (0..1) 与 power 绘制；到达 c.ms 或返回 false 自动收尾并触发 wait ack
          return p < 1;
        },
      });
    },
  });
})();
```

## 9. 调试、避坑与上线自检

### 9.1 本地调试接口

```bash
# 单机试播传送特效（out | in | both）
curl -s -X POST http://127.0.0.1:7797/edge/pet-transition/preview \
  -H 'content-type: application/json' \
  -d '{"effectId":"my_rift","mode":"both"}'

# 浏览器控制台检查
window.__coopanionGetTransitionManifest()
window.__coopanionTransitionBusy()
window.__coopanionFx.list()
window.__coopanionRenderCapabilities
```

### 9.2 常见坑速查

| 现象 | 原因与正确做法 |
| --- | --- |
| 控制台出现 `Blocked ctx.clearRect / gl.clear` 告警 | 在 `render` 内对共享槽位主画布手动调用了清屏 API；引擎已自动拦截保护同槽位并行特效，移除该清屏调用即可（离屏 FBO 清屏不受影响） |
| 双槽位报 `INVALID_OPERATION` | 跨 GL 上下文混用了 Program 或纹理；`behind` / `front` 须分别调 `c.getPrograms('behind'/'front')` 与 `c.getPetTex('behind'/'front')` |
| 入场先站着出现再跳变眩晕/坐姿 | `cues.in` 与 Pass 同帧触发存在异步延迟；改为 `playIn` 入口先 `c.setPetPose({ opacity: 0 })` + `c.act(...)` 等稳定后再 `c.submitPass` |
| 传送闪现或 `preview both` 间隙闪出 | `cleanup()` 误调 `c.setPetPose(null)` 或改了 `layer.style.opacity`；`cleanup()` 严禁恢复可见性 |
| 粒子整屏纯黑 / 纹理倒置 / 高分屏偏移 | 颜色读 `palette.colors[i]` 而非 `palette.primary`；抓帧纹理传 `{ flipY: false, premultiplyAlpha: true }`；NDC 分母用 `render` 传入的 CSS `w`/`h` |
| 多次 WebGL2 特效后人偶白块 | 私自创建了 WebGL `<canvas>`；一律走 `c.submitPass({ engine: 'webgl2', ... })` 复用双槽位 |

### 9.3 上线自检清单

- [ ] 单个 IIFE，首行守卫完整，无 `import`/`export`/`require`，静态元信息为字面量
- [ ] 动作全取自 §6 公共词表，单句台词 ≤18 字，无真实音频不写 `sound`
- [ ] 全部渲染走 `c.submitPass(spec)`（局部特效提供 `bounds`）、纯逻辑走 `c.submitLogic(spec)`，无手动全屏清屏
- [ ] WebGL2 使用 `c.getPrograms(layer)` / `c.getPetTex(layer)` / `c.getScreenTex(layer)`，双槽位资源各自独立获取，已声明 `fallbackEffectId`
- [ ] `cleanup()` 与 `dispose(gl)` 成对清理定时器/资源且不恢复角色可见性，连点 5 次无闪烁残留

## 10. 附录：直接喂给 AI 的生成提示词

```text
你在为「桌宠特效引擎 V2」编写一个可直接运行的单文件脚本。
只输出一个 .js 文件的全文，不要 Markdown 代码围栏，不要任何解释文字。

必须严格遵守随附文档《桌宠特效开发指南（V2）》：
1. 单个 IIFE + 首行守卫（传送用 __coopanionRegisterTransition，通用/插件特效用 __coopanionRegisterEffect），纯浏览器脚本，禁止 import/export/require；静态元信息写成字面量。
2. 动作与表情仅使用文档 §6 的 37 个英文 id；没有真实音频文件时不写 sound。
3. 所有渲染统一使用 c.submitPass(spec)（局部特效尽量提供 bounds 启用脏矩形裁剪，严禁在 render 内手动全屏 clearRect / gl.clear），纯姿态/物理循环使用 c.submitLogic(spec)。
4. WebGL2 严禁自建 <canvas>，使用声明式 shaders + c.getPrograms(layer)、c.getPetTex(layer)、c.getScreenTex(layer)、render 传入的 setBlend(...) 与同步 c.palette；双槽位 layer: 'dual' 分别向 behind 与 front 提交 Pass 并各自获取对应槽位的 Program 与纹理。
5. 角色显隐统一用 c.setPetPose({ opacity / visible })；传送 playOut 末帧隐藏角色，cleanup() 严禁恢复可见性；若 playIn 需带特定姿势现身，先在入口保持 opacity: 0 并调 c.act([...])，等姿势稳定后再 c.submitPass；闪烁型同屏传送无需实现 playPerch。
6. 通用/插件特效单入口 play(c)，从 c.params 读取业务参数。

特效类型：<传送特效 transitions/*.js | 通用/插件特效 effects/*.js>
要做的特效：<特效名、风格气质、主色、3~5 句视觉描述>
渲染方式：<2D Canvas / WebGL2（带 fallbackEffectId） / 双槽位 dual>
物理演出：<是否需要 lockMotion / placePet / levitatePet / dropPet / 3D setPetPose>
适用形象：<全部内置形象 / 仅某形象>
时长：<例如 1200ms>
```
