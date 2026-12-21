/**
 * 零侵入注入到 `/figure-frame` 沙箱 iframe 内的 GPU 位图直传脚本：
 * - 响应父页面 `coopanion:capture-frame` 消息；
 * - 使用 `createImageBitmap` 将当前桌宠主 `<canvas>` 零拷贝 Transferable 转移给父页面；
 * - 供 `ctx.capturePetBitmap()` 与 `ctx.samplePetPalette()` 实现原画像素级粒子消散/重组与真实主色提取。
 */
(() => {
  if (window.__coopanionFrameCaptureInstalled) return;
  window.__coopanionFrameCaptureInstalled = true;

  const detectCanvasFlip = (cv) => {
    let flipX = false;
    let flipY = false;
    let aspectScale = 1;
    try {
      let m = typeof DOMMatrix === 'function' ? new DOMMatrix() : null;
      let el = cv;
      let fo = null;
      while (el && el.nodeType === 1) {
        const tag = String(el.localName || el.tagName || '').toLowerCase();
        if (tag === 'foreignobject') {
          fo = el;
          break;
        }
        if (m && typeof window.getComputedStyle === 'function') {
          const tf = window.getComputedStyle(el).transform;
          if (tf && tf !== 'none') {
            m = new DOMMatrix(tf).multiply(m);
          }
        }
        el = el.parentElement || el.parentNode;
      }
      if (fo && typeof fo.getScreenCTM === 'function') {
        const ctm = fo.getScreenCTM();
        if (ctm) {
          if (m) {
            m = new DOMMatrix([ctm.a, ctm.b, ctm.c, ctm.d, ctm.e, ctm.f]).multiply(m);
          } else {
            m = { a: ctm.a, b: ctm.b, c: ctm.c, d: ctm.d };
          }
        }
      }
      if (m) {
        const det = m.a * m.d - m.b * m.c;
        if (det < -1e-6) {
          if (m.a > 0 && m.d < 0) {
            flipY = true;
          } else {
            flipX = true;
          }
        } else if (m.a < -1e-6 && m.d < -1e-6) {
          flipX = true;
          flipY = true;
        }
        const sxMag = Math.hypot(m.a, m.b);
        const syMag = Math.hypot(m.c, m.d);
        if (syMag > 1e-4) aspectScale = sxMag / syMag;
      }
    } catch { /* ignore */ }
    return { flipX, flipY, aspectScale };
  };

  const findSvgPetGroup = (svg) => {
    if (!svg) return null;
    for (const child of Array.from(svg.children || [])) {
      if (String(child.localName || child.tagName || '').toLowerCase() !== 'g') continue;
      const tf = child.getAttribute('transform') || '';
      if (tf.includes('scale(')) return child;
    }
    return svg.querySelector('g[transform*="scale("]');
  };

  const measureSvgPetAspectScale = (petG) => {
    if (!petG) return 1;
    try {
      const tf = petG.getAttribute('transform') || '';
      const m = /scale\(\s*([+-]?\d*\.?\d+(?:e[+-]?\d+)?)[\s,]+([+-]?\d*\.?\d+(?:e[+-]?\d+)?)\s*\)/i.exec(tf);
      if (m) {
        const sx = Math.abs(Number(m[1]));
        const sy = Math.abs(Number(m[2]));
        if (Number.isFinite(sx) && Number.isFinite(sy) && sy > 1e-4) return sx / sy;
      }
      if (typeof petG.getCTM === 'function') {
        const ctm = petG.getCTM();
        if (ctm) {
          const sxMag = Math.hypot(ctm.a, ctm.b);
          const syMag = Math.hypot(ctm.c, ctm.d);
          if (syMag > 1e-4) return sxMag / syMag;
        }
      }
    } catch { /* ignore */ }
    return 1;
  };

  const waitForTurnSettle = async (measureScale, maxWaitMs = 220) => {
    let scale = measureScale();
    if (!(scale < 0.72)) return { waited: false, scale };
    const nowFn = () => (typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now());
    const deadline = nowFn() + Math.max(0, maxWaitMs);
    while (scale < 0.78 && nowFn() < deadline) {
      await new Promise((r) => (typeof requestAnimationFrame === 'function' ? requestAnimationFrame(r) : setTimeout(r, 16)));
      scale = measureScale();
    }
    return { waited: true, scale };
  };

  const drawCanvasToOffscreen = (cv, sx, sy, sw, sh, outW, outH, flipX, flipY, willReadFrequently) => {
    const off = document.createElement('canvas');
    off.width = outW;
    off.height = outH;
    const og = off.getContext('2d', willReadFrequently ? { willReadFrequently: true } : undefined);
    if (!og) return null;
    og.clearRect(0, 0, outW, outH);
    if (flipX || flipY) {
      og.save();
      og.translate(flipX ? outW : 0, flipY ? outH : 0);
      og.scale(flipX ? -1 : 1, flipY ? -1 : 1);
      og.drawImage(cv, sx, sy, sw, sh, 0, 0, outW, outH);
      og.restore();
    } else {
      og.drawImage(cv, sx, sy, sw, sh, 0, 0, outW, outH);
    }
    return { off, og };
  };

  const pickMainCanvas = () => {
    const list = Array.from(document.querySelectorAll('canvas'));
    let best = null;
    let bestArea = 0;
    for (const cv of list) {
      if (!cv || !cv.width || !cv.height) continue;
      const rect = cv.getBoundingClientRect();
      if (rect.width <= 1 || rect.height <= 1) continue;
      const area = rect.width * rect.height;
      if (area > bestArea) {
        bestArea = area;
        best = { cv, rect };
      }
    }
    return best;
  };

  const pickMainSvg = () => {
    const list = Array.from(document.querySelectorAll('svg.kit, svg'));
    let best = null;
    let bestArea = 0;
    for (const svg of list) {
      if (!svg) continue;
      const rect = svg.getBoundingClientRect();
      if (rect.width <= 1 || rect.height <= 1) continue;
      const area = rect.width * rect.height;
      if (area > bestArea) {
        bestArea = area;
        best = { svg, rect };
      }
    }
    return best;
  };

  const captureFromSvg = (pickedSvg, crop, reqMaxDim = 512) => {
    const { svg, rect } = pickedSvg;
    let cx = rect.left;
    let cy = rect.top;
    let cw = rect.width;
    let ch = rect.height;

    if (crop && typeof crop.x === 'number' && typeof crop.y === 'number' && typeof crop.w === 'number' && typeof crop.h === 'number') {
      const x1 = Math.max(rect.left, crop.x);
      const y1 = Math.max(rect.top, crop.y);
      const x2 = Math.min(rect.right, crop.x + crop.w);
      const y2 = Math.min(rect.bottom, crop.y + crop.h);
      if (x2 - x1 > 2 && y2 - y1 > 2) {
        cx = x1;
        cy = y1;
        cw = x2 - x1;
        ch = y2 - y1;
      }
    }

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const maxDim = Math.max(64, Math.min(512, Number(reqMaxDim) || 512));
    const scale = Math.min(dpr, maxDim / Math.max(1, cw, ch));
    const outW = Math.max(1, Math.round(cw * scale));
    const outH = Math.max(1, Math.round(ch * scale));

    const clone = svg.cloneNode(true);
    clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
    clone.setAttribute('xmlns:xlink', 'http://www.w3.org/1999/xlink');
    clone.setAttribute('width', String(cw));
    clone.setAttribute('height', String(ch));
    clone.setAttribute('viewBox', `${cx - rect.left} ${cy - rect.top} ${cw} ${ch}`);
    const theme = document.documentElement.getAttribute('data-theme');
    if (theme) clone.setAttribute('data-theme', theme);
    const rootStyle = document.documentElement.getAttribute('style');
    if (rootStyle) {
      const existingStyle = clone.getAttribute('style') || '';
      clone.setAttribute('style', `${rootStyle};${existingStyle}`);
    }

    // 清理空 href 或隐藏的 <image>，并标记是否仍存在外部贴图以便父页走无解析快路径
    let hasExternalImages = false;
    for (const imEl of Array.from(clone.querySelectorAll('image'))) {
      const vis = imEl.getAttribute('visibility');
      const disp = imEl.style && imEl.style.display;
      const href = (imEl.getAttribute('href') || imEl.getAttribute('xlink:href') || '').trim();
      if (vis === 'hidden' || disp === 'none' || !href) {
        imEl.remove();
      } else if (!href.startsWith('data:')) {
        hasExternalImages = true;
      }
    }

    const cssChunks = [];
    for (const st of document.querySelectorAll('style')) {
      if (st && st.textContent) cssChunks.push(st.textContent);
    }
    if (cssChunks.length > 0) {
      const styleEl = document.createElementNS('http://www.w3.org/2000/svg', 'style');
      styleEl.textContent = cssChunks.join('\n');
      clone.insertBefore(styleEl, clone.firstChild);
    }

    const xml = new XMLSerializer().serializeToString(clone);
    return {
      svgXml: xml,
      hasExternalImages,
      width: outW,
      height: outH,
      rect: { x: cx, y: cy, width: cw, height: ch },
    };
  };

  const SVG_NS = 'http://www.w3.org/2000/svg';
  let frameSvgDefsHost = null;

  const ensureFrameSvgDefs = () => {
    if (frameSvgDefsHost && frameSvgDefsHost.isConnected) {
      const existingDefs = frameSvgDefsHost.querySelector('defs');
      if (existingDefs) return existingDefs;
    }
    if (!document.body) return null;
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.id = 'coopanion-frame-svg-defs';
    svg.setAttribute('aria-hidden', 'true');
    svg.style.cssText = 'position:fixed;left:0;top:0;width:0;height:0;pointer-events:none;overflow:hidden;';
    const defs = document.createElementNS(SVG_NS, 'defs');
    svg.appendChild(defs);
    document.body.appendChild(svg);
    frameSvgDefsHost = svg;
    return defs;
  };

  const findFilterInFrame = (id) => {
    if (!frameSvgDefsHost || !frameSvgDefsHost.isConnected || !id) return null;
    const defs = frameSvgDefsHost.querySelector('defs');
    if (!defs) return null;
    return defs.querySelector(`filter[id="${id.replace(/"/g, '\\"')}"]`);
  };

  const handleSvgFilterMessage = (msg) => {
    if (msg.type === 'coopanion:svg-filter-register') {
      const cleanId = typeof msg.id === 'string' ? msg.id.trim() : '';
      if (!cleanId) return true;
      const defs = ensureFrameSvgDefs();
      if (!defs) return true;
      const prev = defs.querySelector(`filter[id="${cleanId.replace(/"/g, '\\"')}"]`);
      if (prev) prev.remove();
      const filterEl = document.createElementNS(SVG_NS, 'filter');
      filterEl.setAttribute('id', cleanId);
      if (msg.attrs && typeof msg.attrs === 'object') {
        for (const [k, v] of Object.entries(msg.attrs)) {
          if (v !== undefined && v !== null) filterEl.setAttribute(k, String(v));
        }
      }
      if (typeof msg.innerMarkup === 'string') {
        filterEl.innerHTML = msg.innerMarkup;
      }
      defs.appendChild(filterEl);
      return true;
    }
    if (msg.type === 'coopanion:svg-filter-patch') {
      const cleanId = typeof msg.id === 'string' ? msg.id.trim() : '';
      const filterEl = findFilterInFrame(cleanId);
      if (!filterEl || !Array.isArray(msg.patches)) return true;
      for (const patch of msg.patches) {
        if (!patch || !Array.isArray(patch.path) || typeof patch.name !== 'string') continue;
        let node = filterEl;
        for (let i = 0; i < patch.path.length; i += 1) {
          const idx = patch.path[i];
          if (!node || !node.children || idx < 0 || idx >= node.children.length) {
            node = null;
            break;
          }
          node = node.children[idx];
        }
        if (!node) continue;
        if (patch.value === null || patch.value === undefined) {
          node.removeAttribute(patch.name);
        } else {
          node.setAttribute(patch.name, String(patch.value));
        }
      }
      return true;
    }
    if (msg.type === 'coopanion:svg-filter-clear') {
      if (Array.isArray(msg.ids)) {
        for (const rawId of msg.ids) {
          const el = findFilterInFrame(typeof rawId === 'string' ? rawId.trim() : '');
          if (el) el.remove();
        }
      }
      return true;
    }
    if (msg.type === 'coopanion:pet-filter') {
      const target = document.getElementById('root') || document.body;
      if (target) {
        target.style.filter = typeof msg.filter === 'string' ? msg.filter : '';
      }
      return true;
    }
    return false;
  };

  window.addEventListener('message', async (ev) => {
    const msg = ev && ev.data;
    if (!msg || typeof msg !== 'object') return;
    if (handleSvgFilterMessage(msg)) return;
    if (msg.type !== 'coopanion:capture-frame') return;
    const reqId = typeof msg.reqId === 'string' ? msg.reqId : '';
    const reply = (payload, transfers) => {
      try {
        window.parent.postMessage({ type: 'coopanion:capture-frame-res', reqId, ...payload }, '*', transfers || []);
      } catch { /* ignore */ }
    };

    try {
      let crop = msg.crop && typeof msg.crop === 'object' ? msg.crop : null;
      const reqMaxDim = Math.max(64, Math.min(512, Number(msg.maxDim) || 512));
      const maxWaitTurnMs = typeof msg.maxWaitTurnMs === 'number' && Number.isFinite(msg.maxWaitTurnMs)
        ? Math.max(0, Math.min(300, msg.maxWaitTurnMs))
        : 220;
      const picked = pickMainCanvas();
      if (!picked) {
        const pickedSvg = pickMainSvg();
        if (!pickedSvg) {
          reply({ ok: false, error: 'figure_surface_unavailable' });
          return;
        }
        // 若 2D 角色正处于转身压扁过零点阶段，先等几个 rAF 让横向缩放展开，避免残影被截成窄条切片
        const petG = findSvgPetGroup(pickedSvg.svg);
        if (petG && maxWaitTurnMs > 0) {
          const turnWait = await waitForTurnSettle(() => measureSvgPetAspectScale(petG), maxWaitTurnMs);
          if (turnWait.waited) {
            const gr = petG.getBoundingClientRect();
            if (gr.width > 4 && gr.height > 4) {
              const pad = Math.round(Math.max(gr.width, gr.height) * 0.42);
              crop = {
                x: Math.max(0, Math.floor(gr.left - pad)),
                y: Math.max(0, Math.floor(gr.top - pad)),
                w: Math.ceil(gr.width + pad * 2),
                h: Math.ceil(gr.height + pad * 1.75),
              };
            }
          }
        }
        // 将 SVG XML 交由父页（与 127.0.0.1 同源，无 connect-src 'none' 限制）内联外部 <image> 贴图后光栅化
        const svgCap = captureFromSvg(pickedSvg, crop, reqMaxDim);
        reply({
          ok: true,
          svgXml: svgCap.svgXml,
          hasExternalImages: svgCap.hasExternalImages,
          width: svgCap.width,
          height: svgCap.height,
          rect: svgCap.rect,
        });
        return;
      }
      if (typeof createImageBitmap !== 'function') {
        reply({ ok: false, error: 'imagebitmap_unavailable' });
        return;
      }
      const { cv } = picked;
      const prevRectW = picked.rect.width;
      if (maxWaitTurnMs > 0) {
        const turnWait = await waitForTurnSettle(() => detectCanvasFlip(cv).aspectScale, maxWaitTurnMs);
        if (turnWait.waited) {
          const freshRect = cv.getBoundingClientRect();
          if (freshRect.width > prevRectW * 1.15 && crop) {
            const padX = Math.round(freshRect.width * 0.15);
            const ux0 = Math.min(crop.x, Math.floor(freshRect.left - padX));
            const uy0 = Math.min(crop.y, Math.floor(freshRect.top));
            const ux1 = Math.max(crop.x + crop.w, Math.ceil(freshRect.right + padX));
            const uy1 = Math.max(crop.y + crop.h, Math.ceil(freshRect.bottom));
            crop = { x: Math.max(0, ux0), y: Math.max(0, uy0), w: Math.max(1, ux1 - Math.max(0, ux0)), h: Math.max(1, uy1 - Math.max(0, uy0)) };
          }
        }
      }
      const rect = cv.getBoundingClientRect();
      const { flipX, flipY } = detectCanvasFlip(cv);
      const scaleX = cv.width / Math.max(1, rect.width);
      const scaleY = cv.height / Math.max(1, rect.height);

      let sx = 0;
      let sy = 0;
      let sw = cv.width;
      let sh = cv.height;
      let outRect = { x: rect.left, y: rect.top, width: rect.width, height: rect.height };

      if (crop && typeof crop.x === 'number' && typeof crop.y === 'number' && typeof crop.w === 'number' && typeof crop.h === 'number') {
        const cx = Math.max(rect.left, crop.x);
        const cy = Math.max(rect.top, crop.y);
        const cx2 = Math.min(rect.right, crop.x + crop.w);
        const cy2 = Math.min(rect.bottom, crop.y + crop.h);
        const cw = Math.max(0, cx2 - cx);
        const ch = Math.max(0, cy2 - cy);
        if (cw > 2 && ch > 2) {
          const rawSx = flipX ? (rect.right - cx2) * scaleX : (cx - rect.left) * scaleX;
          const rawSy = flipY ? (rect.bottom - cy2) * scaleY : (cy - rect.top) * scaleY;
          sx = Math.max(0, Math.floor(rawSx));
          sy = Math.max(0, Math.floor(rawSy));
          sw = Math.max(1, Math.min(cv.width - sx, Math.ceil(cw * scaleX)));
          sh = Math.max(1, Math.min(cv.height - sy, Math.ceil(ch * scaleY)));
          outRect = { x: cx, y: cy, width: cw, height: ch };
        }
      }

      // 若 iframe 与父页同源（如安卓仅内置形象包的受控环境），优先走原生 createImageBitmap 零拷贝直传（1–3ms，无 GPU→CPU 回读）；
      // 若处于 sandbox allow-scripts 的不透明源（window.origin === 'null'），直接 Transfer ImageBitmap 会被标记为跨域污染（tainted），
      // 此时自动回退到沙箱内离屏 getImageData 纯 RGBA ArrayBuffer 零拷贝转移，父页再以本源还原 100% origin-clean ImageBitmap。
      const maxDim = reqMaxDim;
      const scale = Math.min(1, maxDim / Math.max(1, sw, sh));
      const outW = Math.max(1, Math.round(sw * scale));
      const outH = Math.max(1, Math.round(sh * scale));
      const isSameOrigin = typeof window.origin === 'string' && window.origin !== 'null';
      if (isSameOrigin) {
        try {
          let bitmap = null;
          if (flipX || flipY) {
            const drawn = drawCanvasToOffscreen(cv, sx, sy, sw, sh, outW, outH, flipX, flipY, false);
            if (drawn) bitmap = await createImageBitmap(drawn.off);
          }
          if (!bitmap) {
            const resizeOpts = (outW !== sw || outH !== sh)
              ? { resizeWidth: outW, resizeHeight: outH, resizeQuality: 'medium' }
              : undefined;
            bitmap = resizeOpts
              ? await createImageBitmap(cv, sx, sy, sw, sh, resizeOpts)
              : await createImageBitmap(cv, sx, sy, sw, sh);
          }
          reply(
            {
              ok: true,
              bitmap,
              width: bitmap.width,
              height: bitmap.height,
              rect: outRect,
            },
            [bitmap],
          );
          return;
        } catch {
          // 降级到下方 rgbaBuffer 方案
        }
      }
      try {
        const drawn = drawCanvasToOffscreen(cv, sx, sy, sw, sh, outW, outH, flipX, flipY, true);
        if (drawn) {
          const imgData = drawn.og.getImageData(0, 0, outW, outH);
          const buf = imgData.data.buffer;
          reply(
            {
              ok: true,
              rgbaBuffer: buf,
              width: outW,
              height: outH,
              rect: outRect,
            },
            [buf],
          );
          return;
        }
      } catch {
        // 回退到原始 ImageBitmap 转移（供仅用 2D drawImage 的特效兜底）
      }

      const bitmap = await createImageBitmap(cv, sx, sy, sw, sh);
      reply(
        {
          ok: true,
          bitmap,
          width: bitmap.width,
          height: bitmap.height,
          rect: outRect,
        },
        [bitmap],
      );
    } catch (err) {
      reply({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });

  try {
    window.parent.postMessage({ type: 'coopanion:frame-fx-ready' }, '*');
  } catch { /* ignore */ }
})();
