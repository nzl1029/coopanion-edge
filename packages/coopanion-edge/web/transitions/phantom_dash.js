/* 传送特效：赛博残影闪步（phantom_dash，V2.3 双层夹心 + WebGL2 uTilt 贴边倾角适配） */
(() => {
  if (typeof globalThis.__coopanionRegisterTransition !== 'function') return;

  const ECHOES = 71;      // Dense Sandevistan cyberpunk spectral afterimages
  const SLASH_COUNT = 14; // Crisp wind-slash needles following active hop
  const HOP_STRIDE = 410; // Target px per hop for dynamic hop count

  function parseColor255(val) {
    if (!val) return null;
    if (typeof val === 'object' && Number.isFinite(val.r) && Number.isFinite(val.g) && Number.isFinite(val.b)) {
      return [
        Math.max(0, Math.min(255, val.r)),
        Math.max(0, Math.min(255, val.g)),
        Math.max(0, Math.min(255, val.b)),
      ];
    }
    if (typeof val === 'string') {
      const s = val.trim();
      const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(s);
      if (hex) {
        const h = hex[1];
        if (h.length === 3) {
          return [parseInt(h[0] + h[0], 16), parseInt(h[1] + h[1], 16), parseInt(h[2] + h[2], 16)];
        }
        return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
      }
      const rgb = /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)/i.exec(s);
      if (rgb) {
        return [
          Math.max(0, Math.min(255, Number(rgb[1]))),
          Math.max(0, Math.min(255, Number(rgb[2]))),
          Math.max(0, Math.min(255, Number(rgb[3]))),
        ];
      }
    }
    return null;
  }

  function rgbToHsl(r, g, b) {
    const mx = Math.max(r, g, b);
    const mn = Math.min(r, g, b);
    const l = (mx + mn) * 0.5;
    if (mx === mn) return [0, 0, l];
    const d = mx - mn;
    const s = l > 0.5 ? d / (2 - mx - mn) : d / (mx + mn);
    let h = 0;
    if (mx === r) h = (g - b) / d + (g < b ? 6 : 0);
    else if (mx === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    return [h / 6, s, l];
  }

  function hslToRgb(h, s, l) {
    const hh = ((h % 1) + 1) % 1;
    if (s === 0) return [l, l, l];
    const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
    const p = 2 * l - q;
    const hue2rgb = (t) => {
      let tt = t;
      if (tt < 0) tt += 1;
      if (tt > 1) tt -= 1;
      if (tt < 1 / 6) return p + (q - p) * 6 * tt;
      if (tt < 0.5) return q;
      if (tt < 2 / 3) return p + (q - p) * (2 / 3 - tt) * 6;
      return p;
    };
    return [hue2rgb(hh + 1 / 3), hue2rgb(hh), hue2rgb(hh - 1 / 3)];
  }

  function buildSandevistanRamp(pal) {
    const list = pal && Array.isArray(pal.colors) ? pal.colors : [];
    const c0 = parseColor255(list[0]) || (pal && parseColor255(pal.primary));
    const base = c0 ? [c0[0] / 255, c0[1] / 255, c0[2] / 255] : [0.22, 0.88, 1.0];
    const [h0, s0, l0] = rgbToHsl(base[0], base[1], base[2]);
    const rootH = s0 < 0.14 ? 0.53 : h0;
    const sat = Math.max(0.92, Math.min(1.0, s0 * 1.35 + 0.35));
    const lit = Math.max(0.54, Math.min(0.64, l0 * 0.35 + 0.38));

    return [
      hslToRgb(rootH, sat, lit + 0.04),
      hslToRgb(rootH + 52 / 360, sat, lit + 0.02),
      hslToRgb(rootH + 118 / 360, sat, lit),
      hslToRgb(rootH - 105 / 360, sat, lit - 0.04),
    ];
  }

  function sampleRamp(ramp, t) {
    const u = Math.max(0, Math.min(1, t)) * (ramp.length - 1);
    const idx = Math.min(ramp.length - 2, Math.floor(u));
    const f = u - idx;
    const a = ramp[idx];
    const b = ramp[idx + 1];
    return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, a[2] + (b[2] - a[2]) * f];
  }

  function clampVal(v, lo, hi) {
    return Math.max(lo, Math.min(hi, v));
  }

  function getTiltDeg(pos) {
    if (!pos) return 0;
    if (typeof pos.tiltDeg === 'number' && Number.isFinite(pos.tiltDeg)) return pos.tiltDeg;
    if (pos.form === 'hang_left') return 28;
    if (pos.form === 'hang_right') return -28;
    return 0;
  }

  function getEdgeDir(pos) {
    if (!pos) return 0;
    if (pos.form === 'hang_left') return 1;
    if (pos.form === 'hang_right') return -1;
    const deg = getTiltDeg(pos);
    return deg > 4 ? 1 : (deg < -4 ? -1 : 0);
  }

  // === Pass 1: Mid-Air / Wall-Aligned Bounce Impact Ring + Cross Flare (with uTilt) ===
  const VS_RING = `#version 300 es
precision highp float;
uniform vec2 uRes;
uniform vec2 uCenter;
uniform float uSize;
uniform float uTilt;
uniform float uSquashX;
out vec2 vUv;

void main() {
  int vid = gl_VertexID;
  vec2 corner = vec2((vid == 1 || vid == 4 || vid == 5) ? 1.0 : -1.0,
                     (vid == 2 || vid == 3 || vid == 5) ? 1.0 : -1.0);
  vUv = corner;
  float ct = cos(uTilt);
  float st = sin(uTilt);
  vec2 local = vec2(corner.x * uSquashX, corner.y) * uSize;
  vec2 px = uCenter + vec2(local.x * ct - local.y * st, local.x * st + local.y * ct);
  vec2 ndc = vec2((px.x / uRes.x) * 2.0 - 1.0, 1.0 - (px.y / uRes.y) * 2.0);
  gl_Position = vec4(ndc, 0.0, 1.0);
}
`;

  const FS_RING = `#version 300 es
precision highp float;

in vec2 vUv;
uniform float uProg;
uniform vec3 uCol1;
uniform vec3 uCol2;

out vec4 oCol;

void main() {
  if (uProg <= 0.002 || uProg >= 0.998) discard;
  float r = length(vUv);
  if (r > 1.0) discard;

  float ease = 1.0 - pow(max(0.0, 1.0 - uProg), 3.0);
  float ringR = 0.14 + 0.78 * ease;
  float fade = (1.0 - uProg) * (1.0 - uProg);

  float mainRing = exp(-((r - ringR) * 16.0) * ((r - ringR) * 16.0));
  float subRing = exp(-((r - ringR * 0.66) * 20.0) * ((r - ringR * 0.66) * 20.0)) * 0.52;

  float starFade = pow(max(0.0, 1.0 - uProg * 1.22), 1.35);
  float starLen = 0.42 + 0.56 * ease;
  float ax = abs(vUv.x);
  float ay = abs(vUv.y);
  float crossCore = exp(-(ay * 24.0) * (ay * 24.0)) * smoothstep(starLen, 0.0, ax)
                  + exp(-(ax * 24.0) * (ax * 24.0)) * smoothstep(starLen, 0.0, ay);
  float crossHalo = exp(-ay * 10.5) * smoothstep(starLen * 1.06, 0.0, ax)
                  + exp(-ax * 10.5) * smoothstep(starLen * 1.06, 0.0, ay);

  vec2 dUv = vec2(vUv.x + vUv.y, vUv.x - vUv.y) * 0.70710678;
  float diagCore = exp(-(abs(dUv.y) * 32.0) * (abs(dUv.y) * 32.0)) * smoothstep(starLen * 0.52, 0.0, abs(dUv.x))
                 + exp(-(abs(dUv.x) * 32.0) * (abs(dUv.x) * 32.0)) * smoothstep(starLen * 0.52, 0.0, abs(dUv.y));
  float coreDot = exp(-(r * 9.0) * (r * 9.0));

  vec3 ringCol = mix(uCol1, uCol2, clamp(r, 0.0, 1.0));
  vec3 col = ringCol * (mainRing * 1.25 + subRing + crossHalo * 0.65 * starFade) * fade
           + mix(uCol1, vec3(1.0), 0.85) * (crossCore * 1.35 + diagCore * 0.65 + coreDot * 1.15) * starFade;
  float a = clamp((mainRing + subRing * 0.6) * fade + (crossCore + crossHalo * 0.45 + diagCore * 0.5 + coreDot) * starFade, 0.0, 1.0);
  if (a <= 0.004) discard;
  oCol = vec4(col, a);
}
`;

  // === Pass 2: Sandevistan Cyberpunk Spectral Afterimages ===
  const VS_GHOST = `#version 300 es
precision highp float;
uniform vec4 uRect;
uniform vec2 uRes;
uniform float uShear;
uniform float uStretchX;
uniform float uFlipX;
out vec2 vUv;

void main() {
  int vid = gl_VertexID;
  vec2 uv = vec2((vid == 1 || vid == 4 || vid == 5) ? 1.0 : 0.0,
                 (vid == 2 || vid == 3 || vid == 5) ? 1.0 : 0.0);
  vUv = vec2(uFlipX < 0.0 ? (1.0 - uv.x) : uv.x, uv.y);
  float lean = (1.0 - uv.y) * uShear;
  float cx = (uv.x - 0.5) * uRect.z * uStretchX + 0.5 * uRect.z;
  vec2 px = uRect.xy + vec2(cx + lean, uv.y * uRect.w);
  vec2 ndc = vec2((px.x / uRes.x) * 2.0 - 1.0, 1.0 - (px.y / uRes.y) * 2.0);
  gl_Position = vec4(ndc, 0.0, 1.0);
}
`;

  const FS_GHOST = `#version 300 es
precision highp float;

in vec2 vUv;
uniform sampler2D uTex;
uniform vec3 uTint;
uniform vec3 uRimTint;
uniform float uAlpha;
uniform float uDye;
uniform float uChroma;

out vec4 oCol;

void main() {
  if (uAlpha <= 0.004) discard;
  vec4 samp = texture(uTex, vUv);

  vec4 sR = texture(uTex, clamp(vUv + vec2( uChroma, 0.0), 0.0, 1.0));
  vec4 sB = texture(uTex, clamp(vUv + vec2(-uChroma, 0.0), 0.0, 1.0));
  float combA = max(samp.a, max(sR.a, sB.a) * 0.72);
  if (combA <= 0.006) discard;

  vec3 baseCol = samp.a > 0.006 ? (samp.rgb / samp.a) : vec3(0.0);

  float stepUv = 0.015;
  float aL = texture(uTex, clamp(vUv + vec2(-stepUv, 0.0), 0.0, 1.0)).a;
  float aR = texture(uTex, clamp(vUv + vec2( stepUv, 0.0), 0.0, 1.0)).a;
  float aU = texture(uTex, clamp(vUv + vec2(0.0, -stepUv), 0.0, 1.0)).a;
  float aD = texture(uTex, clamp(vUv + vec2(0.0,  stepUv), 0.0, 1.0)).a;
  float rim = clamp(samp.a * 4.0 - (aL + aR + aU + aD), 0.0, 1.0);

  float lum = dot(baseCol, vec3(0.299, 0.587, 0.114));
  float scan = 0.84 + 0.16 * sin(gl_FragCoord.y * 1.45);
  vec3 chromaGhost = vec3(
    sR.a * (uTint.r * 1.18 + 0.12),
    samp.a * (uTint.g * 1.05),
    sB.a * (uRimTint.b * 1.22 + 0.12)
  );
  vec3 dyed = mix(uTint * (0.58 + 0.62 * lum), chromaGhost, 0.42) * scan
            + mix(uRimTint, vec3(1.0), 0.58) * rim * 1.05;

  vec3 col = mix(baseCol, dyed, uDye);
  float finalA = mix(samp.a, combA, uDye * 0.85) * uAlpha;
  oCol = vec4(col * finalA, finalA);
}
`;

  // === Pass 3: Crisp Wind-Slash Needles ===
  const VS_SLASH = `#version 300 es
precision highp float;

uniform vec2 uRes;
uniform vec2 uFrom;
uniform vec2 uTo;
uniform float uProg;
uniform float uSpread;
uniform vec3 uColA;
uniform vec3 uColB;

out vec2 vUv;
out vec3 vColor;
out float vAlpha;

float hash11(float p) {
  p = fract(p * 0.1031);
  p *= p + 33.33;
  p *= p + p;
  return fract(p);
}

void main() {
  int vid = gl_VertexID;
  vec2 corner = vec2((vid == 1 || vid == 4 || vid == 5) ? 1.0 : -1.0,
                     (vid == 2 || vid == 3 || vid == 5) ? 1.0 : -1.0);
  vUv = corner;

  float fid = float(gl_InstanceID);
  float h1 = hash11(fid * 3.17 + 0.7);
  float h2 = hash11(fid * 5.91 + 4.3);
  float h3 = hash11(fid * 8.23 + 11.1);

  float tStart = h1 * 0.24;
  float localT = clamp((uProg - tStart) / 0.62, 0.0, 1.0);
  float env = sin(localT * 3.14159265);

  vec2 delta = uTo - uFrom;
  float dist = max(length(delta), 1.0);
  vec2 fwd = delta / dist;
  vec2 nrm = vec2(-fwd.y, fwd.x);

  float travel = localT * localT * (3.0 - 2.0 * localT);
  vec2 centerPx = mix(uFrom, uTo, clamp(travel * 1.06 - 0.03, 0.0, 1.0))
                + nrm * ((h2 - 0.5) * uSpread);

  float len = mix(22.0, 62.0, h3) * (0.4 + 0.8 * env);
  float thick = mix(1.1, 2.4, h1);

  vec2 px = centerPx + fwd * (corner.x * len) + nrm * (corner.y * thick);
  vec2 ndc = vec2((px.x / uRes.x) * 2.0 - 1.0, 1.0 - (px.y / uRes.y) * 2.0);
  gl_Position = vec4(ndc, 0.0, 1.0);

  vColor = mix(uColA, uColB, h2);
  vAlpha = env * 0.62 * step(0.005, localT) * step(localT, 0.995);
}
`;

  const FS_SLASH = `#version 300 es
precision highp float;

in vec2 vUv;
in vec3 vColor;
in float vAlpha;

out vec4 oCol;

void main() {
  float xFade = 1.0 - vUv.x * vUv.x;
  float yCore = exp(-(vUv.y * 2.4) * (vUv.y * 2.4));
  float a = clamp(xFade * yCore * vAlpha, 0.0, 1.0);
  vec3 col = mix(vColor, vec3(1.0), yCore * 0.55);
  oCol = vec4(col * a, a);
}
`;

  let runId = 0;

  function calcDualHops(dist) {
    if (dist < 260) return 1;
    if (dist < 560) return 2;
    if (dist < 920) return 3;
    return 4;
  }

  function buildBouncePath(startPos, endPos, w, h, rectW, dual, isOut) {
    const bodyW = Math.max(84, startPos.bodyW || 136);
    const bodyH = Math.max(96, startPos.bodyH || 140);
    const offMargin = Math.max(rectW, bodyW) * 0.85 + 64;
    const safeMinX = Math.max(76, bodyW * 0.55);
    const safeMaxX = Math.max(safeMinX + 40, w - safeMinX);
    const safeMinY = Math.max(96, bodyH * 0.88);
    const safeMaxY = Math.max(safeMinY + 40, h - 24);

    const pts = [];

    function appendOvershootIfNeeded(arr, landPos) {
      if (arr.length < 2 || !landPos) return;
      if (getEdgeDir(landPos) !== 0) return;
      const targetFacing = (landPos.facing === 1 || landPos.facing === -1) ? landPos.facing : 0;
      if (!targetFacing) return;
      const lastPt = arr[arr.length - 1];
      const prevPt = arr[arr.length - 2];
      const approachDir = (lastPt.x - prevPt.x) >= 0 ? 1 : -1;
      if (approachDir === targetFacing) return;
      const avail = approachDir > 0 ? (safeMaxX - lastPt.x) : (lastPt.x - safeMinX);
      if (avail >= 52) {
        // 空旷处：冲过头空中蹬环折返
        const overshootDist = clampVal(Math.min(avail, bodyW * 0.72 + 24), 52, 124);
        const ox = clampVal(lastPt.x + approachDir * overshootDist, safeMinX, safeMaxX);
        const oy = clampVal(lastPt.y - (32 + Math.random() * 24), safeMinY, safeMaxY);
        arr.splice(arr.length - 1, 0, { x: ox, y: oy, isOvershoot: true, isWallKick: false, kickDir: targetFacing });
      } else {
        // 背对边缘（无冲过头空间）：踩墙反蹬斜落回位
        const wallInset = Math.max(20, bodyW * 0.22);
        const wallX = approachDir > 0
          ? Math.min(w - 10, Math.max(lastPt.x + 8, w - wallInset))
          : Math.max(10, Math.min(lastPt.x - 8, wallInset));
        const wallY = clampVal(lastPt.y - (56 + Math.random() * 22), safeMinY, safeMaxY);
        const wallRingX = approachDir > 0 ? (w - 8) : 8;
        arr.splice(arr.length - 1, 0, {
          x: wallX,
          y: wallY,
          isOvershoot: true,
          isWallKick: true,
          wallRingX,
          kickDir: targetFacing,
        });
      }
    }

    function prependTurnKickIfNeeded(arr, launchPos, exitDir) {
      if (arr.length < 2 || !launchPos) return;
      if (getEdgeDir(launchPos) !== 0) return;
      const curFacing = (launchPos.facing === 1 || launchPos.facing === -1) ? launchPos.facing : 0;
      if (!curFacing || curFacing === exitDir) return;
      const startPt = arr[0];
      const avail = curFacing > 0 ? (safeMaxX - startPt.x) : (startPt.x - safeMinX);
      if (avail >= 52) {
        // 空旷处：先顺着当前朝向前冲一小步，空中蹬环转身再反冲出屏
        const kickDist = clampVal(Math.min(avail, bodyW * 0.65 + 22), 52, 112);
        const kx = clampVal(startPt.x + curFacing * kickDist, safeMinX, safeMaxX);
        const ky = clampVal(startPt.y - (34 + Math.random() * 22), safeMinY, safeMaxY);
        arr.splice(1, 0, { x: kx, y: ky, isOvershoot: true, isWallKick: false, kickDir: exitDir });
      } else {
        // 面向边缘：先向前蹬在侧墙上，竖向爆环反身冲出对侧屏幕
        const wallInset = Math.max(20, bodyW * 0.22);
        const wallX = curFacing > 0
          ? Math.min(w - 10, Math.max(startPt.x + 8, w - wallInset))
          : Math.max(10, Math.min(startPt.x - 8, wallInset));
        const wallY = clampVal(startPt.y - (54 + Math.random() * 22), safeMinY, safeMaxY);
        const wallRingX = curFacing > 0 ? (w - 8) : 8;
        arr.splice(1, 0, {
          x: wallX,
          y: wallY,
          isOvershoot: true,
          isWallKick: true,
          wallRingX,
          kickDir: exitDir,
        });
      }
      // 标记第 0 段起跳方向严格保持 curFacing
      arr[0].kickDir = curFacing;
    }

    if (dual && isOut) {
      const dx = endPos.xPx - startPos.xPx;
      const dy = endPos.feetY - startPos.feetY;
      const dist = Math.hypot(dx, dy);
      const hops = calcDualHops(dist);
      const chordLen = Math.max(dist, 1);
      const perpX = -dy / chordLen;
      const perpY = dx / chordLen;
      const zigSign = Math.random() < 0.5 ? 1 : -1;
      const zigAmp = clampVal(dist * 0.22, 68, 165);

      pts.push({ x: startPos.xPx, y: startPos.feetY });
      for (let k = 1; k < hops; k++) {
        const t = k / hops;
        const side = (k % 2 === 1 ? 1 : -1) * zigSign;
        const bx = startPos.xPx + dx * t;
        const by = startPos.feetY + dy * t;
        const liftY = -(28 + (k % 2) * 34);
        const wx = clampVal(bx + perpX * side * zigAmp, safeMinX, safeMaxX);
        const wy = clampVal(by + perpY * side * zigAmp * 0.65 + liftY, safeMinY, safeMaxY);
        pts.push({ x: wx, y: wy });
      }
      pts.push({ x: endPos.xPx, y: endPos.feetY });
      appendOvershootIfNeeded(pts, endPos);
      return { pts, hops: pts.length - 1, crossOut: false };
    }

    // Cross-device (!dual): if edge-hanging on mobile, launch/arrive from the inward side across screen
    const edgeDir = getEdgeDir(startPos);
    const dir = edgeDir !== 0 ? edgeDir : (Math.random() < 0.5 ? 1 : -1);
    const edgeX = dir > 0 ? w + offMargin : -offMargin;
    const edgeY = clampVal(startPos.feetY - 18, safeMinY, safeMaxY);

    if (isOut) {
      const totalDist = Math.abs(edgeX - startPos.xPx);
      const hops = clampVal(Math.ceil(totalDist / HOP_STRIDE), 1, 4);
      pts.push({ x: startPos.xPx, y: startPos.feetY });
      for (let k = 1; k < hops; k++) {
        const t = k / hops;
        const wx = startPos.xPx + (edgeX - startPos.xPx) * t;
        const bounceH = k % 2 === 1 ? (62 + Math.random() * 44) : (24 + Math.random() * 26);
        const wy = clampVal(startPos.feetY - bounceH, safeMinY, safeMaxY);
        pts.push({ x: wx, y: wy });
      }
      pts.push({ x: edgeX, y: edgeY });
      prependTurnKickIfNeeded(pts, startPos, dir);
      return { pts, hops: pts.length - 1, crossOut: true };
    }

    const totalDist = Math.abs(startPos.xPx - edgeX);
    const hops = clampVal(Math.ceil(totalDist / HOP_STRIDE), 1, 4);
    pts.push({ x: edgeX, y: edgeY });
    for (let k = 1; k < hops; k++) {
      const t = k / hops;
      const wx = edgeX + (startPos.xPx - edgeX) * t;
      const bounceH = k % 2 === 1 ? (58 + Math.random() * 42) : (24 + Math.random() * 24);
      const wy = clampVal(startPos.feetY - bounceH, safeMinY, safeMaxY);
      pts.push({ x: wx, y: wy });
    }
    pts.push({ x: startPos.xPx, y: startPos.feetY });
    appendOvershootIfNeeded(pts, startPos);
    return { pts, hops: pts.length - 1, crossOut: false };
  }

  function runPhantomDash(c, mode) {
    const my = ++runId;
    const u = c.utils;
    const dual = mode === 'perch';
    const isOut = mode !== 'in';

    const progsBehind = typeof c.getPrograms === 'function' ? c.getPrograms('behind') : null;
    const progsFront = typeof c.getPrograms === 'function' ? c.getPrograms('front') : null;
    if (
      !progsBehind || !progsBehind.ghost || !progsBehind.slash ||
      !progsFront || !progsFront.ring
    ) {
      throw new Error('webgl2_unavailable');
    }

    if (!isOut && !dual) {
      c.setPetPose({ opacity: 0 });
      if (c.layer) c.layer.style.opacity = '0';
    }

    const ramp = buildSandevistanRamp(c.palette);
    const cap = c.petCap || null;
    const texBehind = typeof c.getPetTex === 'function' ? c.getPetTex('behind') : null;

    const initW = (typeof window !== 'undefined' && window.innerWidth) || 1280;
    const initH = (typeof window !== 'undefined' && window.innerHeight) || 720;

    const startPos = c.pos;
    const endPos = c.toPos || c.pos;
    const bodyW = Math.max(84, startPos.bodyW || 136);
    const rectW = cap && cap.rect ? cap.rect.width : (startPos.bodyW || 140) * 1.44;
    const rectH = cap && cap.rect ? cap.rect.height : (startPos.bodyH || 140) * 1.44;
    const baseDx = cap && cap.rect ? cap.rect.x - startPos.xPx : -rectW * 0.5;
    const baseDy = cap && cap.rect ? cap.rect.y - startPos.feetY : -rectH * 0.84;
    const bodyMidOffset = (startPos.bodyH || 140) * 0.48;

    const startTiltRad = getTiltDeg(startPos) * Math.PI / 180;
    let endTiltRad = getTiltDeg(endPos) * Math.PI / 180;
    const startEdgeDir = getEdgeDir(startPos);
    let endEdgeDir = getEdgeDir(endPos);

    const { pts, hops, crossOut } = buildBouncePath(startPos, endPos, initW, initH, rectW, dual, isOut);
    // 优先使用抓帧完成后最新一帧的 live facing，保证残影贴图朝向与 liveFlip 基准一致
    const livePetPos = c.petPos && c.petPos.hasLayout ? c.petPos : startPos;
    const startFacing = (livePetPos && (livePetPos.facing === -1 || livePetPos.facing === 1))
      ? livePetPos.facing
      : ((startPos && (startPos.facing === -1 || startPos.facing === 1)) ? startPos.facing : 1);
    const lastSegDx = pts[hops].x - pts[hops - 1].x;
    const lastSegDir = pts[hops - 1].kickDir || (lastSegDx >= 0 ? 1 : -1);
    let finalFacing = (endPos && (endPos.facing === -1 || endPos.facing === 1))
      ? endPos.facing
      : lastSegDir;

    const dur = Math.max(420, c.ms || (320 + hops * 210));
    const leadSpan = crossOut ? 0.72 : 0.76;
    const baseStopFrac = hops > 1 ? clampVal(30 / (dur * leadSpan), 0.035, 0.075) : 0;
    const overshootStopFrac = hops > 1 ? clampVal(48 / (dur * leadSpan), 0.055, 0.105) : 0;
    const wallKickStopFrac = hops > 1 ? clampVal(72 / (dur * leadSpan), 0.078, 0.135) : 0;
    const stopFracs = new Array(hops).fill(0);
    let totalStopFrac = 0;
    for (let k = 1; k < hops; k++) {
      stopFracs[k] = pts[k].isWallKick
        ? wallKickStopFrac
        : (pts[k].isOvershoot ? overshootStopFrac : baseStopFrac);
      totalStopFrac += stopFracs[k];
    }
    // 踩墙反蹬后的落位段略微加权，让“蹬墙转身→斜落”动作交代更清晰一点点
    const segWeights = new Array(hops).fill(1);
    let totalWeight = 0;
    for (let s = 0; s < hops; s++) {
      if (pts[s].isWallKick && !crossOut) segWeights[s] = 1.28;
      totalWeight += segWeights[s];
    }
    const moveBudget = Math.max(0.25, 1 - totalStopFrac);
    const segFracs = segWeights.map((wt) => (moveBudget * wt) / Math.max(0.01, totalWeight));

    const rings = [];
    if (isOut) {
      rings.push({
        x: pts[0].x + (startEdgeDir !== 0 ? startEdgeDir * bodyW * 0.14 : 0),
        y: pts[0].y - bodyMidOffset * 0.45,
        at: 0.0,
        size: 132,
        tilt: startTiltRad,
        isEnd: false,
      });
    }
    let ringCursor = 0;
    for (let k = 1; k < hops; k++) {
      ringCursor += segFracs[k - 1];
      rings.push({
        x: pts[k].isWallKick ? pts[k].wallRingX : pts[k].x,
        y: pts[k].y - bodyMidOffset * 0.45,
        at: ringCursor * leadSpan,
        size: pts[k].isWallKick ? 182 : (pts[k].isOvershoot ? 174 : 156),
        tilt: 0,
        squashX: pts[k].isWallKick ? 0.42 : 1.0,
        isEnd: false,
      });
      ringCursor += stopFracs[k];
    }
    if (!crossOut) {
      rings.push({
        x: pts[hops].x + (endEdgeDir !== 0 ? endEdgeDir * bodyW * 0.14 : 0),
        y: pts[hops].y - bodyMidOffset * 0.35,
        at: leadSpan * 0.94,
        size: 142,
        tilt: endTiltRad,
        isEnd: true,
      });
    }

    function sampleBounce(uNorm) {
      const uu = u.clamp01(uNorm);
      let cursor = 0;
      for (let s = 0; s < hops; s++) {
        const curSegFrac = segFracs[s];
        const segEnd = cursor + curSegFrac;
        const p0 = pts[s];
        const p1 = pts[s + 1];
        const sdx = p1.x - p0.x;
        const sdy = p1.y - p0.y;
        const segDir = p0.kickDir || (sdx >= 0 ? 1 : -1);

        if (uu <= segEnd || s === hops - 1) {
          const lt = u.clamp01((uu - cursor) / Math.max(curSegFrac, 0.001));
          let e;
          if (crossOut && s === hops - 1) {
            e = lt * lt * (0.42 + 0.58 * lt);
          } else if (!crossOut && s === hops - 1) {
            e = u.easeOutQuart(lt);
          } else {
            e = u.easeOutCubic(lt);
          }
          const hopLift = Math.sin(e * Math.PI) * (p0.isOvershoot ? 14 : (hops > 1 ? 26 : 16));
          const x = p0.x + sdx * e;
          const y = p0.y + sdy * e - hopLift;
          const speed = (crossOut && s === hops - 1) ? (0.35 + 0.65 * lt) : (1 - e * 0.72);
          return { x, y, dir: segDir, speed, isStop: false, seg: s, lt };
        }

        cursor = segEnd;
        const curStop = stopFracs[s + 1] || baseStopFrac;
        const stopEnd = cursor + curStop;
        if (uu <= stopEnd) {
          const nextDir = p1.kickDir || ((pts[s + 2].x - p1.x) >= 0 ? 1 : -1);
          const st = u.clamp01((uu - cursor) / Math.max(curStop, 0.001));
          const recoil = Math.sin(st * Math.PI) * (p1.isOvershoot ? 8 : 5);
          return { x: p1.x - nextDir * recoil, y: p1.y, dir: nextDir, speed: 0.92, isStop: true, seg: s + 1, lt: 0 };
        }
        cursor = stopEnd;
      }
      const last = pts[hops];
      return { x: last.x, y: last.y, dir: lastSegDir, speed: 0, isStop: false, seg: hops - 1, lt: 1 };
    }

    let liveAnchorX = startPos.xPx;
    let liveAnchorY = startPos.feetY;
    let liveBaseFacing = startFacing;
    let committed = false;

    function triggerCommitPerch() {
      if (committed) return;
      committed = true;
      if (typeof c.commitPerch === 'function') {
        Promise.resolve(c.commitPerch()).then((landed) => {
          if (my !== runId || !landed) return;
          if (landed.pos) {
            liveAnchorX = landed.pos.xPx;
            liveAnchorY = landed.pos.feetY;
          } else {
            liveAnchorX = endPos.xPx;
            liveAnchorY = endPos.feetY;
          }
          if (landed.facing === 1 || landed.facing === -1) {
            finalFacing = landed.facing;
            liveBaseFacing = landed.facing;
          }
          if (typeof landed.tiltDeg === 'number' && Number.isFinite(landed.tiltDeg)) {
            endTiltRad = landed.tiltDeg * Math.PI / 180;
            endEdgeDir = landed.tiltDeg > 4 ? 1 : (landed.tiltDeg < -4 ? -1 : 0);
          } else if (landed.pos) {
            endTiltRad = getTiltDeg(landed.pos) * Math.PI / 180;
            endEdgeDir = getEdgeDir(landed.pos);
          }
        }).catch(() => {});
      } else {
        c.placePet(endPos.xPx, endPos.feetY, finalFacing);
        liveAnchorX = endPos.xPx;
        liveAnchorY = endPos.feetY;
        liveBaseFacing = finalFacing;
      }
    }

    function drawRing(gl, setBlend, w, h, rx, ry, size, prog, col1, col2, tiltRad, squashX) {
      if (prog <= 0.002 || prog >= 0.998) return;
      setBlend('additive');
      progsFront.ring.use();
      gl.uniform2f(progsFront.ring.u('uRes'), w, h);
      gl.uniform2f(progsFront.ring.u('uCenter'), rx, ry);
      gl.uniform1f(progsFront.ring.u('uSize'), size);
      gl.uniform1f(progsFront.ring.u('uTilt'), tiltRad);
      gl.uniform1f(progsFront.ring.u('uSquashX'), typeof squashX === 'number' ? squashX : 1.0);
      gl.uniform1f(progsFront.ring.u('uProg'), prog);
      gl.uniform3fv(progsFront.ring.u('uCol1'), col1);
      gl.uniform3fv(progsFront.ring.u('uCol2'), col2);
      gl.drawArrays(gl.TRIANGLES, 0, 6);
    }

    function drawGhost(gl, setBlend, w, h, x, y, shear, stretchX, flipX, tint, rimTint, alpha, dye, chroma) {
      if (!texBehind || alpha <= 0.005) return;
      setBlend('premultiplied');
      progsBehind.ghost.use();
      texBehind.bind(0);
      gl.uniform1i(progsBehind.ghost.u('uTex'), 0);
      gl.uniform4f(progsBehind.ghost.u('uRect'), x + baseDx, y + baseDy, rectW, rectH);
      gl.uniform2f(progsBehind.ghost.u('uRes'), w, h);
      gl.uniform1f(progsBehind.ghost.u('uShear'), shear);
      gl.uniform1f(progsBehind.ghost.u('uStretchX'), stretchX);
      gl.uniform1f(progsBehind.ghost.u('uFlipX'), flipX);
      gl.uniform3fv(progsBehind.ghost.u('uTint'), tint);
      gl.uniform3fv(progsBehind.ghost.u('uRimTint'), rimTint);
      gl.uniform1f(progsBehind.ghost.u('uAlpha'), alpha);
      gl.uniform1f(progsBehind.ghost.u('uDye'), dye);
      gl.uniform1f(progsBehind.ghost.u('uChroma'), chroma);
      gl.drawArrays(gl.TRIANGLES, 0, 6);
    }

    // 预计算路径包围盒（供小距离跳步时开启 scissor 裁剪；大跨度自动由调度器退回全屏）
    const pathBounds = (() => {
      let x0 = Infinity;
      let y0 = Infinity;
      let x1 = -Infinity;
      let y1 = -Infinity;
      for (let i = 0; i < pts.length; i++) {
        const px = pts[i].x;
        const py = pts[i].y;
        if (px < x0) x0 = px;
        if (px > x1) x1 = px;
        if (py < y0) y0 = py;
        if (py > y1) y1 = py;
      }
      const padX = Math.max(180, rectW * 1.1);
      const padTop = Math.max(180, rectH * 1.35);
      const padBot = Math.max(120, rectH * 0.55);
      return {
        x: x0 - padX,
        y: y0 - padTop,
        w: (x1 - x0) + padX * 2,
        h: (y1 - y0) + padTop + padBot,
      };
    })();

    let finished = false;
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
      id: '__transition__:phantom_dash_behind',
      engine: 'webgl2',
      layer: 'behind',
      durationMs: dur,
      bounds: () => pathBounds,
      render: ({ gl, quadVao, setBlend, w, h, p }) => {
        if (my !== runId) return false;
        const leadState = sampleBounce(p / leadSpan);
        const actSeg = Math.min(hops - 1, leadState.seg);
        const segP0 = pts[actSeg];
        const segP1 = pts[actSeg + 1];

        gl.bindVertexArray(quadVao);
        setBlend('additive');
        progsBehind.slash.use();
        gl.uniform2f(progsBehind.slash.u('uRes'), w, h);
        gl.uniform2f(progsBehind.slash.u('uFrom'), segP0.x, segP0.y - bodyMidOffset);
        gl.uniform2f(progsBehind.slash.u('uTo'), segP1.x, segP1.y - bodyMidOffset);
        gl.uniform1f(progsBehind.slash.u('uProg'), leadState.lt);
        gl.uniform1f(progsBehind.slash.u('uSpread'), (startPos.bodyH || 140) * 0.82);
        gl.uniform3fv(progsBehind.slash.u('uColA'), ramp[0]);
        gl.uniform3fv(progsBehind.slash.u('uColB'), ramp[2]);
        gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, SLASH_COUNT);

        if (texBehind) {
          const maxTrailLag = 1 - leadSpan;
          const lagStep = maxTrailLag / Math.max(1, ECHOES - 1);

          for (let i = ECHOES - 1; i >= 1; i--) {
            const lag = i * lagStep;
            const ep = (p - lag) / leadSpan;
            if (ep <= 0.002) continue;
            if (crossOut && ep >= 1.0) continue;

            const st = sampleBounce(ep);
            const rank = i / Math.max(1, ECHOES - 1);

            const holdFade = 1 - u.clamp01((p - (leadSpan * 0.50 + lag * 1.12)) / 0.34);
            const baseAlpha = (0.76 - rank * 0.48) * holdFade;
            const dye = 0.78 + rank * 0.20;
            const chroma = 0.008 + rank * 0.016;
            const speedShear = st.dir * st.speed * 30;
            const stretchX = 1.0 + st.speed * (st.isStop ? -0.10 : 0.20);

            const tint = sampleRamp(ramp, rank);
            const rimTint = sampleRamp(ramp, Math.min(1, rank + 0.24));
            const ghostFlipX = (st.dir === startFacing) ? 1.0 : -1.0;

            drawGhost(gl, setBlend, w, h, st.x, st.y, speedShear, stretchX, ghostFlipX, tint, rimTint, baseAlpha, dye, chroma);
          }
        }

        gl.bindVertexArray(null);
      },
      onDone: finishOnce,
    });

    c.submitPass({
      id: '__transition__:phantom_dash_front',
      engine: 'webgl2',
      layer: 'front',
      durationMs: dur,
      bounds: () => pathBounds,
      render: ({ gl, quadVao, setBlend, w, h, p }) => {
        if (my !== runId) return false;
        const leadState = sampleBounce(p / leadSpan);

        // === LIVE LEAD PET ===
        if (dual && !committed && p >= leadSpan * 0.92) {
          triggerCommitPerch();
        }
        const leadU = p / leadSpan;
        if (crossOut && leadU >= 1.0) {
          c.setPetPose({ opacity: 0 });
        } else {
          if (c.layer && c.layer.style.opacity === '0') c.layer.style.opacity = '';
          const settleK = !crossOut ? u.easeOutCubic(u.clamp01((p - leadSpan) / 0.14)) : 0;
          const curOffX = (leadState.x - liveAnchorX) * (1 - settleK);
          const curOffY = (leadState.y - liveAnchorY) * (1 - settleK);
          const dynSpeed = leadState.speed * (1 - settleK);
          const liveStretch = 1.0 + dynSpeed * (leadState.isStop ? -0.10 : 0.14);
          const liveSquashY = 1.0 / Math.sqrt(Math.max(0.75, liveStretch));
          const curPet = (typeof window !== 'undefined' && window.__coopanionFxCore && typeof window.__coopanionFxCore.resolvePetPos === 'function')
            ? window.__coopanionFxCore.resolvePetPos()
            : null;
          if (curPet && curPet.hasLayout && (curPet.facing === 1 || curPet.facing === -1)) {
            liveBaseFacing = curPet.facing;
          }
          const desiredFacing = (!crossOut && lastSegDir !== finalFacing && settleK >= 0.45) ? finalFacing : leadState.dir;
          const liveFlip = (desiredFacing === liveBaseFacing) ? 1 : -1;
          const landingHang = (!crossOut && endEdgeDir !== 0 && p > leadSpan * 0.80);
          c.setPetPose({
            opacity: 1,
            offsetX: curOffX,
            offsetY: curOffY,
            scaleX: liveFlip * liveStretch,
            scaleY: liveSquashY,
            rotateDeg: landingHang ? 0 : leadState.dir * dynSpeed * 12,
          });
        }

        // === FRONT PASS: punchy bounce impact rings & cross-star flares ===
        gl.bindVertexArray(quadVao);
        const ringDur = clampVal(320 / dur, 0.28, 0.44);
        for (let r = 0; r < rings.length; r++) {
          const rg = rings[r];
          const rp = (p - rg.at) / ringDur;
          if (rp > 0 && rp < 1) {
            const c1 = sampleRamp(ramp, r / Math.max(1, rings.length));
            const c2 = sampleRamp(ramp, Math.min(1, (r + 1) / Math.max(1, rings.length)));
            const rTilt = rg.isEnd ? endTiltRad : rg.tilt;
            drawRing(gl, setBlend, w, h, rg.x, rg.y, rg.size, rp, c1, c2, rTilt, rg.squashX);
          }
        }
        gl.bindVertexArray(null);
      },
      onDone: finishOnce,
    });
  }

  function cleanup() {
    runId += 1;
  }

  globalThis.__coopanionRegisterTransition({
    id: 'phantom_dash',
    name: '赛博残影闪步',
    weight: 35,
    scenes: ['perch', 'transfer'],
    syncMode: 'serial',
    durationMs: 820,
    prepareTimeoutMs: 420,
    renderer: 'webgl2',
    layer: 'dual',
    fallbackEffectId: 'cyber_glitch',
    shaders: {
      ring: [VS_RING, FS_RING],
      ghost: [VS_GHOST, FS_GHOST],
      slash: [VS_SLASH, FS_SLASH],
    },
    capture: {
      out: { padRatio: 0.42, timeoutMs: 420, flipY: false, premultiplyAlpha: true },
      in: { padRatio: 0.42, timeoutMs: 420, flipY: false, premultiplyAlpha: true },
      perch: { padRatio: 0.42, timeoutMs: 420, flipY: false, premultiplyAlpha: true },
    },
    lockMotion: true,
    calcDuration(pos, toPos, baseMs) {
      if (toPos) {
        const dist = Math.hypot(toPos.xPx - pos.xPx, toPos.feetY - pos.feetY);
        const hops = calcDualHops(dist);
        return 320 + hops * 210;
      }
      const winW = (typeof window !== 'undefined' && window.innerWidth) || 1280;
      const avgDist = Math.max(260, winW * 0.55);
      const estHops = clampVal(Math.ceil(avgDist / HOP_STRIDE), 1, 3);
      return Math.max(baseMs || 720, 340 + estHops * 190);
    },
    cues: {
      out: [{ at: 0.03, actions: ['determined'] }],
      in: [{ at: 0.78, actions: ['smug', 'stand'] }],
      perch: [
        { at: 0.03, actions: ['determined'] },
        { at: 0.84, actions: ['smug', 'stand'] },
      ],
    },
    playOut(c) { return runPhantomDash(c, 'out'); },
    playIn(c) { return runPhantomDash(c, 'in'); },
    playPerch(c) { return runPhantomDash(c, 'perch'); },
    cleanup,
  });
})();