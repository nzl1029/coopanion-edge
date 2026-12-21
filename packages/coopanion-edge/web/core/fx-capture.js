/* 特效与传送公共底座 · 采集与资源缓存（角色抓帧、调色板缓存、全屏截屏、图片/音频缓存与预加载） */
(() => {
  const core = window.__coopanionFxCore;
  if (!core) return;
  const { getLayer, getLastLayout, resolvePetPos, resolvePos, normalizeRenderer, normalizeLayer, getEngine } = core;
  const { PALETTE, clamp01 } = core.utils;

  const pendingCaptureReqs = new Map();
  let captureSeq = 0;
  let trackedBitmaps = [];
  const releaseTrackedBitmaps = () => {
    for (const bm of trackedBitmaps) {
      try { if (bm && typeof bm.close === 'function') bm.close(); } catch { /* ignore */ }
    }
    trackedBitmaps = [];
  };
  window.addEventListener('message', (e) => {
    const m = e && e.data;
    if (m && m.type === 'coopanion:capture-frame-res' && typeof m.reqId === 'string') {
      const pending = pendingCaptureReqs.get(m.reqId);
      if (pending) {
        clearTimeout(pending.timer);
        pendingCaptureReqs.delete(m.reqId);
        pending.resolve(m);
      }
    }
  });

  /* ---------- GPU ImageBitmap 零拷贝抓帧与真实主色调色板提取 ---------- */
  const svgAssetDataUrlCache = new Map();

  const fetchAsDataUrl = async (url) => {
    if (!url || url.startsWith('data:')) return url;
    if (svgAssetDataUrlCache.has(url)) return svgAssetDataUrlCache.get(url);
    try {
      const res = await fetch(url);
      if (!res.ok) return '';
      const blob = await res.blob();
      const dataUrl = await new Promise((resolve) => {
        const reader = new FileReader();
        reader.onloadend = () => resolve(typeof reader.result === 'string' ? reader.result : '');
        reader.onerror = () => resolve('');
        reader.readAsDataURL(blob);
      });
      if (dataUrl) svgAssetDataUrlCache.set(url, dataUrl);
      return dataUrl;
    } catch {
      return '';
    }
  };

  const rasterizeSvgXmlToBitmap = async (svgXml, outW, outH, hasExternalImages = true) => {
    let finalXml = svgXml;
    if (hasExternalImages !== false) {
      const parser = new DOMParser();
      const doc = parser.parseFromString(svgXml, 'image/svg+xml');
      const svg = doc.documentElement;
      if (!svg || svg.nodeName.toLowerCase() !== 'svg') return null;

      const imgEls = Array.from(svg.querySelectorAll('image'));
      const tasks = [];
      for (const imEl of imgEls) {
        const rawHref = (imEl.getAttribute('href') || imEl.getAttribute('xlink:href') || '').trim();
        if (!rawHref) {
          imEl.remove();
          continue;
        }
        if (rawHref.startsWith('data:')) continue;
        tasks.push(
          fetchAsDataUrl(rawHref).then((dataUrl) => {
            if (dataUrl) {
              imEl.setAttribute('href', dataUrl);
              if (imEl.hasAttribute('xlink:href')) imEl.setAttribute('xlink:href', dataUrl);
            } else {
              imEl.remove();
            }
          }),
        );
      }
      if (tasks.length > 0) await Promise.all(tasks);
      finalXml = new XMLSerializer().serializeToString(svg);
    }

    // 上游 /pet 页面 PAGE_CSP 为 `img-src 'self' data:`（禁止 `blob:`），必须使用 data: URI 解码 SVG
    const dataUrl = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(finalXml)}`;
    const img = await new Promise((resolve, reject) => {
      const im = new Image();
      im.onload = () => resolve(im);
      im.onerror = () => reject(new Error('svg_decode_failed'));
      im.src = dataUrl;
    });

    const off = document.createElement('canvas');
    off.width = Math.max(1, outW);
    off.height = Math.max(1, outH);
    const og = off.getContext('2d');
    if (!og) return null;
    og.clearRect(0, 0, off.width, off.height);
    og.drawImage(img, 0, 0, off.width, off.height);
    return await createImageBitmap(off);
  };

  const capturePetBitmap = (opts = {}) => {
    const layer = getLayer();
    const iframe = layer ? layer.querySelector('iframe.figure-frame, iframe') : null;
    if (!iframe || !iframe.contentWindow) return Promise.resolve(null);

    const pos = resolvePos({}, false);
    const rawOff = typeof window !== 'undefined' ? window.__coopanionScreenOffset : null;
    const offX = rawOff && Number.isFinite(rawOff.x) ? rawOff.x : 0;
    const offY = rawOff && Number.isFinite(rawOff.y) ? rawOff.y : 0;
    const layout = typeof getLastLayout === 'function' ? getLastLayout() : null;
    const box = layout && layout.box && typeof layout.box.h === 'number' && layout.box.h > 0
      ? layout.box
      : null;
    const fullFrame = Boolean(opts && opts.fullFrame);
    const padRatio = typeof opts?.padRatio === 'number' && Number.isFinite(opts.padRatio) ? Math.max(0, opts.padRatio) : 0.25;
    let crop = null;
    if (!fullFrame) {
      const boxW = box ? Math.max(48, box.w) : pos.bodyW;
      const boxH = box ? Math.max(48, box.h) : pos.bodyH;
      const boxX = box && typeof box.x === 'number' && Number.isFinite(box.x)
        ? box.x
        : (pos.xPx - offX - boxW * 0.5);
      const boxY = box && typeof box.y === 'number' && Number.isFinite(box.y)
        ? box.y
        : (pos.feetY - offY - boxH);
      const padW = Math.round(boxW * padRatio);
      const padH = Math.round(boxH * padRatio);
      const x0 = Math.max(0, Math.floor(boxX - padW));
      const y0 = Math.max(0, Math.floor(boxY - padH));
      const x1 = Math.ceil(boxX + boxW + padW);
      const y1 = Math.ceil(boxY + boxH + padH * 0.75);
      crop = {
        x: x0,
        y: y0,
        w: Math.max(1, x1 - x0),
        h: Math.max(1, y1 - y0),
      };
    }

    const reqId = `cap_${++captureSeq}_${Date.now().toString(36)}`;
    const timeoutMs = Math.max(120, Math.min(2000, Number(opts?.timeoutMs) || 400));
    const maxDim = Math.max(64, Math.min(512, Number(opts?.maxDim) || 512));
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        pendingCaptureReqs.delete(reqId);
        resolve(null);
      }, timeoutMs);
      pendingCaptureReqs.set(reqId, {
        timer,
        resolve: async (res) => {
          if (!res || !res.ok) { resolve(null); return; }
          let bm = res.bitmap || null;
          if (!bm && typeof res.svgXml === 'string' && res.svgXml && typeof createImageBitmap === 'function') {
            try {
              const rw = Math.max(1, Number(res.width) || 1);
              const rh = Math.max(1, Number(res.height) || 1);
              bm = await rasterizeSvgXmlToBitmap(res.svgXml, rw, rh, res.hasExternalImages);
            } catch {
              bm = null;
            }
          } else if (!bm && res.rgbaBuffer && typeof createImageBitmap === 'function' && typeof ImageData === 'function') {
            try {
              const rw = Math.max(1, Number(res.width) || 1);
              const rh = Math.max(1, Number(res.height) || 1);
              const imgData = new ImageData(new Uint8ClampedArray(res.rgbaBuffer), rw, rh);
              bm = await createImageBitmap(imgData);
            } catch {
              bm = null;
            }
          }
          if (!bm) { resolve(null); return; }
          trackedBitmaps.push(bm);
          const rawRect = res.rect || (crop ? { x: crop.x, y: crop.y, width: crop.w, height: crop.h } : { x: 0, y: 0, width: window.innerWidth, height: window.innerHeight });
          resolve({
            bitmap: bm,
            width: Number(res.width) || bm.width,
            height: Number(res.height) || bm.height,
            rect: { x: rawRect.x + offX, y: rawRect.y + offY, width: rawRect.width, height: rawRect.height },
            close: () => {
              try { bm.close(); } catch { /* ignore */ }
              trackedBitmaps = trackedBitmaps.filter((x) => x !== bm);
            },
          });
        },
      });
      try {
        const maxWaitTurnMs = Math.max(80, Math.min(240, timeoutMs - 100));
        iframe.contentWindow.postMessage({ type: 'coopanion:capture-frame', reqId, crop, maxDim, maxWaitTurnMs }, '*');
      } catch {
        clearTimeout(timer);
        pendingCaptureReqs.delete(reqId);
        resolve(null);
      }
    });
  };

  const toHex2 = (n) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0');

  const extractPaletteFromBitmap = (bitmap, maxColors = 5) => {
    const fallbackColors = PALETTE.slice(0, maxColors).map((c) => ({ r: c.r, g: c.g, b: c.b }));
    const formatOut = (arr, isFallback = false) => {
      const usedFallback = isFallback || arr.length === 0;
      const list = arr.length > 0 ? arr : fallbackColors;
      const rgbList = list.map((c) => `rgb(${c.r},${c.g},${c.b})`);
      const hexList = list.map((c) => `#${toHex2(c.r)}${toHex2(c.g)}${toHex2(c.b)}`);
      return {
        primary: hexList[0],
        secondary: hexList[1] || hexList[0],
        accent: hexList[2] || hexList[1] || hexList[0],
        colors: list,
        rgbColors: rgbList,
        hexColors: hexList,
        isFallback: usedFallback,
      };
    };
    if (!bitmap) return formatOut(fallbackColors, true);
    try {
      const size = 48;
      const cv = document.createElement('canvas');
      cv.width = size;
      cv.height = size;
      const g = cv.getContext('2d', { willReadFrequently: true });
      if (!g) return formatOut(fallbackColors, true);
      g.clearRect(0, 0, size, size);
      g.drawImage(bitmap, 0, 0, size, size);
      const imgData = g.getImageData(0, 0, size, size).data;
      const buckets = new Map();
      let validPixels = 0;
      for (let i = 0; i < imgData.length; i += 4) {
        const a = imgData[i + 3];
        if (a < 48) continue;
        const r = imgData[i], gr = imgData[i + 1], b = imgData[i + 2];
        const maxC = Math.max(r, gr, b), minC = Math.min(r, gr, b);
        const lum = 0.299 * r + 0.587 * gr + 0.114 * b;
        if (lum < 24 || (lum > 246 && maxC - minC < 12)) continue;
        validPixels += 1;
        const sat = maxC > 0 ? (maxC - minC) / maxC : 0;
        const key = ((r >> 4) << 8) | ((gr >> 4) << 4) | (b >> 4);
        // 缓和高饱和度权重倾斜，避免小面积高饱和紫/红点缀盖过主体主色调
        const weight = (a / 255) * (0.75 + Math.min(sat, 0.85) * 0.75);
        let rec = buckets.get(key);
        if (!rec) { rec = { w: 0, r: 0, g: 0, b: 0 }; buckets.set(key, rec); }
        rec.w += weight; rec.r += r * weight; rec.g += gr * weight; rec.b += b * weight;
      }
      if (validPixels < 8 || buckets.size === 0) return formatOut(fallbackColors, true);
      const sorted = [...buckets.values()]
        .sort((x, y) => y.w - x.w)
        .map((x) => ({ r: Math.round(x.r / x.w), g: Math.round(x.g / x.w), b: Math.round(x.b / x.w) }));
      const picked = [];
      const limit = Math.max(1, Math.min(8, Number(maxColors) || 5));
      for (const c of sorted) {
        if (picked.length >= limit) break;
        if (!picked.some((p) => Math.hypot(p.r - c.r, p.g - c.g, p.b - c.b) < 36)) picked.push(c);
      }
      return formatOut(picked, false);
    } catch {
      return formatOut(fallbackColors, true);
    }
  };

  const paletteCache = new Map();
  let latestCachedPalette = null;
  let paletteWarmPromise = null;

  const appearanceCacheKey = (appearance) => {
    if (!appearance || typeof appearance !== 'object') return '';
    const fig = String(appearance.figure || '').trim().toLowerCase();
    const look = appearance.look && typeof appearance.look === 'object' ? appearance.look : null;
    if (!fig && !look) return '';
    try {
      return `${fig}|${look ? JSON.stringify(look) : ''}`;
    } catch {
      return fig;
    }
  };

  const getCachedPalette = (appearance) => {
    const key = appearanceCacheKey(appearance);
    if (key && paletteCache.has(key)) return paletteCache.get(key);
    return latestCachedPalette || extractPaletteFromBitmap(null, 5);
  };

  const hasCachedPalette = (appearance) => {
    const key = appearanceCacheKey(appearance);
    return key ? paletteCache.has(key) : Boolean(latestCachedPalette);
  };

  const cachePaletteForAppearance = (appearance, palette) => {
    if (!palette || palette.isFallback || !Array.isArray(palette.colors) || palette.colors.length === 0) return;
    latestCachedPalette = palette;
    const key = appearanceCacheKey(appearance);
    if (key) {
      if (paletteCache.size > 16) {
        const firstKey = paletteCache.keys().next().value;
        if (firstKey !== undefined) paletteCache.delete(firstKey);
      }
      paletteCache.set(key, palette);
    }
  };

  const invalidatePaletteCache = () => {
    paletteCache.clear();
    latestCachedPalette = null;
    paletteWarmPromise = null;
  };

  const warmPaletteCache = (appearance) => {
    if (hasCachedPalette(appearance)) return Promise.resolve(getCachedPalette(appearance));
    if (paletteWarmPromise) return paletteWarmPromise;
    paletteWarmPromise = (async () => {
      try {
        const cap = await capturePetBitmap({ padRatio: 0.12, maxDim: 128, timeoutMs: 360 });
        if (!cap) return getCachedPalette(appearance);
        const pal = extractPaletteFromBitmap(cap.bitmap, 5);
        cap.close();
        cachePaletteForAppearance(appearance, pal);
        return pal;
      } catch {
        return getCachedPalette(appearance);
      } finally {
        paletteWarmPromise = null;
      }
    })();
    return paletteWarmPromise;
  };

  const samplePetPalette = async (opts = {}) => {
    const maxColors = typeof opts === 'number' ? opts : (opts?.maxColors ?? 5);
    const appearance = opts && typeof opts === 'object' ? opts.appearance : null;
    if (opts && typeof opts === 'object' && opts.bitmap) {
      const pal = extractPaletteFromBitmap(opts.bitmap, maxColors);
      cachePaletteForAppearance(appearance, pal);
      return pal;
    }
    if (!(opts && typeof opts === 'object' && opts.force) && hasCachedPalette(appearance)) {
      return getCachedPalette(appearance);
    }
    const cap = await capturePetBitmap({ padRatio: 0.15, maxDim: 128 });
    const palette = extractPaletteFromBitmap(cap ? cap.bitmap : null, maxColors);
    if (cap) {
      cap.close();
      cachePaletteForAppearance(appearance, palette);
    }
    return palette;
  };

  /* ---------- 统一静态素材 URL 解析、图片解码缓存与音频播放 ---------- */
  const resolveAssetUrl = (ref) => {
    if (!ref || typeof ref !== 'string') return '';
    const trimmed = ref.trim();
    if (!trimmed) return '';
    if (/^(https?:\/\/|\/|data:)/i.test(trimmed)) return trimmed;
    const cleaned = trimmed.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
    if (!cleaned) return '';
    return '/edge/assets/' + cleaned.split('/').map((seg) => encodeURIComponent(seg)).join('/');
  };

  const imageBitmapCache = new Map(); // url -> ImageBitmap
  const imageLoadPending = new Map(); // url -> Promise<ImageBitmap | null>

  const decodeImageViaImgElement = async (url, maxDim = 2048) => {
    const img = await new Promise((resolve, reject) => {
      const im = new Image();
      im.onload = () => resolve(im);
      im.onerror = () => reject(new Error('image_load_failed'));
      im.src = url;
    });
    const natW = img.naturalWidth || img.width || 1;
    const natH = img.naturalHeight || img.height || 1;
    const scale = Math.min(1, maxDim / Math.max(1, natW, natH));
    const w = Math.max(1, Math.round(natW * scale));
    const h = Math.max(1, Math.round(natH * scale));
    const off = document.createElement('canvas');
    off.width = w;
    off.height = h;
    const og = off.getContext('2d');
    if (!og) return null;
    og.clearRect(0, 0, w, h);
    og.drawImage(img, 0, 0, w, h);
    return typeof createImageBitmap === 'function' ? await createImageBitmap(off) : off;
  };

  const loadImage = (ref, opts = {}) => {
    const url = resolveAssetUrl(ref);
    if (!url) return Promise.resolve(null);
    const force = Boolean(opts && opts.force);
    if (!force && imageBitmapCache.has(url)) {
      return Promise.resolve(imageBitmapCache.get(url));
    }
    if (!force && imageLoadPending.has(url)) {
      return imageLoadPending.get(url);
    }
    const fetchUrl = force ? `${url}${url.includes('?') ? '&' : '?'}v=${Date.now()}` : url;
    const promise = (async () => {
      try {
        let bm = null;
        const isSvg = /\.svg(\?|$)/i.test(url) || /^data:image\/svg\+xml/i.test(url);
        if (!isSvg && typeof createImageBitmap === 'function') {
          try {
            const res = await fetch(fetchUrl);
            if (res.ok) {
              const blob = await res.blob();
              bm = await createImageBitmap(blob);
            }
          } catch {
            bm = null;
          }
        }
        if (!bm) {
          bm = await decodeImageViaImgElement(fetchUrl, Number(opts?.maxDim) || 2048);
        }
        if (bm) {
          const prev = imageBitmapCache.get(url);
          if (prev && prev !== bm && typeof prev.close === 'function') {
            try { prev.close(); } catch { /* ignore */ }
          }
          imageBitmapCache.set(url, bm);
        }
        return bm;
      } catch {
        return null;
      } finally {
        imageLoadPending.delete(url);
      }
    })();
    imageLoadPending.set(url, promise);
    return promise;
  };

  const getCachedImage = (ref) => {
    const url = resolveAssetUrl(ref);
    return url ? (imageBitmapCache.get(url) || null) : null;
  };

  const invalidateAssetCache = (files) => {
    const glEng = getEngine('webgl2');
    if (!Array.isArray(files) || files.length === 0) {
      for (const bm of imageBitmapCache.values()) {
        try { if (bm && typeof bm.close === 'function') bm.close(); } catch { /* ignore */ }
      }
      imageBitmapCache.clear();
      imageLoadPending.clear();
      if (glEng && typeof glEng.invalidateTextures === 'function') glEng.invalidateTextures();
      return;
    }
    const urls = files.map((f) => resolveAssetUrl(f)).filter(Boolean);
    for (const url of urls) {
      const bm = imageBitmapCache.get(url);
      if (bm && typeof bm.close === 'function') {
        try { bm.close(); } catch { /* ignore */ }
      }
      imageBitmapCache.delete(url);
      imageLoadPending.delete(url);
    }
    if (glEng && typeof glEng.invalidateTextures === 'function') glEng.invalidateTextures(urls);
  };

  const audioPreloadCache = new Map(); // url -> HTMLAudioElement

  const resolveAudioUrl = (soundRef) => {
    if (!soundRef || typeof soundRef !== 'string') return '';
    const ref = soundRef.trim();
    if (!ref) return '';
    return /^(https?:\/\/|\/|data:)/i.test(ref) ? ref : resolveAssetUrl(ref);
  };

  const prewarmAudio = (refs) => {
    const list = Array.isArray(refs) ? refs : [refs];
    const tasks = [];
    for (const ref of list) {
      const url = resolveAudioUrl(ref);
      if (!url || audioPreloadCache.has(url)) continue;
      if (audioPreloadCache.size >= 24) {
        const firstKey = audioPreloadCache.keys().next().value;
        if (firstKey !== undefined) audioPreloadCache.delete(firstKey);
      }
      try {
        const el = new Audio();
        el.preload = 'auto';
        el.src = url;
        audioPreloadCache.set(url, el);
        if (typeof el.load === 'function') el.load();
        tasks.push(fetch(url).then((r) => (r.ok ? r.arrayBuffer() : null)).catch(() => null));
      } catch { /* ignore */ }
    }
    return tasks.length > 0 ? Promise.all(tasks) : Promise.resolve([]);
  };

  const triggerSound = (soundRef, volumeScale = 1, audioCfg = null) => {
    if (!soundRef || typeof soundRef !== 'string') return;
    if (audioCfg && audioCfg.enabled === false) return;
    const url = resolveAudioUrl(soundRef);
    if (!url) return;
    try {
      const cached = audioPreloadCache.get(url);
      const audio = cached && cached.readyState >= 2
        ? cached.cloneNode(true)
        : new Audio(url);
      const baseVol = audioCfg && typeof audioCfg.volume === 'number' && Number.isFinite(audioCfg.volume)
        ? clamp01(audioCfg.volume)
        : 0.85;
      audio.volume = clamp01(baseVol * (Number.isFinite(Number(volumeScale)) ? Number(volumeScale) : 1));
      const p = audio.play();
      if (p && typeof p.catch === 'function') p.catch(() => {});
    } catch { /* ignore */ }
  };

  /* ---------- 声明式屏幕快照（screenCapture）与统一预加载器（prepareEffectResources） ---------- */
  const resolveScreenCaptureSpec = (eff, phase = 'out') => {
    if (!eff || !eff.screenCapture) return null;
    const normPhase = phase === 'playIn' ? 'in'
      : phase === 'playPerch' ? 'perch'
      : phase === 'playOut' ? 'out'
      : (phase === 'in' || phase === 'perch' || phase === 'fx' ? phase : 'out');
    const raw = eff.screenCapture;
    let phaseOpt = null;
    if (raw === true) {
      phaseOpt = {};
    } else if (raw && typeof raw === 'object') {
      const hasPhaseKey = 'out' in raw || 'in' in raw || 'perch' in raw;
      if (hasPhaseKey) {
        const picked = raw[normPhase];
        if (!picked) return null;
        phaseOpt = picked === true ? {} : (typeof picked === 'object' ? picked : null);
      } else {
        phaseOpt = raw;
      }
    }
    if (!phaseOpt) return null;
    const scale = typeof phaseOpt.scale === 'number' && Number.isFinite(phaseOpt.scale)
      ? Math.max(0.25, Math.min(1.0, phaseOpt.scale))
      : 0.5;
    const timeoutMs = typeof phaseOpt.timeoutMs === 'number' && Number.isFinite(phaseOpt.timeoutMs)
      ? Math.max(100, Math.min(1500, Math.round(phaseOpt.timeoutMs)))
      : 380;
    const hideOverlay = typeof phaseOpt.hideOverlay === 'boolean'
      ? phaseOpt.hideOverlay
      : true;
    const spec = {
      scale,
      timeoutMs,
      hideOverlay,
      nearest: Boolean(phaseOpt.nearest),
      flipY: Boolean(phaseOpt.flipY),
      premultiplyAlpha: phaseOpt.premultiplyAlpha === true,
    };
    spec.key = `${scale.toFixed(2)}|${hideOverlay ? 1 : 0}`;
    return spec;
  };

  const SNAP_HIDE_STYLE_ID = 'coopanion-edge-snap-hide';
  let tempDomHideCount = 0;

  const isElementInvisible = (el) => {
    if (!el) return true;
    if (el.hidden) return true;
    if (el.style && (el.style.display === 'none' || el.style.visibility === 'hidden' || el.style.opacity === '0')) {
      return true;
    }
    try {
      const cs = typeof window !== 'undefined' && typeof window.getComputedStyle === 'function'
        ? window.getComputedStyle(el)
        : null;
      if (!cs) return false;
      return cs.display === 'none' || cs.visibility === 'hidden' || Number.parseFloat(cs.opacity) <= 0.001;
    } catch {
      return false;
    }
  };

  const isOverlayAlreadyHidden = () => {
    if (typeof document === 'undefined') return false;
    const hasPrehide = Boolean(document.getElementById('coopanion-edge-prehide'));
    const layer = getLayer();
    if (!hasPrehide && !isElementInvisible(layer)) return false;

    const fxCanvasIds = [
      'coopanion-fx-behind-2d-canvas',
      'coopanion-fx-behind-gl-canvas',
      'coopanion-fx-front-2d-canvas',
      'coopanion-fx-front-gl-canvas',
    ];
    for (const id of fxCanvasIds) {
      if (!isElementInvisible(document.getElementById(id))) return false;
    }

    const menu = document.getElementById('menu');
    const tools = document.getElementById('tools');
    const wheel = document.getElementById('wheel');
    if (!isElementInvisible(menu) || !isElementInvisible(tools) || !isElementInvisible(wheel)) return false;

    if (!hasPrehide) {
      const rootVar = document.documentElement?.style?.getPropertyValue('--fx-pet-opacity')?.trim();
      if (rootVar !== '0' && typeof document.querySelectorAll === 'function') {
        const bubbles = document.querySelectorAll('.bubble');
        for (const b of bubbles) {
          if (!isElementInvisible(b)) return false;
        }
      }
    }
    return true;
  };

  const acquireDomSnapHide = () => {
    if (typeof document === 'undefined') return;
    if (tempDomHideCount === 0 && !document.getElementById(SNAP_HIDE_STYLE_ID)) {
      const style = document.createElement('style');
      style.id = SNAP_HIDE_STYLE_ID;
      style.textContent = 'body{opacity:0!important;transition:none!important;}';
      const parent = document.head || document.documentElement;
      if (parent && typeof parent.appendChild === 'function') parent.appendChild(style);
    }
    tempDomHideCount += 1;
  };

  const releaseDomSnapHide = () => {
    tempDomHideCount = Math.max(0, tempDomHideCount - 1);
    if (tempDomHideCount === 0 && typeof document !== 'undefined') {
      const style = document.getElementById(SNAP_HIDE_STYLE_ID);
      if (style && typeof style.remove === 'function') style.remove();
    }
  };

  const waitDomHideReady = () => new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      resolve();
    };
    const timer = setTimeout(finish, 48);
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          clearTimeout(timer);
          finish();
        });
      });
    }
  });

  const captureScreenBackdrop = async (opts) => {
    const spec = opts && typeof opts === 'object' ? opts : {};
    const scale = typeof spec.scale === 'number' && Number.isFinite(spec.scale)
      ? Math.max(0.25, Math.min(1.0, spec.scale))
      : 0.5;
    const timeoutMs = typeof spec.timeoutMs === 'number' && Number.isFinite(spec.timeoutMs)
      ? Math.max(100, Math.min(1500, Math.round(spec.timeoutMs)))
      : 380;
    const hide = spec.hideOverlay === false ? '0' : '1';
    let url = `/edge/screen-snap?scale=${encodeURIComponent(scale.toFixed(2))}&hide=${hide}&timeout=${encodeURIComponent(String(timeoutMs))}`;
    if (
      typeof window !== 'undefined'
      && typeof window.screenX === 'number'
      && typeof window.screenY === 'number'
      && window.innerWidth > 0
      && window.innerHeight > 0
    ) {
      const dpr = Math.max(1, Number(window.devicePixelRatio) || 1);
      const wx = Math.round(window.screenX * dpr);
      const wy = Math.round(window.screenY * dpr);
      const ww = Math.round(window.innerWidth * dpr);
      const wh = Math.round(window.innerHeight * dpr);
      if (ww >= 4 && wh >= 4) {
        url += `&wx=${wx}&wy=${wy}&ww=${ww}&wh=${wh}`;
      }
    }
    const headers = {};
    const snapToken = typeof window.__coopanionScreenSnapToken === 'string'
      ? window.__coopanionScreenSnapToken.trim()
      : '';
    if (snapToken) headers['X-Coopanion-Snap-Token'] = snapToken;

    // PC Electron 桌宠窗：用 DOM CSS 瞬隐替代动态切换 setContentProtection（避免 Windows DWM 重建透明层闪白）：
    // - Android 端（存在 CoopanionNative）仍走原生 OverlayWindowController 瞬隐，此处不重复隐藏；
    // - 用户已常开「不出现在截图和录屏里」或页面处于 prehide/全隐态（如入场阶段）时自动跳过，实现 0 闪烁。
    const isAndroidNative = typeof window !== 'undefined'
      && Boolean(window.CoopanionNative || window.__coopanionAndroidFxBridgeInstalled);
    const isDesktopPetHost = typeof window !== 'undefined' && Boolean(window.petHost) && !isAndroidNative;
    const needsDomHide = hide === '1'
      && isDesktopPetHost
      && window.__coopanionUserHideFromCapture !== true
      && (spec.forceWaitDomHide === true || !isOverlayAlreadyHidden());

    let acquiredDomHide = false;
    let timer = null;
    try {
      let res = null;
      try {
        if (needsDomHide) {
          acquireDomSnapHide();
          acquiredDomHide = true;
          await waitDomHideReady();
        }
        const ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
        timer = ctl ? setTimeout(() => { try { ctl.abort(); } catch { /* ignore */ } }, timeoutMs + 140) : null;
        res = await fetch(url, { cache: 'no-store', headers, ...(ctl ? { signal: ctl.signal } : {}) });
      } finally {
        // 服务端在返回响应头前已完成同步 GDI 截屏，fetch 返回瞬间立即恢复 DOM 可见性，无需等到 blob 传输与位图解码完成
        if (acquiredDomHide) {
          acquiredDomHide = false;
          releaseDomSnapHide();
        }
      }
      if (!res || res.status !== 200) return null;
      const blob = await res.blob();
      if (!blob || blob.size === 0 || typeof createImageBitmap !== 'function') return null;
      const bitmap = await createImageBitmap(blob);
      if (!bitmap || !bitmap.width || !bitmap.height) {
        try { if (bitmap && typeof bitmap.close === 'function') bitmap.close(); } catch { /* ignore */ }
        return null;
      }
      return {
        bitmap,
        width: bitmap.width,
        height: bitmap.height,
        close() {
          try { if (typeof bitmap.close === 'function') bitmap.close(); } catch { /* ignore */ }
        },
      };
    } catch {
      return null;
    } finally {
      if (timer) clearTimeout(timer);
      if (acquiredDomHide) {
        releaseDomSnapHide();
      }
    }
  };

  let preparedScreenSnapSlot = null;
  let preparedScreenSnapTimer = null;

  const clearPreparedScreenSnap = (transferId) => {
    if (!preparedScreenSnapSlot) return;
    if (transferId && preparedScreenSnapSlot.transferId && preparedScreenSnapSlot.transferId !== transferId) return;
    if (preparedScreenSnapTimer) {
      clearTimeout(preparedScreenSnapTimer);
      preparedScreenSnapTimer = null;
    }
    const old = preparedScreenSnapSlot;
    preparedScreenSnapSlot = null;
    try { if (old.cap && typeof old.cap.close === 'function') old.cap.close(); } catch { /* ignore */ }
  };

  const storePreparedScreenSnap = ({ transferId = '', effectId = '', phase = 'in', specKey = '', cap = null, ttlMs = 15000 }) => {
    clearPreparedScreenSnap();
    if (!cap || !cap.bitmap) return;
    const safeTtl = Math.max(2000, Math.min(30000, Number(ttlMs) || 15000));
    preparedScreenSnapSlot = {
      transferId: String(transferId || ''),
      effectId: String(effectId || ''),
      phase: String(phase || 'in'),
      specKey: String(specKey || ''),
      cap,
      expiresAt: Date.now() + safeTtl,
    };
    preparedScreenSnapTimer = setTimeout(() => {
      clearPreparedScreenSnap();
    }, safeTtl);
  };

  const consumePreparedScreenSnap = (transferId, effectId, phase, specKey) => {
    const slot = preparedScreenSnapSlot;
    if (!slot) return null;
    if (Date.now() > slot.expiresAt) {
      clearPreparedScreenSnap();
      return null;
    }
    const tid = String(transferId || '');
    if (slot.transferId && tid && slot.transferId !== tid) return null;
    if (slot.effectId && effectId && slot.effectId !== effectId) return null;
    if (slot.phase && phase && slot.phase !== phase) return null;
    if (slot.specKey && specKey && slot.specKey !== specKey) return null;
    if (preparedScreenSnapTimer) {
      clearTimeout(preparedScreenSnapTimer);
      preparedScreenSnapTimer = null;
    }
    preparedScreenSnapSlot = null;
    return slot.cap;
  };

  const collectDeclaredCueSounds = (eff, phase) => {
    if (!eff || !eff.cues || typeof eff.cues !== 'object') return [];
    const list = Array.isArray(eff.cues)
      ? eff.cues
      : (Array.isArray(eff.cues[phase]) ? eff.cues[phase] : []);
    const sounds = [];
    for (const cue of list) {
      if (cue && typeof cue.sound === 'string' && cue.sound.trim()) {
        sounds.push(cue.sound.trim());
      }
    }
    return sounds;
  };

  /**
   * 统一提前预加载器（shaders + images + audio + palette + 可选 screenCapture）。
   * 若传入 waitBeforeScreenSnap（如等待落地 Promise），则先并发热静态资源，待其完成后再抓最新屏幕快照。
   */
  const prepareEffectResources = async (eff, opts = {}) => {
    if (!eff) return { prepared: false };
    const phase = opts.phase === 'in' || opts.phase === 'perch' || opts.phase === 'fx' ? opts.phase : 'out';
    const glEng = opts.glEng || getEngine('webgl2');
    const transferId = typeof opts.transferId === 'string' ? opts.transferId : '';
    const appearance = opts.appearance && typeof opts.appearance === 'object' ? opts.appearance : null;

    // 1. 优先触发当前特效的 WebGL2 着色器编译与已收缩槽位尺寸预恢复（layer:'dual' 双槽）
    const rendererName = normalizeRenderer(eff.renderer);
    const isDual = typeof eff.layer === 'string' && eff.layer.trim().toLowerCase() === 'dual';
    const targetLayers = isDual ? ['behind', 'front'] : [normalizeLayer(eff.layer)];
    if (rendererName === 'webgl2' && glEng) {
      for (const l of targetLayers) {
        if (eff.shaders && typeof glEng.getPrograms === 'function') {
          try { glEng.getPrograms(eff.id, l); } catch { /* ignore */ }
        } else if (typeof glEng.getSlot === 'function') {
          const slot = glEng.getSlot(l);
          if (slot && typeof slot.ensureGL === 'function') {
            try { slot.ensureGL(false); } catch { /* ignore */ }
          }
        }
      }
    } else if (rendererName === '2d' && typeof core.getSlot === 'function') {
      for (const l of targetLayers) {
        const slot = core.getSlot('2d', l);
        if (slot && typeof slot.getCanvas === 'function' && slot.getCanvas() && typeof slot.ensureReady === 'function') {
          try { slot.ensureReady(false); } catch { /* ignore */ }
        }
      }
    }

    // 2. 并发预热 images + audio + palette（与外部 waitBeforeScreenSnap 并行）
    const imgCheck = resolveDeclaredImagesSync(eff, glEng);
    const audioRefs = collectDeclaredCueSounds(eff, phase);
    const staticTasks = [
      !imgCheck.ready ? resolveDeclaredImagesAsync(eff, imgCheck.entries, glEng).catch(() => null) : Promise.resolve(null),
      audioRefs.length > 0 ? prewarmAudio(audioRefs).catch(() => null) : Promise.resolve(null),
      !hasCachedPalette(appearance) ? warmPaletteCache(appearance).catch(() => null) : Promise.resolve(null),
    ];
    if (opts.waitBeforeScreenSnap && typeof opts.waitBeforeScreenSnap.then === 'function') {
      staticTasks.push(opts.waitBeforeScreenSnap.catch(() => null));
    }
    await Promise.all(staticTasks);

    // 3. 声明式 screenCapture 预抓（浮层当前可见且需 hideOverlay 时跳过预抓：
    //    既避免起播前提前闪窗，也避免同机自测 prepare(in) 在退场前就把仍在场上的角色截进背景快照）
    let screenCaptured = false;
    const screenSpec = resolveScreenCaptureSpec(eff, phase);
    const skipForVisibleOverlay = Boolean(screenSpec && screenSpec.hideOverlay === true && !isOverlayAlreadyHidden());
    if (screenSpec && !skipForVisibleOverlay && opts.captureScreen !== false) {
      const cap = await captureScreenBackdrop(screenSpec);
      if (cap && cap.bitmap) {
        storePreparedScreenSnap({
          transferId,
          effectId: eff.id || '',
          phase,
          specKey: screenSpec.key,
          cap,
          ttlMs: opts.ttlMs || 15000,
        });
        screenCaptured = true;
      }
    }
    return { prepared: true, screenCaptured };
  };

  /* ---------- 公共声明式资源准备器与托管帧循环（传送 / 普通特效共用） ---------- */
  const parseDeclaredImages = (def) => {
    if (!def || !def.images || typeof def.images !== 'object') return [];
    const entries = [];
    for (const [key, raw] of Object.entries(def.images)) {
      if (typeof raw === 'string' && raw.trim()) {
        entries.push({ key, src: raw.trim(), opts: {} });
      } else if (raw && typeof raw === 'object' && typeof raw.src === 'string' && raw.src.trim()) {
        entries.push({
          key,
          src: raw.src.trim(),
          opts: {
            nearest: Boolean(raw.nearest),
            flipY: Boolean(raw.flipY),
            premultiplyAlpha: raw.premultiplyAlpha !== false,
          },
        });
      }
    }
    return entries;
  };

  const prewarmDeclaredImages = (def) => {
    const entries = parseDeclaredImages(def);
    if (entries.length === 0) return;
    const run = () => {
      for (const item of entries) void loadImage(item.src);
    };
    if (typeof requestIdleCallback === 'function') {
      requestIdleCallback(run, { timeout: 1200 });
    } else {
      setTimeout(run, 350);
    }
  };

  const resolveDeclaredImagesSync = (def, glEng) => {
    const entries = parseDeclaredImages(def);
    if (entries.length === 0) return { ready: true, images: null, textures: null, entries };
    const isGl2 = normalizeRenderer(def.renderer) === 'webgl2';
    const targetLayer = normalizeLayer(def && def.layer);
    const images = Object.create(null);
    const textures = Object.create(null);
    for (const item of entries) {
      const bm = getCachedImage(item.src);
      if (!bm) return { ready: false, images: null, textures: null, entries };
      images[item.key] = bm;
      if (isGl2 && glEng && typeof glEng.getImageTexture === 'function') {
        const url = resolveAssetUrl(item.src);
        textures[item.key] = glEng.getImageTexture(url, bm, item.opts, targetLayer);
      }
    }
    return { ready: true, images, textures, entries };
  };

  const resolveDeclaredImagesAsync = async (def, entries, glEng) => {
    const list = Array.isArray(entries) ? entries : parseDeclaredImages(def);
    const isGl2 = normalizeRenderer(def && def.renderer) === 'webgl2';
    const targetLayer = normalizeLayer(def && def.layer);
    const images = Object.create(null);
    const textures = Object.create(null);
    await Promise.all(
      list.map(async (item) => {
        const bm = await loadImage(item.src);
        if (!bm) return;
        images[item.key] = bm;
        if (isGl2 && glEng && typeof glEng.getImageTexture === 'function') {
          const url = resolveAssetUrl(item.src);
          textures[item.key] = glEng.getImageTexture(url, bm, item.opts, targetLayer);
        }
      }),
    );
    return { images, textures };
  };

  window.__coopanionCapturePetBitmap = capturePetBitmap;
  window.__coopanionSamplePetPalette = samplePetPalette;
  Object.assign(core, {
    releaseTrackedBitmaps,
    capturePetBitmap,
    samplePetPalette,
    getCachedPalette,
    hasCachedPalette,
    cachePaletteForAppearance,
    invalidatePaletteCache,
    warmPaletteCache,
    assetUrl: resolveAssetUrl,
    loadImage,
    getCachedImage,
    invalidateAssetCache,
    prewarmAudio,
    triggerSound,
    resolveScreenCaptureSpec,
    isOverlayAlreadyHidden,
    captureScreenBackdrop,
    clearPreparedScreenSnap,
    consumePreparedScreenSnap,
    prepareEffectResources,
    parseDeclaredImages,
    prewarmDeclaredImages,
    resolveDeclaredImagesSync,
    resolveDeclaredImagesAsync,
  });
})();
