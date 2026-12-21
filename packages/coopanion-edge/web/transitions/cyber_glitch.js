/* 传送特效：赛博切片 / 信号坍缩（cyber_glitch）— V2.3 2D Canvas 双层夹心 + 移动端贴边倾角适配（兼通用降级兜底） */
(() => {
  if (typeof globalThis.__coopanionRegisterTransition !== 'function') return;

  let runId = 0;
  let activeCap2 = null;

  function releaseTransient() {
    if (activeCap2) {
      try { activeCap2.close(); } catch {}
      activeCap2 = null;
    }
  }

  function rgbCss(col, a) {
    return `rgba(${col.r | 0},${col.g | 0},${col.b | 0},${Math.max(0, Math.min(1, a)).toFixed(3)})`;
  }

  function parseColorObj(val) {
    if (!val) return null;
    if (typeof val === 'object' && Number.isFinite(val.r) && Number.isFinite(val.g) && Number.isFinite(val.b)) {
      return { r: val.r, g: val.g, b: val.b };
    }
    if (typeof val === 'string') {
      const s = val.trim();
      const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(s);
      if (hex) {
        const h = hex[1];
        if (h.length === 3) {
          return { r: parseInt(h[0] + h[0], 16), g: parseInt(h[1] + h[1], 16), b: parseInt(h[2] + h[2], 16) };
        }
        return { r: parseInt(h.slice(0, 2), 16), g: parseInt(h.slice(2, 4), 16), b: parseInt(h.slice(4, 6), 16) };
      }
      const rgb = /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)/i.exec(s);
      if (rgb) return { r: Number(rgb[1]), g: Number(rgb[2]), b: Number(rgb[3]) };
    }
    return null;
  }

  function pickPalette(pal, fallbackList) {
    const base = Array.isArray(fallbackList) && fallbackList.length >= 3
      ? [
          fallbackList[0],
          fallbackList[1],
          fallbackList[4] || fallbackList[2],
        ]
      : [
          { r: 77, g: 208, b: 225 },
          { r: 179, g: 136, b: 255 },
          { r: 255, g: 64, b: 129 },
        ];
    if (!pal) return { primary: base[0], secondary: base[1], accent: base[2] };
    const list = Array.isArray(pal.colors) ? pal.colors : [];
    const primary = parseColorObj(list[0]) || parseColorObj(pal.primary) || base[0];
    const secondary = parseColorObj(list[1]) || parseColorObj(pal.secondary) || base[1];
    const accent = parseColorObj(list[2]) || parseColorObj(pal.accent) || base[2];
    return { primary, secondary, accent };
  }

  function getTiltDeg(pos) {
    if (!pos) return 0;
    if (typeof pos.tiltDeg === 'number' && Number.isFinite(pos.tiltDeg)) return pos.tiltDeg;
    if (pos.form === 'hang_left') return 28;
    if (pos.form === 'hang_right') return -28;
    return 0;
  }

  function drawBloomSafe(ctx, u, x, y, radius, alpha, col) {
    if (alpha <= 0.005 || radius <= 1) return;
    if (u && typeof u.drawSoftBloom === 'function') {
      u.drawSoftBloom(ctx, x, y, radius, alpha, col);
      return;
    }
    const g = ctx.createRadialGradient(x, y, 0, x, y, radius);
    g.addColorStop(0, rgbCss(col, alpha));
    g.addColorStop(0.5, rgbCss(col, alpha * 0.38));
    g.addColorStop(1, rgbCss(col, 0));
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(x, y, radius, 0, Math.PI * 2);
    ctx.fill();
  }

  const SLICES = 18;
  const slices = Array.from({ length: SLICES }, (_, i) => ({
    idx: i,
    seed: Math.sin(i * 19.37 + 1.7) * 43758.5453,
    dir: i % 2 === 0 ? 1 : -1,
    amp: 0.45 + ((i * 7) % 11) / 11,
    bandBias: ((i * 5) % 9) / 9,
    // 伪随机乱序到达顺序（入场数据包逐片解码用，互质步长 7 保证相邻切片不连续到达）
    arriveAt: ((i * 7 + 3) % SLICES) / SLICES,
    // 锁相余震抽动行（仅少数离散行在锁相瞬间短促横跳后归位）
    aftershock: i === 3 || i === 7 || i === 12 || i === 15,
  }));

  function makeBars(pal) {
    return Array.from({ length: 10 }, (_, i) => ({
      yNorm: (i + 0.5) / 10,
      h: 1.5 + (i % 3) * 1.4,
      wMul: 0.45 + ((i * 13) % 10) / 12,
      col: i % 2 === 0 ? pal.primary : pal.accent,
      phase: i * 1.9,
    }));
  }

  function drawFallbackBeam(ctx, u, pos, p, isOut, pal) {
    const env = Math.sin(p * Math.PI);
    if (env <= 0.004) return;
    const bodyW = Math.max(84, pos.bodyW || 136);
    const bodyH = Math.max(92, pos.bodyH || 140);
    const cx = pos.xPx;
    const cy = Number.isFinite(pos.centerY) ? pos.centerY : (pos.feetY - bodyH * 0.5);
    const tiltRad = getTiltDeg(pos) * Math.PI / 180;
    const beamW = bodyW * (isOut ? (1.3 - p * 1.1) : (0.2 + u.easeOutCubic(p) * 1.1));
    const beamH = Math.max(2, bodyH * (isOut ? Math.pow(1 - p, 2.2) : Math.pow(p, 1.8)));

    ctx.save();
    ctx.translate(cx, cy);
    if (Math.abs(tiltRad) > 0.001) ctx.rotate(tiltRad);
    ctx.globalCompositeOperation = 'lighter';
    ctx.fillStyle = rgbCss(pal.primary, 0.72 * env);
    ctx.fillRect(-beamW * 0.5, -beamH * 0.5, beamW, beamH);
    ctx.fillStyle = rgbCss(pal.accent, 0.55 * env);
    ctx.fillRect(-beamW * 0.65, -2, beamW * 1.3, 4);
    ctx.restore();
  }

  function computeSliceStates(u, params, now) {
    const {
      glitchAmt,
      decodeProgress = 1,
      aftershock = 0,
      dropRate = 0,
    } = params;
    const stepTime = Math.floor(now / 36);
    const sliceStates = new Array(SLICES);
    for (let i = 0; i < SLICES; i++) {
      const s = slices[i];
      const jitterHash = Math.sin(stepTime * 12.9898 + s.idx * 78.233) * 43758.5453;
      const jitter = (jitterHash - Math.floor(jitterHash)) * 2 - 1;
      const dropHash = Math.sin(stepTime * 31.4159 + s.idx * 17.13) * 43758.5453;
      const dropRnd = dropHash - Math.floor(dropHash);

      const received = decodeProgress >= 0.999
        ? true
        : (decodeProgress >= s.arriveAt && !(dropRate > 0 && dropRnd < dropRate));

      let fresh = 0;
      if (received && decodeProgress < 0.999) {
        fresh = u.clamp01(1 - (decodeProgress - s.arriveAt) / 0.18);
      }

      const spike = Math.abs(jitter) > 0.62 ? 1.85 : 0.55;
      let shift = glitchAmt * s.amp * spike * jitter * 34;
      if (fresh > 0.01) {
        shift += s.dir * fresh * fresh * 28;
      }
      if (aftershock > 0.01 && s.aftershock) {
        shift += s.dir * aftershock * (20 + s.amp * 14);
      }

      sliceStates[i] = {
        received,
        fresh,
        shift,
        jitter,
        dropRnd,
      };
    }
    return sliceStates;
  }

  function drawGlitchBehind(backCtx, u, bmp, rect, tiltRad, params, now, flipX) {
    const {
      scaleX,
      scaleY,
      glitchAmt,
      imgAlpha,
      decodeProgress = 1,
      aftershock = 0,
    } = params;
    if (imgAlpha <= 0.01) return;
    if (!(glitchAmt > 0.08 || aftershock > 0.05 || decodeProgress < 0.999)) return;

    const cx = rect.x + rect.width * 0.5;
    const cy = rect.y + rect.height * 0.5;
    const bw = bmp.width || rect.width;
    const bh = bmp.height || rect.height;
    const cosT = Math.cos(tiltRad);
    const sinT = Math.sin(tiltRad);
    const sliceSrcH = bh / SLICES;
    const sliceDstH = rect.height / SLICES;
    const sliceStates = computeSliceStates(u, params, now);

    backCtx.save();
    backCtx.translate(cx, cy);
    backCtx.scale(scaleX * flipX, scaleY);
    backCtx.translate(-cx, -cy);
    backCtx.globalCompositeOperation = 'lighter';
    for (let i = 0; i < SLICES; i++) {
      const st = sliceStates[i];
      if (!st.received) continue;
      const s = slices[i];
      const localGlitch = Math.min(1, glitchAmt + st.fresh * 0.75 + (s.aftershock ? aftershock * 0.85 : 0));
      if (localGlitch <= 0.08) continue;
      const dx = st.shift * cosT;
      const dyOff = st.shift * sinT;
      const chroma = (3 + localGlitch * 14) * s.dir;
      const sy = i * sliceSrcH;
      const dy = rect.y + i * sliceDstH + dyOff;
      backCtx.globalAlpha = imgAlpha * Math.min(0.58, localGlitch * 0.58);
      backCtx.drawImage(bmp, 0, sy, bw, sliceSrcH, rect.x + dx + chroma * cosT, dy + chroma * sinT, rect.width, sliceDstH + 0.5);
      backCtx.drawImage(bmp, 0, sy, bw, sliceSrcH, rect.x + dx - chroma * cosT, dy - chroma * sinT, rect.width, sliceDstH + 0.5);
    }
    backCtx.restore();
  }

  function drawGlitchFront(frontCtx, u, bmp, rect, tiltRad, params, pal, bars, now, flipX) {
    const {
      scaleX,
      scaleY,
      glitchAmt,
      imgAlpha,
      beamAlpha,
      beamWidth,
      decodeProgress = 1,
      aftershock = 0,
      scanLockY = -1,
      scanLockAlpha = 0,
    } = params;
    const cx = rect.x + rect.width * 0.5;
    const cy = rect.y + rect.height * 0.5;
    const bw = bmp.width || rect.width;
    const bh = bmp.height || rect.height;
    const cosT = Math.cos(tiltRad);
    const sinT = Math.sin(tiltRad);

    // 1. 前层绘制主切片（已收到行绘制位图，未收到行闪现数据包占位噪点条）
    if (imgAlpha > 0.01) {
      const sliceSrcH = bh / SLICES;
      const sliceDstH = rect.height / SLICES;
      const sliceStates = computeSliceStates(u, params, now);

      frontCtx.save();
      frontCtx.translate(cx, cy);
      frontCtx.scale(scaleX * flipX, scaleY);
      frontCtx.translate(-cx, -cy);

      for (let i = 0; i < SLICES; i++) {
        const st = sliceStates[i];
        const sy = i * sliceSrcH;
        const dy = rect.y + i * sliceDstH;
        if (st.received) {
          const dx = st.shift * cosT;
          const dyOff = st.shift * sinT;
          frontCtx.globalAlpha = imgAlpha * (1 - st.fresh * 0.28);
          frontCtx.drawImage(bmp, 0, sy, bw, sliceSrcH, rect.x + dx, dy + dyOff, rect.width, sliceDstH + 0.5);
        } else if (decodeProgress > 0.02 && st.dropRnd > 0.42) {
          // 未收到数据包的行：短促闪现青/品红信号占位条
          frontCtx.save();
          frontCtx.globalCompositeOperation = 'lighter';
          const barW = rect.width * (0.28 + st.dropRnd * 0.52);
          const barX = rect.x + (rect.width - barW) * 0.5 + st.jitter * 22;
          const col = i % 2 === 0 ? pal.primary : pal.accent;
          frontCtx.fillStyle = rgbCss(col, 0.52 * imgAlpha);
          frontCtx.fillRect(barX, dy + sliceDstH * 0.35, barW, Math.max(1.6, sliceDstH * 0.24));
          frontCtx.restore();
        }
      }

      // 水平信号噪点条（沿贴边倾角旋转对齐）
      if (glitchAmt > 0.06 || aftershock > 0.05) {
        const noiseAmt = Math.min(1, glitchAmt + aftershock * 0.65);
        frontCtx.restore();
        frontCtx.save();
        frontCtx.translate(cx, cy);
        if (Math.abs(tiltRad) > 0.001) frontCtx.rotate(tiltRad);
        frontCtx.scale(scaleX, scaleY);
        frontCtx.globalCompositeOperation = 'lighter';
        for (let i = 0; i < bars.length; i++) {
          const b = bars[i];
          const flick = Math.sin(now * 0.045 + b.phase);
          if (flick < 0.25) continue;
          const bwPx = rect.width * b.wMul * (0.6 + noiseAmt * 0.7);
          const bx = -bwPx * 0.5 + Math.cos(now * 0.03 + b.phase) * 26 * noiseAmt;
          const by = (b.yNorm - 0.5) * rect.height;
          frontCtx.fillStyle = rgbCss(b.col, 0.55 * noiseAmt * imgAlpha);
          frontCtx.fillRect(bx, by, bwPx, b.h);
        }
      }
      frontCtx.restore();
    }

    // 2. CRT 水平光丝与中心亮点（沿贴边倾角旋转对齐）
    if (beamAlpha > 0.01 && beamWidth > 1) {
      frontCtx.save();
      frontCtx.translate(cx, cy);
      if (Math.abs(tiltRad) > 0.001) frontCtx.rotate(tiltRad);
      frontCtx.globalCompositeOperation = 'lighter';
      const grad = frontCtx.createLinearGradient(-beamWidth * 0.5, 0, beamWidth * 0.5, 0);
      grad.addColorStop(0, rgbCss(pal.primary, 0));
      grad.addColorStop(0.25, rgbCss(pal.primary, 0.85 * beamAlpha));
      grad.addColorStop(0.5, `rgba(255,255,255,${(0.95 * beamAlpha).toFixed(3)})`);
      grad.addColorStop(0.75, rgbCss(pal.secondary, 0.85 * beamAlpha));
      grad.addColorStop(1, rgbCss(pal.secondary, 0));
      frontCtx.fillStyle = grad;
      frontCtx.fillRect(-beamWidth * 0.5, -2.2, beamWidth, 4.4);
      drawBloomSafe(frontCtx, u, 0, 0, Math.max(14, beamWidth * 0.22), 0.7 * beamAlpha, pal.primary);
      frontCtx.restore();
    }

    // 3. 入场收尾锁相扫描线（沿贴边倾角自上而下轻掠确认锁定）
    if (scanLockAlpha > 0.01 && scanLockY >= 0 && scanLockY <= 1) {
      frontCtx.save();
      frontCtx.translate(cx, cy);
      if (Math.abs(tiltRad) > 0.001) frontCtx.rotate(tiltRad);
      frontCtx.globalCompositeOperation = 'lighter';
      const ly = (scanLockY - 0.5) * rect.height;
      const lw = rect.width * 1.18;
      const sGrad = frontCtx.createLinearGradient(-lw * 0.5, ly, lw * 0.5, ly);
      sGrad.addColorStop(0, rgbCss(pal.primary, 0));
      sGrad.addColorStop(0.25, rgbCss(pal.primary, 0.65 * scanLockAlpha));
      sGrad.addColorStop(0.5, `rgba(255,255,255,${(0.88 * scanLockAlpha).toFixed(3)})`);
      sGrad.addColorStop(0.75, rgbCss(pal.secondary, 0.65 * scanLockAlpha));
      sGrad.addColorStop(1, rgbCss(pal.secondary, 0));
      frontCtx.fillStyle = sGrad;
      frontCtx.fillRect(-lw * 0.5, ly - 1.5, lw, 3.0);
      frontCtx.restore();
    }
  }

  function expandEndpointRect(rect) {
    if (!rect) return null;
    const padX = Math.max(120, Math.ceil(rect.width * 0.65));
    const padY = Math.max(90, Math.ceil(rect.height * 0.45));
    return {
      x: rect.x - padX,
      y: rect.y - padY,
      w: rect.width + padX * 2,
      h: rect.height + padY * 2,
    };
  }

  function unionRect(a, b) {
    if (!a) return b;
    if (!b) return a;
    const x0 = Math.min(a.x, b.x);
    const y0 = Math.min(a.y, b.y);
    const x1 = Math.max(a.x + a.w, b.x + b.w);
    const y1 = Math.max(a.y + a.h, b.y + b.h);
    return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
  }

  function posToBounds(pos) {
    if (!pos) return null;
    const bw = Math.max(84, pos.bodyW || 136);
    const bh = Math.max(92, pos.bodyH || 140);
    const cy = Number.isFinite(pos.centerY) ? pos.centerY : (pos.feetY - bh * 0.5);
    return expandEndpointRect({ x: pos.xPx - bw * 0.5, y: cy - bh * 0.5, width: bw, height: bh });
  }

  function evalOutState(u, p, rectW) {
    let scaleX = 1;
    let scaleY = 1;
    let glitchAmt = 0;
    let imgAlpha = 1;
    let beamAlpha = 0;
    let beamWidth = rectW * 1.25;

    if (p < 0.56) {
      const k = p / 0.56;
      glitchAmt = Math.pow(k, 1.35);
      scaleX = 1 + k * 0.08;
      scaleY = 1 - k * 0.06;
    } else if (p < 0.88) {
      const k = u.easeInOutCubic((p - 0.56) / 0.32);
      glitchAmt = 1 - k * 0.55;
      scaleX = u.lerp(1.08, 1.42, k);
      scaleY = Math.max(0.015, u.lerp(0.94, 0.015, k));
      imgAlpha = 1 - k * 0.72;
      beamAlpha = k;
      beamWidth = rectW * u.lerp(1.1, 1.5, k);
    } else {
      const k = u.easeOutCubic((p - 0.88) / 0.12);
      imgAlpha = 0;
      beamAlpha = 1 - k;
      beamWidth = rectW * 1.5 * (1 - k);
    }
    return { scaleX, scaleY, glitchAmt, imgAlpha, beamAlpha, beamWidth };
  }

  // 方案 A 入场：0..0.16 光丝点火 → 0.16..0.58 乱序丢包接收 → 0.58..0.84 锁相余震 → 0.84..1.0 扫描线锁定切回真身
  function evalInState(u, p, rectW) {
    let scaleX = 1;
    let scaleY = 1;
    let glitchAmt = 0;
    let imgAlpha = 0;
    let beamAlpha = 0;
    let beamWidth = rectW * 1.25;
    let decodeProgress = 0;
    let aftershock = 0;
    let scanLockY = -1;
    let scanLockAlpha = 0;
    let dropRate = 0;
    let liveOpacity = 0;

    if (p < 0.16) {
      // 光丝点火：中心亮核闪出并横向拉成 CRT 水平光丝
      const k = u.easeOutCubic(p / 0.16);
      imgAlpha = 0;
      decodeProgress = 0;
      beamAlpha = u.lerp(0.32, 1.0, k);
      beamWidth = rectW * u.lerp(0.08, 1.48, k);
    } else if (p < 0.58) {
      // 乱序丢包接收：18 条切片按伪随机顺序逐批收到并解码到位，未收到行闪青/品红占位条
      const k = (p - 0.16) / 0.42;
      const easeK = u.easeOutCubic(k);
      imgAlpha = 1;
      decodeProgress = Math.min(0.995, easeK);
      scaleX = u.lerp(1.18, 1.01, easeK);
      scaleY = u.lerp(0.86, 0.99, easeK);
      glitchAmt = u.lerp(0.95, 0.24, k);
      dropRate = (1 - k) * 0.22;
      beamAlpha = Math.max(0, (1 - k * 1.25) * 0.78);
      beamWidth = rectW * u.lerp(1.48, 0.92, k);
    } else if (p < 0.84) {
      // 锁相余震：主体拼齐，但在 0.65..0.71 与 0.76..0.80 触发两次短促行同步跳变后归位
      const k = (p - 0.58) / 0.26;
      imgAlpha = 1;
      decodeProgress = 1;
      scaleX = 1;
      scaleY = 1;
      glitchAmt = (1 - k) * 0.12;
      beamAlpha = 0;
      if (p >= 0.65 && p <= 0.71) {
        aftershock = Math.sin(((p - 0.65) / 0.06) * Math.PI);
      } else if (p >= 0.76 && p <= 0.80) {
        aftershock = Math.sin(((p - 0.76) / 0.04) * Math.PI) * 0.68;
      }
    } else {
      // 扫描线锁定：轻扫描线自上而下掠过，平滑交叉淡入真身
      const k = (p - 0.84) / 0.16;
      decodeProgress = 1;
      glitchAmt = 0;
      aftershock = 0;
      scanLockY = k;
      scanLockAlpha = Math.sin(k * Math.PI) * 0.68;
      imgAlpha = 1 - k;
      liveOpacity = k;
    }

    return {
      scaleX,
      scaleY,
      glitchAmt,
      imgAlpha,
      beamAlpha,
      beamWidth,
      decodeProgress,
      aftershock,
      scanLockY,
      scanLockAlpha,
      dropRate,
      liveOpacity,
    };
  }

  function runFallback(c, mode, my) {
    const u = c.utils;
    const isOut = mode !== 'in';
    const dual = mode === 'perch';
    const pal = pickPalette(c.palette, u.PALETTE);
    const dur = Math.max(380, c.ms || (dual ? 860 : 680));
    const startPos = c.pos;
    let endPosLive = c.toPos || c.pos;
    let committed = false;
    let finished = false;

    if (!isOut && !dual) {
      c.setPetPose({ opacity: 0 });
      if (c.layer) c.layer.style.opacity = '0';
    }

    const finishOnce = () => {
      if (finished || my !== runId) return;
      finished = true;
      if (isOut && !dual) {
        c.setPetPose({ opacity: 0 });
        if (c.layer) c.layer.style.opacity = '0';
      } else {
        c.setPetPose(null);
        if (c.layer) c.layer.style.opacity = '';
      }
    };

    c.submitPass({
      id: '__transition__:cyber_glitch_fallback',
      engine: '2d',
      layer: 'front',
      durationMs: dur,
      bounds: () => (dual ? unionRect(posToBounds(startPos), posToBounds(endPosLive)) : posToBounds(startPos)),
      render: ({ ctx, p }) => {
        if (my !== runId) return false;
        if (dual) {
          if (!committed && p >= 0.44) {
            committed = true;
            if (typeof c.commitPerch === 'function') {
              Promise.resolve(c.commitPerch()).then((landed) => {
                if (my === runId && landed && landed.pos) endPosLive = landed.pos;
              }).catch(() => {});
            }
          }
          const outP = u.clamp01(p / 0.62);
          const inP = u.clamp01(p / 0.86);
          if (outP < 1) drawFallbackBeam(ctx, u, startPos, outP, true, pal);
          drawFallbackBeam(ctx, u, endPosLive, inP, false, pal);
          if (p < 0.72) {
            c.setPetPose({ opacity: 0 });
          } else {
            if (c.layer && c.layer.style.opacity === '0') c.layer.style.opacity = '';
            c.setPetPose({ opacity: u.clamp01((p - 0.72) / 0.28) });
          }
        } else {
          drawFallbackBeam(ctx, u, startPos, p, isOut, pal);
          if (isOut) {
            c.setPetPose({ opacity: 1 - u.clamp01(p / 0.45) });
          } else {
            if (c.layer && c.layer.style.opacity === '0') c.layer.style.opacity = '';
            c.setPetPose({ opacity: u.clamp01((p - 0.45) / 0.55) });
          }
        }
      },
      onDone: finishOnce,
    });
  }

  function runGlitch(c, mode) {
    const my = ++runId;
    const u = c.utils;
    const dual = mode === 'perch';
    const isOut = mode !== 'in';
    releaseTransient();

    if (!isOut && !dual) {
      c.setPetPose({ opacity: 0 });
      if (c.layer) c.layer.style.opacity = '0';
    }

    const cap = c.petCap || null;
    if (!cap || !cap.bitmap || !cap.rect || cap.rect.width < 2 || cap.rect.height < 2) {
      runFallback(c, mode, my);
      return;
    }

    const pal = pickPalette(c.palette, u.PALETTE);
    const bars = makeBars(pal);

    const startPos = c.pos;
    const endPos = c.toPos || c.pos;
    const startTiltRad = getTiltDeg(startPos) * Math.PI / 180;
    let endTiltRad = getTiltDeg(endPos) * Math.PI / 180;

    const bmp = cap.bitmap;
    const startRect = cap.rect;
    const baseDx = startRect.x - startPos.xPx;
    const baseDy = startRect.y - startPos.feetY;

    let endBmp = bmp;
    let endRectW = startRect.width;
    let endRectH = startRect.height;
    let endBaseDx = baseDx;
    let endBaseDy = baseDy;
    let endPosLive = endPos;
    let endFlipX = (endPos && endPos.facingChanged && !endPos.formChanged) ? -1 : 1;

    // 隐藏真身，由切片画布接管
    c.setPetPose({ opacity: 0 });
    if (c.layer) c.layer.style.opacity = '0';

    const dur = Math.max(420, c.ms || (dual ? 860 : 720));
    let committed = false;
    let finished = false;

    function triggerCommitPerch() {
      if (committed) return;
      committed = true;
      if (typeof c.commitPerch === 'function') {
        Promise.resolve(c.commitPerch()).then(async (landed) => {
          if (my !== runId || !landed) return;
          if (landed.pos) endPosLive = landed.pos;
          if (typeof landed.tiltDeg === 'number' && Number.isFinite(landed.tiltDeg)) {
            endTiltRad = landed.tiltDeg * Math.PI / 180;
          } else if (landed.pos) {
            endTiltRad = getTiltDeg(landed.pos) * Math.PI / 180;
          }
          if (landed.formChanged && typeof c.capturePetBitmap === 'function') {
            try {
              const cap2 = await c.capturePetBitmap({ padRatio: 0.14, timeoutMs: 220 });
              if (my !== runId) {
                if (cap2) try { cap2.close(); } catch {}
                return;
              }
              if (cap2 && cap2.bitmap && cap2.rect && cap2.rect.width >= 2 && cap2.rect.height >= 2) {
                activeCap2 = cap2;
                endBmp = cap2.bitmap;
                endRectW = cap2.rect.width;
                endRectH = cap2.rect.height;
                endBaseDx = cap2.rect.x - endPosLive.xPx;
                endBaseDy = cap2.rect.y - endPosLive.feetY;
                endFlipX = 1;
              }
            } catch {}
          } else if (landed.facingChanged) {
            endFlipX = -1;
          } else {
            endFlipX = 1;
          }
        }).catch(() => {});
      } else if (typeof c.placePet === 'function') {
        c.placePet(endPos.xPx, endPos.feetY, endPos.facing);
      }
    }

    const getEndRect = () => ({
      x: endPosLive.xPx + endBaseDx,
      y: endPosLive.feetY + endBaseDy,
      width: endRectW,
      height: endRectH,
    });

    const getPassBounds = () => {
      let b = expandEndpointRect(startRect);
      if (dual) {
        b = unionRect(b, expandEndpointRect(getEndRect()));
      } else if (isOut && c.toPos) {
        b = unionRect(b, posToBounds(c.toPos));
      }
      return b;
    };

    const finishOnce = () => {
      if (finished || my !== runId) return;
      finished = true;
      releaseTransient();
      if (isOut && !dual) {
        c.setPetPose({ opacity: 0 });
        if (c.layer) c.layer.style.opacity = '0';
      } else {
        c.setPetPose(null);
        if (c.layer) c.layer.style.opacity = '';
      }
    };

    c.submitPass({
      id: '__transition__:cyber_glitch_behind',
      engine: '2d',
      layer: 'behind',
      durationMs: dur,
      bounds: getPassBounds,
      render: ({ ctx: backCtx, p, now }) => {
        if (my !== runId) return false;
        if (dual) {
          const outP = u.clamp01(p / 0.62);
          const endRect = getEndRect();
          if (outP < 1) {
            const outState = evalOutState(u, outP, startRect.width);
            drawGlitchBehind(backCtx, u, bmp, startRect, startTiltRad, outState, now, 1);
          }
          const inState = evalInState(u, p, endRect.width);
          if (p < 0.62) {
            const overlap = 1 - p / 0.62;
            inState.glitchAmt = Math.min(1, inState.glitchAmt + 0.30 * overlap);
            inState.dropRate = Math.min(0.42, inState.dropRate + 0.18 * overlap);
          }
          drawGlitchBehind(backCtx, u, endBmp, endRect, endTiltRad, inState, now + 18, endFlipX);
        } else if (isOut) {
          const outState = evalOutState(u, p, startRect.width);
          drawGlitchBehind(backCtx, u, bmp, startRect, startTiltRad, outState, now, 1);
        } else {
          const inState = evalInState(u, p, startRect.width);
          drawGlitchBehind(backCtx, u, bmp, startRect, startTiltRad, inState, now, 1);
        }
      },
      onDone: finishOnce,
    });

    c.submitPass({
      id: '__transition__:cyber_glitch_front',
      engine: '2d',
      layer: 'front',
      durationMs: dur,
      bounds: getPassBounds,
      render: ({ ctx, p, now }) => {
        if (my !== runId) return false;

        if (dual) {
          if (p >= 0.44) triggerCommitPerch();

          const outP = u.clamp01(p / 0.62);
          const endRect = getEndRect();

          if (outP < 1) {
            const outState = evalOutState(u, outP, startRect.width);
            drawGlitchFront(ctx, u, bmp, startRect, startTiltRad, outState, pal, bars, now, 1);
          }

          const inState = evalInState(u, p, endRect.width);
          if (p < 0.62) {
            const overlap = 1 - p / 0.62;
            inState.glitchAmt = Math.min(1, inState.glitchAmt + 0.30 * overlap);
            inState.dropRate = Math.min(0.42, inState.dropRate + 0.18 * overlap);
          }
          drawGlitchFront(ctx, u, endBmp, endRect, endTiltRad, inState, pal, bars, now + 18, endFlipX);

          if (inState.liveOpacity > 0.005) {
            if (c.layer && c.layer.style.opacity === '0') c.layer.style.opacity = '';
            c.setPetPose({ opacity: inState.liveOpacity });
          } else {
            c.setPetPose({ opacity: 0 });
          }
        } else if (isOut) {
          const outState = evalOutState(u, p, startRect.width);
          drawGlitchFront(ctx, u, bmp, startRect, startTiltRad, outState, pal, bars, now, 1);

          if (c.toPos && p > 0.62) {
            const tp = u.clamp01((p - 0.62) / 0.38);
            const scanW = Math.max(84, c.toPos.bodyW || 136) * (0.3 + tp * 0.9);
            const tx = c.toPos.xPx;
            const ty = Number.isFinite(c.toPos.centerY) ? c.toPos.centerY : (c.toPos.feetY - (c.toPos.bodyH || 140) * 0.5);
            const tTilt = getTiltDeg(c.toPos) * Math.PI / 180;
            ctx.save();
            ctx.translate(tx, ty);
            if (Math.abs(tTilt) > 0.001) ctx.rotate(tTilt);
            ctx.globalCompositeOperation = 'lighter';
            ctx.fillStyle = rgbCss(pal.secondary, 0.6 * Math.sin(tp * Math.PI));
            ctx.fillRect(-scanW * 0.5, -1.6, scanW, 3.2);
            ctx.restore();
          }
        } else {
          const inState = evalInState(u, p, startRect.width);
          drawGlitchFront(ctx, u, bmp, startRect, startTiltRad, inState, pal, bars, now, 1);
          if (inState.liveOpacity > 0.005) {
            if (c.layer && c.layer.style.opacity === '0') c.layer.style.opacity = '';
            c.setPetPose({ opacity: inState.liveOpacity });
          }
        }
      },
      onDone: finishOnce,
    });
  }

  function cleanup() {
    runId += 1;
    releaseTransient();
  }

  globalThis.__coopanionRegisterTransition({
    id: 'cyber_glitch',
    name: '赛博切片',
    weight: 73,
    scenes: ['perch', 'transfer'],
    syncMode: 'serial',
    durationMs: 720,
    prepareTimeoutMs: 260,
    renderer: '2d',
    layer: 'dual',
    capture: { out: { padRatio: 0.14 }, in: { padRatio: 0.14 }, perch: { padRatio: 0.14 } },
    lockMotion: true,
    cues: {
      out: [{ at: 0.04, actions: ['confused', 'shiver'] }],
      in: [{ at: 0.68, actions: ['wink', 'nod'] }],
    },
    playOut(c) { return runGlitch(c, 'out'); },
    playIn(c) { return runGlitch(c, 'in'); },
    playPerch(c) { return runGlitch(c, 'perch'); },
    cleanup,
  });
})();