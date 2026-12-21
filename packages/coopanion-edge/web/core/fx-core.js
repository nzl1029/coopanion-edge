/* 特效与传送公共底座 · 核心壳（能力探测、引擎注册、工具、坐标、桌宠姿态/滤镜/气泡、上下文与离场态） */
(() => {
  if (window.__coopanionFxCore) return;
  const engines = new Map();
  const slots = new Map(); // `${engineName}:${layer}` -> slot
  const capListeners = new Set();

  const renderCaps = (() => {
    const existing = window.__coopanionRenderCapabilities;
    if (existing && typeof existing === 'object') return existing;
    const caps = {
      '2d': true,
      webgl2: typeof WebGL2RenderingContext !== 'undefined',
    };
    window.__coopanionRenderCapabilities = caps;
    return caps;
  })();

  const notifyCapabilitiesChange = () => {
    for (const cb of capListeners) {
      try { cb(renderCaps); } catch { /* ignore */ }
    }
  };

  const normalizeRenderer = (r) => {
    if (typeof r !== 'string' || !r.trim()) return '2d';
    const v = r.trim().toLowerCase();
    return v === 'webgl2' ? 'webgl2' : '2d';
  };

  const normalizeLayer = (layer) => (
    typeof layer === 'string' && layer.trim().toLowerCase() === 'behind' ? 'behind' : 'front'
  );

  const registerEngine = (name, engine) => {
    const key = normalizeRenderer(name);
    if (!key || !engine || typeof engine !== 'object') return;
    engines.set(key, engine);
    if (typeof engine.isSupported === 'function') {
      try {
        const supported = Boolean(engine.isSupported());
        if (renderCaps[key] !== supported) {
          renderCaps[key] = supported;
          notifyCapabilitiesChange();
        }
      } catch { /* ignore */ }
    }
  };

  const getEngine = (name) => engines.get(normalizeRenderer(name)) || null;

  const registerSlot = (engineName, layer, slot) => {
    const key = `${normalizeRenderer(engineName)}:${normalizeLayer(layer)}`;
    if (!slot || typeof slot !== 'object') return;
    slots.set(key, slot);
  };

  const getSlot = (engineName, layer) => (
    slots.get(`${normalizeRenderer(engineName)}:${normalizeLayer(layer)}`) || null
  );

  const listSlots = () => [...slots.entries()];

  const isRendererSupported = (renderer) => {
    const key = normalizeRenderer(renderer);
    const eng = engines.get(key);
    if (eng && typeof eng.isSupported === 'function') {
      try { return Boolean(eng.isSupported()); } catch { return false; }
    }
    return Boolean(renderCaps[key]);
  };

  const PALETTE = [
    { r: 125, g: 232, b: 255 },
    { r: 167, g: 139, b: 250 },
    { r: 236, g: 249, b: 255 },
    { r: 103, g: 232, b: 249 },
    { r: 244, g: 144, b: 196 },
  ];

  const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
  const easeOutCubic = (t) => 1 - Math.pow(1 - t, 3);
  const easeInOutCubic = (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
  const easeOutQuart = (t) => 1 - Math.pow(1 - t, 4);
  const lerp = (a, b, t) => a + (b - a) * t;
  const rnd = (a, b) => a + Math.random() * (b - a);

  const drawDiamondStar = (ctx, x, y, r, rot, color, alpha) => {
    if (alpha <= 0.01 || r <= 0.4) return;
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(rot);
    ctx.globalAlpha = clamp01(alpha);
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.moveTo(0, -r * 1.45);
    ctx.quadraticCurveTo(r * 0.28, -r * 0.28, r * 1.45, 0);
    ctx.quadraticCurveTo(r * 0.28, r * 0.28, 0, r * 1.45);
    ctx.quadraticCurveTo(-r * 0.28, r * 0.28, -r * 1.45, 0);
    ctx.quadraticCurveTo(-r * 0.28, -r * 0.28, 0, -r * 1.45);
    ctx.closePath();
    ctx.fill();
    ctx.restore();
  };

  const drawGlowDot = (ctx, x, y, r, col, alpha) => {
    if (alpha <= 0.01 || r <= 0.3) return;
    const gr = r * 3.1;
    const g = ctx.createRadialGradient(x, y, 0, x, y, gr);
    g.addColorStop(0, `rgba(255,255,255,${alpha})`);
    g.addColorStop(0.28, `rgba(${col.r},${col.g},${col.b},${alpha * 0.92})`);
    g.addColorStop(0.65, `rgba(${col.r},${col.g},${col.b},${alpha * 0.26})`);
    g.addColorStop(1, `rgba(${col.r},${col.g},${col.b},0)`);
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(x, y, gr, 0, Math.PI * 2);
    ctx.fill();
  };

  const drawRippleRing = (ctx, x, y, progress, maxRx, maxRy, col, alphaScale = 1) => {
    const p = clamp01(progress);
    const alpha = Math.sin(p * Math.PI) * 0.85 * alphaScale;
    if (alpha <= 0.01) return;
    const rx = lerp(12, maxRx, easeOutCubic(p));
    const ry = lerp(4, maxRy, easeOutCubic(p));
    ctx.save();
    ctx.translate(x, y);
    ctx.strokeStyle = `rgba(${col.r},${col.g},${col.b},${alpha})`;
    ctx.lineWidth = lerp(2.8, 0.8, p);
    ctx.beginPath();
    ctx.ellipse(0, 0, rx, ry, 0, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();
  };

  const drawSoftBloom = (ctx, x, y, radius, alpha, col) => {
    if (alpha <= 0.01 || radius <= 2) return;
    const g = ctx.createRadialGradient(x, y, 0, x, y, radius);
    g.addColorStop(0, `rgba(255,255,255,${alpha * 0.85})`);
    g.addColorStop(0.32, `rgba(${col.r},${col.g},${col.b},${alpha * 0.52})`);
    g.addColorStop(0.7, `rgba(167,139,250,${alpha * 0.16})`);
    g.addColorStop(1, 'rgba(125,232,255,0)');
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(x, y, radius, 0, Math.PI * 2);
    ctx.fill();
  };

  const utils = {
    PALETTE,
    clamp01,
    easeOutCubic,
    easeInOutCubic,
    easeOutQuart,
    lerp,
    rnd,
    drawDiamondStar,
    drawGlowDot,
    drawRippleRing,
    drawSoftBloom,
  };

  let lastLayout = null;
  let frameLayoutWaiters = [];
  const waitNextFrameLayout = (timeoutMs = 180) => new Promise((resolve) => {
    let settled = false;
    const finish = (layout) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      frameLayoutWaiters = frameLayoutWaiters.filter((fn) => fn !== finish);
      resolve(layout || lastLayout);
    };
    const timer = setTimeout(() => finish(lastLayout), Math.max(32, Number(timeoutMs) || 180));
    frameLayoutWaiters.push(finish);
  });
  window.addEventListener('message', (e) => {
    const m = e && e.data;
    if (m && m.t === 'frame') {
      if (m.layout && typeof m.layout === 'object' && typeof m.layout.x === 'number' && Number.isFinite(m.layout.x)) {
        lastLayout = m.layout;
        if (frameLayoutWaiters.length > 0) {
          const list = frameLayoutWaiters.slice();
          frameLayoutWaiters = [];
          for (const fn of list) {
            try { fn(lastLayout); } catch { /* ignore */ }
          }
        }
      }
      if (Array.isArray(m.events)) {
        for (const ev of m.events) {
          if (ev && ev.kind === 'perch-fx' && ev.detail && typeof window.__coopanionTransition === 'function') {
            window.__coopanionTransition({ id: '', scene: 'perch', ...ev.detail });
          }
        }
      }
    }
  });
  const getLayer = () => document.getElementById('figureLayer') || document.body;
  const getBubble = () => document.getElementById('bubble');
  const getLastLayout = () => lastLayout;

  /** 解析坐标：0..1 视为屏幕归一化坐标，>1 视为 CSS 像素。 */
  const toPx = (val, dim) => (val >= 0 && val <= 1 ? val * dim : val);

  const makePosObj = (xPxRaw, feetYRaw, bodyW, bodyH, extra) => {
    const W = window.innerWidth || 1;
    const H = window.innerHeight || 1;
    const xPx = Math.max(24, Math.min(W - 24, xPxRaw));
    const feetY = Math.max(40, Math.min(H - 4, feetYRaw));
    const xNorm = clamp01(xPx / W);
    const yNorm = clamp01(feetY / H);
    const bottomPx = Math.max(4, Math.min(H - 40, Math.round(H - feetY)));
    return {
      xNorm,
      yNorm,
      xPx: Math.round(xPx),
      feetY: Math.round(feetY),
      centerY: Math.round(feetY - bodyH * 0.5),
      bodyW: Math.round(bodyW),
      bodyH: Math.round(bodyH),
      bottomPx,
      ...(extra || {}),
    };
  };

  const normalizeFacing = (v, fallback = 1) => (v === -1 || v === 1 ? v : fallback);

  const inferFormFromLayout = (layout) => {
    if (!layout || typeof layout !== 'object') return 'stand';
    if (typeof layout.form === 'string' && layout.form.trim()) return layout.form.trim();
    if (layout.mode === 'climb') {
      if (layout.side === 'left' || layout.hangSide === 'left') return 'hang_left';
      if (layout.side === 'right' || layout.hangSide === 'right') return 'hang_right';
      return 'climb';
    }
    return typeof layout.mode === 'string' && layout.mode ? layout.mode : 'stand';
  };

  const inferTiltDegFromForm = (form) => (form === 'hang_left' ? 28 : form === 'hang_right' ? -28 : 0);

  /**
   * 宿主可以把形象层整体挪开（预览台就是这样模拟"落点高度"的：给 iframe 加 `top:-lift`，
   * 因为走地面的形象会把 `place` 传下去的 y 丢掉）。
   * 一旦挪了，`lastLayout` 里的坐标还是 iframe **内部**的，屏幕坐标要减掉这个偏移——
   * 否则特效按内部坐标画，人在上面、光效在下面，观感就是"割裂"。
   * 真机不设这个全局量，偏移恒为 0，行为与之前完全一致。
   */
  const getScreenOffset = () => {
    const o = typeof window !== 'undefined' ? window.__coopanionScreenOffset : null;
    const x = o && Number.isFinite(o.x) ? o.x : 0;
    const y = o && Number.isFinite(o.y) ? o.y : 0;
    return { x, y };
  };

  /** 读取桌宠当前真实的物理站立/悬空坐标（来自 lastLayout，已换算到屏幕坐标）。 */
  const resolvePetPos = () => {
    const W = window.innerWidth || 1;
    const H = window.innerHeight || 1;
    const off = getScreenOffset();
    const hasX = Boolean(lastLayout && typeof lastLayout.x === 'number' && Number.isFinite(lastLayout.x));
    const box = lastLayout && lastLayout.box && typeof lastLayout.box.h === 'number' && lastLayout.box.h > 0
      ? lastLayout.box
      : null;
    const bodyW = box ? Math.max(48, box.w) : 140;
    const bodyH = box ? Math.max(48, box.h) : 140;
    const xPx = (hasX ? lastLayout.x : W * 0.5) + off.x;
    const feetY = (box ? box.y + box.h : H - 12) + off.y;
    const facing = normalizeFacing(lastLayout && lastLayout.facing, 1);
    const form = inferFormFromLayout(lastLayout);
    return makePosObj(xPx, feetY, bodyW, bodyH, {
      hasLayout: hasX || Boolean(box),
      facing,
      form,
      tiltDeg: inferTiltDegFromForm(form),
      mode: lastLayout && typeof lastLayout.mode === 'string' ? lastLayout.mode : 'idle',
    });
  };

  /** 读取外部显式传入的意图坐标（cmd.x/y 或同屏终点 toX/toY）；未传则返回 null。 */
  const resolveHintPos = (cmd, useTarget = false) => {
    if (!cmd || typeof cmd !== 'object') return null;
    const rawX = useTarget ? cmd.toX : (typeof cmd.fromX === 'number' ? cmd.fromX : cmd.x);
    const rawY = useTarget ? cmd.toY : (typeof cmd.fromY === 'number' ? cmd.fromY : cmd.y);
    const hasX = typeof rawX === 'number' && Number.isFinite(rawX);
    const hasY = typeof rawY === 'number' && Number.isFinite(rawY);
    if (!hasX && !hasY) return null;
    const W = window.innerWidth || 1;
    const H = window.innerHeight || 1;
    const base = resolvePetPos();
    const xPx = hasX ? toPx(rawX, W) : base.xPx;
    const feetY = hasY ? toPx(rawY, H) : base.feetY;
    const fromFacing = normalizeFacing(cmd.fromFacing, base.facing);
    const toFacing = normalizeFacing(cmd.toFacing, fromFacing);
    const facing = useTarget ? toFacing : fromFacing;
    const fromForm = typeof cmd.fromForm === 'string' && cmd.fromForm.trim() ? cmd.fromForm.trim() : base.form;
    const toForm = typeof cmd.toForm === 'string' && cmd.toForm.trim() ? cmd.toForm.trim() : fromForm;
    const form = useTarget ? toForm : fromForm;
    const extra = { hasLayout: false, facing, form, tiltDeg: inferTiltDegFromForm(form) };
    if (useTarget) {
      extra.facingChanged = typeof cmd.facingChanged === 'boolean' ? cmd.facingChanged : (toFacing !== fromFacing);
      extra.formChanged = typeof cmd.formChanged === 'boolean' ? cmd.formChanged : (toForm !== fromForm);
    }
    return makePosObj(xPx, feetY, base.bodyW, base.bodyH, extra);
  };

  const resolvePos = (cmd, useTarget = false, coordMode = 'pet') => {
    const petPos = resolvePetPos();
    const hintPos = resolveHintPos(cmd, useTarget);
    if (useTarget || coordMode === 'hint') {
      return hintPos || petPos;
    }
    if (petPos.hasLayout) return petPos;
    return hintPos || petPos;
  };

  /* ---------- 原生 /figure-frame 物理状态控制与演出姿态 ---------- */
  let motionLockActive = false;
  let prevLayerPointerEvents = '';
  let currentPetPose = null;
  let levitateRaf = 0;
  let levitateTarget = null;

  /* 形象消息通道。
   *
   * 真桌宠页里 fx-core 和 `#figureLayer iframe` 同页，直接 postMessage 就行。
   * 但宿主（动作工坊预览台）把形象放在自己那层 iframe 里、还可能跨源，这里 querySelector
   * 一个都找不到 —— 消息全丢，特效的 placePet / levitatePet / dropPet 就"搬不动人"，
   * 看起来就是"特效在演、角色原封不动"。所以留一个外部桥：宿主把"往形象发一条消息"
   * 的函数挂到 window.__coopanionFigureBridge，优先走它，失败再退回自己找 iframe。 */
  const postFigure = (msg) => {
    const bridge = typeof window.__coopanionFigureBridge === 'function' ? window.__coopanionFigureBridge : null;
    if (bridge) {
      try {
        if (bridge(msg) !== false) return true;
      } catch { /* 桥坏了就退回本地查找 */ }
    }
    const layer = getLayer();
    const iframe = layer ? layer.querySelector('iframe.figure-frame, iframe') : null;
    if (!iframe || !iframe.contentWindow) return false;
    try {
      iframe.contentWindow.postMessage(msg, '*');
      return true;
    } catch {
      return false;
    }
  };

  const stopWalk = () => {
    postFigure({ t: 'stop-walk', id: 0 });
    postFigure({ t: 'stop-walk' });
  };
  const holdRoam = (seconds) => { postFigure({ t: 'set', state: { hold: Math.max(0, Number(seconds) || 0) } }); };
  const setStill = (still) => { postFigure({ t: 'set', state: { still: Boolean(still) } }); };

  const stopLevitateAnchor = (releaseDrop = false) => {
    const prev = levitateTarget;
    levitateTarget = null;
    if (levitateRaf) {
      cancelAnimationFrame(levitateRaf);
      levitateRaf = 0;
    }
    if (releaseDrop && prev) {
      postFigure({ t: 'drop', p: { x: prev.x, y: prev.y } });
      postFigure({ t: 'pointer', type: 'leave', p: { x: prev.x, y: prev.y, t: performance.now() } });
    }
  };

  const toScruffY = (feetY) => {
    const pet = resolvePetPos();
    const scruffOffset = Math.round((pet.bodyH || 140) * 0.62);
    return Math.max(24, feetY - scruffOffset);
  };

  const placePet = (xPx, yPx, facing) => {
    // 浮空/拖拽态下形象会直接拒 `place`（body.place 第一行就是 return），
    // 所以先松手落地，再把这条 place 补发两次——否则"浮空蓄力后归位"永远搬不动人。
    const wasLevitating = Boolean(levitateTarget);
    stopLevitateAnchor(true);
    stopWalk();
    const W = window.innerWidth || 1;
    const H = window.innerHeight || 1;
    const off = getScreenOffset();
    // 传进来的是屏幕坐标，`place` 收的是 iframe 内部坐标
    const x = Math.max(24, Math.min(W - 24, toPx(xPx, W) - off.x));
    const payload = { t: 'place', x };
    if (typeof yPx === 'number' && Number.isFinite(yPx)) {
      payload.y = Math.max(40, Math.min(H - 4, toPx(yPx, H) - off.y));
    }
    if (facing === 1 || facing === -1) payload.facing = facing;
    postFigure(payload);
    if (wasLevitating) {
      setTimeout(() => postFigure(payload), 90);
      setTimeout(() => postFigure(payload), 220);
    }
  };

  const levitatePet = (xPx, yPx) => {
    stopWalk();
    const W = window.innerWidth || 1;
    const H = window.innerHeight || 1;
    const off = getScreenOffset();
    const x = Math.max(24, Math.min(W - 24, toPx(xPx, W) - off.x));
    const feetY = Math.max(40, Math.min(H - 4, toPx(yPx, H) - off.y));
    const scruffY = toScruffY(feetY);
    const wasActive = Boolean(levitateTarget);
    levitateTarget = { x, y: scruffY };
    const now = performance.now();
    if (!wasActive) {
      // 上游 body.js 仅在 drag 态响应 drop；先冻结任何进行中的行走，再在桌宠当前中心命中点发起 pointer down + >6px move 触发原生 grab
      setStill(true);
      const cur = resolvePetPos();
      postFigure({ t: 'pointer', type: 'down', p: { x: cur.xPx, y: cur.centerY, t: now } });
      postFigure({ t: 'pointer', type: 'move', p: { x: cur.xPx, y: Math.max(20, cur.centerY - 8), t: now + 16 } });
      postFigure({ t: 'pointer', type: 'move', p: { x, y: scruffY, t: now + 32 } });
    } else {
      postFigure({ t: 'pointer', type: 'move', p: { x, y: scruffY, t: now } });
    }
    if (!levitateRaf) {
      const tick = () => {
        if (!levitateTarget) { levitateRaf = 0; return; }
        postFigure({ t: 'pointer', type: 'move', p: { x: levitateTarget.x, y: levitateTarget.y, t: performance.now() } });
        levitateRaf = requestAnimationFrame(tick);
      };
      levitateRaf = requestAnimationFrame(tick);
    }
  };

  const dropPet = (xPx, yPx) => {
    const prev = levitateTarget;
    stopLevitateAnchor(false);
    const W = window.innerWidth || 1;
    const H = window.innerHeight || 1;
    const off = getScreenOffset();
    let pt = prev;
    if (typeof xPx === 'number' && Number.isFinite(xPx) && typeof yPx === 'number' && Number.isFinite(yPx)) {
      const x = Math.max(24, Math.min(W - 24, toPx(xPx, W) - off.x));
      const feetY = Math.max(40, Math.min(H - 4, toPx(yPx, H) - off.y));
      pt = { x, y: toScruffY(feetY) };
    }
    if (pt) {
      postFigure({ t: 'drop', p: { x: pt.x, y: pt.y } });
      postFigure({ t: 'pointer', type: 'leave', p: { x: pt.x, y: pt.y, t: performance.now() } });
    }
  };

  let currentPetFilter = '';
  let currentPetBlendMode = '';
  let svgDefsHost = null;
  const svgFilterOwners = new Map(); // ownerKey -> Set<filterId>
  const svgFilterMirrorMap = new Map(); // filterId -> { el, observer, pendingPatches, pendingRebuild, flushRaf }
  let frameFilterActive = false;
  let lastMirroredFrame = null;
  const getFigureIframe = () => document.querySelector('#figureLayer iframe');

  /** 检测 `/figure-frame` 是否为跨源沙箱 iframe（PC 端 `sandbox="allow-scripts"` 无 `allow-same-origin`）。 */
  const isCrossOriginFigureFrame = (iframe) => {
    if (!iframe) return false;
    try {
      return !iframe.contentDocument;
    } catch {
      return true;
    }
  };

  const postToFigureFrame = (iframe, msg) => {
    try {
      if (iframe && iframe.contentWindow) {
        iframe.contentWindow.postMessage(msg, '*');
      }
    } catch { /* ignore */ }
  };

  const readElementAttrs = (el) => {
    const out = {};
    if (!el || !el.attributes) return out;
    for (let i = 0; i < el.attributes.length; i += 1) {
      const a = el.attributes[i];
      if (a && a.name !== 'id') out[a.name] = a.value;
    }
    return out;
  };

  const mirrorFilterToFrame = (iframe, id, filterEl) => {
    if (!iframe || !filterEl) return;
    postToFigureFrame(iframe, {
      type: 'coopanion:svg-filter-register',
      id,
      attrs: readElementAttrs(filterEl),
      innerMarkup: filterEl.innerHTML,
    });
  };

  const syncAllMirroredFiltersToFrame = (iframe) => {
    if (!iframe) return;
    lastMirroredFrame = iframe;
    for (const [id, rec] of svgFilterMirrorMap.entries()) {
      if (rec && rec.el && rec.el.isConnected) {
        mirrorFilterToFrame(iframe, id, rec.el);
      }
    }
  };

  const getNodeIndexPath = (root, target) => {
    const path = [];
    let cur = target;
    while (cur && cur !== root) {
      const parent = cur.parentElement;
      if (!parent) return null;
      const idx = Array.prototype.indexOf.call(parent.children, cur);
      if (idx < 0) return null;
      path.push(idx);
      cur = parent;
    }
    if (cur !== root) return null;
    path.reverse();
    return path;
  };

  const applyPetStyleOverrides = (layer) => {
    if (!layer) return;
    const poseFilter = currentPetPose && typeof currentPetPose.filter === 'string' ? currentPetPose.filter : '';
    const effectiveFilter = currentPetFilter || poseFilter || '';
    const iframe = getFigureIframe();
    // 桌面 Chromium 对跨源沙箱 OOPIF 拦截父页 SVG Reference Filter (`url(#...)`)，
    // 此时自动镜像到 `/figure-frame` 内部 `#root` 同进程执行；安卓同源 iframe 维持原父页路径零变更。
    const shouldMirrorSvg = Boolean(effectiveFilter) && /url\(\s*['"]?#/.test(effectiveFilter) && isCrossOriginFigureFrame(iframe);
    if (shouldMirrorSvg) {
      if (iframe !== lastMirroredFrame) {
        syncAllMirroredFiltersToFrame(iframe);
      }
      layer.style.filter = '';
      postToFigureFrame(iframe, { type: 'coopanion:pet-filter', filter: effectiveFilter });
      frameFilterActive = true;
    } else {
      if (frameFilterActive) {
        postToFigureFrame(iframe, { type: 'coopanion:pet-filter', filter: '' });
        frameFilterActive = false;
      }
      layer.style.filter = effectiveFilter;
    }
    layer.style.mixBlendMode = currentPetBlendMode || '';
  };

  window.addEventListener('message', (ev) => {
    const msg = ev && ev.data;
    if (!msg || typeof msg !== 'object' || msg.type !== 'coopanion:frame-fx-ready') return;
    const iframe = getFigureIframe();
    if (!iframe || !isCrossOriginFigureFrame(iframe)) return;
    if (svgFilterMirrorMap.size > 0) {
      syncAllMirroredFiltersToFrame(iframe);
    }
    const poseFilter = currentPetPose && typeof currentPetPose.filter === 'string' ? currentPetPose.filter : '';
    const effectiveFilter = currentPetFilter || poseFilter || '';
    if (effectiveFilter && /url\(\s*['"]?#/.test(effectiveFilter)) {
      postToFigureFrame(iframe, { type: 'coopanion:pet-filter', filter: effectiveFilter });
      frameFilterActive = true;
    }
  });

  /* 形象外观（位置之外的缩放 / 3D 透视旋转 / 透明度 / 滤镜 / 混合模式）。
   *
   * 真桌宠页里直接改 `#figureLayer` 的 style 就行；预览台的形象在宿主自己的 iframe 里，
   * 父页拿不到那个 DOM，于是特效的"淡出 / 浮空提亮 / 落地还原"全被吃掉。
   * 宿主可挂 window.__coopanionPetPoseBridge(pose|null) 代为实现同样的状态。 */
  const ensureBubbleOpacityStyle = () => {
    if (document.getElementById('coopanion-fx-bubble-opacity')) return;
    const host = document.head || document.documentElement;
    if (!host) return;
    const st = document.createElement('style');
    st.id = 'coopanion-fx-bubble-opacity';
    st.textContent =
      '.bubble{opacity:calc(var(--bubble-alpha,1) * var(--fx-pet-opacity,1))!important;}' +
      '.bubble.said.settled:hover{opacity:calc(var(--bubble-alpha,1) * var(--fx-pet-opacity,1))!important;}' +
      '.bubble.said.older{opacity:calc(.62 * var(--bubble-alpha,1) * var(--fx-pet-opacity,1))!important;}' +
      '.bubble.said.fading{opacity:0!important;}';
    host.appendChild(st);
  };

  const setRootPetOpacity = (v) => {
    const root = document.documentElement;
    if (!root) return;
    ensureBubbleOpacityStyle();
    if (v === null || v === undefined || v === '') {
      root.style.removeProperty('--fx-pet-opacity');
    } else {
      root.style.setProperty('--fx-pet-opacity', String(v));
    }
  };

  let hostPetOffset = { x: 0, y: 0 };

  const applyComposedPetPose = () => {
    const figureEl = document.getElementById('figureLayer');
    const bridge = typeof window.__coopanionPetPoseBridge === 'function' ? window.__coopanionPetPoseBridge : null;
    const layer = figureEl || (bridge ? null : getLayer());
    const hasHostOffset = Math.abs(hostPetOffset.x) > 0.05 || Math.abs(hostPetOffset.y) > 0.05;
    if (!currentPetPose && !hasHostOffset) {
      if (layer) {
        layer.style.transform = '';
        layer.style.opacity = '';
        applyPetStyleOverrides(layer);
      }
      setRootPetOpacity(null);
      if (bridge) { try { bridge(null); } catch { /* ignore */ } }
      return;
    }
    const pose = currentPetPose || {};
    if (!layer) {
      if (pose.visible === false) setRootPetOpacity('0');
      else if (typeof pose.opacity === 'number' && Number.isFinite(pose.opacity)) setRootPetOpacity(String(clamp01(pose.opacity)));
      if (bridge) {
        const composed = hasHostOffset
          ? {
              ...pose,
              offsetX: (typeof pose.offsetX === 'number' ? pose.offsetX : 0) + hostPetOffset.x,
              offsetY: (typeof pose.offsetY === 'number' ? pose.offsetY : 0) + hostPetOffset.y,
            }
          : pose;
        try { bridge(composed); } catch { /* ignore */ }
      }
      return;
    }
    const ox = (typeof pose.offsetX === 'number' ? pose.offsetX : 0) + hostPetOffset.x;
    const oy = (typeof pose.offsetY === 'number' ? pose.offsetY : 0) + hostPetOffset.y;
    const oz = typeof pose.translateZ === 'number' && Number.isFinite(pose.translateZ) ? pose.translateZ : 0;
    const sx = typeof pose.scaleX === 'number' ? pose.scaleX : (typeof pose.scale === 'number' ? pose.scale : 1);
    const sy = typeof pose.scaleY === 'number' ? pose.scaleY : (typeof pose.scale === 'number' ? pose.scale : 1);
    const rot = typeof pose.rotateDeg === 'number' ? pose.rotateDeg : 0;
    const rotX = typeof pose.rotateX === 'number' && Number.isFinite(pose.rotateX) ? pose.rotateX : 0;
    const rotY = typeof pose.rotateY === 'number' && Number.isFinite(pose.rotateY) ? pose.rotateY : 0;
    const has3d = Math.abs(rotX) > 0.05 || Math.abs(rotY) > 0.05 || Math.abs(oz) > 0.05;
    const persp = typeof pose.perspective === 'number' && Number.isFinite(pose.perspective) && pose.perspective > 0
      ? pose.perspective
      : (has3d ? 900 : 0);

    const anchor = resolvePetPos();
    layer.style.transformOrigin = `${anchor.xPx}px ${anchor.feetY}px`;
    const parts = [];
    if (persp > 0) parts.push(`perspective(${Math.round(persp)}px)`);
    if (Math.abs(oz) > 0.05) {
      parts.push(`translate3d(${ox.toFixed(2)}px, ${oy.toFixed(2)}px, ${oz.toFixed(2)}px)`);
    } else if (Math.abs(ox) > 0.05 || Math.abs(oy) > 0.05) {
      parts.push(`translate(${ox.toFixed(2)}px, ${oy.toFixed(2)}px)`);
    }
    if (Math.abs(rotX) > 0.05) parts.push(`rotateX(${rotX.toFixed(2)}deg)`);
    if (Math.abs(rotY) > 0.05) parts.push(`rotateY(${rotY.toFixed(2)}deg)`);
    if (Math.abs(rot) > 0.05) parts.push(`rotate(${rot.toFixed(2)}deg)`);
    if (Math.abs(sx - 1) > 0.001 || Math.abs(sy - 1) > 0.001) parts.push(`scale(${sx.toFixed(4)}, ${sy.toFixed(4)})`);
    layer.style.transform = parts.join(' ');
    if (pose.visible === false) {
      layer.style.opacity = '0';
      setRootPetOpacity('0');
    } else if (typeof pose.opacity === 'number' && Number.isFinite(pose.opacity)) {
      const op = String(clamp01(pose.opacity));
      layer.style.opacity = op;
      setRootPetOpacity(op);
    }
    applyPetStyleOverrides(layer);
  };

  const setPetFilter = (filterStr) => {
    currentPetFilter = typeof filterStr === 'string' && filterStr.trim() ? filterStr.trim() : '';
    applyPetStyleOverrides(getLayer());
  };

  const setPetBlendMode = (mode) => {
    currentPetBlendMode = typeof mode === 'string' && mode.trim() ? mode.trim() : '';
    applyPetStyleOverrides(getLayer());
  };

  const ensureSvgDefs = () => {
    if (svgDefsHost && svgDefsHost.isConnected) {
      const defs = svgDefsHost.querySelector('defs');
      if (defs) return defs;
    }
    if (!document.body) return null;
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.id = 'coopanion-fx-svg-defs';
    svg.setAttribute('aria-hidden', 'true');
    svg.style.cssText = 'position:fixed;left:0;top:0;width:0;height:0;pointer-events:none;overflow:hidden;';
    const defs = document.createElementNS(ns, 'defs');
    svg.appendChild(defs);
    document.body.appendChild(svg);
    svgDefsHost = svg;
    return defs;
  };

  const detachSvgFilterMirror = (cleanId) => {
    const prev = svgFilterMirrorMap.get(cleanId);
    if (!prev) return;
    if (prev.observer) {
      try { prev.observer.disconnect(); } catch { /* ignore */ }
    }
    if (prev.flushRaf && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(prev.flushRaf);
    }
    svgFilterMirrorMap.delete(cleanId);
  };

  const registerSvgFilter = (id, innerMarkup, attrs = null, ownerKey = '__global__') => {
    const cleanId = typeof id === 'string' ? id.trim() : '';
    if (!cleanId) return null;
    const defs = ensureSvgDefs();
    if (!defs) return null;
    detachSvgFilterMirror(cleanId);
    const existing = defs.querySelector(`filter[id="${cleanId.replace(/"/g, '\\"')}"]`);
    if (existing) existing.remove();
    const ns = 'http://www.w3.org/2000/svg';
    const filterEl = document.createElementNS(ns, 'filter');
    filterEl.setAttribute('id', cleanId);
    const mergedAttrs = {
      x: '-30%',
      y: '-30%',
      width: '160%',
      height: '160%',
      'color-interpolation-filters': 'sRGB',
      ...(attrs && typeof attrs === 'object' ? attrs : {}),
    };
    for (const [k, v] of Object.entries(mergedAttrs)) {
      if (v !== undefined && v !== null) filterEl.setAttribute(k, String(v));
    }
    if (typeof innerMarkup === 'string') {
      filterEl.innerHTML = innerMarkup;
    }
    defs.appendChild(filterEl);

    const rec = {
      el: filterEl,
      observer: null,
      pendingPatches: new Map(),
      pendingRebuild: false,
      flushRaf: 0,
    };
    const flushMirrorPatches = () => {
      rec.flushRaf = 0;
      const iframe = getFigureIframe();
      if (!iframe || !isCrossOriginFigureFrame(iframe)) {
        rec.pendingPatches.clear();
        rec.pendingRebuild = false;
        return;
      }
      if (rec.pendingRebuild) {
        rec.pendingRebuild = false;
        rec.pendingPatches.clear();
        mirrorFilterToFrame(iframe, cleanId, filterEl);
        return;
      }
      if (rec.pendingPatches.size === 0) return;
      const patches = [...rec.pendingPatches.values()];
      rec.pendingPatches.clear();
      postToFigureFrame(iframe, {
        type: 'coopanion:svg-filter-patch',
        id: cleanId,
        patches,
      });
    };
    if (typeof MutationObserver === 'function') {
      const obs = new MutationObserver((mutations) => {
        const iframe = getFigureIframe();
        if (!iframe || !isCrossOriginFigureFrame(iframe)) return;
        for (const m of mutations) {
          if (m.type === 'childList') {
            rec.pendingRebuild = true;
          } else if (m.type === 'attributes' && m.attributeName && m.target && m.target.nodeType === 1) {
            const path = getNodeIndexPath(filterEl, m.target);
            if (!path) {
              rec.pendingRebuild = true;
            } else {
              const key = `${path.join('.')}|${m.attributeName}`;
              rec.pendingPatches.set(key, {
                path,
                name: m.attributeName,
                value: m.target.getAttribute(m.attributeName),
              });
            }
          }
        }
        if (rec.pendingRebuild || rec.pendingPatches.size > 0) {
          flushMirrorPatches();
        }
      });
      obs.observe(filterEl, { attributes: true, subtree: true, childList: true });
      rec.observer = obs;
    }
    svgFilterMirrorMap.set(cleanId, rec);
    const iframe = getFigureIframe();
    if (iframe && isCrossOriginFigureFrame(iframe)) {
      lastMirroredFrame = iframe;
      mirrorFilterToFrame(iframe, cleanId, filterEl);
    }

    const key = String(ownerKey || '__global__');
    let set = svgFilterOwners.get(key);
    if (!set) {
      set = new Set();
      svgFilterOwners.set(key, set);
    }
    set.add(cleanId);
    return filterEl;
  };

  const clearSvgFilters = (ownerKey = '__global__') => {
    const key = String(ownerKey || '__global__');
    const set = svgFilterOwners.get(key);
    if (!set) return;
    svgFilterOwners.delete(key);
    const clearedIds = [];
    const defs = svgDefsHost && svgDefsHost.isConnected ? svgDefsHost.querySelector('defs') : null;
    for (const id of set) {
      clearedIds.push(id);
      detachSvgFilterMirror(id);
      if (defs) {
        const el = defs.querySelector(`filter[id="${id.replace(/"/g, '\\"')}"]`);
        if (el) el.remove();
      }
    }
    if (clearedIds.length > 0) {
      const iframe = getFigureIframe();
      if (iframe && isCrossOriginFigureFrame(iframe)) {
        postToFigureFrame(iframe, { type: 'coopanion:svg-filter-clear', ids: clearedIds });
      }
    }
  };

  const setMotionLock = (on, durationMs = 20000) => {
    const layer = getLayer();
    if (on) {
      if (!motionLockActive && layer) {
        prevLayerPointerEvents = layer.style.pointerEvents || '';
        layer.style.pointerEvents = 'none';
      }
      motionLockActive = true;
      stopWalk();
      postFigure({ t: 'pointer', type: 'leave', p: { x: 0, y: 0, t: performance.now() } });
      postFigure({ t: 'set', state: { still: true, hold: Math.max(5, Math.ceil((Number(durationMs) || 20000) / 1000) + 4) } });
    } else {
      const wasActive = motionLockActive;
      motionLockActive = false;
      stopLevitateAnchor(true);
      if (wasActive) postFigure({ t: 'set', state: { still: false, hold: 0 } });
      if (layer) layer.style.pointerEvents = prevLayerPointerEvents;
    }
  };

  const setPetPose = (pose) => {
    if (!pose || typeof pose !== 'object') {
      currentPetPose = null;
      applyComposedPetPose();
      return;
    }
    currentPetPose = { ...(currentPetPose || {}), ...pose };
    applyComposedPetPose();
  };

  const setPetHostOffset = (dx, dy) => {
    hostPetOffset = {
      x: typeof dx === 'number' && Number.isFinite(dx) ? dx : 0,
      y: typeof dy === 'number' && Number.isFinite(dy) ? dy : 0,
    };
    applyComposedPetPose();
  };

  const resetPetPose = () => {
    currentPetPose = null;
    applyComposedPetPose();
  };

  /* ---------- 动作 / 台词 / 音效 ---------- */
  let cueBubbleEl = null;
  let cueBubbleTimer = null;
  let cueBubbleRaf = 0;

  const clearCueBubble = () => {
    if (cueBubbleTimer) { clearTimeout(cueBubbleTimer); cueBubbleTimer = null; }
    if (cueBubbleRaf) { cancelAnimationFrame(cueBubbleRaf); cueBubbleRaf = 0; }
    if (cueBubbleEl) {
      try { cueBubbleEl.remove(); } catch { /* ignore */ }
      cueBubbleEl = null;
    }
  };

  const computeCueBubbleCoords = (fallbackPos) => {
    const W = window.innerWidth || 400;
    const H = window.innerHeight || 400;
    const live = resolvePetPos();
    const base = (live && live.hasLayout) ? live : (fallbackPos || live);
    const ox = (currentPetPose && typeof currentPetPose.offsetX === 'number' && Number.isFinite(currentPetPose.offsetX)
      ? currentPetPose.offsetX
      : 0) + hostPetOffset.x;
    const oy = (currentPetPose && typeof currentPetPose.offsetY === 'number' && Number.isFinite(currentPetPose.offsetY)
      ? currentPetPose.offsetY
      : 0) + hostPetOffset.y;
    const sy = currentPetPose
      ? (typeof currentPetPose.scaleY === 'number' && Number.isFinite(currentPetPose.scaleY)
          ? currentPetPose.scaleY
          : (typeof currentPetPose.scale === 'number' && Number.isFinite(currentPetPose.scale) ? currentPetPose.scale : 1))
      : 1;
    const visualBodyH = (base && typeof base.bodyH === 'number' ? base.bodyH : 140) * Math.max(0.4, Math.abs(sy));
    const rawX = (base && typeof base.xPx === 'number' ? base.xPx : W * 0.5) + ox;
    const rawY = base && typeof base.feetY === 'number'
      ? base.feetY + oy - visualBodyH - 22
      : H * 0.5;
    const marginX = Math.min(132, Math.max(24, W * 0.22));
    const x = Math.round(Math.max(marginX, Math.min(W - marginX, rawX)));
    const y = Math.round(Math.max(44, Math.min(H - 16, rawY)));
    return { x, y };
  };

  const postPetAct = (actions) => {
    if (!Array.isArray(actions) || actions.length === 0) return;
    const cleaned = actions.map((a) => (typeof a === 'string' ? a.trim() : '')).filter(Boolean);
    if (cleaned.length === 0) return;
    fetch('/edge/pet-transition/act', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ actions: cleaned }),
    }).catch(() => {});
  };

  const triggerAct = (actions, opts) => {
    if (!Array.isArray(actions) || actions.length === 0) return;
    const cleaned = actions.map((a) => (typeof a === 'string' ? a.trim() : '')).filter(Boolean);
    if (cleaned.length === 0) return;
    const sched = window.__coopanionPetActions;
    if (sched && typeof sched.playActions === 'function') {
      sched.playActions(cleaned, opts);
      return;
    }
    postPetAct(cleaned);
  };

  const triggerSay = (sayOrList, pos, sayMs = 2200) => {
    let text = '';
    if (typeof sayOrList === 'string') {
      text = sayOrList.trim();
    } else if (Array.isArray(sayOrList) && sayOrList.length > 0) {
      const pool = sayOrList.map((s) => (typeof s === 'string' ? s.trim() : '')).filter(Boolean);
      if (pool.length > 0) text = pool[Math.floor(Math.random() * pool.length)];
    }
    if (!text) return;
    clearCueBubble();
    const el = document.createElement('div');
    el.id = 'coopanion-transition-bubble';
    el.textContent = text;
    let lastPos = computeCueBubbleCoords(pos);
    el.style.cssText =
      `position:fixed;left:${lastPos.x}px;top:${lastPos.y}px;transform:translate(-50%,-100%);` +
      'max-width:240px;padding:7px 12px;border-radius:14px;pointer-events:none;z-index:10000;' +
      'background:rgba(15,23,42,0.88);color:#f8fafc;font-size:13px;line-height:1.4;' +
      'border:1px solid rgba(125,232,255,0.45);box-shadow:0 6px 20px rgba(0,0,0,0.32);' +
      'white-space:pre-wrap;text-align:center;transition:opacity 240ms ease;';
    document.body.appendChild(el);
    cueBubbleEl = el;
    const track = () => {
      if (cueBubbleEl !== el || !el.isConnected) {
        cueBubbleRaf = 0;
        return;
      }
      const next = computeCueBubbleCoords(pos);
      if (next.x !== lastPos.x || next.y !== lastPos.y) {
        lastPos = next;
        el.style.left = `${next.x}px`;
        el.style.top = `${next.y}px`;
      }
      cueBubbleRaf = requestAnimationFrame(track);
    };
    cueBubbleRaf = requestAnimationFrame(track);
    const dur = Math.max(600, Math.min(15000, Number(sayMs) || 2200));
    cueBubbleTimer = setTimeout(() => {
      if (cueBubbleEl === el) {
        el.style.opacity = '0';
        cueBubbleTimer = setTimeout(() => {
          if (cueBubbleEl === el) clearCueBubble();
        }, 260);
      }
    }, dur);
  };

  const contextRestoredListeners = new Set();
  const notifyContextRestored = (engineName, version) => {
    for (const cb of contextRestoredListeners) {
      try { cb(engineName, version); } catch { /* ignore */ }
    }
  };
  const onContextRestored = (cb) => {
    if (typeof cb !== 'function') return () => {};
    contextRestoredListeners.add(cb);
    return () => contextRestoredListeners.delete(cb);
  };
  let petAbsentState = false;
  let savedPetVisibility = '';
  let savedPetPointerEvents = '';
  const setPetAbsent = (absent) => {
    const next = Boolean(absent);
    if (next === petAbsentState) return petAbsentState;
    petAbsentState = next;
    const layer = typeof getLayer === 'function' ? getLayer() : null;
    if (layer && layer.style) {
      if (next) {
        savedPetVisibility = layer.style.visibility || '';
        savedPetPointerEvents = layer.style.pointerEvents || '';
        layer.style.visibility = 'hidden';
        layer.style.pointerEvents = 'none';
      } else {
        layer.style.visibility = savedPetVisibility;
        layer.style.pointerEvents = savedPetPointerEvents;
      }
    }
    try {
      if (window.petHost && typeof window.petHost.setClickThrough === 'function') {
        window.petHost.setClickThrough(next);
      }
    } catch { /* ignore */ }
    return petAbsentState;
  };
  const isPetAbsent = () => petAbsentState;
  window.__coopanionFxCore = {
    capabilities: renderCaps,
    normalizeRenderer,
    normalizeLayer,
    registerEngine,
    getEngine,
    listEngines: () => [...engines.keys()],
    registerSlot,
    getSlot,
    listSlots,
    isRendererSupported,
    onCapabilitiesChange: (cb) => { if (typeof cb === 'function') capListeners.add(cb); },
    notifyCapabilitiesChange,
    utils,
    getLayer,
    getBubble,
    getLastLayout,
    toPx,
    makePosObj,
    resolvePetPos,
    resolveHintPos,
    resolvePos,
    postFigure,
    stopWalk,
    holdRoam,
    placePet,
    levitatePet,
    dropPet,
    setMotionLock,
    setPetPose,
    setPetHostOffset,
    resetPetPose,
    setPetFilter,
    setPetBlendMode,
    setRootPetOpacity,
    registerSvgFilter,
    clearSvgFilters,
    waitNextFrameLayout,
    postPetAct,
    triggerAct,
    triggerSay,
    clearCueBubble,
    notifyContextRestored,
    onContextRestored,
    setPetAbsent,
    isPetAbsent,
  };
})();
