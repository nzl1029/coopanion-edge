/* FX Lab 非侵入式探针：采集帧耗时、主线程 JS 耗时、rAF 并发、Canvas/GL2 资源、清屏守卫与跨屏弹道可视化 */
(() => {
  if (window.__fxLabProbeInstalled) return;
  window.__fxLabProbeInstalled = true;

  const origCreateEl = Document.prototype.createElement;
  const origGetCtx = HTMLCanvasElement.prototype.getContext;
  const origRAF = window.requestAnimationFrame.bind(window);
  const origCAF = window.cancelAnimationFrame.bind(window);
  const origWarn = console.warn.bind(console);
  const origError = console.error.bind(console);
  let caseJsErrors = [];

  window.addEventListener('error', (ev) => {
    if (recording) caseJsErrors.push(String(ev?.message || ev?.error || 'window.error').slice(0, 180));
  });
  window.addEventListener('unhandledrejection', (ev) => {
    if (recording) caseJsErrors.push(String(ev?.reason?.message || ev?.reason || 'unhandledrejection').slice(0, 180));
  });
  console.error = function (...args) {
    if (recording) caseJsErrors.push(args.map(String).join(' ').slice(0, 180));
    return origError(...args);
  };

  const counters = {
    canvasCreated: 0,
    ctx2dCreated: 0,
    ctxGl2Created: 0,
    shaderCompiles: 0,
    programLinks: 0,
    glTexturesCreated: 0,
    glContextLost: 0,
    clearGuardWarnings: 0,
    rafCalls: 0,
    activeRafs: 0,
    maxConcurrentRaf: 0,
  };

  console.warn = function (...args) {
    const msg = args.map(String).join(' ');
    if (msg.includes('Blocked ') && msg.includes('fx-scheduler')) {
      counters.clearGuardWarnings += 1;
    }
    return origWarn(...args);
  };

  Document.prototype.createElement = function (tag, opts) {
    const el = origCreateEl.call(this, tag, opts);
    if (String(tag).toLowerCase() === 'canvas') {
      counters.canvasCreated += 1;
      el.addEventListener('webglcontextlost', () => { counters.glContextLost += 1; });
    }
    return el;
  };

  HTMLCanvasElement.prototype.getContext = function (type, attrs) {
    const ctx = origGetCtx.call(this, type, attrs);
    if (ctx) {
      if (type === '2d') counters.ctx2dCreated += 1;
      else if (type === 'webgl2') counters.ctxGl2Created += 1;
    }
    return ctx;
  };

  if (typeof WebGL2RenderingContext !== 'undefined') {
    const oC = WebGL2RenderingContext.prototype.compileShader;
    const oL = WebGL2RenderingContext.prototype.linkProgram;
    const oT = WebGL2RenderingContext.prototype.createTexture;
    WebGL2RenderingContext.prototype.compileShader = function (...a) { counters.shaderCompiles += 1; return oC.apply(this, a); };
    WebGL2RenderingContext.prototype.linkProgram = function (...a) { counters.programLinks += 1; return oL.apply(this, a); };
    WebGL2RenderingContext.prototype.createTexture = function (...a) { counters.glTexturesCreated += 1; return oT.apply(this, a); };
  }

  const pendingRaf = new Set();
  let recording = false;
  let cmdStartTs = 0;
  let firstRafAfterCmd = 0;
  let frameDts = [];
  let jsTickSamples = [];
  let heapStart = 0;
  let heapPeak = 0;
  let base = { ...counters };

  const getHeap = () => (performance && performance.memory ? performance.memory.usedJSHeapSize : 0);

  window.requestAnimationFrame = function (cb) {
    let id = 0;
    id = origRAF((ts) => {
      pendingRaf.delete(id);
      counters.activeRafs = pendingRaf.size;
      if (recording) {
        if (!firstRafAfterCmd && cmdStartTs > 0) firstRafAfterCmd = performance.now() - cmdStartTs;
        counters.rafCalls += 1;
      }
      const t0 = performance.now();
      try { cb(ts); } finally {
        if (recording) jsTickSamples.push(performance.now() - t0);
      }
    });
    pendingRaf.add(id);
    counters.activeRafs = pendingRaf.size;
    if (recording && pendingRaf.size > counters.maxConcurrentRaf) {
      counters.maxConcurrentRaf = pendingRaf.size;
    }
    return id;
  };

  window.cancelAnimationFrame = function (id) {
    pendingRaf.delete(id);
    counters.activeRafs = pendingRaf.size;
    return origCAF(id);
  };

  // 单例帧率观测器（绝不重复启动多条循环）
  let obsId = 0;
  let lastObsTs = 0;
  const obsTick = (ts) => {
    obsId = 0;
    if (!recording) return;
    if (lastObsTs > 0) frameDts.push(ts - lastObsTs);
    lastObsTs = ts;
    const h = getHeap();
    if (h > heapPeak) heapPeak = h;
    updateHud();
    obsId = origRAF(obsTick);
  };

  const pct = (arr, p) => {
    if (!arr.length) return 0;
    const s = [...arr].sort((a, b) => a - b);
    return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))];
  };
  const mean = (arr) => (arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : 0);

  // 可选角标实时 HUD
  let hudEl = null;
  let hudLastDraw = 0;
  function ensureHud() {
    if (hudEl || !document.body) return hudEl;
    if (!location.search.includes('hud=1')) return null;
    hudEl = document.createElement('div');
    hudEl.id = 'fx-lab-hud';
    hudEl.style.cssText = 'position:fixed;left:8px;top:8px;z-index:2147483647;background:rgba(10,16,32,.78);color:#e2e8f0;font:11px/1.45 ui-monospace,Consolas,monospace;padding:6px 8px;border-radius:8px;border:1px solid rgba(56,189,248,.35);pointer-events:none;white-space:pre;';
    document.body.appendChild(hudEl);
    return hudEl;
  }
  function updateHud() {
    const el = ensureHud();
    if (!el) return;
    const now = performance.now();
    if (now - hudLastDraw < 150) return;
    hudLastDraw = now;
    const recent = frameDts.slice(-30);
    const sec = recent.reduce((a, b) => a + b, 0) / 1000;
    const fps = sec > 0 ? (recent.length / sec).toFixed(0) : '--';
    el.textContent = `FX-LAB HUD\nFPS: ${fps} | rAF: ${pendingRaf.size}\nGL2 sh: ${counters.shaderCompiles} | lost: ${counters.glContextLost}\nHeap: ${(getHeap() / 1048576).toFixed(1)} MB`;
  }

  // 跨屏魔法弹道可视化演练（走真实 Canvas2D 槽位或独立前景画布，支持出/入屏坐标与弧线）
  window.__fxLabRunProjectile = (cfg = {}) => new Promise((resolve) => {
    const dur = Math.max(220, Math.min(3000, Number(cfg.durationMs) || 680));
    const W = window.innerWidth || 1;
    const H = window.innerHeight || 1;
    const x0 = (cfg.fromX ?? 0.5) * W;
    const y0 = (cfg.fromY ?? 0.55) * H;
    const x1 = (cfg.toX ?? 1.04) * W;
    const y1 = (cfg.toY ?? 0.55) * H;
    const arcPx = Number(cfg.arcPx) || 0;
    const color = cfg.color || '#38bdf8';
    const cv = document.createElement('canvas');
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    cv.width = Math.round(W * dpr);
    cv.height = Math.round(H * dpr);
    cv.style.cssText = 'position:fixed;inset:0;width:100vw;height:100vh;pointer-events:none;z-index:2147483600;';
    document.body.appendChild(cv);
    const ctx = cv.getContext('2d');
    const t0 = performance.now();
    const trail = [];
    const tick = (now) => {
      const p = Math.min(1, (now - t0) / dur);
      const cx = x0 + (x1 - x0) * p;
      const cy = y0 + (y1 - y0) * p - Math.sin(p * Math.PI) * arcPx;
      trail.push({ x: cx, y: cy });
      if (trail.length > 18) trail.shift();
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, W, H);
      // 边缘入口/出口光纹
      const showLeftRipple = cfg.edgeRipple === 'left' && p < 0.35;
      const showRightRipple = cfg.edgeRipple === 'right' && p > 0.65;
      if (showLeftRipple || showRightRipple) {
        const edgeX = showLeftRipple ? 4 : W - 4;
        const edgeY = showLeftRipple ? y0 : y1;
        const rp = Math.max(0, Math.min(1, showLeftRipple ? (p / 0.35) : ((p - 0.65) / 0.35)));
        ctx.save();
        ctx.strokeStyle = color;
        ctx.globalAlpha = Math.max(0, 1 - rp) * 0.85;
        ctx.lineWidth = 3;
        ctx.beginPath();
        ctx.arc(edgeX, edgeY, 12 + rp * 54, 0, Math.PI * 2);
        ctx.stroke();
        ctx.restore();
      }
      // 彗星拖尾
      for (let i = 1; i < trail.length; i++) {
        const k = i / trail.length;
        ctx.strokeStyle = color;
        ctx.globalAlpha = k * 0.75 * (1 - p * 0.2);
        ctx.lineWidth = 2 + k * 10;
        ctx.lineCap = 'round';
        ctx.beginPath();
        ctx.moveTo(trail[i - 1].x, trail[i - 1].y);
        ctx.lineTo(trail[i].x, trail[i].y);
        ctx.stroke();
      }
      // 核心光球
      ctx.globalAlpha = 1;
      const g = ctx.createRadialGradient(cx, cy, 1, cx, cy, 24);
      g.addColorStop(0, '#ffffff');
      g.addColorStop(0.35, color);
      g.addColorStop(1, 'rgba(56,189,248,0)');
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.arc(cx, cy, 24, 0, Math.PI * 2);
      ctx.fill();
      if (p < 1) {
        requestAnimationFrame(tick);
      } else {
        try { cv.remove(); } catch {}
        resolve({ ok: true, durationMs: +(performance.now() - t0).toFixed(1), exitX: +(cx / W).toFixed(3), exitY: +(cy / H).toFixed(3) });
      }
    };
    requestAnimationFrame(tick);
  });

  window.__fxLabProbe = {
    start() {
      if (obsId) { origCAF(obsId); obsId = 0; }
      base = { ...counters };
      counters.maxConcurrentRaf = pendingRaf.size;
      frameDts = [];
      jsTickSamples = [];
      caseJsErrors = [];
      lastObsTs = 0;
      firstRafAfterCmd = 0;
      cmdStartTs = performance.now();
      heapStart = getHeap();
      heapPeak = heapStart;
      recording = true;
      obsId = origRAF(obsTick);
    },
    stop() {
      recording = false;
      if (obsId) { origCAF(obsId); obsId = 0; }
      const wallMs = performance.now() - cmdStartTs;
      const cur = { ...counters };
      const heapEnd = getHeap();
      const dts = frameDts;
      const jst = jsTickSamples;
      const sec = dts.reduce((a, b) => a + b, 0) / 1000;
      const petEl = document.getElementById('figureLayer') || document.getElementById('pet');
      const petOpacityAfter = petEl ? Number(getComputedStyle(petEl).opacity) : 1;
      return {
        wallMs: +wallMs.toFixed(1),
        ttffMs: +firstRafAfterCmd.toFixed(1),
        frames: dts.length,
        avgFps: sec > 0 ? +(dts.length / sec).toFixed(1) : 0,
        ftMean: +mean(dts).toFixed(2),
        ftP50: +pct(dts, 50).toFixed(2),
        ftP95: +pct(dts, 95).toFixed(2),
        ftP99: +pct(dts, 99).toFixed(2),
        ftMax: +(dts.length ? Math.max(...dts) : 0).toFixed(2),
        jank20: dts.filter((x) => x > 20).length,
        jank33: dts.filter((x) => x > 33.3).length,
        jsMean: +mean(jst).toFixed(3),
        jsP95: +pct(jst, 95).toFixed(3),
        jsMax: +(jst.length ? Math.max(...jst) : 0).toFixed(3),
        rafCalls: cur.rafCalls - base.rafCalls,
        activeRafsAfter: pendingRaf.size,
        maxConcurrentRaf: counters.maxConcurrentRaf,
        canvasCreated: cur.canvasCreated - base.canvasCreated,
        ctx2dCreated: cur.ctx2dCreated - base.ctx2dCreated,
        ctxGl2Created: cur.ctxGl2Created - base.ctxGl2Created,
        shaderCompiles: cur.shaderCompiles - base.shaderCompiles,
        programLinks: cur.programLinks - base.programLinks,
        glTexturesCreated: cur.glTexturesCreated - base.glTexturesCreated,
        glContextLost: cur.glContextLost - base.glContextLost,
        clearGuardWarnings: cur.clearGuardWarnings - base.clearGuardWarnings,
        heapPeakMB: +(heapPeak / 1048576).toFixed(2),
        heapDeltaMB: +((heapEnd - heapStart) / 1048576).toFixed(2),
        domCanvasesNow: document.querySelectorAll('canvas').length,
        petOpacityAfter: +petOpacityAfter.toFixed(2),
        jsErrors: caseJsErrors.slice(0, 8),
      };
    },
    totals() {
      return {
        ...counters,
        activeRafsNow: pendingRaf.size,
        domCanvasesNow: document.querySelectorAll('canvas').length,
        heapNowMB: +(getHeap() / 1048576).toFixed(2),
      };
    },
  };
})();
