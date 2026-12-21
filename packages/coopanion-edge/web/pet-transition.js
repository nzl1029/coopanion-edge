/* 传送特效调度器：基于 fx-core 与独立引擎（canvas2d / webgl2 / ...），专注传送编排、抽选降级与实时热注入 */
(() => {
  if (window.__coopanionEdgePetTransition) return;
  window.__coopanionEdgePetTransition = true;

  const core = window.__coopanionFxCore;
  if (!core) return;
  let easterEggEnabled = window.__coopanionFxEasterEgg !== false;

  const {
    utils,
    normalizeRenderer,
    normalizeLayer,
    isRendererSupported,
    getEngine,
    getSlot,
    listEngines,
    getLayer,
    getBubble,
    getLastLayout,
    resolvePetPos,
    resolveHintPos,
    resolvePos,
    postFigure,
    stopWalk,
    placePet,
    levitatePet,
    dropPet,
    setMotionLock,
    setPetPose,
    resetPetPose,
    setPetFilter,
    setPetBlendMode,
    setRootPetOpacity,
    registerSvgFilter,
    clearSvgFilters,
    setPetMask,
    parseDeclaredImages,
    prewarmDeclaredImages,
    resolveDeclaredImagesSync,
    resolveDeclaredImagesAsync,
    waitNextFrameLayout,
    capturePetBitmap,
    samplePetPalette,
    getCachedPalette,
    hasCachedPalette,
    warmPaletteCache,
    releaseTrackedBitmaps,
    triggerAct,
    triggerSay,
    clearCueBubble,
    triggerSound,
    assetUrl,
    loadImage,
    getCachedImage,
    invalidateAssetCache,
  } = core;

  const registry = new Map();
  const fileToIds = new Map();
  const idToFile = new Map();
  let currentLoadingFile = null;
  let pendingHotChanges = [];
  let hotFlushRunning = false;

  const COOLDOWN_STORAGE_KEY = 'coopanion_transition_cooldowns_v1';
  const lastPlayedAt = new Map();
  try {
    const raw = window.localStorage && window.localStorage.getItem(COOLDOWN_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        for (const [k, v] of Object.entries(parsed)) {
          if (typeof v === 'number' && Number.isFinite(v) && v > 0) lastPlayedAt.set(k, v);
        }
      }
    }
  } catch { /* ignore storage read errors */ }

  const recordPlayedAt = (id, ts = Date.now()) => {
    if (!id) return;
    lastPlayedAt.set(id, ts);
    try {
      if (window.localStorage) {
        const obj = {};
        for (const [k, v] of lastPlayedAt.entries()) obj[k] = v;
        window.localStorage.setItem(COOLDOWN_STORAGE_KEY, JSON.stringify(obj));
      }
    } catch { /* ignore storage write errors */ }
  };

  let activeTimer = null;
  let startDelayTimer = null;
  let waitLandTimer = null;
  let cueTimers = [];
  let previewChainTimer = null;
  let activeAnims = [];
  let activeTransientTextures = [];
  let activeTransientBitmaps = [];
  let playSeq = 0;
  let commandSeq = 0;
  let serialPerchPending = false;
  let activeEffect = null;

  const getFallbackIds = (eff) => {
    if (!eff || !eff.fallbackEffectId) return [];
    if (typeof eff.fallbackEffectId === 'string') {
      const id = eff.fallbackEffectId.trim();
      return id ? [id] : [];
    }
    if (Array.isArray(eff.fallbackEffectId)) {
      return eff.fallbackEffectId
        .map((x) => (typeof x === 'string' ? x.trim() : ''))
        .filter(Boolean);
    }
    return [];
  };

  const resolvePlayableEffect = (eff, opts = {}) => {
    if (!eff) return null;
    const visited = opts.visited || new Set();
    if (visited.has(eff.id)) return null;
    visited.add(eff.id);
    if (!opts.forceFallback && isRendererSupported(eff.renderer)) {
      return eff;
    }
    for (const fbId of getFallbackIds(eff)) {
      if (visited.has(fbId)) continue;
      const candidate = registry.get(fbId);
      if (!candidate) continue;
      const resolved = resolvePlayableEffect(candidate, { visited });
      if (resolved) return resolved;
    }
    return null;
  };

  const isEffectPlayable = (eff) => Boolean(resolvePlayableEffect(eff));

  const clearPrehideStyle = () => {
    const pre = document.getElementById('coopanion-edge-prehide');
    if (pre) {
      pre.remove();
      return true;
    }
    return false;
  };

  const stopEngines = () => {
    if (core.scheduler && typeof core.scheduler.cancelOwner === 'function') {
      core.scheduler.cancelOwner('__transition__');
    }
  };

  const clearCueTimers = () => {
    for (const t of cueTimers) clearTimeout(t);
    cueTimers = [];
    if (previewChainTimer) { clearTimeout(previewChainTimer); previewChainTimer = null; }
  };

  const setPetOpacityVar = (v) => {
    if (typeof setRootPetOpacity === 'function') setRootPetOpacity(v);
  };

  const stopAnims = () => {
    if (startDelayTimer) { clearTimeout(startDelayTimer); startDelayTimer = null; }
    if (waitLandTimer) { clearInterval(waitLandTimer); waitLandTimer = null; }
    clearCueTimers();
    for (const a of activeAnims) {
      try { a.cancel(); } catch { /* ignore */ }
    }
    activeAnims = [];
  };

  const scheduleCues = (eff, kind, ms, pos, audioCfg) => {
    if (!eff || !eff.cues || !Array.isArray(eff.cues[kind])) return;
    for (const cue of eff.cues[kind]) {
      if (!cue || typeof cue !== 'object') continue;
      const delay = typeof cue.atMs === 'number' && Number.isFinite(cue.atMs)
        ? Math.max(0, Math.round(cue.atMs))
        : Math.max(0, Math.round(utils.clamp01(Number(cue.at) || 0) * ms));
      const runCue = () => {
        if (cue.actions) triggerAct(cue.actions);
        if (cue.say) triggerSay(cue.say, pos, cue.sayMs);
        if (cue.sound) triggerSound(cue.sound, cue.soundVolume ?? 1, audioCfg);
      };
      if (delay <= 0) {
        runCue();
      } else {
        cueTimers.push(setTimeout(runCue, delay));
      }
    }
  };

  const releaseTransientTextures = () => {
    for (const tex of activeTransientTextures) {
      try { if (tex && typeof tex.destroy === 'function') tex.destroy(); } catch { /* ignore */ }
    }
    activeTransientTextures = [];
    for (const bm of activeTransientBitmaps) {
      try { if (bm && typeof bm.close === 'function') bm.close(); } catch { /* ignore */ }
    }
    activeTransientBitmaps = [];
  };

  const cleanupActiveEffect = (forceCanvas = false) => {
    playSeq += 1;
    if (activeEffect && typeof activeEffect.cleanup === 'function') {
      try { activeEffect.cleanup(); } catch { /* ignore */ }
    }
    setMotionLock(false);
    resetPetPose();
    if (typeof setPetFilter === 'function') setPetFilter(null);
    if (typeof setPetBlendMode === 'function') setPetBlendMode(null);
    if (typeof clearSvgFilters === 'function') clearSvgFilters('__transition__');
    setPetMask(null);
    if (forceCanvas) {
      releaseTransientTextures();
      releaseTrackedBitmaps();
      stopEngines();
    }
  };

  const bus = core.bus;
  const ack = (...args) => bus && bus.ack(...args);
  const flushHotChangesSoon = () => { if (bus) bus.flushHotChangesSoon(); };

  const matchesAppearance = (eff, appearance) => {
    if (!eff || !eff.match) return true;
    const app = appearance && typeof appearance === 'object'
      ? { figure: String(appearance.figure || ''), look: (appearance.look && typeof appearance.look === 'object' ? appearance.look : {}) }
      : { figure: '', look: {} };
    if (typeof eff.match === 'function') {
      try { return Boolean(eff.match(app)); } catch { return false; }
    }
    const m = eff.match;
    if (m.figure !== undefined) {
      const allowedFigs = Array.isArray(m.figure) ? m.figure : [m.figure];
      if (!allowedFigs.some((f) => String(f).toLowerCase() === app.figure.toLowerCase())) return false;
    }
    if (m.look && typeof m.look === 'object') {
      for (const [k, expected] of Object.entries(m.look)) {
        const actual = app.look[k];
        if (Array.isArray(expected)) {
          if (!expected.some((v) => v === actual)) return false;
        } else if (actual !== expected) {
          return false;
        }
      }
    }
    if (typeof m.predicate === 'function') {
      try { return Boolean(m.predicate(app)); } catch { return false; }
    }
    return true;
  };

  const pickEffect = (scene, explicitId, opts = {}) => {
    if (typeof explicitId === 'string' && explicitId.trim() && registry.has(explicitId.trim())) {
      const chosen = registry.get(explicitId.trim());
      if (!Array.isArray(opts.allowedIds) || opts.allowedIds.includes(chosen.id)) {
        return chosen;
      }
    }
    const allowedSet = Array.isArray(opts.allowedIds) && opts.allowedIds.length > 0 ? new Set(opts.allowedIds) : null;
    const baseCandidates = [...registry.values()].filter((e) => {
      if (allowedSet && !allowedSet.has(e.id)) return false;
      if (!easterEggEnabled && e.easterEgg === true) return false;
      if (Array.isArray(e.scenes) && e.scenes.length > 0 && !e.scenes.includes(scene)) return false;
      if (!isEffectPlayable(e)) return false;
      if (!matchesAppearance(e, opts.appearance)) return false;
      return (Number(e.weight) || 0) > 0;
    });
    if (baseCandidates.length === 0) {
      const nonEgg = [...registry.values()].find((e) => (easterEggEnabled || e.easterEgg !== true) && isEffectPlayable(e));
      return nonEgg || [...registry.values()].find((e) => isEffectPlayable(e)) || [...registry.values()][0] || null;
    }
    const now = Date.now();
    const cooled = baseCandidates.filter((e) => {
      const cd = Number(e.cooldownMs) || 0;
      if (cd <= 0) return true;
      const last = lastPlayedAt.get(e.id) || 0;
      return now - last >= cd;
    });
    const candidates = cooled.length > 0 ? cooled : baseCandidates;
    const total = candidates.reduce((s, e) => s + (Number(e.weight) || 0), 0);
    let r = Math.random() * total;
    for (const c of candidates) {
      r -= Number(c.weight) || 0;
      if (r <= 0) return c;
    }
    return candidates[candidates.length - 1];
  };

  const resolveDurationMs = (eff, cmd, pos, toPos, fallbackMs = 480) => {
    const explicitMs = Number(cmd.durationMs);
    const baseMs = Number.isFinite(explicitMs) && explicitMs > 0
      ? explicitMs
      : (eff && typeof eff.durationMs === 'number' && Number.isFinite(eff.durationMs) && eff.durationMs > 0
          ? eff.durationMs
          : fallbackMs);
    let computed = baseMs;
    if (eff && typeof eff.calcDuration === 'function') {
      try {
        const res = Number(eff.calcDuration(pos, toPos, baseMs, cmd));
        if (Number.isFinite(res) && res > 0) computed = res;
      } catch { /* ignore */ }
    } else if (toPos && pos && eff && typeof eff.speedPxPerSec === 'number' && eff.speedPxPerSec > 0) {
      const dist = Math.hypot(toPos.xPx - pos.xPx, toPos.centerY - pos.centerY);
      const arcFactor = typeof eff.arcFactor === 'number' && eff.arcFactor > 0 ? eff.arcFactor : 1.12;
      const minMs = typeof eff.minMs === 'number' && eff.minMs > 0 ? eff.minMs : 280;
      const maxMs = typeof eff.maxMs === 'number' && eff.maxMs > 0 ? eff.maxMs : 2400;
      computed = Math.max(minMs, Math.min(maxMs, ((dist * arcFactor) / eff.speedPxPerSec) * 1000));
    }
    const globalMax = eff && typeof eff.maxDurationMs === 'number' && eff.maxDurationMs > 0
      ? Math.min(60000, eff.maxDurationMs)
      : 60000;
    return Math.round(Math.max(220, Math.min(globalMax, computed)));
  };

  const makeCtx = (cmd, ms, pos, toPos, scene, ownerEffectId = '', onFirstRaf = null, extraCtx = null) => {
    const audioCfg = cmd.audio && typeof cmd.audio === 'object' ? cmd.audio : null;
    const appearance = cmd.appearance && typeof cmd.appearance === 'object'
      ? cmd.appearance
      : { figure: '', look: {} };
    const petPos = resolvePetPos();
    const hintPos = resolveHintPos(cmd, false);
    const glEng = getEngine('webgl2');
    const defaultLayer = normalizeLayer(activeEffect && activeEffect.layer);
    const defaultEngine = activeEffect && normalizeRenderer(activeEffect.renderer) === 'webgl2' ? 'webgl2' : '2d';
    const loopToken = playSeq;
    let passSubSeq = 0;
    let rafNotified = false;
    const notifyFirstFrame = () => {
      if (!rafNotified && typeof onFirstRaf === 'function') {
        rafNotified = true;
        try { onFirstRaf(); } catch { /* ignore */ }
      }
    };
    const submitPass = (spec) => {
      if (!core.scheduler || !spec || typeof spec.render !== 'function') return () => {};
      const passId = typeof spec.id === 'string' && spec.id ? spec.id : `__transition__:p${++passSubSeq}`;
      const userFirst = typeof spec.onFirstFrame === 'function' ? spec.onFirstFrame : null;
      return core.scheduler.submitPass({
        ...spec,
        id: passId,
        ownerId: '__transition__',
        surface: 'fx',
        engine: normalizeRenderer(spec.engine || defaultEngine),
        layer: normalizeLayer(spec.layer || defaultLayer),
        durationMs: spec.durationMs !== undefined ? spec.durationMs : ms,
        isAlive: () => loopToken === playSeq,
        onFirstFrame: () => {
          notifyFirstFrame();
          if (userFirst) userFirst();
        },
      });
    };
    const submitLogic = (spec) => {
      if (!core.scheduler || !spec || typeof spec.tick !== 'function') return () => {};
      const logicId = typeof spec.id === 'string' && spec.id ? spec.id : `__transition__:l${++passSubSeq}`;
      const userFirst = typeof spec.onFirstFrame === 'function' ? spec.onFirstFrame : null;
      return core.scheduler.submitLogic({
        ...spec,
        id: logicId,
        ownerId: '__transition__',
        durationMs: spec.durationMs !== undefined ? spec.durationMs : ms,
        isAlive: () => loopToken === playSeq,
        onFirstFrame: () => {
          notifyFirstFrame();
          if (userFirst) userFirst();
        },
      });
    };
    const createTexture = (gl, bitmap, opts = {}) => {
      if (!gl || !bitmap || !glEng || !glEng.utils || typeof glEng.utils.createTextureFromBitmap !== 'function') return null;
      const tex = glEng.utils.createTextureFromBitmap(gl, bitmap, opts);
      if (tex) activeTransientTextures.push(tex);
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
      cmd,
      params: cmd.params && typeof cmd.params === 'object' ? cmd.params : {},
      ms,
      pos,
      petPos,
      hintPos,
      toPos,
      appearance,
      layer: getLayer(),
      bubble: getBubble(),
      scene,
      utils,
      glUtils: glEng ? glEng.utils : null,
      getEngine,
      getSlot: (engineName, targetLayer) => (typeof getSlot === 'function' ? getSlot(engineName || defaultEngine, targetLayer || defaultLayer) : null),
      getPrograms: (targetLayer) => (glEng && typeof glEng.getPrograms === 'function' ? glEng.getPrograms(ownerEffectId, targetLayer || defaultLayer) : null),
      createTexture,
      getPetTex,
      getScreenTex,
      act: (actions) => triggerAct(actions),
      say: (textOrList, sayMs) => triggerSay(textOrList, pos, sayMs),
      playSound: (soundRef, volumeScale) => triggerSound(soundRef, volumeScale, audioCfg),
      assetUrl: (ref) => (assetUrl ? assetUrl(ref) : ''),
      loadImage: (ref, opts) => (loadImage ? loadImage(ref, opts) : Promise.resolve(null)),
      images: Object.create(null),
      textures: Object.create(null),
      getLivePos: () => resolvePetPos(),
      stopWalk,
      placePet,
      levitatePet,
      dropPet,
      setMotionLock: (on) => setMotionLock(Boolean(on), ms),
      setPetPose: (pose) => setPetPose(pose),
      setPetFilter: (filterStr) => { if (typeof setPetFilter === 'function') setPetFilter(filterStr); },
      setPetBlendMode: (mode) => { if (typeof setPetBlendMode === 'function') setPetBlendMode(mode); },
      registerSvgFilter: (id, innerMarkup, attrs) => (typeof registerSvgFilter === 'function' ? registerSvgFilter(id, innerMarkup, attrs, '__transition__') : null),
      setPetMask: (spec) => setPetMask(spec),
      capturePetBitmap: (opts) => capturePetBitmap(opts),
      captureScreenBackdrop: (opts) => captureScreenBackdrop(opts),
      samplePetPalette: (opts) => samplePetPalette(
        typeof opts === 'number'
          ? { maxColors: opts, appearance }
          : { appearance, ...(opts && typeof opts === 'object' ? opts : {}) },
      ),
      palette: getCachedPalette ? getCachedPalette(appearance) : null,
      petCap: null,
      screenCap: null,
      screenImage: null,
      screenSize: null,
      addAnim: (a) => {
        if (a) activeAnims.push(a);
        notifyFirstFrame();
        return a;
      },
      ownGL: (res, targetLayer) => (glEng && typeof glEng.own === 'function' ? glEng.own(ownerEffectId, res, targetLayer || defaultLayer) : res),
      submitPass,
      submitLogic,
      ...(extraCtx || {}),
    };
  };

  /** 为单段同屏演出（playPerch）创建落位提交器：触发底层切至终点坐标与形态，等待渲染回帧后返回真实落位信息。 */
  const createPerchCommitter = (cmd, fromPos, toPos) => {
    let committed = false;
    let commitPromise = null;
    const fromFacing = fromPos && (fromPos.facing === -1 || fromPos.facing === 1) ? fromPos.facing : 1;
    const fromForm = (fromPos && typeof fromPos.form === 'string' && fromPos.form) || 'stand';
    const commitPerch = () => {
      if (commitPromise) return commitPromise;
      committed = true;
      commitPromise = (async () => {
        const seq = Number(cmd && cmd.seq) || 0;
        if (seq > 0) {
          postFigure({ t: 'set', state: { perchFxDone: { phase: 'commit', seq } } });
        } else if (toPos) {
          placePet(toPos.xPx, toPos.feetY, toPos.facing);
        }
        /* 等角色**真的**站到落点上再返回。
         *
         * 特效拿这次返回的 `pos` 当新锚点重算层位移：如果这里返回的还是旧坐标，
         * 特效会继续按"人还在原处"的偏移带着人走 —— 人先被带到 b 之外一大截、
         * 再随着收尾慢慢退回 b。实测 1× 会多冲 300+px。
         * 所以这里盯到位置对上为止（形象在 air/drag 时会拒 place，给足时间）。 */
        const expectDist = (toPos && fromPos)
          ? Math.hypot(toPos.xPx - fromPos.xPx, toPos.feetY - fromPos.feetY)
          : 0;
        const expectedForm = toPos && typeof toPos.form === 'string' ? toPos.form : '';
        const isLiveAtTarget = (p) => {
          if (!p || !p.hasLayout) return false;
          if (!toPos || expectDist <= 24) return true;
          const distToEnd = Math.hypot(p.xPx - toPos.xPx, p.feetY - toPos.feetY);
          const distToStart = fromPos ? Math.hypot(p.xPx - fromPos.xPx, p.feetY - fromPos.feetY) : Infinity;
          if (distToEnd <= Math.max(48, expectDist * 0.45) && distToEnd < distToStart) return true;
          if (expectedForm && expectedForm !== fromForm && p.form === expectedForm && distToEnd < distToStart) return true;
          return false;
        };
        const deadline = performance.now() + (seq > 0 ? 220 : 480);
        let live = resolvePetPos();
        if (seq > 0) {
          // 等待底层真正应用 commit 后的回帧，避免拿到 commit 发出前仍在路上的旧帧（起点坐标）
          while (performance.now() < deadline) {
            const remain = Math.max(24, Math.round(deadline - performance.now()));
            await waitNextFrameLayout(remain);
            live = resolvePetPos();
            if (isLiveAtTarget(live)) break;
          }
          await new Promise((r) => requestAnimationFrame(r));
          live = resolvePetPos();
        } else {
          while (toPos && performance.now() < deadline
            && Math.abs(live.xPx - toPos.xPx) > 24) {
            await new Promise((r) => requestAnimationFrame(r));
            live = resolvePetPos();
            if (Math.abs(live.xPx - toPos.xPx) > 24 && performance.now() > deadline - 240) {
              placePet(toPos.xPx, toPos.feetY, toPos.facing); // 被拒过一次的话再补一发
            }
          }
          await waitNextFrameLayout(180);
          await new Promise((r) => requestAnimationFrame(r));
          live = resolvePetPos();
        }
        const finalPos = isLiveAtTarget(live) ? live : (toPos || live);
        const facing = finalPos.facing === -1 || finalPos.facing === 1 ? finalPos.facing : fromFacing;
        const toForm = (toPos && typeof toPos.form === 'string' && toPos.form && toPos.form !== fromForm)
          ? toPos.form
          : (finalPos.form || fromForm);
        const formChanged = Boolean(
          (toPos && typeof toPos.formChanged === 'boolean' && toPos.formChanged)
          || toForm !== fromForm,
        );
        const facingChanged = facing !== fromFacing;
        const tiltDeg = typeof finalPos.tiltDeg === 'number'
          ? finalPos.tiltDeg
          : (toForm === 'hang_left' ? 28 : toForm === 'hang_right' ? -28 : 0);
        return {
          pos: finalPos,
          facing,
          facingChanged,
          formChanged,
          fromForm,
          toForm,
          tiltDeg,
        };
      })();
      return commitPromise;
    };
    return { commitPerch, isCommitted: () => committed };
  };

  /**
   * 校准收尾定时器：异步特效在抓帧（capturePetBitmap）、取色、着色器编译或浮空就位阶段会耗时数十至数百毫秒，
   * 真正开始渲染第 1 帧（首次调用 c.setRaf）时才记录 t0 = performance.now()。
   * 初始先设宽裕准备期兜底（ms + max(1200, padMs)），首次 setRaf 时立刻重校准为 ms + padMs，
   * 并同步触发首帧回调（如 cues 调度），保证同步特效零额外延迟、异步特效也能完整播足 100% 不被腰斩。
   */
  const armCalibratedTimer = (ms, padMs, onDone, onStart = null) => {
    let done = false;
    let calibrated = false;
    const fire = () => {
      if (done) return;
      done = true;
      activeTimer = null;
      onDone();
    };
    if (activeTimer) { clearTimeout(activeTimer); activeTimer = null; }
    activeTimer = setTimeout(fire, ms + Math.max(1200, padMs));
    return {
      onFirstRaf: (resolvedEff) => {
        if (done || calibrated) return;
        calibrated = true;
        if (activeTimer) clearTimeout(activeTimer);
        activeTimer = setTimeout(fire, ms + padMs);
        if (typeof onStart === 'function') {
          try { onStart(resolvedEff); } catch { /* ignore */ }
        }
      },
    };
  };

  /** 解析声明式抓帧配置（capture: true | 'out' | 'in' | 'perch' | 'both' | 'all' | { out?, in?, perch? }）。 */
  const resolveCaptureSpec = (eff, methodName) => {
    if (!eff || !eff.capture) return null;
    const phase = methodName === 'playIn' ? 'in' : methodName === 'playPerch' ? 'perch' : 'out';
    const raw = eff.capture;
    let phaseOpt = null;
    if (raw === true) {
      phaseOpt = phase === 'in' ? null : {};
    } else if (typeof raw === 'string') {
      const s = raw.trim().toLowerCase();
      if (s === 'all' || s === phase || (s === 'both' && (phase === 'out' || phase === 'in'))) {
        phaseOpt = {};
      }
    } else if (typeof raw === 'object') {
      const hasPhaseKeys = ('out' in raw) || ('in' in raw) || ('perch' in raw);
      if (hasPhaseKeys) {
        const v = raw[phase];
        if (v === true) phaseOpt = {};
        else if (v && typeof v === 'object') phaseOpt = v;
      } else if (phase !== 'in') {
        phaseOpt = raw;
      }
    }
    if (!phaseOpt) return null;
    return {
      padRatio: typeof phaseOpt.padRatio === 'number' ? phaseOpt.padRatio : 0.25,
      maxDim: typeof phaseOpt.maxDim === 'number' ? phaseOpt.maxDim : 512,
      fullFrame: Boolean(phaseOpt.fullFrame),
      timeoutMs: typeof phaseOpt.timeoutMs === 'number' ? phaseOpt.timeoutMs : 360,
      nearest: Boolean(phaseOpt.nearest),
      flipY: Boolean(phaseOpt.flipY),
      premultiplyAlpha: phaseOpt.premultiplyAlpha !== false,
    };
  };

  const resolveScreenCaptureSpec = (eff, methodName) =>
    typeof core.resolveScreenCaptureSpec === 'function'
      ? core.resolveScreenCaptureSpec(eff, methodName)
      : null;

  const captureScreenBackdrop = (opts) =>
    typeof core.captureScreenBackdrop === 'function'
      ? core.captureScreenBackdrop(opts)
      : Promise.resolve(null);

  const pendingPrepares = new Map(); // transferId -> Promise

  const startBackgroundPrepare = (transferId, eff, phase, appearance) => {
    if (!eff || typeof core.prepareEffectResources !== 'function') return null;
    const playable = resolvePlayableEffect(eff);
    if (!playable) return null;
    const key = typeof transferId === 'string' && transferId ? transferId : '';
    const task = core.prepareEffectResources(playable, {
      phase,
      transferId: key,
      appearance,
      glEng: getEngine('webgl2'),
    }).catch(() => ({ prepared: false })).finally(() => {
      if (key && pendingPrepares.get(key) === task) pendingPrepares.delete(key);
    });
    if (key) pendingPrepares.set(key, task);
    return task;
  };

  const invokeEffectPlay = (eff, methodName, cmd, ms, pos, toPos, scene, onFirstRaf = null, extraCtx = null) => {
    const outerTransferId = cmd && typeof cmd.transferId === 'string' ? cmd.transferId : '';
    if (!eff) return null;
    const primary = resolvePlayableEffect(eff);
    if (!primary || typeof primary[methodName] !== 'function') return primary;

    const runOne = (target, allowFallback) => {
      activeEffect = target;
      const token = ++playSeq;
      const wasOverlayVisibleBeforePlayIn = methodName === 'playIn'
        && typeof core.isOverlayAlreadyHidden === 'function'
        && !core.isOverlayAlreadyHidden();
      if (methodName === 'playIn') {
        const curLayer = getLayer();
        if (curLayer) curLayer.style.opacity = '0';
        setPetOpacityVar('0');
      }
      const effPos = target.coordMode === 'hint' ? resolvePos(cmd, false, 'hint') : pos;
      if (target.lockMotion) setMotionLock(true, ms + 1200);
      const glEng = getEngine('webgl2');
      const appearance = cmd.appearance && typeof cmd.appearance === 'object' ? cmd.appearance : null;
      const captureSpec = resolveCaptureSpec(target, methodName);
      const screenCaptureSpec = resolveScreenCaptureSpec(target, methodName);
      const phaseName = methodName === 'playIn' ? 'in' : methodName === 'playPerch' ? 'perch' : 'out';
      const transferId = outerTransferId;
      const inFlightPrepare = transferId ? pendingPrepares.get(transferId) : null;
      const imgCheck = resolveDeclaredImagesSync(target, glEng);
      const preCapturedScreen = !inFlightPrepare && screenCaptureSpec && typeof core.consumePreparedScreenSnap === 'function'
        ? core.consumePreparedScreenSnap(transferId, target.id, phaseName, screenCaptureSpec.key)
        : null;

      const launchWithAssets = (assets) => {
        if (token !== playSeq) return;
        const mergedExtra = {
          ...(extraCtx || {}),
          ...(captureSpec ? { __captureSpec: captureSpec } : {}),
          ...(screenCaptureSpec ? { __screenCaptureSpec: screenCaptureSpec } : {}),
          ...(imgCheck.images ? { images: imgCheck.images } : {}),
          ...(imgCheck.textures ? { textures: imgCheck.textures } : {}),
          ...(assets || {}),
        };
        const ctx = makeCtx(cmd, ms, effPos, toPos, scene, target.id, () => {
          if (typeof onFirstRaf === 'function') onFirstRaf(target);
        }, mergedExtra);
        target[methodName](ctx);
      };

      const handleFail = () => {
        if (!allowFallback || token !== playSeq) return;
        cleanupActiveEffect(true);
        const fb = resolvePlayableEffect(target, { forceFallback: true });
        if (fb && typeof fb[methodName] === 'function') {
          runOne(fb, false);
        }
      };

      const canSyncLaunch = !captureSpec && !inFlightPrepare && imgCheck.ready
        && (!screenCaptureSpec || Boolean(preCapturedScreen));
      if (canSyncLaunch) {
        try {
          let syncAssets = null;
          if (preCapturedScreen && preCapturedScreen.bitmap) {
            activeTransientBitmaps.push(preCapturedScreen.bitmap);
            syncAssets = {
              screenCap: preCapturedScreen,
              screenImage: preCapturedScreen.bitmap,
              screenSize: { width: preCapturedScreen.width, height: preCapturedScreen.height },
            };
          }
          launchWithAssets(syncAssets);
        } catch (err) {
          console.warn('[pet-transition] launch failed:', target && target.id, err);
          handleFail();
        }
        return;
      }

      void (async () => {
        try {
          if (inFlightPrepare) {
            await inFlightPrepare.catch(() => null);
            if (token !== playSeq) return;
          }
          const hitScreen = preCapturedScreen || (
            screenCaptureSpec && typeof core.consumePreparedScreenSnap === 'function'
              ? core.consumePreparedScreenSnap(transferId, target.id, phaseName, screenCaptureSpec.key)
              : null
          );
          const refreshedImg = imgCheck.ready ? imgCheck : resolveDeclaredImagesSync(target, glEng);
          if (captureSpec && extraCtx && extraCtx.__waitCaptureFrame) {
            await waitNextFrameLayout(90);
            if (token !== playSeq) return;
            await new Promise((r) => requestAnimationFrame(r));
            if (token !== playSeq) return;
          }
          const [cap, screenCap, imgRes] = await Promise.all([
            captureSpec ? capturePetBitmap(captureSpec) : Promise.resolve(null),
            hitScreen
              ? Promise.resolve(hitScreen)
              : (screenCaptureSpec
                ? captureScreenBackdrop(wasOverlayVisibleBeforePlayIn ? { ...screenCaptureSpec, forceWaitDomHide: true } : screenCaptureSpec)
                : Promise.resolve(null)),
            refreshedImg.ready ? Promise.resolve(null) : resolveDeclaredImagesAsync(target, refreshedImg.entries, glEng),
          ]);
          if (token !== playSeq) {
            if (cap) cap.close();
            if (screenCap) screenCap.close();
            return;
          }
          if (screenCap && screenCap.bitmap) {
            activeTransientBitmaps.push(screenCap.bitmap);
          }
          let palette = getCachedPalette ? getCachedPalette(appearance) : null;
          if (cap && cap.bitmap && hasCachedPalette && !hasCachedPalette(appearance)) {
            palette = await samplePetPalette({ maxColors: 5, bitmap: cap.bitmap, appearance });
          }
          if (token !== playSeq) {
            if (cap) cap.close();
            return;
          }
          launchWithAssets({
            petCap: cap || null,
            screenCap: screenCap || null,
            screenImage: screenCap ? screenCap.bitmap : null,
            screenSize: screenCap ? { width: screenCap.width, height: screenCap.height } : null,
            palette,
            ...(refreshedImg.images ? { images: refreshedImg.images, textures: refreshedImg.textures } : {}),
            ...(imgRes ? { images: imgRes.images, textures: imgRes.textures } : {}),
          });
        } catch (err) {
          console.warn('[pet-transition] launch failed:', target && target.id, err);
          handleFail();
        }
      })();
    };

    runOne(primary, true);
    return primary;
  };

  const applyCommand = (cmd) => {
    const layer = getLayer();
    const bubble = getBubble();
    if (activeTimer) { clearTimeout(activeTimer); activeTimer = null; }
    stopAnims();

    if (cmd.action === 'reset') {
      commandSeq += 1;
      serialPerchPending = false;
      if (typeof core.clearPreparedScreenSnap === 'function') core.clearPreparedScreenSnap();
      clearPrehideStyle();
      clearCueBubble();
      cleanupActiveEffect(true);
      activeEffect = null;
      if (layer) {
        layer.style.transformOrigin = '';
        layer.style.opacity = '';
        layer.style.transform = '';
        layer.style.filter = '';
        layer.style.maskImage = '';
        layer.style.webkitMaskImage = '';
      }
      if (bubble) bubble.style.opacity = '';
      setPetOpacityVar(null);
      ack(cmd.id);
      flushHotChangesSoon();
      return;
    }

    if (cmd.action === 'select-effect') {
      const scene = typeof cmd.scene === 'string' ? cmd.scene : 'transfer';
      const eff = pickEffect(scene, cmd.effectId, {
        allowedIds: Array.isArray(cmd.peerEffectIds) ? cmd.peerEffectIds : undefined,
        appearance: cmd.appearance,
      });
      const pos = resolvePos(cmd, false);
      const dur = eff ? resolveDurationMs(eff, cmd, pos, null, 480) : 480;
      ack(cmd.id, pos, eff ? eff.id : undefined, dur, {
        syncMode: eff && eff.syncMode === 'parallel' ? 'parallel' : 'serial',
        prepareTimeoutMs: eff && typeof eff.prepareTimeoutMs === 'number' ? eff.prepareTimeoutMs : undefined,
      });
      // 融合源端后台预热：选定特效后 0 阻塞立即在后台预热 shaders/images/audio/palette/screenCapture(out)
      if (eff && typeof cmd.transferId === 'string' && cmd.transferId) {
        startBackgroundPrepare(cmd.transferId, eff, 'out', cmd.appearance);
      }
      return;
    }

    const runSerialPerch = (eff, cmdObj, startPos, targetPos, sceneName, audioConfig, padMs, onFinish) => {
      const myCmdSeq = commandSeq;
      const committer = createPerchCommitter(cmdObj, startPos, targetPos);
      const outMs = resolveDurationMs(eff, cmdObj, startPos, null, 480);
      let playedOut = eff;
      let outCuesStarted = false;
      const startOutCuesOnce = (resolvedEff) => {
        if (outCuesStarted) return;
        outCuesStarted = true;
        scheduleCues(resolvedEff || playedOut, 'out', outMs, startPos, audioConfig);
      };
      const outTimerCtl = armCalibratedTimer(outMs, padMs, () => {
        if (myCmdSeq !== commandSeq) return;
        cleanupActiveEffect(true);
        const curLayer = getLayer();
        if (curLayer) curLayer.style.opacity = '0';
        setPetOpacityVar('0');
        serialPerchPending = true;
        void (async () => {
          let landed = null;
          try {
            landed = await committer.commitPerch();
          } catch { /* ignore */ }
          serialPerchPending = false;
          if (myCmdSeq !== commandSeq) return;
          const inPos = (landed && landed.pos) || targetPos || startPos;
          const inMs = resolveDurationMs(eff, cmdObj, inPos, null, 500);
          let playedIn = eff;
          let inCuesStarted = false;
          const startInCuesOnce = (resolvedEff) => {
            if (inCuesStarted) return;
            inCuesStarted = true;
            scheduleCues(resolvedEff || playedIn, 'in', inMs, inPos, audioConfig);
          };
          const inTimerCtl = armCalibratedTimer(inMs, padMs, () => {
            if (myCmdSeq !== commandSeq) return;
            onFinish(inPos, playedIn || playedOut || eff, outMs + inMs);
          }, startInCuesOnce);
          playedIn = invokeEffectPlay(eff, 'playIn', cmdObj, inMs, inPos, null, sceneName, inTimerCtl.onFirstRaf) || eff;
        })();
      }, startOutCuesOnce);
      playedOut = invokeEffectPlay(eff, 'playOut', cmdObj, outMs, startPos, targetPos, sceneName, outTimerCtl.onFirstRaf) || eff;
    };

    if (cmd.action === 'preview') {
      commandSeq += 1;
      serialPerchPending = false;
      const mode = cmd.mode === 'out' || cmd.mode === 'in' ? cmd.mode : 'both';
      const scene = typeof cmd.scene === 'string' ? cmd.scene : 'transfer';
      const pos = resolvePos(cmd, false);
      const hasTo = typeof cmd.toX === 'number' || typeof cmd.toY === 'number';
      const toPos = hasTo ? resolvePos(cmd, true) : null;
      const eff = pickEffect(scene, cmd.effectId, { appearance: cmd.appearance });
      if (!eff) { ack(cmd.id); return; }
      const audioCfg = cmd.audio && typeof cmd.audio === 'object' ? cmd.audio : null;

      const restoreLayer = () => {
        stopAnims();
        cleanupActiveEffect(true);
        activeEffect = null;
        if (layer) {
          layer.style.transformOrigin = '';
          layer.style.opacity = '';
          layer.style.transform = '';
          layer.style.filter = '';
          layer.style.maskImage = '';
          layer.style.webkitMaskImage = '';
        }
        if (bubble) bubble.style.opacity = '';
        setPetOpacityVar(null);
      };

      const runPreviewIn = () => {
        const inMs = resolveDurationMs(eff, cmd, pos, null, 500);
        let played = eff;
        let cuesStarted = false;
        const startCuesOnce = (resolvedEff) => {
          if (cuesStarted) return;
          cuesStarted = true;
          scheduleCues(resolvedEff || played, 'in', inMs, pos, audioCfg);
        };
        const timerCtl = armCalibratedTimer(inMs, 60, () => {
          restoreLayer();
          ack(cmd.id, pos, played.id, inMs);
          flushHotChangesSoon();
        }, startCuesOnce);
        played = invokeEffectPlay(eff, 'playIn', cmd, inMs, pos, toPos, scene, timerCtl.onFirstRaf) || eff;
      };

      if (mode === 'both' && scene === 'perch' && toPos) {
        const playable = resolvePlayableEffect(eff);
        if (playable && typeof playable.playPerch === 'function') {
          const perchMs = resolveDurationMs(playable, cmd, pos, toPos, 780);
          const committer = createPerchCommitter(cmd, pos, toPos);
          let playedPerch = playable;
          let perchCuesStarted = false;
          const startPerchCuesOnce = (resolvedEff) => {
            if (perchCuesStarted) return;
            perchCuesStarted = true;
            scheduleCues(resolvedEff || playedPerch, 'perch', perchMs, pos, audioCfg);
          };
          const perchTimerCtl = armCalibratedTimer(perchMs, 60, () => {
            if (!committer.isCommitted()) void committer.commitPerch();
            restoreLayer();
            ack(cmd.id, pos, playedPerch.id, perchMs);
            flushHotChangesSoon();
          }, startPerchCuesOnce);
          playedPerch = invokeEffectPlay(
            eff, 'playPerch', cmd, perchMs, pos, toPos, scene, perchTimerCtl.onFirstRaf,
            { commitPerch: committer.commitPerch },
          ) || playable;
          return;
        }
        runSerialPerch(eff, cmd, pos, toPos, scene, audioCfg, 60, (inPos, played, totalMs) => {
          restoreLayer();
          ack(cmd.id, inPos, played ? played.id : undefined, totalMs);
          flushHotChangesSoon();
        });
        return;
      }

      if (mode === 'in') {
        runPreviewIn();
        return;
      }
      const outMs = resolveDurationMs(eff, cmd, pos, toPos, 480);
      let playedOut = eff;
      let outCuesStarted = false;
      const startOutCuesOnce = (resolvedEff) => {
        if (outCuesStarted) return;
        outCuesStarted = true;
        scheduleCues(resolvedEff || playedOut, 'out', outMs, pos, audioCfg);
      };
      const outTimerCtl = armCalibratedTimer(outMs, 60, () => {
        if (mode === 'both') {
          cleanupActiveEffect(true);
          if (layer) layer.style.opacity = '0';
          previewChainTimer = setTimeout(() => {
            previewChainTimer = null;
            runPreviewIn();
          }, 180);
        } else {
          restoreLayer();
          ack(cmd.id, pos, playedOut.id, outMs);
          flushHotChangesSoon();
        }
      }, startOutCuesOnce);
      playedOut = invokeEffectPlay(eff, 'playOut', cmd, outMs, pos, toPos, scene, outTimerCtl.onFirstRaf) || eff;
      return;
    }

    if (cmd.action === 'prepare') {
      const scene = typeof cmd.scene === 'string' ? cmd.scene : 'transfer';
      const phase = cmd.phase === 'out' || cmd.phase === 'perch' ? cmd.phase : 'in';
      const eff = cmd.effectId ? pickEffect(scene, cmd.effectId, { appearance: cmd.appearance }) : null;
      const playable = eff ? resolvePlayableEffect(eff) : null;
      const needLand = cmd.waitLanded === true;
      const landDeadline = Date.now() + Math.max(1500, Math.min(8000, Number(cmd.timeoutMs) || 3200));
      const isLanded = () => {
        const l = getLastLayout();
        return Boolean(l && l.mode && l.mode !== 'air');
      };
      const waitLandPromise = !needLand || isLanded()
        ? Promise.resolve()
        : new Promise((resolve) => {
            waitLandTimer = setInterval(() => {
              if (isLanded() || Date.now() >= landDeadline) {
                clearInterval(waitLandTimer);
                waitLandTimer = null;
                resolve();
              }
            }, 40);
          });
      void (async () => {
        try {
          if (playable && typeof core.prepareEffectResources === 'function') {
            await core.prepareEffectResources(playable, {
              phase,
              transferId: typeof cmd.transferId === 'string' ? cmd.transferId : '',
              appearance: cmd.appearance,
              glEng: getEngine('webgl2'),
              waitBeforeScreenSnap: waitLandPromise,
            });
          } else {
            await waitLandPromise;
          }
        } catch { /* ignore */ }
        ack(cmd.id, resolvePos(cmd, false), playable ? playable.id : (eff ? eff.id : undefined));
      })();
      return;
    }

    const scene = typeof cmd.scene === 'string' ? cmd.scene : (typeof cmd.toY === 'number' ? 'perch' : 'transfer');
    const hasTo = typeof cmd.toX === 'number' || typeof cmd.toY === 'number';
    const toPos = hasTo ? resolvePos(cmd, true) : null;
    const startDelayMs = Math.max(0, Math.min(5000, Number(cmd.startDelayMs) || 0));

    const scheduleStart = (fn) => {
      if (startDelayMs > 0) {
        startDelayTimer = setTimeout(() => {
          startDelayTimer = null;
          fn();
        }, startDelayMs);
      } else {
        fn();
      }
    };

    if (cmd.action === 'teleport-out') {
      commandSeq += 1;
      serialPerchPending = false;
      const runTeleportOut = () => {
        clearPrehideStyle();
        cleanupActiveEffect(true);
        const pos = resolvePos(cmd, false);
        const eff = pickEffect(scene, cmd.effectId, { appearance: cmd.appearance });
        const playable = resolvePlayableEffect(eff);
        const audioCfg = cmd.audio && typeof cmd.audio === 'object' ? cmd.audio : null;

        const finishPerch = (finalPos, playedEff, totalMs) => {
          stopAnims();
          cleanupActiveEffect(true);
          activeEffect = null;
          if (layer) {
            layer.style.transformOrigin = '';
            layer.style.opacity = '';
            layer.style.transform = '';
            layer.style.filter = '';
            layer.style.maskImage = '';
            layer.style.webkitMaskImage = '';
          }
          if (bubble) bubble.style.opacity = '';
          setPetOpacityVar(null);
          const seq = Number(cmd.seq) || 0;
          if (seq > 0) {
            postFigure({ t: 'set', state: { perchFxDone: { phase: 'in', seq } } });
          }
          ack(cmd.id, finalPos || pos, playedEff ? playedEff.id : undefined, totalMs);
          flushHotChangesSoon();
        };

        // 同屏 perch：定义了 playPerch(c) 走单段自定义钩子；未定义则由引擎内置串行编排 playOut -> commitPerch -> playIn
        if (scene === 'perch' && toPos && playable) {
          if (typeof playable.playPerch === 'function') {
            const ms = resolveDurationMs(playable, cmd, pos, toPos, 780);
            recordPlayedAt(playable.id);
            const committer = createPerchCommitter(cmd, pos, toPos);
            let played = playable;
            let cuesStarted = false;
            const startCuesOnce = (resolvedEff) => {
              if (cuesStarted) return;
              cuesStarted = true;
              scheduleCues(resolvedEff || played, 'perch', ms, pos, audioCfg);
            };
            const timerCtl = armCalibratedTimer(ms, 40, () => {
              if (!committer.isCommitted()) void committer.commitPerch();
              finishPerch(toPos || pos, played, ms);
            }, startCuesOnce);
            played = invokeEffectPlay(
              eff, 'playPerch', cmd, ms, pos, toPos, scene, timerCtl.onFirstRaf,
              { commitPerch: committer.commitPerch },
            ) || playable;
            return;
          }
          recordPlayedAt(playable.id);
          runSerialPerch(eff, cmd, pos, toPos, scene, audioCfg, 40, finishPerch);
          return;
        }

        const ms = resolveDurationMs(eff, cmd, pos, toPos, 480);
        if (eff) recordPlayedAt(eff.id);
        let played = eff;
        let cuesStarted = false;
        const startCuesOnce = (resolvedEff) => {
          if (cuesStarted) return;
          cuesStarted = true;
          scheduleCues(resolvedEff || played, 'out', ms, pos, audioCfg);
        };
        const timerCtl = armCalibratedTimer(ms, 40, () => {
          cleanupActiveEffect(true);
          if (layer) layer.style.opacity = '0';
          setPetOpacityVar('0');
          const seq = Number(cmd.seq) || 0;
          if (scene === 'perch' && seq > 0) {
            postFigure({ t: 'set', state: { perchFxDone: { phase: 'out', seq } } });
          }
          ack(cmd.id, pos, eff ? eff.id : undefined, ms);
          flushHotChangesSoon();
        }, startCuesOnce);
        played = invokeEffectPlay(eff, 'playOut', cmd, ms, pos, toPos, scene, timerCtl.onFirstRaf) || eff;
      };
      scheduleStart(runTeleportOut);
      return;
    }

    if (cmd.action === 'teleport-in') {
      commandSeq += 1;
      serialPerchPending = false;
      const runTeleportIn = () => {
        const pos = resolvePos(cmd, false);
        if (layer) layer.style.opacity = '0';
        setPetOpacityVar('0');
        const clearedPrehide = clearPrehideStyle();
        const eff = pickEffect(scene, cmd.effectId, { appearance: cmd.appearance });
        const ms = resolveDurationMs(eff, cmd, pos, null, 500);
        const audioCfg = cmd.audio && typeof cmd.audio === 'object' ? cmd.audio : null;
        if (eff) recordPlayedAt(eff.id);
        let played = eff;
        let cuesStarted = false;
        const startCuesOnce = (resolvedEff) => {
          if (cuesStarted) return;
          cuesStarted = true;
          scheduleCues(resolvedEff || played, 'in', ms, pos, audioCfg);
        };
        const timerCtl = armCalibratedTimer(ms, 40, () => {
          stopAnims();
          cleanupActiveEffect(true);
          activeEffect = null;
          if (layer) {
            layer.style.transformOrigin = '';
            layer.style.opacity = '';
            layer.style.transform = '';
            layer.style.filter = '';
            layer.style.maskImage = '';
            layer.style.webkitMaskImage = '';
          }
          if (bubble) bubble.style.opacity = '';
          setPetOpacityVar(null);
          const seq = Number(cmd.seq) || 0;
          if (scene === 'perch' && seq > 0) {
            postFigure({ t: 'set', state: { perchFxDone: { phase: 'in', seq } } });
          }
          ack(cmd.id, pos, eff ? eff.id : undefined, ms);
          flushHotChangesSoon();
        }, startCuesOnce);
        played = invokeEffectPlay(
          eff, 'playIn', cmd, ms, pos, toPos, scene, timerCtl.onFirstRaf,
          clearedPrehide ? { __waitCaptureFrame: true } : null,
        ) || eff;
      };

      const deadline = Date.now() + 2800;
      const isLanded = () => {
        const l = getLastLayout();
        return Boolean(l && l.mode && l.mode !== 'air');
      };
      if (cmd.alreadyPrepared || isLanded()) {
        scheduleStart(runTeleportIn);
      } else {
        waitLandTimer = setInterval(() => {
          if (isLanded() || Date.now() >= deadline) {
            clearInterval(waitLandTimer);
            waitLandTimer = null;
            scheduleStart(runTeleportIn);
          }
        }, 40);
      }
    }
  };

  const buildManifest = () => [...registry.values()].map((e) => {
    const renderer = normalizeRenderer(e.renderer);
    const fb = getFallbackIds(e);
    return {
      id: e.id,
      weight: Number(e.weight) || 0,
      ...(Array.isArray(e.scenes) ? { scenes: e.scenes } : {}),
      ...(e.syncMode === 'parallel' || e.syncMode === 'serial' ? { syncMode: e.syncMode } : {}),
      ...(typeof e.durationMs === 'number' && Number.isFinite(e.durationMs) ? { durationMs: e.durationMs } : {}),
      ...(typeof e.prepareTimeoutMs === 'number' && Number.isFinite(e.prepareTimeoutMs) ? { prepareTimeoutMs: e.prepareTimeoutMs } : {}),
      ...(renderer !== '2d' ? { renderer } : {}),
      ...(fb.length === 1 ? { fallbackEffectId: fb[0] } : fb.length > 1 ? { fallbackEffectId: fb } : {}),
      // 特效自己接管运动（placePet/levitatePet/dropPet）：宿主要知道"别替它搬人"
      ...(e.lockMotion === true ? { lockMotion: true } : {}),
      // 支持单段 perch：自定义 playPerch 或声明 scenes 含 'perch'（由调度器内置串行 playOut -> commitPerch -> playIn）
      ...((typeof e.playPerch === 'function' || (Array.isArray(e.scenes) && e.scenes.includes('perch'))) ? { hasPerch: true } : {}),
      ...(e.easterEgg === true ? { easterEgg: true } : {}),
      supported: isEffectPlayable(e),
    };
  });

  let manifestTimer = null;
  const scheduleReportManifest = () => {
    if (manifestTimer) clearTimeout(manifestTimer);
    manifestTimer = setTimeout(() => {
      manifestTimer = null;
      fetch('/edge/pet-transition/manifest', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ transitions: buildManifest() }),
      }).catch(() => {});
    }, 60);
  };
  core.onCapabilitiesChange(() => scheduleReportManifest());
  window.__coopanionRefreshTransitionManifest = scheduleReportManifest;

  const extractScriptFilename = (scriptEl, kind) => {
    if (!scriptEl) return null;
    const attr = scriptEl.getAttribute && scriptEl.getAttribute('data-fx-file');
    if (attr && attr.startsWith(`${kind}/`)) return attr.slice(kind.length + 1);
    const src = typeof scriptEl.src === 'string' ? scriptEl.src : '';
    if (!src) return null;
    try {
      const u = new URL(src, window.location.href);
      const prefix = `/edge/${kind}/`;
      if (u.pathname.startsWith(prefix)) {
        return decodeURIComponent(u.pathname.slice(prefix.length));
      }
    } catch { /* ignore */ }
    return null;
  };

  const isTransitionBusy = () =>
    Boolean(activeTimer || startDelayTimer || waitLandTimer || previewChainTimer || serialPerchPending);

  const releaseOwnerAcrossEngines = (id) => {
    for (const name of listEngines()) {
      const eng = getEngine(name);
      if (eng && typeof eng.releaseOwner === 'function') {
        try { eng.releaseOwner(id); } catch { /* ignore */ }
      }
    }
  };

  const disposeEffectIdsForFile = (file) => {
    const ids = fileToIds.get(file);
    const glCtx = getEngine('webgl2')?.getContext?.() ?? null;
    if (ids && ids.size > 0) {
      const disposedFns = new Set();
      for (const id of ids) {
        const prev = registry.get(id);
        if (prev && typeof prev.dispose === 'function' && !disposedFns.has(prev.dispose)) {
          disposedFns.add(prev.dispose);
          try { prev.dispose(glCtx); } catch { /* ignore */ }
        }
        releaseOwnerAcrossEngines(id);
        if (activeEffect && activeEffect.id === id) activeEffect = null;
        registry.delete(id);
        if (idToFile.get(id) === file) idToFile.delete(id);
      }
    }
    fileToIds.delete(file);
    const prefix = `/edge/transitions/${encodeURIComponent(file)}`;
    for (const s of Array.from(document.querySelectorAll('script'))) {
      const attr = s.getAttribute('data-fx-file');
      const src = s.getAttribute('src') || '';
      if (attr === `transitions/${file}` || src === prefix || src.startsWith(`${prefix}?`)) {
        try { s.remove(); } catch { /* ignore */ }
      }
    }
  };

  const applyOneTransitionHotChange = (change) => new Promise((resolve) => {
    const file = typeof change.file === 'string' ? change.file.trim() : '';
    if (!file) { resolve(); return; }
    disposeEffectIdsForFile(file);
    if (change.op === 'remove') {
      scheduleReportManifest();
      resolve();
      return;
    }
    const ver = Number(change.version) || Date.now();
    const s = document.createElement('script');
    s.src = `/edge/transitions/${encodeURIComponent(file)}?v=${encodeURIComponent(String(ver))}`;
    s.setAttribute('data-fx-file', `transitions/${file}`);
    s.async = false;
    currentLoadingFile = file;
    const finish = () => {
      if (currentLoadingFile === file) currentLoadingFile = null;
      scheduleReportManifest();
      resolve();
    };
    s.onload = finish;
    s.onerror = finish;
    document.body.appendChild(s);
  });

  if (bus) {
    bus.onOpen(() => { scheduleReportManifest(); });
    bus.onConfig((cmd) => {
      if (typeof cmd.easterEggEnabled === 'boolean') {
        easterEggEnabled = cmd.easterEggEnabled;
      }
    });
    bus.addBusyChecker(() => isTransitionBusy());
    bus.onHotChange('transitions', applyOneTransitionHotChange);
    bus.setDefaultHandler(applyCommand);
  }

  window.__coopanionRegisterTransition = (def) => {
    if (!def || typeof def.id !== 'string' || !def.id.trim()) return;
    const id = def.id.trim();
    const ownerFile = currentLoadingFile || extractScriptFilename(document.currentScript, 'transitions');
    const prev = registry.get(id);
    if (prev && prev !== def && typeof prev.dispose === 'function' && prev.dispose !== def.dispose) {
      try { prev.dispose(getEngine('webgl2')?.getContext?.() ?? null); } catch { /* ignore */ }
    }
    if (prev && prev !== def) {
      releaseOwnerAcrossEngines(id);
    }
    const prevFile = idToFile.get(id);
    if (prevFile && prevFile !== ownerFile) {
      const prevSet = fileToIds.get(prevFile);
      if (prevSet) prevSet.delete(id);
    }
    registry.set(id, def);
    if (def.shaders && typeof def.shaders === 'object') {
      const glEng = getEngine('webgl2');
      if (glEng && typeof glEng.registerShaders === 'function') {
        glEng.registerShaders(id, def.shaders);
      }
    }
    if (def.images && typeof def.images === 'object') {
      prewarmDeclaredImages(def);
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
    scheduleReportManifest();
  };
  window.__coopanionListTransitions = () => [...registry.keys()];
  window.__coopanionGetTransitionManifest = buildManifest;
  /* 当前是否有一段特效还在跑（含准备期/收尾期）。
   *
   * 宿主要知道"真正演完"的时刻：特效的时长是 ms + 准备耗时（抓帧、编译着色器、
   * 首次 rAF 前的等待，实测 300–600ms 不等），只按 ms 定时会在特效还在飞的时候
   * 就换位——观感是角色先冲过头、再被拽回来。 */
  window.__coopanionTransitionBusy = () => isTransitionBusy();

  const schedulePaletteWarmup = () => {
    if (!warmPaletteCache) return;
    const run = () => {
      if (isTransitionBusy()) return;
      const l = getLastLayout();
      if (!l) {
        setTimeout(run, 400);
        return;
      }
      void warmPaletteCache(null);
    };
    setTimeout(run, 900);
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => { schedulePaletteWarmup(); }, { once: true });
  } else {
    schedulePaletteWarmup();
  }
})();
