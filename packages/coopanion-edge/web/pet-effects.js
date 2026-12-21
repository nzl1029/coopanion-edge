/* 通用视觉特效调度器：单文件自注册 + 共享 Canvas/DOM/WAAPI 生命周期管理（零侵入上游形象渲染） */
(() => {
  if (window.__coopanionFx && typeof window.__coopanionFx.dispatch === 'function') return;

  const registry = new Map();
  const fileToIds = new Map();
  const idToFile = new Map();
  let currentLoadingFile = null;
  const active = new Map();
  let seq = 0;

  /** 委托 fx-core 能力声明（不做冷启 WebGL/WebGPU 探测）。 */
  const normalizeRenderer = (r) => {
    const core = window.__coopanionFxCore;
    if (core && typeof core.normalizeRenderer === 'function') return core.normalizeRenderer(r);
    return typeof r === 'string' && r.trim().toLowerCase() === 'webgl2' ? 'webgl2' : '2d';
  };

  const normalizeLayer = (layer) => {
    const core = window.__coopanionFxCore;
    if (core && typeof core.normalizeLayer === 'function') return core.normalizeLayer(layer);
    return typeof layer === 'string' && layer.trim().toLowerCase() === 'behind' ? 'behind' : 'front';
  };

  const isRendererSupported = (renderer) => {
    const core = window.__coopanionFxCore;
    if (core && typeof core.isRendererSupported === 'function') return core.isRendererSupported(renderer);
    const key = normalizeRenderer(renderer);
    return key === '2d' || (key === 'webgl2' && typeof WebGL2RenderingContext !== 'undefined');
  };

  const getFallbackIds = (def) => {
    if (!def || !def.fallbackEffectId) return [];
    if (typeof def.fallbackEffectId === 'string') {
      const id = def.fallbackEffectId.trim();
      return id ? [id] : [];
    }
    if (Array.isArray(def.fallbackEffectId)) {
      return def.fallbackEffectId.map((x) => (typeof x === 'string' ? x.trim() : '')).filter(Boolean);
    }
    return [];
  };

  /** 按渲染能力与 `fallbackEffectId` 解析实际可播放的视觉特效（支持 `weight: 0` 的专用降级特效，防环）。 */
  const resolvePlayableEffect = (def, opts = {}) => {
    if (!def) return null;
    const visited = opts.visited || new Set();
    if (visited.has(def.id)) return null;
    visited.add(def.id);
    if (!opts.forceFallback && isRendererSupported(def.renderer)) {
      return def;
    }
    for (const fbId of getFallbackIds(def)) {
      if (visited.has(fbId)) continue;
      const candidate = registry.get(fbId);
      if (!candidate) continue;
      const resolved = resolvePlayableEffect(candidate, { visited });
      if (resolved) return resolved;
    }
    return null;
  };

  const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
  const lerp = (a, b, t) => a + (b - a) * t;
  const rnd = (a, b) => a + Math.random() * (b - a);
  const getLayer = () => document.getElementById('figureLayer') || document.body;

  const ensureRoot = () => {
    let root = document.getElementById('coopanion-fx-root');
    if (!root) {
      root = document.createElement('div');
      root.id = 'coopanion-fx-root';
      root.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:9998;overflow:hidden;';
      document.body.appendChild(root);
    }
    return root;
  };

  const core = window.__coopanionFxCore || null;

  const sendAck = (ackId) => {
    if (!ackId) return;
    fetch('/edge/pet-transition/ack?id=' + encodeURIComponent(ackId), { method: 'POST' }).catch(() => {});
  };

  /** 解析特效锚点坐标：复用 fx-core 布局状态，支持显式 x/y（<=1 按屏幕归一化，>1 按 CSS 像素）与语义锚点 head/center/feet/around。 */
  const resolvePos = (cmd) => {
    const W = window.innerWidth || 1;
    const H = window.innerHeight || 1;
    const pet = core && typeof core.resolvePetPos === 'function' ? core.resolvePetPos() : null;
    const bodyW = pet && pet.bodyW > 0 ? Math.max(48, pet.bodyW) : 140;
    const bodyH = pet && pet.bodyH > 0 ? Math.max(48, pet.bodyH) : 140;
    let baseX = pet && typeof pet.xPx === 'number' && Number.isFinite(pet.xPx) ? pet.xPx : W * 0.5;
    let feetY = pet && typeof pet.feetY === 'number' && Number.isFinite(pet.feetY) ? pet.feetY : H - 16;

    if (typeof cmd.x === 'number' && Number.isFinite(cmd.x)) {
      baseX = cmd.x >= 0 && cmd.x <= 1 ? cmd.x * W : cmd.x;
    }
    if (typeof cmd.y === 'number' && Number.isFinite(cmd.y)) {
      feetY = cmd.y >= 0 && cmd.y <= 1 ? cmd.y * H : cmd.y;
    }

    const anchor = typeof cmd.anchor === 'string' ? cmd.anchor : 'center';
    const ox = typeof cmd.offsetX === 'number' && Number.isFinite(cmd.offsetX) ? cmd.offsetX : 0;
    const oy = typeof cmd.offsetY === 'number' && Number.isFinite(cmd.offsetY) ? cmd.offsetY : 0;
    let yPx = feetY - bodyH * 0.5;
    if (anchor === 'head') yPx = feetY - bodyH * 0.92;
    else if (anchor === 'feet') yPx = feetY - 4;
    else if (anchor === 'around') yPx = feetY - bodyH * 0.55;

    return {
      xPx: Math.round(baseX + ox),
      yPx: Math.round(yPx + oy),
      feetY: Math.round(feetY),
      centerY: Math.round(feetY - bodyH * 0.5),
      bodyW: Math.round(bodyW),
      bodyH: Math.round(bodyH),
      w: W,
      h: H,
    };
  };

  const stop = (id) => {
    if (!id) return;
    const entry = active.get(id);
    if (!entry) return;
    active.delete(id);
    for (const t of entry.timers) clearTimeout(t);
    for (const a of entry.anims) {
      try { a.cancel(); } catch { /* ignore */ }
    }
    for (const n of entry.nodes) {
      try { n.remove(); } catch { /* ignore */ }
    }
    if (core) {
      if (core.scheduler && typeof core.scheduler.cancelOwner === 'function') {
        try { core.scheduler.cancelOwner(`fx:${id}`); } catch { /* ignore */ }
      }
      if (typeof core.clearSvgFilters === 'function') {
        try { core.clearSvgFilters(`fx:${id}`); } catch { /* ignore */ }
      }
      if (entry.touchedFilter && typeof core.setPetFilter === 'function') {
        try { core.setPetFilter(null); } catch { /* ignore */ }
      }
      if (entry.touchedBlendMode && typeof core.setPetBlendMode === 'function') {
        try { core.setPetBlendMode(null); } catch { /* ignore */ }
      }
      if (entry.touchedMotionLock && typeof core.setMotionLock === 'function') {
        try { core.setMotionLock(false); } catch { /* ignore */ }
      }
    }
    for (const tex of entry.textures) {
      try { if (tex && typeof tex.destroy === 'function') tex.destroy(); } catch { /* ignore */ }
    }
    for (const cap of entry.caps) {
      try { if (cap && typeof cap.close === 'function') cap.close(); } catch { /* ignore */ }
    }
    if (typeof entry.cleanup === 'function') {
      try { entry.cleanup(); } catch { /* ignore */ }
    }
    sendAck(entry.ackId);
  };

  const clear = () => {
    for (const id of [...active.keys()]) stop(id);
  };

  const createEntry = (id, ackId = '') => {
    stop(id);
    const entry = {
      timers: [], anims: [], nodes: [], textures: [], caps: [],
      activePasses: 0,
      touchedFilter: false, touchedBlendMode: false, touchedMotionLock: false,
      cleanup: null, ackId: ackId || '',
    };
    active.set(id, entry);
    return entry;
  };

  const drawGlowDot = (ctx, x, y, r, color, alpha) => {
    if (alpha <= 0.01 || r <= 0.3) return;
    ctx.save();
    ctx.globalAlpha = clamp01(alpha);
    ctx.fillStyle = color;
    ctx.shadowColor = color;
    ctx.shadowBlur = r * 2.4;
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  };

  const drawStar = (ctx, x, y, r, rot, color, alpha) => {
    if (alpha <= 0.01 || r <= 0.4) return;
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(rot);
    ctx.globalAlpha = clamp01(alpha);
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.moveTo(0, -r * 1.4);
    ctx.quadraticCurveTo(r * 0.28, -r * 0.28, r * 1.4, 0);
    ctx.quadraticCurveTo(r * 0.28, r * 0.28, 0, r * 1.4);
    ctx.quadraticCurveTo(-r * 0.28, r * 0.28, -r * 1.4, 0);
    ctx.quadraticCurveTo(-r * 0.28, -r * 0.28, 0, -r * 1.4);
    ctx.closePath();
    ctx.fill();
    ctx.restore();
  };

  const makeContext = (id, entry, cmd, ms, ownerEffectId = '', extraCtx = null) => {
    const pos = resolvePos(cmd);
    const layer = getLayer();
    const audioCfg = cmd.audio && typeof cmd.audio === 'object' ? cmd.audio : null;
    const glEng = core ? core.getEngine('webgl2') : null;
    const appearance = cmd.appearance && typeof cmd.appearance === 'object' ? cmd.appearance : null;

    const addNode = (node) => {
      ensureRoot().appendChild(node);
      entry.nodes.push(node);
      return node;
    };
    const addAnim = (anim) => {
      if (anim) entry.anims.push(anim);
      return anim;
    };
    const addTimer = (fn, delay) => {
      const t = setTimeout(fn, delay);
      entry.timers.push(t);
      return t;
    };
    const startAfterMs = typeof cmd.startAfterMs === 'number' && Number.isFinite(cmd.startAfterMs) && cmd.startAfterMs > 0
      ? cmd.startAfterMs
      : 0;

    const defaultLayer = normalizeLayer(extraCtx && extraCtx.__targetLayer);
    const defaultEngine = extraCtx && extraCtx.__isGl2 ? 'webgl2' : '2d';
    let passSubSeq = 0;

    const submitPass = (spec) => {
      if (!core || !core.scheduler || !spec || typeof spec.render !== 'function') return () => {};
      const passId = typeof spec.id === 'string' && spec.id ? spec.id : `fx:${id}:p${++passSubSeq}`;
      const userOnDone = typeof spec.onDone === 'function' ? spec.onDone : null;
      const trackAutoStop = spec.autoStop !== false;
      if (trackAutoStop) entry.activePasses += 1;
      let doneFired = false;
      const onPassDone = () => {
        if (doneFired) return;
        doneFired = true;
        if (userOnDone) {
          try { userOnDone(); } catch { /* ignore */ }
        }
        if (trackAutoStop) {
          entry.activePasses = Math.max(0, entry.activePasses - 1);
          if (entry.activePasses === 0 && active.has(id)) {
            stop(id);
          }
        }
      };
      return core.scheduler.submitPass({
        ...spec,
        id: passId,
        ownerId: `fx:${id}`,
        surface: 'fx',
        engine: normalizeRenderer(spec.engine || defaultEngine),
        layer: normalizeLayer(spec.layer || defaultLayer),
        durationMs: spec.durationMs !== undefined ? spec.durationMs : ms,
        startAfterMs: spec.startAfterMs !== undefined ? spec.startAfterMs : startAfterMs,
        isAlive: () => active.has(id),
        onDone: onPassDone,
      });
    };

    const submitLogic = (spec) => {
      if (!core || !core.scheduler || !spec || typeof spec.tick !== 'function') return () => {};
      const logicId = typeof spec.id === 'string' && spec.id ? spec.id : `fx:${id}:l${++passSubSeq}`;
      return core.scheduler.submitLogic({
        ...spec,
        id: logicId,
        ownerId: `fx:${id}`,
        durationMs: spec.durationMs !== undefined ? spec.durationMs : ms,
        startAfterMs: spec.startAfterMs !== undefined ? spec.startAfterMs : startAfterMs,
        isAlive: () => active.has(id),
      });
    };

    const createTexture = (gl, bitmap, opts = {}) => {
      if (!gl || !bitmap || !glEng || !glEng.utils || typeof glEng.utils.createTextureFromBitmap !== 'function') return null;
      const tex = glEng.utils.createTextureFromBitmap(gl, bitmap, opts);
      if (tex) entry.textures.push(tex);
      return tex;
    };

    const slotPetTex = Object.create(null);
    const slotScreenTex = Object.create(null);
    const getPetTex = (targetLayer) => {
      const l = normalizeLayer(targetLayer || defaultLayer);
      if (slotPetTex[l]) return slotPetTex[l];
      const capObj = extraCtx && extraCtx.petCap;
      if (!capObj || !capObj.bitmap || !glEng) return null;
      const glSlot = typeof glEng.getSlot === 'function' ? glEng.getSlot(l) : null;
      const glInfo = glSlot && typeof glSlot.ensureGL === 'function' ? glSlot.ensureGL(false) : null;
      if (!glInfo) return null;
      const spec = (extraCtx && extraCtx.__captureSpec) || {};
      const tex = createTexture(glInfo.gl, capObj.bitmap, {
        nearest: spec.nearest,
        flipY: spec.flipY,
        premultiplyAlpha: spec.premultiplyAlpha,
      });
      if (tex) slotPetTex[l] = tex;
      return tex;
    };

    const getScreenTex = (targetLayer) => {
      const l = normalizeLayer(targetLayer || defaultLayer);
      if (slotScreenTex[l]) return slotScreenTex[l];
      const capObj = extraCtx && extraCtx.screenCap;
      if (!capObj || !capObj.bitmap || !glEng) return null;
      const glSlot = typeof glEng.getSlot === 'function' ? glEng.getSlot(l) : null;
      const glInfo = glSlot && typeof glSlot.ensureGL === 'function' ? glSlot.ensureGL(false) : null;
      if (!glInfo) return null;
      const spec = (extraCtx && extraCtx.__screenCaptureSpec) || {};
      const tex = createTexture(glInfo.gl, capObj.bitmap, {
        nearest: spec.nearest,
        flipY: spec.flipY,
        premultiplyAlpha: spec.premultiplyAlpha,
      });
      if (tex) slotScreenTex[l] = tex;
      return tex;
    };

    return {
      id,
      cmd,
      params: cmd.params && typeof cmd.params === 'object' ? cmd.params : {},
      ms,
      pos,
      petPos: core ? core.resolvePetPos() : pos,
      layer,
      get root() { return ensureRoot(); },
      utils: { ...(core ? core.utils : {}), clamp01, lerp, rnd, drawGlowDot, drawStar },
      glUtils: glEng ? glEng.utils : null,
      getEngine: (name) => (core ? core.getEngine(name) : null),
      getSlot: (engineName, targetLayer) => (core && typeof core.getSlot === 'function' ? core.getSlot(engineName || defaultEngine, targetLayer || defaultLayer) : null),
      getPrograms: (targetLayer) => (glEng && typeof glEng.getPrograms === 'function' ? glEng.getPrograms(ownerEffectId || id, normalizeLayer(targetLayer || defaultLayer)) : null),
      createTexture,
      getPetTex,
      getScreenTex,
      ownGL: (res, targetLayer) => (glEng && typeof glEng.own === 'function' ? glEng.own(ownerEffectId || id, res, normalizeLayer(targetLayer || defaultLayer)) : res),
      submitPass,
      submitLogic,
      getLivePos: () => (core ? core.resolvePetPos() : pos),
      act: (actions) => { if (core) core.triggerAct(actions); },
      say: (textOrList, sayMs) => { if (core) core.triggerSay(textOrList, pos, sayMs); },
      playSound: (soundRef, volumeScale) => { if (core) core.triggerSound(soundRef, volumeScale, audioCfg); },
      assetUrl: (ref) => (core && typeof core.assetUrl === 'function' ? core.assetUrl(ref) : ''),
      loadImage: (ref, opts) => (core && typeof core.loadImage === 'function' ? core.loadImage(ref, opts) : Promise.resolve(null)),
      images: Object.create(null),
      textures: Object.create(null),
      stopWalk: () => { if (core) core.stopWalk(); },
      placePet: (x, y, facing) => { if (core) core.placePet(x, y, facing); },
      levitatePet: (x, y) => { if (core) core.levitatePet(x, y); },
      dropPet: (x, y) => { if (core) core.dropPet(x, y); },
      setMotionLock: (on) => {
        if (core) {
          if (on) entry.touchedMotionLock = true;
          core.setMotionLock(Boolean(on), ms);
        }
      },
      setPetPose: (pose) => { if (core) core.setPetPose(pose); },
      setPetFilter: (filterStr) => {
        if (core && typeof core.setPetFilter === 'function') {
          entry.touchedFilter = true;
          core.setPetFilter(filterStr);
        }
      },
      setPetBlendMode: (mode) => {
        if (core && typeof core.setPetBlendMode === 'function') {
          entry.touchedBlendMode = true;
          core.setPetBlendMode(mode);
        }
      },
      registerSvgFilter: (filterId, innerMarkup, attrs) => (
        core && typeof core.registerSvgFilter === 'function'
          ? core.registerSvgFilter(filterId, innerMarkup, attrs, `fx:${id}`)
          : null
      ),
      setPetMask: (spec) => { if (core && typeof core.setPetMask === 'function') core.setPetMask(spec); },
      capturePetBitmap: (opts) => (core ? core.capturePetBitmap(opts) : Promise.resolve(null)),
      captureScreenBackdrop: (opts) => (core && typeof core.captureScreenBackdrop === 'function' ? core.captureScreenBackdrop(opts) : Promise.resolve(null)),
      samplePetPalette: (opts) => (core ? core.samplePetPalette(
        typeof opts === 'number'
          ? { maxColors: opts, appearance }
          : { appearance, ...(opts && typeof opts === 'object' ? opts : {}) },
      ) : Promise.resolve(null)),
      palette: core && typeof core.getCachedPalette === 'function' ? core.getCachedPalette(appearance) : null,
      petCap: null,
      screenCap: null,
      screenImage: null,
      screenSize: null,
      addNode,
      addAnim,
      addTimer,
      setCleanup: (fn) => { entry.cleanup = fn; },
      stopSelf: () => stop(id),
      ...(extraCtx || {}),
    };
  };

  /** 通用自定义粒子发射器（支持 symbols / colors / count / speed / gravity / spread / anchor / x,y，接入局部 bounds 脏区裁剪）。 */
  const runParticles = (c) => {
    const cmd = c.cmd;
    const count = Math.max(4, Math.min(90, Number(cmd.count) || 24));
    const symbols = Array.isArray(cmd.symbols) && cmd.symbols.length > 0 ? cmd.symbols : ['✦', '•', '★'];
    const colors = Array.isArray(cmd.colors) && cmd.colors.length > 0 ? cmd.colors : ['#7dd3fc', '#c4b5fd', '#fde68a', '#f9a8d4'];
    const baseSpeed = Math.max(20, Math.min(600, Number(cmd.speed) || 160));
    const gravity = Number.isFinite(Number(cmd.gravity)) ? Number(cmd.gravity) : 220;
    const spreadRad = ((Number(cmd.spread) || 360) * Math.PI) / 180;
    const dirRad = (((Number(cmd.directionDeg) || -90) * Math.PI) / 180);
    const baseSize = Math.max(8, Math.min(48, Number(cmd.size) || 18));

    const parts = [];
    let bMinX = Infinity;
    let bMinY = Infinity;
    let bMaxX = -Infinity;
    let bMaxY = -Infinity;
    for (let i = 0; i < count; i++) {
      const ang = dirRad + (Math.random() - 0.5) * spreadRad;
      const spd = baseSpeed * (0.45 + Math.random() * 0.75);
      const x = c.pos.xPx + (Math.random() - 0.5) * c.pos.bodyW * 0.45;
      const y = c.pos.yPx + (Math.random() - 0.5) * c.pos.bodyH * 0.35;
      const size = Math.round(baseSize * (0.7 + Math.random() * 0.6));
      const pad = size * 0.85 + 8;
      if (x - pad < bMinX) bMinX = x - pad;
      if (x + pad > bMaxX) bMaxX = x + pad;
      if (y - pad < bMinY) bMinY = y - pad;
      if (y + pad > bMaxY) bMaxY = y + pad;
      parts.push({
        x,
        y,
        vx: Math.cos(ang) * spd,
        vy: Math.sin(ang) * spd,
        rot: Math.random() * Math.PI * 2,
        vrot: (Math.random() - 0.5) * 6,
        sym: String(symbols[i % symbols.length]),
        color: String(colors[i % colors.length]),
        font: size + 'px system-ui, sans-serif',
        pad,
      });
    }

    c.submitPass({
      engine: '2d',
      layer: 'front',
      durationMs: c.ms,
      bounds: () => (bMaxX > bMinX && bMaxY > bMinY
        ? { x: bMinX, y: bMinY, w: bMaxX - bMinX, h: bMaxY - bMinY }
        : null),
      render: ({ ctx, p, dt }) => {
        const alpha = clamp01(p < 0.15 ? p / 0.15 : 1 - (p - 0.15) / 0.85);
        if (alpha <= 0.005) return;
        let nextMinX = Infinity;
        let nextMinY = Infinity;
        let nextMaxX = -Infinity;
        let nextMaxY = -Infinity;

        ctx.save();
        ctx.globalAlpha = alpha;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        let lastFont = '';
        let lastColor = '';
        for (let i = 0; i < parts.length; i++) {
          const pt = parts[i];
          pt.vy += gravity * dt;
          pt.x += pt.vx * dt;
          pt.y += pt.vy * dt;
          pt.rot += pt.vrot * dt;

          const pad = pt.pad;
          if (pt.x - pad < nextMinX) nextMinX = pt.x - pad;
          if (pt.x + pad > nextMaxX) nextMaxX = pt.x + pad;
          if (pt.y - pad < nextMinY) nextMinY = pt.y - pad;
          if (pt.y + pad > nextMaxY) nextMaxY = pt.y + pad;

          if (pt.color !== lastColor) {
            ctx.fillStyle = pt.color;
            lastColor = pt.color;
          }
          if (pt.font !== lastFont) {
            ctx.font = pt.font;
            lastFont = pt.font;
          }
          ctx.translate(pt.x, pt.y);
          ctx.rotate(pt.rot);
          ctx.fillText(pt.sym, 0, 0);
          ctx.rotate(-pt.rot);
          ctx.translate(-pt.x, -pt.y);
        }
        ctx.restore();

        bMinX = nextMinX;
        bMinY = nextMinY;
        bMaxX = nextMaxX;
        bMaxY = nextMaxY;
      },
    });
  };

  const SAFE_HTML_TAGS = new Set([
    'div', 'span', 'p', 'br', 'b', 'strong', 'i', 'em', 'u', 'small', 'mark',
    'ul', 'ol', 'li', 'h1', 'h2', 'h3', 'h4', 'code', 'pre', 'img',
  ]);
  const DROP_SUBTREE_TAGS = new Set([
    'script', 'style', 'iframe', 'object', 'embed', 'template', 'noscript',
    'svg', 'math', 'form', 'link', 'meta', 'base',
  ]);
  const SAFE_IMG_SRC_RE = /^(https?:|data:image\/|\/)/i;
  const UNSAFE_STYLE_RE = /(?:url\s*\(|expression\s*\(|@import|javascript:|behavior\s*:)/i;

  /** 将 SVG 隔离为独立 Blob + <img> 渲染，杜绝同源页面脚本执行。 */
  const appendSafeSvgImage = (container, svgMarkup, styleCss, scheduleCleanup) => {
    try {
      const blob = new Blob([svgMarkup], { type: 'image/svg+xml;charset=utf-8' });
      const objUrl = URL.createObjectURL(blob);
      let revoked = false;
      const revoke = () => {
        if (revoked) return;
        revoked = true;
        try { URL.revokeObjectURL(objUrl); } catch { /* ignore */ }
      };
      const img = document.createElement('img');
      img.alt = '';
      img.style.cssText = styleCss;
      img.addEventListener('load', revoke, { once: true });
      img.addEventListener('error', revoke, { once: true });
      img.src = objUrl;
      container.appendChild(img);
      if (typeof scheduleCleanup === 'function') scheduleCleanup(revoke);
    } catch { /* ignore invalid svg */ }
  };

  /** 通过 DOMParser 与严格白名单重建静态 HTML 节点，彻底拦截事件属性与危险标签。 */
  const sanitizeHtmlToFragment = (rawHtml) => {
    const frag = document.createDocumentFragment();
    if (typeof rawHtml !== 'string' || !rawHtml) return frag;
    if (typeof DOMParser !== 'function') {
      frag.appendChild(document.createTextNode(rawHtml));
      return frag;
    }
    const doc = new DOMParser().parseFromString(rawHtml, 'text/html');
    const walk = (srcNode, dstParent) => {
      for (let child = srcNode.firstChild; child; child = child.nextSibling) {
        if (child.nodeType === 3) {
          dstParent.appendChild(document.createTextNode(child.nodeValue || ''));
          continue;
        }
        if (child.nodeType !== 1) continue;
        const tag = String(child.tagName || '').toLowerCase();
        if (DROP_SUBTREE_TAGS.has(tag)) continue;
        if (!SAFE_HTML_TAGS.has(tag)) {
          walk(child, dstParent);
          continue;
        }
        const safeEl = document.createElement(tag);
        if (child.hasAttribute('class')) {
          safeEl.setAttribute('class', child.getAttribute('class') || '');
        }
        if (child.hasAttribute('title')) {
          safeEl.setAttribute('title', child.getAttribute('title') || '');
        }
        if (child.hasAttribute('style')) {
          const styleVal = child.getAttribute('style') || '';
          if (styleVal && !UNSAFE_STYLE_RE.test(styleVal)) {
            safeEl.setAttribute('style', styleVal);
          }
        }
        if (tag === 'img') {
          const src = (child.getAttribute('src') || '').trim();
          if (SAFE_IMG_SRC_RE.test(src)) safeEl.setAttribute('src', src);
          if (child.hasAttribute('alt')) safeEl.setAttribute('alt', child.getAttribute('alt') || '');
          if (child.hasAttribute('width')) safeEl.setAttribute('width', child.getAttribute('width') || '');
          if (child.hasAttribute('height')) safeEl.setAttribute('height', child.getAttribute('height') || '');
        } else {
          walk(child, safeEl);
        }
        dstParent.appendChild(safeEl);
      }
    };
    if (doc.body) walk(doc.body, frag);
    return frag;
  };

  /** 通用贴纸覆盖（支持 emoji/文本/图片 URL/SVG）。 */
  const runSticker = (c) => {
    const cmd = c.cmd;
    const el = document.createElement('div');
    const size = Math.max(20, Math.min(240, Number(cmd.size) || 56));
    el.style.cssText =
      'position:fixed;left:' + c.pos.xPx + 'px;top:' + c.pos.yPx + 'px;' +
      'transform:translate(-50%,-50%);font-size:' + size + 'px;line-height:1;user-select:none;pointer-events:none;';
    if (typeof cmd.imageUrl === 'string' && SAFE_IMG_SRC_RE.test(cmd.imageUrl)) {
      const img = document.createElement('img');
      img.src = cmd.imageUrl;
      img.style.cssText = 'width:' + size + 'px;height:' + size + 'px;object-fit:contain;display:block;';
      el.appendChild(img);
    } else if (typeof cmd.svg === 'string' && cmd.svg.trim().startsWith('<svg')) {
      appendSafeSvgImage(
        el,
        cmd.svg,
        'width:' + size + 'px;height:' + size + 'px;object-fit:contain;display:block;',
        (fn) => c.addTimer(fn, c.ms + 120),
      );
    } else {
      el.textContent = typeof cmd.text === 'string' ? cmd.text : '✨';
    }
    c.addNode(el);
    const motion = cmd.motion || 'float';
    const kf = motion === 'bounce'
      ? [
          { opacity: 0, transform: 'translate(-50%,-50%) scale(0.4)' },
          { opacity: 1, transform: 'translate(-50%,-70%) scale(1.12)', offset: 0.3 },
          { opacity: 1, transform: 'translate(-50%,-50%) scale(0.96)', offset: 0.65 },
          { opacity: 0, transform: 'translate(-50%,-65%) scale(0.85)' },
        ]
      : motion === 'pulse'
        ? [
            { opacity: 0, transform: 'translate(-50%,-50%) scale(0.7)' },
            { opacity: 1, transform: 'translate(-50%,-50%) scale(1.15)', offset: 0.45 },
            { opacity: 0, transform: 'translate(-50%,-50%) scale(0.9)' },
          ]
        : [
            { opacity: 0, transform: 'translate(-50%,-35%) scale(0.65)' },
            { opacity: 1, transform: 'translate(-50%,-60%) scale(1.05)', offset: 0.25 },
            { opacity: 0, transform: 'translate(-50%,-115%) scale(0.9)' },
          ];
    if (typeof el.animate === 'function') {
      c.addAnim(el.animate(kf, { duration: c.ms, easing: 'cubic-bezier(0.22, 1, 0.36, 1)', fill: 'forwards' }));
    }
    c.addTimer(() => c.stopSelf(), c.ms + 40);
  };

  /** 自定义 SVG/HTML 覆盖层。 */
  const runCustomOverlay = (c) => {
    const cmd = c.cmd;
    const el = document.createElement('div');
    const w = Math.max(24, Math.min(600, Number(cmd.width) || 140));
    const h = Math.max(24, Math.min(600, Number(cmd.height) || 140));
    el.style.cssText =
      'position:fixed;left:' + c.pos.xPx + 'px;top:' + c.pos.yPx + 'px;' +
      'width:' + w + 'px;height:' + h + 'px;transform:translate(-50%,-50%);pointer-events:none;';
    if (typeof cmd.svg === 'string' && cmd.svg.trim().startsWith('<svg')) {
      appendSafeSvgImage(
        el,
        cmd.svg,
        'width:100%;height:100%;object-fit:contain;display:block;',
        (fn) => c.addTimer(fn, c.ms + 120),
      );
    } else if (typeof cmd.html === 'string' && cmd.html) {
      el.appendChild(sanitizeHtmlToFragment(cmd.html));
    }
    c.addNode(el);
    if (typeof el.animate === 'function') {
      c.addAnim(el.animate([{ opacity: 0 }, { opacity: 1, offset: 0.15 }, { opacity: 1, offset: 0.85 }, { opacity: 0 }], { duration: c.ms, fill: 'forwards' }));
    }
    c.addTimer(() => c.stopSelf(), c.ms + 40);
  };

  /** 桌宠本体 WAAPI 变换（零侵入上游渲染）。 */
  const runTransform = (c) => {
    const layer = c.layer;
    if (!layer || typeof layer.animate !== 'function') { c.stopSelf(); return; }
    const kind = String(c.cmd.kind || 'bounce');
    const intensity = Math.max(0.2, Math.min(3, Number(c.cmd.intensity) || 1));
    layer.style.transformOrigin = c.pos.xPx + 'px ' + c.pos.feetY + 'px';
    const d = 16 * intensity;
    let kf;
    switch (kind) {
      case 'shake':
        kf = [
          { transform: 'translateX(0)' },
          { transform: 'translateX(' + (-d) + 'px)', offset: 0.2 },
          { transform: 'translateX(' + d + 'px)', offset: 0.4 },
          { transform: 'translateX(' + (-d * 0.7) + 'px)', offset: 0.6 },
          { transform: 'translateX(' + (d * 0.5) + 'px)', offset: 0.8 },
          { transform: 'translateX(0)' },
        ];
        break;
      case 'spin':
        kf = [{ transform: 'rotate(0deg)' }, { transform: 'rotate(' + (360 * Math.round(intensity)) + 'deg)' }];
        break;
      case 'pulse':
        kf = [
          { transform: 'scale(1)' },
          { transform: 'scale(' + (1 + 0.14 * intensity) + ')', offset: 0.45 },
          { transform: 'scale(1)' },
        ];
        break;
      case 'wobble':
        kf = [
          { transform: 'rotate(0deg)' },
          { transform: 'rotate(' + (-10 * intensity) + 'deg)', offset: 0.25 },
          { transform: 'rotate(' + (10 * intensity) + 'deg)', offset: 0.55 },
          { transform: 'rotate(' + (-5 * intensity) + 'deg)', offset: 0.8 },
          { transform: 'rotate(0deg)' },
        ];
        break;
      case 'flip':
        kf = [{ transform: 'scaleX(1)' }, { transform: 'scaleX(-1)', offset: 0.5 }, { transform: 'scaleX(1)' }];
        break;
      case 'jump':
        kf = [
          { transform: 'translateY(0) scale(1,1)' },
          { transform: 'translateY(0) scale(1.12,0.88)', offset: 0.16 },
          { transform: 'translateY(' + (-38 * intensity) + 'px) scale(0.94,1.08)', offset: 0.48 },
          { transform: 'translateY(0) scale(1.08,0.92)', offset: 0.82 },
          { transform: 'translateY(0) scale(1,1)' },
        ];
        break;
      case 'glow': {
        const color = typeof c.cmd.color === 'string' ? c.cmd.color : 'rgba(125,211,252,0.95)';
        kf = [
          { filter: 'drop-shadow(0 0 0px ' + color + ')' },
          { filter: 'drop-shadow(0 0 ' + Math.round(18 * intensity) + 'px ' + color + ') brightness(1.25)', offset: 0.5 },
          { filter: 'drop-shadow(0 0 0px ' + color + ')' },
        ];
        break;
      }
      case 'bounce':
      default:
        kf = [
          { transform: 'scale(1,1)' },
          { transform: 'scale(1.12,0.86)', offset: 0.25 },
          { transform: 'scale(0.92,1.1)', offset: 0.58 },
          { transform: 'scale(1,1)' },
        ];
        break;
    }
    const iterations = Math.max(1, Math.min(10, Number(c.cmd.iterations) || 1));
    c.addAnim(layer.animate(kf, { duration: c.ms, iterations, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' }));
    c.addTimer(() => c.stopSelf(), c.ms * iterations + 40);
  };

  const extractScriptFilename = (scriptEl) => {
    if (!scriptEl) return null;
    const attr = scriptEl.getAttribute && scriptEl.getAttribute('data-fx-file');
    if (attr && attr.startsWith('effects/')) return attr.slice('effects/'.length);
    const src = typeof scriptEl.src === 'string' ? scriptEl.src : '';
    if (!src) return null;
    try {
      const u = new URL(src, window.location.href);
      const prefix = '/edge/effects/';
      if (u.pathname.startsWith(prefix)) {
        return decodeURIComponent(u.pathname.slice(prefix.length));
      }
    } catch { /* ignore */ }
    return null;
  };

  const invokeEffectDispose = (disposeFn) => {
    if (typeof disposeFn !== 'function') return;
    const glEng = core ? core.getEngine('webgl2') : null;
    let called = false;
    if (glEng && typeof glEng.getSlot === 'function') {
      for (const layerName of ['behind', 'front']) {
        const slot = glEng.getSlot(layerName);
        const glCtx = slot && typeof slot.getContext === 'function' ? slot.getContext() : null;
        if (glCtx) {
          called = true;
          try { disposeFn(glCtx); } catch { /* ignore */ }
        }
      }
    }
    if (!called) {
      try { disposeFn(null); } catch { /* ignore */ }
    }
  };

  const disposeEffectIdsForFile = (file) => {
    const ids = fileToIds.get(file);
    if (ids && ids.size > 0) {
      const disposedFns = new Set();
      for (const id of ids) {
        const prev = registry.get(id);
        if (prev && typeof prev.dispose === 'function' && !disposedFns.has(prev.dispose)) {
          disposedFns.add(prev.dispose);
          invokeEffectDispose(prev.dispose);
        }
        if (core) {
          for (const name of core.listEngines()) {
            const eng = core.getEngine(name);
            if (eng && typeof eng.releaseOwner === 'function') {
              try { eng.releaseOwner(id); } catch { /* ignore */ }
            }
          }
        }
        registry.delete(id);
        if (idToFile.get(id) === file) idToFile.delete(id);
      }
    }
    fileToIds.delete(file);
    const prefix = `/edge/effects/${encodeURIComponent(file)}`;
    for (const s of Array.from(document.querySelectorAll('script'))) {
      const attr = s.getAttribute('data-fx-file');
      const src = s.getAttribute('src') || '';
      if (attr === `effects/${file}` || src === prefix || src.startsWith(`${prefix}?`)) {
        try { s.remove(); } catch { /* ignore */ }
      }
    }
  };

  const applyHotChange = (change) => new Promise((resolve) => {
    const file = typeof change?.file === 'string' ? change.file.trim() : '';
    if (!file) { resolve(); return; }
    disposeEffectIdsForFile(file);
    if (change.op === 'remove') {
      resolve();
      return;
    }
    const ver = Number(change.version) || Date.now();
    const s = document.createElement('script');
    s.src = `/edge/effects/${encodeURIComponent(file)}?v=${encodeURIComponent(String(ver))}`;
    s.setAttribute('data-fx-file', `effects/${file}`);
    s.async = false;
    currentLoadingFile = file;
    const finish = () => {
      if (currentLoadingFile === file) currentLoadingFile = null;
      resolve();
    };
    s.onload = finish;
    s.onerror = finish;
    document.body.appendChild(s);
  });

  window.__coopanionRegisterEffect = (def) => {
    if (!def || typeof def.id !== 'string' || !def.id.trim() || typeof def.play !== 'function') return;
    const id = def.id.trim();
    const ownerFile = currentLoadingFile || extractScriptFilename(document.currentScript);
    const prev = registry.get(id);
    if (prev && prev !== def && typeof prev.dispose === 'function' && prev.dispose !== def.dispose) {
      invokeEffectDispose(prev.dispose);
    }
    if (prev && prev !== def && core) {
      for (const name of core.listEngines()) {
        const eng = core.getEngine(name);
        if (eng && typeof eng.releaseOwner === 'function') {
          try { eng.releaseOwner(id); } catch { /* ignore */ }
        }
      }
    }
    const prevFile = idToFile.get(id);
    if (prevFile && prevFile !== ownerFile) {
      const prevSet = fileToIds.get(prevFile);
      if (prevSet) prevSet.delete(id);
    }
    registry.set(id, def);
    if (def.shaders && typeof def.shaders === 'object' && core) {
      const glEng = core.getEngine('webgl2');
      if (glEng && typeof glEng.registerShaders === 'function') {
        glEng.registerShaders(id, def.shaders);
      }
    }
    if (def.images && typeof def.images === 'object' && core && typeof core.prewarmDeclaredImages === 'function') {
      core.prewarmDeclaredImages(def);
    }
    if (ownerFile) {
      idToFile.set(id, ownerFile);
      let set = fileToIds.get(ownerFile);
      if (!set) {
        set = new Set();
        fileToIds.set(ownerFile, set);
      }
      set.add(id);
    }
  };

  const dispatch = (cmd) => {
    if (!cmd || typeof cmd !== 'object') return;
    const op = String(cmd.op || 'preset');
    const ackId = typeof cmd.ackId === 'string' ? cmd.ackId : '';
    if (op === 'stop') { stop(String(cmd.id || '')); sendAck(ackId); return; }
    if (op === 'clear') { clear(); sendAck(ackId); return; }
    if (op === 'scene-upsert') { sceneScheduler?.upsertScene(cmd.scene || cmd); sendAck(ackId); return; }
    if (op === 'scene-patch') { sceneScheduler?.patchScene(cmd.sceneId, cmd.patch || cmd); sendAck(ackId); return; }
    if (op === 'scene-remove') { sceneScheduler?.removeScene(cmd.sceneId); sendAck(ackId); return; }
    if (op === 'scene-clear') { sceneScheduler?.clearScenes(cmd.ownerId); sendAck(ackId); return; }
    if (op === 'pet-absent') { core?.setPetAbsent?.(Boolean(cmd.absent)); sendAck(ackId); return; }
    if (op === 'pet-offset') { core?.setPetHostOffset?.(cmd.dx, cmd.dy); sendAck(ackId); return; }
    if (op === 'fx-debug') { sceneScheduler?.setDebug(Boolean(cmd.enabled)); sendAck(ackId); return; }

    const id = typeof cmd.id === 'string' && cmd.id.trim() ? cmd.id.trim() : 'fx_' + (++seq);
    const ms = Math.max(180, Math.min(60000, Number(cmd.durationMs) || 1400));
    const entry = createEntry(id, ackId);

    try {
      if (op === 'preset') {
        const key = String(cmd.preset || cmd.effectId || 'sparkle').trim();
        const def = key ? registry.get(key) : null;
        const playable = def ? resolvePlayableEffect(def) : null;
        if (playable) {
          const runPreset = (target, allowFallback) => {
            const glEng = core ? core.getEngine('webgl2') : null;
            const targetLayer = normalizeLayer(target.layer);
            const capOpt = target.capture && typeof target.capture === 'object' ? target.capture : null;
            const screenCaptureSpec = core && typeof core.resolveScreenCaptureSpec === 'function'
              ? core.resolveScreenCaptureSpec(target, 'fx')
              : null;
            const invokeWith = (assets) => {
              if (!active.has(id)) return;
              const isGl2 = normalizeRenderer(target.renderer) === 'webgl2';
              const ctx = makeContext(id, entry, cmd, ms, target.id, {
                __isGl2: isGl2,
                __targetLayer: targetLayer,
                ...(capOpt ? { __captureSpec: capOpt } : {}),
                ...(screenCaptureSpec ? { __screenCaptureSpec: screenCaptureSpec } : {}),
                ...(assets || {}),
              });
              target.play(ctx);
            };
            const onErr = () => {
              if (!allowFallback || !active.has(id)) return;
              const fb = resolvePlayableEffect(target, { forceFallback: true });
              if (fb) runPreset(fb, false);
              else runParticles(makeContext(id, entry, cmd, ms, id));
            };
            const imgCheck = core && typeof core.resolveDeclaredImagesSync === 'function'
              ? core.resolveDeclaredImagesSync(target, glEng)
              : { ready: true, images: null, textures: null, entries: [] };
            if (!target.capture && !screenCaptureSpec && imgCheck.ready) {
              try {
                invokeWith(imgCheck.images ? { images: imgCheck.images, textures: imgCheck.textures } : null);
              } catch { onErr(); }
              return;
            }
            void (async () => {
              try {
                const [cap, screenCap, imgRes] = await Promise.all([
                  target.capture && core ? core.capturePetBitmap(capOpt || {}) : Promise.resolve(null),
                  screenCaptureSpec && core && typeof core.captureScreenBackdrop === 'function'
                    ? core.captureScreenBackdrop(screenCaptureSpec)
                    : Promise.resolve(null),
                  !imgCheck.ready && core && typeof core.resolveDeclaredImagesAsync === 'function'
                    ? core.resolveDeclaredImagesAsync(target, imgCheck.entries, glEng)
                    : Promise.resolve(null),
                ]);
                if (!active.has(id)) {
                  if (cap) cap.close();
                  if (screenCap) screenCap.close();
                  return;
                }
                if (cap) entry.caps.push(cap);
                if (screenCap) entry.caps.push(screenCap);
                invokeWith({
                  petCap: cap || null,
                  screenCap: screenCap || null,
                  screenImage: screenCap ? screenCap.bitmap : null,
                  screenSize: screenCap ? { width: screenCap.width, height: screenCap.height } : null,
                  ...(imgCheck.images ? { images: imgCheck.images, textures: imgCheck.textures } : {}),
                  ...(imgRes ? { images: imgRes.images, textures: imgRes.textures } : {}),
                });
              } catch {
                onErr();
              }
            })();
          };
          runPreset(playable, true);
        } else {
          runParticles(makeContext(id, entry, cmd, ms, id));
        }
      } else if (op === 'particles') {
        runParticles(makeContext(id, entry, cmd, ms, id));
      } else if (op === 'sticker') {
        runSticker(makeContext(id, entry, cmd, ms, id));
      } else if (op === 'custom') {
        runCustomOverlay(makeContext(id, entry, cmd, ms, id));
      } else if (op === 'transform') {
        runTransform(makeContext(id, entry, cmd, ms, id));
      } else {
        stop(id);
      }
    } catch {
      stop(id);
    }
  };

  const sceneScheduler = core && typeof core.createSceneScheduler === 'function'
    ? core.createSceneScheduler((effectId) => {
        const entry = registry.get(effectId);
        if (!entry) return null;
        return Array.isArray(entry) ? entry[0] : entry;
      })
    : null;

  if (core && core.bus) {
    core.bus.onAction('fx', (cmd) => {
      if (cmd && cmd.cmd) {
        const fxPayload = cmd.cmd.wait ? { ...cmd.cmd, ackId: cmd.id } : cmd.cmd;
        dispatch(fxPayload);
        if (!cmd.cmd.wait) core.bus.ack(cmd.id);
      } else {
        core.bus.ack(cmd && cmd.id);
      }
    });
    core.bus.onHotChange('effects', applyHotChange);
  }

  window.__coopanionFx = {
    dispatch,
    stop,
    clear,
    applyHotChange,
    list: () => [...registry.keys()],
    capabilities: () => ({ ...(core && core.capabilities ? core.capabilities : (window.__coopanionRenderCapabilities || {})) }),
    upsertScene: (scene) => sceneScheduler ? sceneScheduler.upsertScene(scene) : false,
    patchScene: (sceneId, patch) => sceneScheduler ? sceneScheduler.patchScene(sceneId, patch) : false,
    removeScene: (sceneId) => sceneScheduler ? sceneScheduler.removeScene(sceneId) : false,
    clearScenes: (ownerId) => { sceneScheduler?.clearScenes(ownerId); },
    listScenes: () => sceneScheduler ? sceneScheduler.listScenes() : [],
    debug: (enabled) => sceneScheduler ? sceneScheduler.setDebug(enabled) : false,
    setPetAbsent: (absent) => core?.setPetAbsent ? core.setPetAbsent(absent) : false,
  };
})();
