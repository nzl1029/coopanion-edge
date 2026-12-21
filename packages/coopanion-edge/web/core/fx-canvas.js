/* 特效与传送公共底座 · 4 层物理画布挂载（behind/front × 2d/gl）与活体遮罩 */
(() => {
  const core = window.__coopanionFxCore;
  if (!core) return;
  const { getLayer, resolvePetPos } = core;
  const { clamp01, lerp } = core.utils;

  /** 将画布挂到 `#figureLayer` 之前（按 2d -> webgl2 固定序，同属 `#stage` 无 isolation 隔离）。 */
  const placeCanvasBehindPet = (cv, engineName = '2d') => {
    if (!cv || !document.body) return;
    const figureLayer = document.getElementById('figureLayer');
    const is2d = engineName === '2d';
    const glBehind = is2d ? document.getElementById('coopanion-fx-behind-gl-canvas') : null;
    if (figureLayer && figureLayer.parentNode && figureLayer.parentNode !== document.body) {
      const parent = figureLayer.parentNode;
      const anchor = glBehind && glBehind.parentNode === parent ? glBehind : figureLayer;
      if (cv.parentNode !== parent || cv.nextSibling !== anchor) {
        parent.insertBefore(cv, anchor);
      }
      cv.style.zIndex = '';
      return;
    }
    const anchor = glBehind && glBehind.parentNode === document.body ? glBehind : document.body.firstChild;
    if (cv.parentNode !== document.body || cv.nextSibling !== anchor) {
      document.body.insertBefore(cv, anchor);
    }
    cv.style.zIndex = '0';
  };

  /** 将画布挂到 `document.body` 顶层（2d: 9998，webgl2: 9999）。 */
  const placeCanvasFront = (cv, engineName = '2d') => {
    if (!cv || !document.body) return;
    if (cv.parentNode !== document.body) {
      document.body.appendChild(cv);
    }
    cv.style.zIndex = engineName === 'webgl2' ? '9999' : '9998';
  };

  /** 按 `(layer, engineName)` 挂载 4 槽位物理画布。 */
  const mountSlotCanvas = (cv, layer, engineName) => {
    if (layer === 'behind') {
      placeCanvasBehindPet(cv, engineName);
    } else {
      placeCanvasFront(cv, engineName);
    }
  };

  /* ---------- 托管活体遮罩（wipe / radial / dissolve / 原始字符串） ---------- */
  let dissolveCanvas = null;
  let dissolveCtx = null;
  let dissolveImgData = null;
  let dissolveNoise = null;
  let dissolveNoiseSeed = -1;
  let dissolveLastTs = 0;
  let dissolveLastKey = '';
  let lastMaskLayer = null;
  let lastMaskImg = '';
  let lastMaskPos = '';
  let lastMaskSize = '';
  let lastMaskRepeat = '';

  const applyMaskStyles = (layer, img, posStr = '', sizeStr = '', repeatStr = '') => {
    if (!layer) return;
    const sameLayer = layer === lastMaskLayer;
    if (!sameLayer || img !== lastMaskImg) {
      layer.style.maskImage = img;
      layer.style.webkitMaskImage = img;
      lastMaskImg = img;
    }
    if (!sameLayer || posStr !== lastMaskPos) {
      layer.style.maskPosition = posStr;
      layer.style.webkitMaskPosition = posStr;
      lastMaskPos = posStr;
    }
    if (!sameLayer || sizeStr !== lastMaskSize) {
      layer.style.maskSize = sizeStr;
      layer.style.webkitMaskSize = sizeStr;
      lastMaskSize = sizeStr;
    }
    if (!sameLayer || repeatStr !== lastMaskRepeat) {
      layer.style.maskRepeat = repeatStr;
      layer.style.webkitMaskRepeat = repeatStr;
      lastMaskRepeat = repeatStr;
    }
    lastMaskLayer = layer;
  };

  const getDefaultPetRect = () => {
    const p = resolvePetPos();
    return {
      x: Math.round(p.xPx - p.bodyW * 0.56),
      y: Math.round(p.feetY - p.bodyH * 1.08),
      width: Math.max(32, Math.round(p.bodyW * 1.12)),
      height: Math.max(32, Math.round(p.bodyH * 1.14)),
    };
  };

  const ensureDissolveResources = (seed) => {
    const N = 32;
    if (!dissolveCanvas) {
      dissolveCanvas = document.createElement('canvas');
      dissolveCanvas.width = N;
      dissolveCanvas.height = N;
      dissolveCtx = dissolveCanvas.getContext('2d');
      dissolveImgData = dissolveCtx ? dissolveCtx.createImageData(N, N) : null;
    }
    const normSeed = Number.isFinite(Number(seed)) ? Math.floor(Number(seed)) : 1;
    if (!dissolveNoise || dissolveNoiseSeed !== normSeed) {
      dissolveNoiseSeed = normSeed;
      dissolveNoise = new Float32Array(N * N);
      for (let y = 0; y < N; y++) {
        for (let x = 0; x < N; x++) {
          const h = Math.sin((x * 127.1 + y * 311.7 + normSeed * 74.7)) * 43758.5453;
          dissolveNoise[y * N + x] = h - Math.floor(h);
        }
      }
    }
    return { N, canvas: dissolveCanvas, ctx: dissolveCtx, imgData: dissolveImgData, noise: dissolveNoise };
  };

  const setPetMask = (spec) => {
    const layer = getLayer();
    if (!layer) return;
    if (!spec) {
      dissolveLastKey = '';
      applyMaskStyles(layer, '', '', '', '');
      return;
    }
    if (typeof spec === 'string') {
      applyMaskStyles(layer, spec, '', '', '');
      return;
    }
    if (typeof spec !== 'object') return;

    const type = String(spec.type || 'wipe').toLowerCase();
    const mode = spec.mode === 'reveal' ? 'reveal' : 'hide';
    const p = clamp01(Number(spec.progress) || 0);
    const rect = spec.rect && typeof spec.rect.width === 'number' && spec.rect.width > 1
      ? spec.rect
      : getDefaultPetRect();

    if (type === 'wipe') {
      if (p <= 0.001) {
        applyMaskStyles(layer, mode === 'reveal' ? 'linear-gradient(transparent, transparent)' : '', '', '', '');
        return;
      }
      if (p >= 0.999) {
        applyMaskStyles(layer, mode === 'hide' ? 'linear-gradient(transparent, transparent)' : '', '', '', '');
        return;
      }
      const dir = String(spec.dir || 'up').toLowerCase();
      const feather = Math.max(2, Number(spec.featherPx) || 20);
      if (dir === 'left' || dir === 'right') {
        const start = dir === 'left' ? rect.x + rect.width + feather : rect.x - feather;
        const end = dir === 'left' ? rect.x - feather : rect.x + rect.width + feather;
        const edge = lerp(start, end, p);
        const grad = dir === 'left'
          ? (mode === 'hide'
            ? `linear-gradient(to right, #000 ${Math.round(edge - feather)}px, transparent ${Math.round(edge)}px)`
            : `linear-gradient(to right, transparent ${Math.round(edge)}px, #000 ${Math.round(edge + feather)}px)`)
          : (mode === 'hide'
            ? `linear-gradient(to right, transparent ${Math.round(edge)}px, #000 ${Math.round(edge + feather)}px)`
            : `linear-gradient(to right, #000 ${Math.round(edge - feather)}px, transparent ${Math.round(edge)}px)`);
        applyMaskStyles(layer, grad, '', '', '');
      } else {
        const isUp = dir !== 'down';
        const start = isUp ? rect.y + rect.height + feather : rect.y - feather;
        const end = isUp ? rect.y - feather : rect.y + rect.height + feather;
        const edge = lerp(start, end, p);
        const grad = isUp
          ? (mode === 'hide'
            ? `linear-gradient(to bottom, #000 ${Math.round(edge - feather)}px, transparent ${Math.round(edge)}px)`
            : `linear-gradient(to bottom, transparent ${Math.round(edge)}px, #000 ${Math.round(edge + feather)}px)`)
          : (mode === 'hide'
            ? `linear-gradient(to bottom, transparent ${Math.round(edge)}px, #000 ${Math.round(edge + feather)}px)`
            : `linear-gradient(to bottom, #000 ${Math.round(edge - feather)}px, transparent ${Math.round(edge)}px)`);
        applyMaskStyles(layer, grad, '', '', '');
      }
      return;
    }

    if (type === 'radial') {
      if (p <= 0.001) {
        applyMaskStyles(layer, mode === 'reveal' ? 'linear-gradient(transparent, transparent)' : '', '', '', '');
        return;
      }
      if (p >= 0.999) {
        applyMaskStyles(layer, mode === 'hide' ? 'linear-gradient(transparent, transparent)' : '', '', '', '');
        return;
      }
      const cx = typeof spec.cx === 'number' && Number.isFinite(spec.cx) ? spec.cx : (rect.x + rect.width * 0.5);
      const cy = typeof spec.cy === 'number' && Number.isFinite(spec.cy) ? spec.cy : (rect.y + rect.height * 0.5);
      const feather = Math.max(4, Number(spec.featherPx) || 24);
      const maxR = Math.hypot(rect.width * 0.65, rect.height * 0.65) + feather;
      const invert = Boolean(spec.invert);
      const r = invert ? lerp(maxR, -feather, p) : lerp(-feather, maxR, p);
      const r0 = Math.max(0, Math.round(r - feather * 0.5));
      const r1 = Math.max(r0 + 1, Math.round(r + feather * 0.5));
      const innerColor = (mode === 'hide') === !invert ? 'transparent' : '#000';
      const outerColor = innerColor === '#000' ? 'transparent' : '#000';
      applyMaskStyles(layer, `radial-gradient(circle at ${Math.round(cx)}px ${Math.round(cy)}px, ${innerColor} ${r0}px, ${outerColor} ${r1}px)`, '', '', '');
      return;
    }

    if (type === 'dissolve') {
      if (p <= 0.001) {
        dissolveLastKey = '';
        applyMaskStyles(layer, mode === 'reveal' ? 'linear-gradient(transparent, transparent)' : '', '', '', '');
        return;
      }
      if (p >= 0.999) {
        dissolveLastKey = '';
        applyMaskStyles(layer, mode === 'hide' ? 'linear-gradient(transparent, transparent)' : '', '', '', '');
        return;
      }
      const dir = String(spec.dir || 'up').toLowerCase();
      const seed = Number.isFinite(Number(spec.seed)) ? Math.floor(Number(spec.seed)) : 1;
      const quantP = Math.round(p * 40) / 40;
      const key = `${mode}:${dir}:${seed}:${quantP}:${Math.round(rect.x)},${Math.round(rect.y)},${Math.round(rect.width)},${Math.round(rect.height)}`;
      const now = performance.now();
      if (key === dissolveLastKey && now - dissolveLastTs < 28) return;
      dissolveLastKey = key;
      dissolveLastTs = now;

      const { N, canvas, ctx, imgData: cachedImgData, noise } = ensureDissolveResources(seed);
      if (!ctx) return;
      const imgData = cachedImgData || ctx.createImageData(N, N);
      const d = imgData.data;
      const edgeWidth = 0.16;
      const threshold = lerp(-edgeWidth, 1 + edgeWidth, p);
      for (let y = 0; y < N; y++) {
        for (let x = 0; x < N; x++) {
          let grad = 0.5;
          if (dir === 'up') grad = (N - 1 - y) / (N - 1);
          else if (dir === 'down') grad = y / (N - 1);
          else if (dir === 'left') grad = (N - 1 - x) / (N - 1);
          else if (dir === 'right') grad = x / (N - 1);
          const n = noise[y * N + x];
          const val = dir === 'none' ? n : (grad * 0.68 + n * 0.32);
          const t = clamp01((val - (threshold - edgeWidth)) / (edgeWidth * 2));
          const alpha = mode === 'hide' ? Math.round(t * 255) : Math.round((1 - t) * 255);
          const idx = (y * N + x) * 4;
          d[idx] = 0;
          d[idx + 1] = 0;
          d[idx + 2] = 0;
          d[idx + 3] = alpha;
        }
      }
      ctx.putImageData(imgData, 0, 0);
      const url = canvas.toDataURL();
      const pad = 16;
      const mx = Math.round(rect.x - pad);
      const my = Math.round(rect.y - pad);
      const mw = Math.round(rect.width + pad * 2);
      const mh = Math.round(rect.height + pad * 2);
      applyMaskStyles(layer, `url("${url}")`, `${mx}px ${my}px`, `${mw}px ${mh}px`, 'no-repeat');
    }
  };

  Object.assign(core, {
    placeCanvasBehindPet,
    placeCanvasFront,
    mountSlotCanvas,
    setPetMask,
  });
})();
