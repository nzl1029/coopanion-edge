/* 独立渲染引擎 v2：双槽位纯 2D Canvas 画笔（behind / front 按需独立创建与休眠，无全局 layerMode 切换） */
(() => {
  const core = window.__coopanionFxCore;
  if (!core || typeof core.registerEngine !== 'function') return;

  const create2DSlot = (layer) => {
    const isBehind = layer === 'behind';
    let canvas = null;
    let ctx = null;
    let rawClearRect = null;
    let warnedClear = false;
    let canvasVisible = false;
    let lastW = 0;
    let lastH = 0;
    let lastDpr = 1;

    const installClearGuard = (targetCtx) => {
      if (!targetCtx || targetCtx.__coopanionClearGuarded) return;
      rawClearRect = targetCtx.clearRect.bind(targetCtx);
      const warnOnce = (method) => {
        if (warnedClear) return;
        warnedClear = true;
        console.warn(`[fx-engine:2d:${layer}] Blocked ctx.${method}() on shared slot canvas; clearing is managed by fx-scheduler.`);
      };
      targetCtx.clearRect = () => { warnOnce('clearRect'); };
      if (typeof targetCtx.reset === 'function') {
        targetCtx.reset = () => { warnOnce('reset'); };
      }
      targetCtx.__coopanionClearGuarded = true;
    };

    const ensureReady = (show = true) => {
      const W = window.innerWidth || 1;
      const H = window.innerHeight || 1;
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      if (!canvas || !canvas.isConnected) {
        canvas = document.createElement('canvas');
        canvas.id = isBehind ? 'coopanion-fx-behind-2d-canvas' : 'coopanion-fx-front-2d-canvas';
        canvas.style.cssText = 'position:fixed;inset:0;width:100vw;height:100vh;pointer-events:none;display:block;visibility:hidden;opacity:0;';
        if (typeof core.mountSlotCanvas === 'function') {
          core.mountSlotCanvas(canvas, layer, '2d');
        } else if (document.body) {
          document.body.appendChild(canvas);
        }
        ctx = canvas.getContext('2d', { alpha: true });
        installClearGuard(ctx);
        canvasVisible = false;
      }
      const targetW = Math.round(W * dpr);
      const targetH = Math.round(H * dpr);
      if (canvas.width !== targetW || canvas.height !== targetH) {
        canvas.width = targetW;
        canvas.height = targetH;
      }
      lastW = W;
      lastH = H;
      lastDpr = dpr;
      if (show && !canvasVisible) {
        canvas.style.visibility = 'visible';
        canvas.style.opacity = '1';
        canvasVisible = true;
      }
      if (ctx) ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      return { canvas, ctx, w: W, h: H, dpr, layer };
    };

    const clearAll = () => {
      if (!ctx || !canvas) return;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      if (rawClearRect) rawClearRect(0, 0, canvas.width, canvas.height);
      ctx.setTransform(lastDpr, 0, 0, lastDpr, 0, 0);
    };

    const clearRects = (rects) => {
      if (!ctx || !Array.isArray(rects) || !rawClearRect) return;
      for (let i = 0; i < rects.length; i++) {
        const r = rects[i];
        if (r && r.w > 0 && r.h > 0) rawClearRect(r.x, r.y, r.w, r.h);
      }
    };

    const withClip = (rects, fn) => {
      if (!ctx || typeof fn !== 'function') return;
      ctx.save();
      if (Array.isArray(rects) && rects.length > 0) {
        ctx.beginPath();
        for (let i = 0; i < rects.length; i++) {
          const r = rects[i];
          if (r && r.w > 0 && r.h > 0) ctx.rect(r.x, r.y, r.w, r.h);
        }
        ctx.clip();
      }
      try { fn(ctx); } finally { ctx.restore(); }
    };

    const hide = () => {
      if (canvas && ctx) {
        clearAll();
        if (canvasVisible) {
          canvas.style.opacity = '0';
          canvas.style.visibility = 'hidden';
          canvasVisible = false;
        }
      }
    };

    const shrink = () => {
      if (!canvas || !canvas.isConnected || canvasVisible) return;
      if (canvas.width > 1 || canvas.height > 1) {
        canvas.width = 1;
        canvas.height = 1;
      }
    };

    const resize = () => {
      if (!canvas || !canvas.isConnected) return;
      ensureReady(canvasVisible);
    };

    return {
      engine: '2d',
      layer,
      ensureReady,
      clearAll,
      clearRects,
      withClip,
      hide,
      shrink,
      resize,
      isActive: () => Boolean(canvas && canvas.isConnected && canvasVisible),
      getCanvas: () => (canvas && canvas.isConnected ? canvas : null),
      getSize: () => ({ w: lastW, h: lastH, dpr: lastDpr }),
    };
  };

  const behindSlot = create2DSlot('behind');
  const frontSlot = create2DSlot('front');

  if (typeof core.registerSlot === 'function') {
    core.registerSlot('2d', 'behind', behindSlot);
    core.registerSlot('2d', 'front', frontSlot);
  }

  core.registerEngine('2d', {
    isSupported: () => true,
    getSlot: (layer) => (layer === 'behind' ? behindSlot : frontSlot),
    releaseOwner: () => {},
    stopAll: () => {
      behindSlot.hide();
      frontSlot.hide();
    },
    isActive: () => behindSlot.isActive() || frontSlot.isActive(),
    getCanvas: (layer) => (layer === 'behind' ? behindSlot.getCanvas() : frontSlot.getCanvas()),
  });
})();
