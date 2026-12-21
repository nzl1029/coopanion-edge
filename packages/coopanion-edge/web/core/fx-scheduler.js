/* 特效与传送公共底座 v2 · 唯一统一调度器（4 物理画布 + 逻辑层协同 + 原生分频休眠 + 纯逻辑通道） */
(() => {
  const core = window.__coopanionFxCore;
  if (!core) return;
  const { getSlot, listSlots, resolvePetPos, normalizeRenderer, normalizeLayer, postFigure, onContextRestored } = core;
  const utils = core.utils;
  const { clamp01 } = utils;

  /* ---------- 几何辅助 ---------- */
  const clampRect = (r, maxW, maxH) => {
    if (!r || typeof r !== 'object') return null;
    const x0 = Math.max(0, Math.floor(Number(r.x) || 0));
    const y0 = Math.max(0, Math.floor(Number(r.y) || 0));
    const x1 = Math.min(maxW, Math.ceil((Number(r.x) || 0) + Math.max(0, Number(r.w) || 0)));
    const y1 = Math.min(maxH, Math.ceil((Number(r.y) || 0) + Math.max(0, Number(r.h) || 0)));
    if (x1 <= x0 || y1 <= y0) return null;
    return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
  };

  const expandRect = (r, bleed) => {
    if (!r) return null;
    const b = Math.max(0, Number(bleed) || 0);
    return { x: r.x - b, y: r.y - b, w: r.w + b * 2, h: r.h + b * 2 };
  };

  const rectUnion = (a, b) => {
    if (!a) return b || null;
    if (!b) return a;
    const x0 = Math.min(a.x, b.x);
    const y0 = Math.min(a.y, b.y);
    const x1 = Math.max(a.x + a.w, b.x + b.w);
    const y1 = Math.max(a.y + a.h, b.y + b.h);
    return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
  };

  const rectIntersects = (a, b) => {
    if (!a || !b) return false;
    return a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
  };

  const resolveSceneRect = (scene, viewport, petRect) => {
    const W = viewport.w;
    const H = viewport.h;
    const layout = scene.layout && typeof scene.layout === 'object' ? scene.layout : {};
    const w = Math.max(1, Number(layout.width ?? layout.w ?? 120));
    const h = Math.max(1, Number(layout.height ?? layout.h ?? 120));
    const anchor = scene.anchor || 'viewport';
    let x = 0;
    let y = 0;
    if (anchor === 'pet-follow' && petRect) {
      x = petRect.x + petRect.w * 0.5 - w * 0.5 + (Number(layout.offsetX) || 0);
      y = petRect.y + petRect.h * 0.5 - h * 0.5 + (Number(layout.offsetY) || 0);
    } else if (anchor === 'pet-pin' && scene.pinnedPos) {
      x = (Number(scene.pinnedPos.x) || 0.5) * W - w * 0.5 + (Number(layout.offsetX) || 0);
      y = (Number(scene.pinnedPos.y) || 0.5) * H - h * 0.5 + (Number(layout.offsetY) || 0);
    } else {
      const rx = typeof layout.x === 'number' ? (layout.x <= 1 && layout.x >= 0 ? layout.x * W : layout.x) : W * 0.5 - w * 0.5;
      const ry = typeof layout.y === 'number' ? (layout.y <= 1 && layout.y >= 0 ? layout.y * H : layout.y) : H * 0.5 - h * 0.5;
      x = rx + (Number(layout.offsetX) || 0);
      y = ry + (Number(layout.offsetY) || 0);
    }
    return { x: Math.round(x), y: Math.round(y), w: Math.round(w), h: Math.round(h) };
  };

  /* ---------- 唯一统一调度器（Pass + Logic） ---------- */
  const passes = new Map(); // id -> PassRecord
  const logicTasks = new Map(); // id -> LogicRecord
  const SLOT_KEYS = ['2d:behind', '2d:front', 'webgl2:behind', 'webgl2:front'];
  const slotBuckets = {
    '2d:behind': [],
    '2d:front': [],
    'webgl2:behind': [],
    'webgl2:front': [],
  };
  const slotHadFx = {
    '2d:behind': false,
    '2d:front': false,
    'webgl2:behind': false,
    'webgl2:front': false,
  };
  const slotEndedBounds = {
    '2d:behind': [],
    '2d:front': [],
    'webgl2:behind': [],
    'webgl2:front': [],
  };
  const IDLE_SHRINK_DELAY_MS = 30000;
  const slotShrinkTimers = {
    '2d:behind': 0,
    '2d:front': 0,
    'webgl2:behind': 0,
    'webgl2:front': 0,
  };
  const activeSlotsLastFrame = new Set();

  let passOrderDirty = true;
  const sortedPasses = [];
  const finishedItems = [];
  let seqCounter = 0;
  let mainRafId = 0;
  let mainWakeTimer = 0;
  let paused = typeof document !== 'undefined' && Boolean(document.hidden);
  let debugOverlayCallback = null;

  const getViewport = () => ({
    w: (typeof window !== 'undefined' && window.innerWidth) || 1280,
    h: (typeof window !== 'undefined' && window.innerHeight) || 720,
  });

  const getPetRect = () => {
    try {
      const pos = typeof resolvePetPos === 'function' ? resolvePetPos() : null;
      if (!pos) return null;
      const size = Number(pos.size) || 160;
      return { x: (Number(pos.px) || 0) - size * 0.5, y: (Number(pos.py) || 0) - size * 0.5, w: size, h: size };
    } catch {
      return null;
    }
  };

  const normalizeCadence = (raw, surface) => {
    if (raw === '60fps') return { mode: 'fps', fps: 60 };
    if (raw === '0hz') return { mode: '0hz' };
    if (raw && typeof raw === 'object') {
      const m = String(raw.mode || '').toLowerCase();
      if (m === '0hz') return { mode: '0hz' };
      if (m === 'interval') return { mode: 'interval', intervalMs: Math.max(100, Number(raw.intervalMs) || 1000) };
      if (m === 'fps') return { mode: 'fps', fps: Math.max(1, Math.min(60, Number(raw.fps) || 60)) };
    }
    return surface === 'scene' ? { mode: '0hz' } : { mode: 'fps', fps: 60 };
  };

  const clearTimers = () => {
    if (mainRafId) {
      cancelAnimationFrame(mainRafId);
      mainRafId = 0;
    }
    if (mainWakeTimer) {
      clearTimeout(mainWakeTimer);
      mainWakeTimer = 0;
    }
  };

  const hasSlotPasses = (engineName, layer) => {
    const key = `${normalizeRenderer(engineName)}:${normalizeLayer(layer)}`;
    for (const p of passes.values()) {
      if (p.slotKey === key) return true;
    }
    return false;
  };

  const cancelSlotShrink = (slotKey) => {
    const tid = slotShrinkTimers[slotKey];
    if (tid) {
      clearTimeout(tid);
      slotShrinkTimers[slotKey] = 0;
    }
  };

  const hideSlotIfIdle = (slotKey) => {
    for (const p of passes.values()) {
      if (p.slotKey === slotKey) return;
    }
    const [engName, layer] = slotKey.split(':');
    const slot = typeof getSlot === 'function' ? getSlot(engName, layer) : null;
    if (slot && typeof slot.hide === 'function') slot.hide();
    slotHadFx[slotKey] = false;
    slotEndedBounds[slotKey].length = 0;
    cancelSlotShrink(slotKey);
    if (slot && typeof slot.shrink === 'function') {
      slotShrinkTimers[slotKey] = setTimeout(() => {
        slotShrinkTimers[slotKey] = 0;
        if (!hasSlotPasses(engName, layer) && (!slot.isActive || !slot.isActive())) {
          slot.shrink();
        }
      }, IDLE_SHRINK_DELAY_MS);
    }
  };

  const scheduleNext = (nowOverride) => {
    if (paused) return;
    if (mainRafId) return;
    if (passes.size === 0 && logicTasks.size === 0) {
      if (mainWakeTimer) { clearTimeout(mainWakeTimer); mainWakeTimer = 0; }
      return;
    }

    const now = typeof nowOverride === 'number' ? nowOverride : performance.now();
    let needRaf = false;
    let minDelayMs = Infinity;

    for (const task of logicTasks.values()) {
      if (task.startAtMs <= 0 || now >= task.startAtMs) {
        needRaf = true;
        break;
      }
      const d = task.startAtMs - now;
      if (d < minDelayMs) minDelayMs = d;
    }

    if (!needRaf) {
      for (const p of passes.values()) {
        if (p.circuitTripped) continue;
        if (p.startAtMs > 0 && now < p.startAtMs) {
          const d = p.startAtMs - now;
          if (d < minDelayMs) minDelayMs = d;
          continue;
        }
        if (p.dirty || p.forceNextFrame) {
          needRaf = true;
          break;
        }
        const c = p.cadence;
        if (c.mode === 'fps') {
          if (c.fps >= 15 || p.alwaysFollowPet) {
            needRaf = true;
            break;
          }
          const period = 1000 / c.fps;
          const remain = Math.max(1, (p.lastDrawAt + period) - now);
          if (remain < minDelayMs) minDelayMs = remain;
        } else if (c.mode === 'interval') {
          const remain = Math.max(50, c.intervalMs - (Date.now() % c.intervalMs));
          if (remain < minDelayMs) minDelayMs = remain;
        } else if (p.alwaysFollowPet) {
          needRaf = true;
          break;
        }
      }
    }

    if (needRaf) {
      if (mainWakeTimer) { clearTimeout(mainWakeTimer); mainWakeTimer = 0; }
      mainRafId = requestAnimationFrame(runFrame);
      return;
    }

    if (Number.isFinite(minDelayMs)) {
      const delay = Math.max(1, Math.ceil(minDelayMs));
      if (mainWakeTimer) { clearTimeout(mainWakeTimer); mainWakeTimer = 0; }
      mainWakeTimer = setTimeout(() => {
        mainWakeTimer = 0;
        scheduleNext();
      }, delay);
    } else if (mainWakeTimer) {
      clearTimeout(mainWakeTimer);
      mainWakeTimer = 0;
    }
  };

  const evaluateBounds = (pass, viewport, petRect) => {
    if (typeof pass.bounds !== 'function') return null;
    try {
      const raw = pass.bounds(viewport, petRect);
      if (!raw || raw.w <= 0 || raw.h <= 0) return null;
      return clampRect(expandRect(raw, pass.bleed), viewport.w, viewport.h);
    } catch {
      return null;
    }
  };

  const isPassDue = (pass, now, viewport, petRect) => {
    if (pass.circuitTripped) return false;
    if (pass.dirty || pass.forceNextFrame) return true;
    if (pass.alwaysFollowPet && typeof pass.checkPetMoved === 'function') {
      if (pass.checkPetMoved(viewport, petRect)) return true;
    }
    const c = pass.cadence;
    if (c.mode === 'fps') {
      const period = 1000 / c.fps;
      if (pass.lastDrawAt === 0 || now - pass.lastDrawAt >= period - 0.5) return true;
    } else if (c.mode === 'interval') {
      const bucket = Math.floor(Date.now() / c.intervalMs);
      if (bucket !== pass.lastIntervalBucket) {
        pass.lastIntervalBucket = bucket;
        return true;
      }
    }
    return false;
  };

  const render2DSlot = (slotKey, list, now, viewport, petRect, forceRedraw) => {
    const [, layer] = slotKey.split(':');
    const slot = typeof getSlot === 'function' ? getSlot('2d', layer) : null;
    if (!slot) return;

    const hasFx = list.some((p) => p.surface === 'fx');
    const fxJustEnded = slotHadFx[slotKey] && !hasFx;
    const endedRects = slotEndedBounds[slotKey];
    const hasEndedRects = endedRects.length > 0;
    const debugActive = layer === 'front' && typeof debugOverlayCallback === 'function';

    const dueList = [];
    for (let i = 0; i < list.length; i++) {
      const p = list[i];
      if (isPassDue(p, now, viewport, petRect)) dueList.push(p);
    }

    if (dueList.length === 0 && !fxJustEnded && !hasEndedRects && !forceRedraw && !debugActive) {
      slotHadFx[slotKey] = hasFx;
      return;
    }

    const info = slot.ensureReady(true);
    if (!info || !info.ctx) return;
    const ctx = info.ctx;

    const mixedMode = hasFx || fxJustEnded || debugActive;
    const dirtyRects = [];
    let allBounded = true;

    if (hasEndedRects) {
      for (let i = 0; i < endedRects.length; i++) {
        if (endedRects[i]) dirtyRects.push(endedRects[i]);
        else allBounded = false;
      }
      endedRects.length = 0;
    }

    if (mixedMode) {
      for (let i = 0; i < list.length; i++) {
        const p = list[i];
        const nextB = evaluateBounds(p, viewport, petRect);
        if (!nextB) {
          allBounded = false;
          p.prevBounds = null;
        } else {
          const u = rectUnion(p.prevBounds, nextB);
          p.prevBounds = nextB;
          if (u) dirtyRects.push(u);
        }
      }
    } else {
      for (let i = 0; i < dueList.length; i++) {
        const p = dueList[i];
        const nextB = evaluateBounds(p, viewport, petRect);
        if (!nextB) {
          allBounded = false;
          p.prevBounds = null;
        } else {
          const u = rectUnion(p.prevBounds, nextB);
          p.prevBounds = nextB;
          if (u) dirtyRects.push(u);
        }
      }
    }

    const totalDirtyArea = dirtyRects.reduce((acc, r) => acc + r.w * r.h, 0);
    const fullClear = !allBounded || debugActive || fxJustEnded || dirtyRects.length === 0 || totalDirtyArea > viewport.w * viewport.h * 0.65;

    let toDrawSet = null;
    if (!fullClear && !mixedMode) {
      toDrawSet = new Set(dueList);
      for (let i = 0; i < list.length; i++) {
        const p = list[i];
        if (p.circuitTripped || toDrawSet.has(p)) continue;
        if (p.prevBounds && dirtyRects.some((dr) => rectIntersects(p.prevBounds, dr))) {
          toDrawSet.add(p);
        }
      }
    }

    if (fullClear) slot.clearAll();
    else slot.clearRects(dirtyRects);

    const drawAll = () => {
      for (let i = 0; i < list.length; i++) {
        const pass = list[i];
        if (!passes.has(pass.id) || pass.circuitTripped) continue;
        if (toDrawSet && !toDrawSet.has(pass)) continue;

        if (!pass.started) {
          pass.started = true;
          pass.t0 = now;
          pass.prev = now;
          if (typeof pass.onFirstFrame === 'function') {
            try { pass.onFirstFrame(); } catch { /* ignore */ }
          }
        }
        const elapsed = Math.max(0, now - pass.t0);
        const dt = Math.min(0.05, Math.max(0.001, (now - pass.prev) / 1000));
        pass.prev = now;
        const progress = pass.durationMs > 0 ? clamp01(elapsed / pass.durationMs) : 0;

        let keep = true;
        ctx.save();
        try {
          keep = pass.render({
            ctx,
            w: info.w,
            h: info.h,
            dpr: info.dpr,
            layer,
            p: progress,
            dt,
            elapsed,
            now,
            viewport,
            petRect,
            dirtyRects: fullClear ? null : dirtyRects,
          }) !== false;
          pass.errorCount = 0;
        } catch (err) {
          console.warn('[fx-scheduler] 2d pass failed:', pass.id, err);
          pass.errorCount = (pass.errorCount || 0) + 1;
          if (pass.surface === 'scene') {
            if (pass.errorCount >= 3) pass.circuitTripped = true;
          } else {
            keep = false;
          }
        } finally {
          ctx.restore();
        }

        pass.dirty = false;
        pass.forceNextFrame = false;
        pass.lastDrawAt = now;

        const doneByTime = pass.durationMs > 0 && elapsed >= pass.durationMs;
        if (!keep || doneByTime) {
          passes.delete(pass.id);
          passOrderDirty = true;
          slotEndedBounds[slotKey].push(pass.prevBounds || null);
          finishedItems.push(pass);
        }
      }

      if (debugActive) {
        try { debugOverlayCallback(ctx, viewport, petRect); } catch { /* ignore */ }
      }
    };

    if (!fullClear) slot.withClip(dirtyRects, drawAll);
    else drawAll();

    slotHadFx[slotKey] = list.some((p) => p.surface === 'fx' && passes.has(p.id));
  };

  const renderGLSlot = (slotKey, list, now, viewport, petRect, forceRedraw) => {
    const [, layer] = slotKey.split(':');
    const slot = typeof getSlot === 'function' ? getSlot('webgl2', layer) : null;
    if (!slot) return;

    const endedRects = slotEndedBounds[slotKey];
    const hasEnded = endedRects.length > 0;
    endedRects.length = 0;

    let anyDue = forceRedraw || hasEnded;
    if (!anyDue) {
      for (let i = 0; i < list.length; i++) {
        if (isPassDue(list[i], now, viewport, petRect)) {
          anyDue = true;
          break;
        }
      }
    }
    if (!anyDue) return;

    let allBounded = true;
    let scissorRect = null;
    for (let i = 0; i < list.length; i++) {
      const p = list[i];
      const nextB = evaluateBounds(p, viewport, petRect);
      if (!nextB) {
        allBounded = false;
        p.prevBounds = null;
      } else {
        scissorRect = rectUnion(scissorRect, rectUnion(p.prevBounds, nextB));
        p.prevBounds = nextB;
      }
    }
    const useScissor = allBounded && scissorRect && (scissorRect.w * scissorRect.h <= viewport.w * viewport.h * 0.75)
      ? scissorRect
      : null;

    const info = slot.beginFrame(useScissor);
    if (!info) {
      for (let i = 0; i < list.length; i++) {
        const pass = list[i];
        passes.delete(pass.id);
        passOrderDirty = true;
        finishedItems.push(pass);
      }
      return;
    }

    for (let i = 0; i < list.length; i++) {
      const pass = list[i];
      if (!passes.has(pass.id) || pass.circuitTripped) continue;

      if (!pass.started) {
        pass.started = true;
        pass.t0 = now;
        pass.prev = now;
        if (typeof pass.onFirstFrame === 'function') {
          try { pass.onFirstFrame(); } catch { /* ignore */ }
        }
      }
      const elapsed = Math.max(0, now - pass.t0);
      const dt = Math.min(0.05, Math.max(0.001, (now - pass.prev) / 1000));
      pass.prev = now;
      const progress = pass.durationMs > 0 ? clamp01(elapsed / pass.durationMs) : 0;

      if (i > 0 && typeof slot.beforePass === 'function') slot.beforePass(useScissor);

      let keep = true;
      try {
        keep = pass.render({
          gl: info.gl,
          canvas: info.canvas,
          quadVao: info.quadVao,
          drawQuad: info.drawQuad,
          setBlend: info.setBlend,
          glUtils: info.utils,
          version: info.version,
          w: info.w,
          h: info.h,
          dpr: info.dpr,
          layer,
          p: progress,
          dt,
          elapsed,
          now,
          viewport,
          petRect,
          scissorRect: useScissor,
        }) !== false;
        pass.errorCount = 0;
      } catch (err) {
        console.warn('[fx-scheduler] webgl2 pass failed:', pass.id, err);
        pass.errorCount = (pass.errorCount || 0) + 1;
        if (pass.surface === 'scene') {
          if (pass.errorCount >= 3) pass.circuitTripped = true;
        } else {
          keep = false;
        }
      }

      pass.dirty = false;
      pass.forceNextFrame = false;
      pass.lastDrawAt = now;

      const doneByTime = pass.durationMs > 0 && elapsed >= pass.durationMs;
      if (!keep || doneByTime) {
        passes.delete(pass.id);
        passOrderDirty = true;
        slotEndedBounds[slotKey].push(pass.prevBounds || null);
        finishedItems.push(pass);
      }
    }

    if (typeof slot.endFrame === 'function') slot.endFrame();
  };

  const runFrame = (now) => {
    mainRafId = 0;
    if (paused) return;

    const viewport = getViewport();
    const petRect = getPetRect();
    finishedItems.length = 0;

    if (logicTasks.size > 0) {
      for (const task of [...logicTasks.values()]) {
        if (!logicTasks.has(task.id)) continue;
        if (task.isAlive && !task.isAlive()) {
          logicTasks.delete(task.id);
          continue;
        }
        if (task.startAtMs > 0 && now < task.startAtMs) continue;
        if (!task.started) {
          task.started = true;
          task.t0 = now;
          task.prev = now;
          if (typeof task.onFirstFrame === 'function') {
            try { task.onFirstFrame(); } catch { /* ignore */ }
          }
        }
        const elapsed = Math.max(0, now - task.t0);
        const dt = Math.min(0.05, Math.max(0.001, (now - task.prev) / 1000));
        task.prev = now;
        const progress = task.durationMs > 0 ? clamp01(elapsed / task.durationMs) : 0;
        let keep = true;
        try {
          keep = task.tick(progress, dt, elapsed, now) !== false;
        } catch (err) {
          console.warn('[fx-scheduler] logic task failed:', task.id, err);
          keep = false;
        }
        const doneByTime = task.durationMs > 0 && elapsed >= task.durationMs;
        if (!keep || doneByTime) {
          logicTasks.delete(task.id);
          finishedItems.push(task);
        }
      }
    }

    if (passOrderDirty) {
      sortedPasses.length = 0;
      for (const p of passes.values()) sortedPasses.push(p);
      if (sortedPasses.length > 1) {
        sortedPasses.sort((a, b) => (a.zIndex - b.zIndex) || (a.seq - b.seq));
      }
      passOrderDirty = false;
    }

    for (let i = 0; i < SLOT_KEYS.length; i++) slotBuckets[SLOT_KEYS[i]].length = 0;

    for (let i = 0; i < sortedPasses.length; i++) {
      const pass = sortedPasses[i];
      if (!passes.has(pass.id)) continue;
      if (pass.isAlive && !pass.isAlive()) {
        passes.delete(pass.id);
        passOrderDirty = true;
        slotEndedBounds[pass.slotKey].push(pass.prevBounds || null);
        continue;
      }
      if (pass.startAtMs > 0 && now < pass.startAtMs) continue;
      slotBuckets[pass.slotKey].push(pass);
    }

    const slotsUsedThisFrame = new Set();
    for (let i = 0; i < SLOT_KEYS.length; i++) {
      const slotKey = SLOT_KEYS[i];
      const list = slotBuckets[slotKey];
      if (list.length === 0) continue;
      slotsUsedThisFrame.add(slotKey);
      if (slotKey.startsWith('2d:')) {
        render2DSlot(slotKey, list, now, viewport, petRect, false);
      } else {
        renderGLSlot(slotKey, list, now, viewport, petRect, false);
      }
    }

    for (let i = 0; i < finishedItems.length; i++) {
      const item = finishedItems[i];
      if (typeof item.onDone === 'function') {
        try { item.onDone(); } catch { /* ignore */ }
      }
    }
    finishedItems.length = 0;

    for (let i = 0; i < SLOT_KEYS.length; i++) {
      const slotKey = SLOT_KEYS[i];
      if (hasSlotPasses(slotKey.split(':')[0], slotKey.split(':')[1])) {
        activeSlotsLastFrame.add(slotKey);
      } else if (activeSlotsLastFrame.has(slotKey) || slotsUsedThisFrame.has(slotKey)) {
        activeSlotsLastFrame.delete(slotKey);
        hideSlotIfIdle(slotKey);
      }
    }

    scheduleNext(now);
  };

  /* ---------- 公共 API ---------- */
  const submitPass = (spec) => {
    if (!spec || typeof spec.render !== 'function') return () => {};
    const id = typeof spec.id === 'string' && spec.id ? spec.id : `pass_${++seqCounter}`;
    const surface = spec.surface === 'scene' ? 'scene' : 'fx';
    const engine = normalizeRenderer(spec.engine);
    const layer = normalizeLayer(spec.layer);
    const slotKey = `${engine}:${layer}`;
    const startAfterMs = typeof spec.startAfterMs === 'number' && Number.isFinite(spec.startAfterMs) && spec.startAfterMs > 0
      ? spec.startAfterMs
      : 0;
    const startAtMs = typeof spec.startAtMs === 'number' && Number.isFinite(spec.startAtMs) && spec.startAtMs > 0
      ? spec.startAtMs
      : (startAfterMs > 0 ? performance.now() + startAfterMs : 0);

    const prev = passes.get(id);
    const pass = {
      id,
      ownerId: spec.ownerId || id,
      surface,
      engine,
      layer,
      slotKey,
      zIndex: Number(spec.zIndex) || 0,
      seq: prev ? prev.seq : ++seqCounter,
      cadence: normalizeCadence(spec.cadence, surface),
      durationMs: typeof spec.durationMs === 'number' && Number.isFinite(spec.durationMs) && spec.durationMs > 0
        ? spec.durationMs
        : 0,
      startAtMs,
      bleed: Math.max(0, Number(spec.bleed) || 0),
      bounds: typeof spec.bounds === 'function' ? spec.bounds : null,
      alwaysFollowPet: Boolean(spec.alwaysFollowPet),
      checkPetMoved: typeof spec.checkPetMoved === 'function' ? spec.checkPetMoved : null,
      isAlive: typeof spec.isAlive === 'function' ? spec.isAlive : null,
      onFirstFrame: typeof spec.onFirstFrame === 'function' ? spec.onFirstFrame : null,
      render: spec.render,
      onDone: typeof spec.onDone === 'function' ? spec.onDone : null,
      t0: 0,
      prev: 0,
      started: false,
      dirty: true,
      forceNextFrame: false,
      lastDrawAt: 0,
      lastIntervalBucket: -1,
      prevBounds: prev ? prev.prevBounds : null,
      errorCount: 0,
      circuitTripped: false,
    };

    if (prev && prev.slotKey !== slotKey) {
      slotEndedBounds[prev.slotKey].push(prev.prevBounds || null);
      hideSlotIfIdle(prev.slotKey);
    }

    cancelSlotShrink(slotKey);
    passes.set(id, pass);
    passOrderDirty = true;
    scheduleNext();
    return () => cancelPass(id);
  };

  const submitLogic = (spec) => {
    if (!spec || typeof spec.tick !== 'function') return () => {};
    const id = typeof spec.id === 'string' && spec.id ? spec.id : `logic_${++seqCounter}`;
    const startAfterMs = typeof spec.startAfterMs === 'number' && Number.isFinite(spec.startAfterMs) && spec.startAfterMs > 0
      ? spec.startAfterMs
      : 0;
    const startAtMs = typeof spec.startAtMs === 'number' && Number.isFinite(spec.startAtMs) && spec.startAtMs > 0
      ? spec.startAtMs
      : (startAfterMs > 0 ? performance.now() + startAfterMs : 0);
    const task = {
      id,
      ownerId: spec.ownerId || id,
      durationMs: typeof spec.durationMs === 'number' && Number.isFinite(spec.durationMs) && spec.durationMs > 0
        ? spec.durationMs
        : 0,
      startAtMs,
      t0: 0,
      prev: 0,
      started: false,
      isAlive: typeof spec.isAlive === 'function' ? spec.isAlive : null,
      onFirstFrame: typeof spec.onFirstFrame === 'function' ? spec.onFirstFrame : null,
      tick: spec.tick,
      onDone: typeof spec.onDone === 'function' ? spec.onDone : null,
    };
    logicTasks.set(id, task);
    scheduleNext();
    return () => cancelLogic(id);
  };

  const markDirty = (id) => {
    const pass = passes.get(id);
    if (!pass) return false;
    pass.dirty = true;
    scheduleNext();
    return true;
  };

  const updatePass = (id, patch) => {
    const pass = passes.get(id);
    if (!pass || !patch || typeof patch !== 'object') return false;
    if (patch.zIndex !== undefined) {
      pass.zIndex = Number(patch.zIndex) || 0;
      passOrderDirty = true;
    }
    if (patch.cadence !== undefined) pass.cadence = normalizeCadence(patch.cadence, pass.surface);
    if (patch.bounds !== undefined) pass.bounds = typeof patch.bounds === 'function' ? patch.bounds : null;
    if (patch.bleed !== undefined) pass.bleed = Math.max(0, Number(patch.bleed) || 0);
    pass.dirty = true;
    scheduleNext();
    return true;
  };

  const cancelPass = (id) => {
    if (!id) return false;
    const pass = passes.get(id);
    if (!pass) return false;
    passes.delete(id);
    passOrderDirty = true;
    slotEndedBounds[pass.slotKey].push(pass.prevBounds || null);
    if (hasSlotPasses(pass.engine, pass.layer)) {
      for (const p of passes.values()) {
        if (p.slotKey === pass.slotKey) p.dirty = true;
      }
      scheduleNext();
    } else {
      hideSlotIfIdle(pass.slotKey);
      if (passes.size === 0 && logicTasks.size === 0) clearTimers();
    }
    return true;
  };

  const cancelLogic = (id) => {
    if (!id) return false;
    const removed = logicTasks.delete(id);
    if (removed && passes.size === 0 && logicTasks.size === 0) clearTimers();
    return removed;
  };

  const cancelOwner = (ownerId) => {
    if (!ownerId) return;
    const touchedSlots = new Set();
    for (const [id, pass] of [...passes.entries()]) {
      if (pass.ownerId === ownerId) {
        touchedSlots.add(pass.slotKey);
        slotEndedBounds[pass.slotKey].push(pass.prevBounds || null);
        passes.delete(id);
        passOrderDirty = true;
      }
    }
    for (const [id, task] of [...logicTasks.entries()]) {
      if (task.ownerId === ownerId) logicTasks.delete(id);
    }
    for (const slotKey of touchedSlots) {
      const [eng, layer] = slotKey.split(':');
      if (hasSlotPasses(eng, layer)) {
        for (const p of passes.values()) {
          if (p.slotKey === slotKey) p.dirty = true;
        }
      } else {
        hideSlotIfIdle(slotKey);
      }
    }
    if (passes.size === 0 && logicTasks.size === 0) clearTimers();
    else if (touchedSlots.size > 0) scheduleNext();
  };

  const cancelSlot = (engineName, layer) => {
    const slotKey = `${normalizeRenderer(engineName)}:${normalizeLayer(layer)}`;
    let removed = false;
    for (const [id, pass] of [...passes.entries()]) {
      if (pass.slotKey === slotKey) {
        passes.delete(id);
        removed = true;
      }
    }
    if (removed) {
      passOrderDirty = true;
      hideSlotIfIdle(slotKey);
    }
    if (passes.size === 0 && logicTasks.size === 0) clearTimers();
  };

  const cancelSurface = (surface) => {
    const touchedSlots = new Set();
    for (const [id, pass] of [...passes.entries()]) {
      if (pass.surface === surface) {
        touchedSlots.add(pass.slotKey);
        slotEndedBounds[pass.slotKey].push(pass.prevBounds || null);
        passes.delete(id);
        passOrderDirty = true;
      }
    }
    for (const slotKey of touchedSlots) {
      const [eng, layer] = slotKey.split(':');
      if (hasSlotPasses(eng, layer)) {
        for (const p of passes.values()) {
          if (p.slotKey === slotKey) p.dirty = true;
        }
      } else {
        hideSlotIfIdle(slotKey);
      }
    }
    if (passes.size === 0 && logicTasks.size === 0) clearTimers();
    else if (touchedSlots.size > 0) scheduleNext();
  };

  const stopAll = () => {
    passes.clear();
    logicTasks.clear();
    sortedPasses.length = 0;
    passOrderDirty = true;
    activeSlotsLastFrame.clear();
    for (let i = 0; i < SLOT_KEYS.length; i++) hideSlotIfIdle(SLOT_KEYS[i]);
    clearTimers();
  };

  /* ---------- 全局生命周期监听（visibility / resize / WebGL context restored） ---------- */
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', () => {
      paused = Boolean(document.hidden);
      if (paused) {
        clearTimers();
      } else {
        const resumeNow = performance.now();
        for (const p of passes.values()) {
          if (p.started) p.prev = resumeNow;
        }
        for (const t of logicTasks.values()) {
          if (t.started) t.prev = resumeNow;
        }
        scheduleNext(resumeNow);
      }
    });
  }

  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('resize', () => {
      if (typeof listSlots === 'function') {
        for (const [, slot] of listSlots()) {
          if (slot && typeof slot.resize === 'function') slot.resize();
        }
      }
      for (const p of passes.values()) {
        p.prevBounds = null;
        p.dirty = true;
      }
      scheduleNext();
    });
  }

  if (typeof onContextRestored === 'function') {
    onContextRestored((engineName, _version, layer) => {
      const targetKey = layer ? `${normalizeRenderer(engineName)}:${normalizeLayer(layer)}` : '';
      for (const p of passes.values()) {
        if (p.engine === engineName && (!targetKey || p.slotKey === targetKey)) {
          p.circuitTripped = false;
          p.errorCount = 0;
          p.dirty = true;
        }
      }
      scheduleNext();
    });
  }

  const scheduler = {
    submitPass,
    submitLogic,
    markDirty,
    updatePass,
    cancelPass,
    cancelLogic,
    cancelOwner,
    cancelSlot,
    cancelSurface,
    stopAll,
    hasSlotPasses,
    hasActivePasses: () => passes.size > 0 || logicTasks.size > 0,
  };

  /* ---------- 常驻场景管理器（基于统一 submitPass 的薄封装） ---------- */
  const createSceneScheduler = (getInkResolver) => {
    const scenes = new Map(); // sceneId -> metadata
    let debugEnabled = false;
    let lastVirtualWindowsJson = '';

    const computeColliders = (entry, rect, viewport) => {
      const ink = entry.ink;
      if (ink && typeof ink.collider === 'function') {
        try {
          const out = ink.collider(entry.state, rect, viewport);
          if (Array.isArray(out)) return out.filter((r) => r && r.w > 0 && r.h > 0);
          if (out && out.w > 0 && out.h > 0) return [out];
        } catch { /* fallback to rect */ }
      }
      if (Array.isArray(entry.collider)) return entry.collider.filter((r) => r && r.w > 0 && r.h > 0);
      if (entry.collider && entry.collider.w > 0 && entry.collider.h > 0) return [entry.collider];
      return [rect];
    };

    const syncVirtualWindows = (viewport = getViewport(), petRect = getPetRect()) => {
      const ledges = [];
      const windows = [];
      for (const entry of scenes.values()) {
        if (!entry.asWindow) continue;
        const pass = passes.get(`scene:${entry.sceneId}`);
        if (pass && pass.circuitTripped) continue;
        const rect = entry.lastRect || resolveSceneRect(entry, viewport, petRect);
        const cols = computeColliders(entry, rect, viewport);
        for (const c of cols) {
          const box = { id: entry.sceneId, x: Math.round(c.x), y: Math.round(c.y), width: Math.round(c.w), height: Math.round(c.h) };
          windows.push(box);
          ledges.push({ x: box.x, y: box.y, width: box.width, sourceId: entry.sceneId });
        }
      }
      const nextJson = JSON.stringify({ ledges, windows });
      if (nextJson === lastVirtualWindowsJson) return;
      lastVirtualWindowsJson = nextJson;
      if (typeof postFigure === 'function') {
        try { postFigure({ type: 'edge-virtual-windows', ledges, windows }); } catch { /* ignore */ }
      }
    };

    const renderDebugOverlay = (ctx, viewport, petRect) => {
      ctx.save();
      ctx.lineWidth = 1.5;
      ctx.font = '11px monospace';
      for (const entry of scenes.values()) {
        const rect = entry.lastRect || resolveSceneRect(entry, viewport, petRect);
        const pass = passes.get(`scene:${entry.sceneId}`);
        const b = (pass && pass.prevBounds) || rect;
        if (b) {
          ctx.strokeStyle = 'rgba(239,68,68,0.9)';
          ctx.setLineDash([4, 3]);
          ctx.strokeRect(b.x, b.y, b.w, b.h);
        }
        const cols = computeColliders(entry, rect, viewport);
        ctx.strokeStyle = 'rgba(34,197,94,0.95)';
        ctx.setLineDash([2, 2]);
        for (const c of cols) ctx.strokeRect(c.x, c.y, c.w, c.h);
        ctx.setLineDash([]);
        ctx.fillStyle = 'rgba(15,23,42,0.78)';
        ctx.fillRect(rect.x, Math.max(0, rect.y - 16), 160, 15);
        ctx.fillStyle = '#f8fafc';
        ctx.fillText(`${entry.sceneId}${pass && pass.circuitTripped ? ' [ERR]' : ''}`, rect.x + 3, Math.max(11, rect.y - 4));
      }
      ctx.restore();
    };

    const upsertScene = (spec) => {
      if (!spec || typeof spec.sceneId !== 'string' || !spec.sceneId) return false;
      const existing = scenes.get(spec.sceneId);
      const ink = typeof getInkResolver === 'function' ? getInkResolver(spec.effectId || spec.inkId) : null;
      const entry = {
        sceneId: spec.sceneId,
        ownerId: spec.ownerId || 'local',
        effectId: spec.effectId || spec.inkId || '',
        renderer: normalizeRenderer(spec.renderer || (ink && ink.renderer) || '2d'),
        layer: normalizeLayer(spec.layer || (ink && ink.layer) || 'front'),
        zIndex: Number(spec.zIndex ?? (existing ? existing.zIndex : 0)) || 0,
        anchor: spec.anchor || (existing ? existing.anchor : 'viewport'),
        pinnedPos: spec.pinnedPos || (existing ? existing.pinnedPos : null),
        layout: spec.layout || (existing ? existing.layout : {}),
        cadence: spec.cadence || (ink && ink.cadence) || { mode: '0hz' },
        bleed: spec.bleed ?? (ink && ink.bleed) ?? 0,
        asWindow: Boolean(spec.asWindow),
        visibility: spec.visibility || 'ghost',
        collider: spec.collider || null,
        state: spec.state !== undefined ? spec.state : (existing ? existing.state : {}),
        assets: spec.assets || (existing ? existing.assets : {}),
        ink,
        lastRect: existing ? existing.lastRect : null,
      };
      scenes.set(spec.sceneId, entry);

      submitPass({
        id: `scene:${entry.sceneId}`,
        ownerId: `scene-owner:${entry.ownerId}`,
        surface: 'scene',
        engine: entry.renderer,
        layer: entry.layer,
        zIndex: entry.zIndex,
        cadence: entry.cadence,
        bleed: entry.bleed,
        alwaysFollowPet: entry.anchor === 'pet-follow',
        checkPetMoved: (viewport, petRect) => {
          if (entry.anchor !== 'pet-follow' || !petRect) return false;
          const r = resolveSceneRect(entry, viewport, petRect);
          return !entry.lastRect || r.x !== entry.lastRect.x || r.y !== entry.lastRect.y;
        },
        bounds: (viewport, petRect) => {
          const rect = resolveSceneRect(entry, viewport, petRect);
          entry.lastRect = rect;
          if (entry.ink && typeof entry.ink.bounds === 'function') {
            const b = entry.ink.bounds(entry.state, rect, viewport);
            if (b && b.w > 0 && b.h > 0) return b;
          }
          return rect;
        },
        render: (passCtx) => {
          const rect = entry.lastRect || resolveSceneRect(entry, passCtx.viewport, passCtx.petRect);
          entry.lastRect = rect;
          if (entry.ink && typeof entry.ink.render === 'function') {
            entry.ink.render({
              ctx: passCtx.ctx,
              gl: passCtx.gl,
              state: entry.state,
              rect,
              viewport: passCtx.viewport,
              now: passCtx.now,
              assets: entry.assets || {},
              utils,
            });
          }
          syncVirtualWindows(passCtx.viewport, passCtx.petRect);
          return true;
        },
      });
      syncVirtualWindows();
      return true;
    };

    const patchScene = (sceneId, patch) => {
      const entry = scenes.get(sceneId);
      if (!entry || !patch || typeof patch !== 'object') return false;
      if (patch.state && typeof patch.state === 'object' && entry.state && typeof entry.state === 'object') {
        entry.state = { ...entry.state, ...patch.state };
      } else if (patch.state !== undefined) {
        entry.state = patch.state;
      }
      if (patch.layout && typeof patch.layout === 'object') entry.layout = { ...entry.layout, ...patch.layout };
      if (patch.zIndex !== undefined) entry.zIndex = Number(patch.zIndex) || 0;
      if (patch.asWindow !== undefined) entry.asWindow = Boolean(patch.asWindow);
      if (patch.collider !== undefined) entry.collider = patch.collider;
      updatePass(`scene:${sceneId}`, {
        zIndex: entry.zIndex,
        ...(patch.cadence !== undefined ? { cadence: patch.cadence } : {}),
      });
      syncVirtualWindows();
      return true;
    };

    const removeScene = (sceneId) => {
      const removed = scenes.delete(sceneId);
      if (!removed) return false;
      cancelPass(`scene:${sceneId}`);
      syncVirtualWindows();
      return true;
    };

    const clearScenes = (ownerId) => {
      if (!ownerId) {
        scenes.clear();
        cancelSurface('scene');
        syncVirtualWindows();
        return;
      }
      for (const [id, entry] of [...scenes.entries()]) {
        if (entry.ownerId === ownerId) {
          scenes.delete(id);
          cancelPass(`scene:${id}`);
        }
      }
      syncVirtualWindows();
    };

    const setDebug = (enabled) => {
      debugEnabled = Boolean(enabled);
      debugOverlayCallback = debugEnabled ? renderDebugOverlay : null;
      for (const id of scenes.keys()) markDirty(`scene:${id}`);
      return debugEnabled;
    };

    const listScenes = () => [...scenes.values()].map((s) => {
      const pass = passes.get(`scene:${s.sceneId}`);
      return {
        sceneId: s.sceneId,
        ownerId: s.ownerId,
        effectId: s.effectId,
        visibility: s.visibility,
        asWindow: s.asWindow,
        rect: s.lastRect,
        bounds: pass ? pass.prevBounds : null,
        circuitTripped: Boolean(pass && pass.circuitTripped),
      };
    });

    return { upsertScene, patchScene, removeScene, clearScenes, setDebug, listScenes };
  };

  Object.assign(core, {
    scheduler,
    createSceneScheduler,
    clampRect,
    rectUnion,
    rectIntersects,
    expandRect,
    resolveSceneRect,
  });
})();
