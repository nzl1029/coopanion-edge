/* 传送特效：星尘织流（stardust_stream，V2.3 双层夹心真 3D 环绕 + WebGL2 uTilt 贴边倾角适配） */
(() => {
  if (typeof globalThis.__coopanionRegisterTransition !== 'function') return;

  const RIBBON_COUNT = 1480; // 4 richly colored braided strands (premultiplied alpha — zero white core)
  const GLINT_COUNT = 220;   // Crisp 4-point diamond prism glints riding braid crests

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

  function boostSat01(rgb01, satMul) {
    const lum = rgb01[0] * 0.299 + rgb01[1] * 0.587 + rgb01[2] * 0.114;
    return [
      Math.max(0, Math.min(1, lum + (rgb01[0] - lum) * satMul)),
      Math.max(0, Math.min(1, lum + (rgb01[1] - lum) * satMul)),
      Math.max(0, Math.min(1, lum + (rgb01[2] - lum) * satMul)),
    ];
  }

  function extractPalette01(pal, defA, defB, defC) {
    if (!pal) return [defA, defB, defC];
    const list = Array.isArray(pal.colors) ? pal.colors : [];
    const cA = parseColor255(list[0]) || parseColor255(pal.primary);
    const cB = parseColor255(list[1]) || parseColor255(pal.secondary) || cA;
    const cC = parseColor255(list[2]) || parseColor255(pal.accent) || cB || cA;
    const to01 = (arr, def) => (arr ? boostSat01([arr[0] / 255, arr[1] / 255, arr[2] / 255], 1.24) : def);
    return [to01(cA, defA), to01(cB, defB), to01(cC, defC)];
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

  // Pass 1: Overhead convergence orb + uTilt-aligned perspective ground/wall starlight ripple
  const VS_FULL = `#version 300 es
precision highp float;
out vec2 vUv;
void main() {
  vec2 p = vec2((gl_VertexID == 1) ? 3.0 : -1.0, (gl_VertexID == 2) ? 3.0 : -1.0);
  vUv = p * 0.5 + 0.5;
  gl_Position = vec4(p, 0.0, 1.0);
}
`;

  const FS_STAGE = `#version 300 es
precision highp float;

in vec2 vUv;
uniform vec2 uRes;
uniform vec2 uOrbPos;
uniform float uOrbA;
uniform vec2 uGroundPos;
uniform float uGroundP;
uniform float uGroundA;
uniform float uTime;
uniform float uTilt;
uniform vec3 uColA;
uniform vec3 uColB;
uniform vec3 uColC;

out vec4 oCol;

void main() {
  vec2 px = vec2(vUv.x * uRes.x, (1.0 - vUv.y) * uRes.y);
  vec3 acc = vec3(0.0);
  float ct = cos(uTilt);
  float st = sin(uTilt);

  if (uOrbA > 0.003) {
    vec2 rawOrb = (px - uOrbPos) / 72.0;
    vec2 d = vec2(rawOrb.x * ct + rawOrb.y * st, -rawOrb.x * st + rawOrb.y * ct);
    float r = length(d);
    float r2 = r * r;
    float halo = exp(-r2 * 3.8) * 0.55;
    float ring = exp(-((r - 0.36) * 12.0) * ((r - 0.36) * 12.0)) * 0.72;
    float star = (exp(-abs(d.x) * 16.0 - abs(d.y) * 2.2)
                + exp(-abs(d.y) * 16.0 - abs(d.x) * 2.2)) * 0.65;
    float core = exp(-r2 * 24.0) * 0.42;
    vec3 tint = mix(uColA, uColC, clamp(r * 1.2, 0.0, 1.0));
    acc += (tint * (halo + ring + star) + mix(uColA, vec3(1.0), 0.55) * core) * uOrbA;
  }

  if (uGroundA > 0.003) {
    vec2 rawG = (px - uGroundPos) / 96.0;
    // Inverse-rotate destination ripple into tilted wall-contact plane
    vec2 gd = vec2(rawG.x * ct + rawG.y * st, -rawG.x * st + rawG.y * ct);
    vec2 ell = vec2(gd.x, gd.y / 0.30);
    float gr = length(ell);
    if (gr < 1.5) {
      float rad1 = 0.24 + uGroundP * 0.76;
      float rad2 = 0.14 + uGroundP * 0.52;
      float ring1 = exp(-((gr - rad1) * 16.0) * ((gr - rad1) * 16.0));
      float ring2 = exp(-((gr - rad2) * 18.0) * ((gr - rad2) * 18.0)) * 0.65;
      float glow = exp(-gr * gr * 4.2) * 0.45;
      float ang = atan(ell.y, ell.x);
      float swirl = 0.75 + 0.25 * sin(ang * 4.0 - uTime * 8.0);
      vec3 gTint = mix(uColA, uColB, clamp(gr, 0.0, 1.0));
      acc += gTint * (ring1 + ring2 + glow) * swirl * uGroundA;
    }
  }

  vec3 mapped = acc / (vec3(1.0) + acc);
  float a = clamp(max(mapped.r, max(mapped.g, mapped.b)), 0.0, 0.94);
  if (a <= 0.002) discard;
  oCol = vec4(mapped, a);
}
`;

  // Pass 2: Layered silhouette-weaving reveal/dissolve fallback
  const VS_PET = `#version 300 es
precision highp float;
uniform vec4 uRect;
uniform vec2 uRes;
uniform float uFlipX;
out vec2 vUv;

void main() {
  int vid = gl_VertexID;
  vec2 uv = vec2((vid == 1 || vid == 4 || vid == 5) ? 1.0 : 0.0,
                 (vid == 2 || vid == 3 || vid == 5) ? 1.0 : 0.0);
  vUv = vec2(uFlipX < 0.0 ? (1.0 - uv.x) : uv.x, uv.y);
  vec2 px = uRect.xy + uv * uRect.zw;
  vec2 ndc = vec2((px.x / uRes.x) * 2.0 - 1.0, 1.0 - (px.y / uRes.y) * 2.0);
  gl_Position = vec4(ndc, 0.0, 1.0);
}
`;

  const FS_WEAVE_PET = `#version 300 es
precision highp float;

in vec2 vUv;
uniform sampler2D uTex;
uniform float uReveal;
uniform float uInvert;
uniform float uAlpha;
uniform float uTime;
uniform vec3 uColA;
uniform vec3 uColC;

out vec4 oCol;

void main() {
  if (uAlpha <= 0.004) discard;
  vec4 samp = texture(uTex, vUv);
  if (samp.a <= 0.004) discard;
  vec3 baseCol = samp.rgb / samp.a;

  float hFromFeet = 1.0 - vUv.y;
  float weaveWave = sin(vUv.x * 12.0 + uTime * 9.0) * 0.045;
  float frontier = hFromFeet + weaveWave;

  float diff = (uInvert < 0.5) ? (uReveal - frontier) : (frontier - uReveal);
  float mask = smoothstep(-0.06, 0.08, diff);
  if (mask <= 0.004) discard;

  float seam = exp(-((diff - 0.015) * 18.0) * ((diff - 0.015) * 18.0));
  vec3 seamCol = mix(uColA, uColC, 0.5 + 0.5 * sin(vUv.x * 10.0 - uTime * 7.0)) * 1.15 + vec3(0.28);
  vec3 col = mix(baseCol, seamCol, seam * 0.72);

  float finalA = samp.a * mask * uAlpha;
  oCol = vec4(col * finalA, finalA);
}
`;

  // Pass 3 & 4: 4-strand braided stardust ribbons with uTilt local-wrap alignment + true 3D front/back depth split (uLayer)
  const VS_RIBBON = `#version 300 es
precision highp float;

uniform vec2 uPx;
uniform vec2 uStart;
uniform vec2 uCtrl1;
uniform vec2 uCtrl2;
uniform vec2 uEnd;
uniform vec2 uApex;
uniform vec2 uGround;
uniform vec4 uBodyBox; // anchorX, anchorFeetY, bodyW, bodyH
uniform float uFlowType;
uniform float uProg;
uniform float uTime;
uniform float uMode;   // 0.0 = colored braided body, 1.0 = crisp accent glints
uniform float uTilt;   // target wall tilt radians
uniform float uLayer;  // -1.0 = all, 0.0 = back half (behind pet), 1.0 = front half (in front of pet)
uniform vec3 uColA;
uniform vec3 uColB;
uniform vec3 uColC;

out vec2 vUv;
out vec3 vColor;
out float vAlpha;
out float vMode;

float hash11(float p) {
  p = fract(p * 0.1031);
  p *= p + 33.33;
  p *= p + p;
  return fract(p);
}

vec2 evalCubic(vec2 p0, vec2 p1, vec2 p2, vec2 p3, float t) {
  float it = 1.0 - t;
  return it*it*it*p0 + 3.0*it*it*t*p1 + 3.0*it*t*t*p2 + t*t*t*p3;
}

vec2 evalCubicTan(vec2 p0, vec2 p1, vec2 p2, vec2 p3, float t) {
  float it = 1.0 - t;
  return 3.0*it*it*(p1 - p0) + 6.0*it*t*(p2 - p1) + 3.0*t*t*(p3 - p2);
}

vec2 rotFwd(vec2 v, float ct, float st) {
  return vec2(v.x * ct - v.y * st, v.x * st + v.y * ct);
}

void main() {
  int vid = gl_VertexID;
  vec2 corner = vec2((vid == 1 || vid == 4 || vid == 5) ? 1.0 : -1.0,
                     (vid == 2 || vid == 3 || vid == 5) ? 1.0 : -1.0);
  vUv = corner;
  vMode = uMode;

  float fid = float(gl_InstanceID) + uMode * 4096.0;
  float strand = mod(float(gl_InstanceID), 4.0);
  float phase = strand * 1.5707963;
  float h1 = hash11(fid * 1.37 + 0.13);
  float h2 = hash11(fid * 2.71 + 7.19);
  float h3 = hash11(fid * 4.13 + 19.31);

  float ct = cos(uTilt);
  float st = sin(uTilt);
  vec2 feetAnchor = uBodyBox.xy;
  float bodyW = uBodyBox.z;
  float bodyH = uBodyBox.w;

  vec2 posPx = uStart;
  vec2 fwd = vec2(1.0, 0.0);
  float depthCue = 0.0;
  float alphaEnv = 0.0;
  float stretch = 2.6;

  if (uFlowType > 0.5 && uFlowType < 1.5) {
    float delay = h1 * 0.22;
    float localP = clamp((uProg - delay) / 0.78, 0.0, 1.0);
    float vis = step(0.002, localP) * step(localP, 0.998);

    if (localP < 0.44) {
      float t = localP / 0.44;
      float e = t * t * (3.0 - 2.0 * t);
      float startLocalY = -h2 * bodyH;
      float apexLocalY = -bodyH * 1.42;
      float startR = (0.22 + 0.30 * sin(h2 * 3.14159265)) * bodyW;
      float curR = mix(startR, 5.0 + 7.0 * h3, e);
      float ang = phase + h2 * 2.5 + e * 6.8;
      float curLocalY = mix(startLocalY, apexLocalY, e) - sin(e * 3.14159265) * 14.0;
      vec2 localP2 = vec2(cos(ang) * curR, curLocalY + sin(ang) * curR * 0.34);
      posPx = feetAnchor + rotFwd(localP2, ct, st);
      depthCue = sin(ang);
      vec2 localFwd = normalize(vec2(-sin(ang) * curR * 6.8, (apexLocalY - startLocalY) * 0.85) + vec2(0.001));
      fwd = rotFwd(localFwd, ct, st);
      alphaEnv = smoothstep(0.0, 0.14, localP) * vis;
      stretch = mix(2.2, 3.8, e);
    } else {
      float t = (localP - 0.44) / 0.56;
      float e = t * t * (2.2 - 1.2 * t);
      float side = (mod(strand, 2.0) < 0.5) ? 1.0 : -1.0;
      vec2 c1 = uApex + rotFwd(vec2(side * (bodyW * 0.95), -26.0), ct, st);
      vec2 c2 = uGround + rotFwd(vec2(-side * (bodyW * 0.72), -bodyH * 0.36), ct, st);
      vec2 baseP = evalCubic(uApex, c1, c2, uGround, e);
      vec2 tang = evalCubicTan(uApex, c1, c2, uGround, e);
      fwd = tang / max(length(tang), 0.001);
      vec2 nrm = vec2(-fwd.y, fwd.x);

      float twistAng = e * 10.5 - uProg * 6.5 + phase;
      float pinch = sin(e * 3.14159265);
      float amp = (bodyW * 0.32 + 12.0 * h3) * pow(max(pinch, 0.0001), 0.65);
      posPx = baseP + nrm * (sin(twistAng) * amp + (h2 - 0.5) * 8.0 * pinch);
      depthCue = cos(twistAng);
      alphaEnv = (1.0 - smoothstep(0.76, 1.0, t)) * vis;
      stretch = mix(2.6, 4.6, pinch);
    }
  } else if (uFlowType >= 1.5) {
    float delay = h1 * 0.22;
    float localP = clamp((uProg - delay) / 0.78, 0.0, 1.0);
    float vis = step(0.002, localP) * step(localP, 0.998);

    if (localP < 0.46) {
      float t = localP / 0.46;
      float e = 1.0 - (1.0 - t) * (1.0 - t);
      float side = (mod(strand, 2.0) < 0.5) ? 1.0 : -1.0;
      vec2 c1 = uGround + rotFwd(vec2(side * (bodyW * 0.78), -bodyH * 0.42), ct, st);
      vec2 c2 = uApex + rotFwd(vec2(-side * (bodyW * 0.82), 18.0), ct, st);
      vec2 baseP = evalCubic(uGround, c1, c2, uApex, e);
      vec2 tang = evalCubicTan(uGround, c1, c2, uApex, e);
      fwd = tang / max(length(tang), 0.001);
      vec2 nrm = vec2(-fwd.y, fwd.x);

      float twistAng = e * 9.5 + uProg * 6.0 + phase;
      float pinch = sin(e * 3.14159265);
      float amp = (bodyW * 0.28 + 10.0 * h3) * pow(max(pinch, 0.0001), 0.7);
      posPx = baseP + nrm * (sin(twistAng) * amp + (h2 - 0.5) * 7.0);
      depthCue = cos(twistAng);
      alphaEnv = smoothstep(0.0, 0.14, t) * vis;
      stretch = mix(2.8, 4.4, pinch);
    } else {
      float t = (localP - 0.46) / 0.54;
      float e = t * t * (3.0 - 2.0 * t);
      float bandH = h2;
      float targetLocalY = 8.0 - bandH * (bodyH * 1.08);
      float apexLocalY = -bodyH * 1.42;
      float lanternR = (0.58 + 0.20 * sin(bandH * 3.14159265)) * bodyW;
      float outerR = bodyW * (0.86 + 0.24 * h3);
      float curR = mix(outerR, lanternR * (0.74 + 0.26 * h3), e);
      float ang = phase + bandH * 5.2 + e * 7.6;
      float curLocalY = mix(apexLocalY, targetLocalY, e);

      vec2 localP2 = vec2(cos(ang) * curR, curLocalY + sin(ang) * curR * 0.28);
      posPx = feetAnchor + rotFwd(localP2, ct, st);
      depthCue = sin(ang);
      vec2 localFwd = normalize(vec2(-sin(ang) * curR * 7.6, (targetLocalY - apexLocalY) * 0.55) + vec2(0.001));
      fwd = rotFwd(localFwd, ct, st);
      alphaEnv = (1.0 - smoothstep(0.72, 1.0, t)) * vis;
      stretch = mix(3.6, 1.8, e);
    }
  } else {
    float delay = h1 * 0.24;
    float localP = clamp((uProg - delay) / 0.76, 0.0, 1.0);
    float vis = step(0.002, localP) * step(localP, 0.998);

    if (localP < 0.64) {
      float t = localP / 0.64;
      float u = t * t * (3.0 - 2.0 * t);
      vec2 baseP = evalCubic(uStart, uCtrl1, uCtrl2, uEnd, u);
      vec2 tang = evalCubicTan(uStart, uCtrl1, uCtrl2, uEnd, u);
      fwd = tang / max(length(tang), 0.001);
      vec2 nrm = vec2(-fwd.y, fwd.x);

      float twistAng = u * 11.0 - uProg * 7.0 + phase;
      float pinch = sin(u * 3.14159265);
      float amp = (bodyW * 0.42 + 12.0 * h3) * pow(max(pinch, 0.0001), 0.68);
      posPx = baseP + nrm * (sin(twistAng) * amp + (h2 - 0.5) * 9.0 * pinch);
      depthCue = cos(twistAng);
      alphaEnv = smoothstep(0.0, 0.12, t) * vis;
      stretch = mix(2.4, 4.4, pinch);
    } else {
      float t = (localP - 0.64) / 0.36;
      float e = t * t * (3.0 - 2.0 * t);
      float bandH = h2;
      float targetLocalY = 8.0 - bandH * (bodyH * 1.08);
      float endLocalY = -bodyH * 0.50;
      float lanternR = (0.58 + 0.20 * sin(bandH * 3.14159265)) * bodyW;
      float curR = mix(bodyW * 0.84, lanternR * (0.74 + 0.26 * h3), e);
      float ang = phase + bandH * 4.8 + e * 6.2;
      float curLocalY = mix(endLocalY, targetLocalY, e);

      vec2 localP2 = vec2(cos(ang) * curR, curLocalY + sin(ang) * curR * 0.28);
      posPx = feetAnchor + rotFwd(localP2, ct, st);
      depthCue = sin(ang);
      vec2 localFwd = normalize(vec2(-sin(ang) * curR * 6.2, (targetLocalY - endLocalY) * 0.6) + vec2(0.001));
      fwd = rotFwd(localFwd, ct, st);
      alphaEnv = (1.0 - smoothstep(0.68, 1.0, t)) * vis;
      stretch = mix(3.2, 1.6, e);
    }
  }

  // Dual-layer front/back depth culling: back pass draws depthCue < 0, front pass draws depthCue >= 0
  if (uLayer >= -0.5) {
    bool wantFront = (uLayer >= 0.5);
    bool isFront = (depthCue >= 0.0);
    if (wantFront != isFront) {
      gl_Position = vec4(-2.0, -2.0, 0.0, 1.0);
      vAlpha = 0.0;
      vColor = vec3(0.0);
      return;
    }
  }

  vec2 nrmV = vec2(-fwd.y, fwd.x);
  float sz = mix(mix(2.5, 5.2, h2), mix(4.0, 7.8, h3), uMode) * (0.48 + 0.65 * alphaEnv);
  float finalStretch = mix(stretch, 1.0, uMode);

  vec2 finalPx = posPx + fwd * (corner.x * sz * finalStretch) + nrmV * (corner.y * sz);
  vec2 ndc = vec2(finalPx.x * uPx.x - 1.0, 1.0 - finalPx.y * uPx.y);
  gl_Position = vec4(ndc, 0.0, 1.0);

  vec3 strandCol = uColA;
  if (strand > 2.5) {
    strandCol = mix(uColA, uColC, 0.55) * 1.12;
  } else if (strand > 1.5) {
    strandCol = uColC;
  } else if (strand > 0.5) {
    strandCol = uColB;
  }
  float depthShade = mix(0.74, 1.16, depthCue * 0.5 + 0.5);
  vColor = clamp(strandCol * depthShade, 0.0, 1.0);

  float shimmer = 0.78 + 0.22 * sin(uTime * 13.0 + fid);
  vAlpha = alphaEnv * shimmer * mix(0.80, 0.66, uMode);
}
`;

  const FS_RIBBON = `#version 300 es
precision highp float;

in vec2 vUv;
in vec3 vColor;
in float vAlpha;
in float vMode;

out vec4 oCol;

void main() {
  float r = length(vUv);
  if (r > 1.0) discard;

  if (vMode < 0.5) {
    float body = exp(-r * r * 3.8);
    float inner = exp(-r * r * 10.0);
    float a = clamp(body * vAlpha, 0.0, 0.92);
    vec3 col = mix(vColor, mix(vColor, vec3(1.0), 0.24), inner);
    oCol = vec4(col * a, a);
  } else {
    float ax = abs(vUv.x);
    float ay = abs(vUv.y);
    float star = exp(-(ax * 7.5 + ay * 1.8)) * exp(-r * 1.8)
               + exp(-(ay * 7.5 + ax * 1.8)) * exp(-r * 1.8);
    float pin = exp(-r * r * 14.0) * 0.68;
    float a = clamp((star * 0.75 + pin) * vAlpha, 0.0, 0.85);
    vec3 col = mix(vColor, vec3(1.0), pin * 0.62);
    oCol = vec4(col * a, a);
  }
}
`;

  let activeCap2 = null;
  let activeTex2 = null;
  let runId = 0;

  function releaseTransient() {
    if (activeTex2) { try { activeTex2.destroy(); } catch {} activeTex2 = null; }
    if (activeCap2) { try { activeCap2.close(); } catch {} activeCap2 = null; }
  }

  function runStardust(c, mode) {
    const my = ++runId;
    const u = c.utils;
    const dual = mode === 'perch';
    const isOut = mode !== 'in';
    releaseTransient();

    const progsBehind = typeof c.getPrograms === 'function' ? c.getPrograms('behind') : null;
    const progsFront = typeof c.getPrograms === 'function' ? c.getPrograms('front') : null;
    if (
      !progsBehind || !progsBehind.stage || !progsBehind.ribbon ||
      !progsFront || !progsFront.weave || !progsFront.ribbon
    ) {
      throw new Error('webgl2_unavailable');
    }

    if (!isOut && !dual) {
      c.setPetPose({ opacity: 0 });
      if (c.layer) c.layer.style.opacity = '0';
    }

    const [colA, colB, colC] = extractPalette01(
      c.palette,
      [0.38, 0.88, 1.0],
      [0.68, 0.50, 0.99],
      [0.98, 0.52, 0.76]
    );
    const cap = c.petCap || null;
    const texFront = typeof c.getPetTex === 'function' ? c.getPetTex('front') : null;

    const startPos = c.pos;
    const endPos = c.toPos || c.pos;
    const bodyW = Math.max(84, startPos.bodyW || 136);
    const bodyH = Math.max(96, startPos.bodyH || 140);

    const rectW = cap && cap.rect ? cap.rect.width : bodyW * 1.4;
    const rectH = cap && cap.rect ? cap.rect.height : bodyH * 1.4;
    const baseDx = cap && cap.rect ? cap.rect.x - startPos.xPx : -rectW * 0.5;
    const baseDy = cap && cap.rect ? cap.rect.y - startPos.feetY : -rectH * 0.84;

    const flowType = (dual && isOut) ? 0.0 : (isOut ? 1.0 : 2.0);
    const startTiltRad = getTiltDeg(startPos) * Math.PI / 180;
    let targetPosLive = (dual && isOut) ? endPos : startPos;
    let targetTiltRad = getTiltDeg(targetPosLive) * Math.PI / 180;

    function computeTargetGeom(posObj, tiltRad, viewW) {
      const edgeDir = getEdgeDir(posObj);
      const ax = posObj.xPx + (edgeDir !== 0 ? edgeDir * bodyW * 0.14 : 0);
      const ay = posObj.feetY;
      const st = Math.sin(tiltRad);
      const ct = Math.cos(tiltRad);
      const apexDist = bodyH * 1.42;
      const apexPt = [
        Math.max(46, Math.min(viewW - 46, ax + st * apexDist)),
        Math.max(46, ay - ct * apexDist),
      ];
      const groundPt = [ax - st * 14, ay + ct * 14];
      return { ax, ay, apexPt, groundPt };
    }

    let p0 = [startPos.xPx, startPos.centerY];
    let p3 = [endPos.xPx, endPos.centerY];
    const dx = p3[0] - p0[0];
    const arcLift = Math.max(85, Math.min(210, Math.abs(dx) * 0.34 + 75));
    const p1 = [p0[0] + dx * 0.28, Math.min(p0[1], p3[1]) - arcLift];
    const p2 = [p0[0] + dx * 0.72, Math.min(p0[1], p3[1]) - arcLift * 0.75];

    let endPosLive = endPos;
    let endTex = texFront;
    let endRectW = rectW;
    let endRectH = rectH;
    let endBaseDx = baseDx;
    let endBaseDy = baseDy;

    const dur = Math.max(580, c.ms || (dual ? 1320 : 1240));
    let committed = false;
    let finished = false;

    function triggerCommitPerch() {
      if (committed) return;
      committed = true;
      if (typeof c.commitPerch === 'function') {
        Promise.resolve(c.commitPerch()).then(async (landed) => {
          if (my !== runId || !landed) return;
          if (landed.pos) {
            endPosLive = landed.pos;
            targetPosLive = landed.pos;
            p3 = [endPosLive.xPx, endPosLive.centerY];
          }
          if (typeof landed.tiltDeg === 'number' && Number.isFinite(landed.tiltDeg)) {
            targetTiltRad = landed.tiltDeg * Math.PI / 180;
          } else if (landed.pos) {
            targetTiltRad = getTiltDeg(landed.pos) * Math.PI / 180;
          }
          if (landed.formChanged && typeof c.setPetMask !== 'function') {
            try {
              const cap2 = await c.capturePetBitmap({ padRatio: 0.20, timeoutMs: 220 });
              if (my !== runId) { if (cap2) try { cap2.close(); } catch {} return; }
              if (cap2 && cap2.bitmap) {
                activeCap2 = cap2;
                const frontSlot = typeof c.getSlot === 'function' ? c.getSlot('webgl2', 'front') : null;
                const fInfo = frontSlot && typeof frontSlot.ensureGL === 'function' ? frontSlot.ensureGL(false) : null;
                if (fInfo && fInfo.gl && c.glUtils) {
                  activeTex2 = c.glUtils.createTextureFromBitmap(fInfo.gl, cap2.bitmap, { flipY: false, premultiplyAlpha: true });
                  endTex = activeTex2;
                }
                if (cap2.rect) {
                  endRectW = cap2.rect.width;
                  endRectH = cap2.rect.height;
                  endBaseDx = cap2.rect.x - endPosLive.xPx;
                  endBaseDy = cap2.rect.y - endPosLive.feetY;
                }
              }
            } catch {}
          }
        }).catch(() => {});
      } else if (typeof c.placePet === 'function') {
        c.placePet(endPos.xPx, endPos.feetY, endPos.facing);
      }
    }

    function drawWeavePet(gl, setBlend, w, h, anchorPos, reveal, invert, alpha, elapsed, useEnd) {
      const tUse = useEnd ? (endTex || texFront) : texFront;
      if (!tUse || alpha <= 0.004) return;
      const rw = useEnd ? endRectW : rectW;
      const rh = useEnd ? endRectH : rectH;
      const bdx = useEnd ? endBaseDx : baseDx;
      const bdy = useEnd ? endBaseDy : baseDy;
      setBlend('premultiplied');
      progsFront.weave.use();
      tUse.bind(0);
      gl.uniform1i(progsFront.weave.u('uTex'), 0);
      gl.uniform4f(progsFront.weave.u('uRect'), anchorPos.xPx + bdx, anchorPos.feetY + bdy, rw, rh);
      gl.uniform2f(progsFront.weave.u('uRes'), w, h);
      gl.uniform1f(progsFront.weave.u('uFlipX'), 1.0);
      gl.uniform1f(progsFront.weave.u('uReveal'), reveal);
      gl.uniform1f(progsFront.weave.u('uInvert'), invert);
      gl.uniform1f(progsFront.weave.u('uAlpha'), alpha);
      gl.uniform1f(progsFront.weave.u('uTime'), elapsed);
      gl.uniform3fv(progsFront.weave.u('uColA'), colA);
      gl.uniform3fv(progsFront.weave.u('uColC'), colC);
      gl.drawArrays(gl.TRIANGLES, 0, 6);
    }

    function drawRibbons(gl, setBlend, progRibbon, w, h, geom, p, elapsed, layerIdx) {
      progRibbon.use();
      gl.uniform2f(progRibbon.u('uPx'), 2 / w, 2 / h);
      gl.uniform2f(progRibbon.u('uStart'), p0[0], p0[1]);
      gl.uniform2f(progRibbon.u('uCtrl1'), p1[0], p1[1]);
      gl.uniform2f(progRibbon.u('uCtrl2'), p2[0], p2[1]);
      gl.uniform2f(progRibbon.u('uEnd'), p3[0], p3[1]);
      gl.uniform2f(progRibbon.u('uApex'), geom.apexPt[0], geom.apexPt[1]);
      gl.uniform2f(progRibbon.u('uGround'), geom.groundPt[0], geom.groundPt[1]);
      gl.uniform4f(progRibbon.u('uBodyBox'), geom.ax, geom.ay, bodyW, bodyH);
      gl.uniform1f(progRibbon.u('uFlowType'), flowType);
      gl.uniform1f(progRibbon.u('uProg'), p);
      gl.uniform1f(progRibbon.u('uTime'), elapsed);
      gl.uniform1f(progRibbon.u('uTilt'), targetTiltRad);
      gl.uniform1f(progRibbon.u('uLayer'), layerIdx);
      gl.uniform3fv(progRibbon.u('uColA'), colA);
      gl.uniform3fv(progRibbon.u('uColB'), colB);
      gl.uniform3fv(progRibbon.u('uColC'), colC);

      setBlend('premultiplied');
      gl.uniform1f(progRibbon.u('uMode'), 0.0);
      gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, RIBBON_COUNT);

      setBlend('additive');
      gl.uniform1f(progRibbon.u('uMode'), 1.0);
      gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, GLINT_COUNT);
    }

    const hasMask = typeof c.setPetMask === 'function';
    const makeMaskRect = (posObj) => {
      const bw = Math.max(88, posObj.bodyW || 140);
      const bh = Math.max(96, posObj.bodyH || 140);
      const isHang = getEdgeDir(posObj) !== 0;
      const padX = isHang ? bw * 0.96 : bw * 0.68;
      return { x: posObj.xPx - padX, y: posObj.feetY - bh * 1.24, width: padX * 2, height: bh * 1.38 };
    };

    const getScissorBounds = (viewport) => {
      const vw = (viewport && viewport.w) || window.innerWidth || 1920;
      const geom = computeTargetGeom(targetPosLive, targetTiltRad, vw);
      const pad = Math.max(150, bodyW * 1.45, bodyH * 1.1);
      const pts = [
        [geom.ax, geom.ay],
        geom.apexPt,
        geom.groundPt,
      ];
      if (flowType === 0.0) {
        pts.push(p0, p1, p2, p3);
      }
      let x0 = Infinity;
      let y0 = Infinity;
      let x1 = -Infinity;
      let y1 = -Infinity;
      for (let i = 0; i < pts.length; i++) {
        const px = pts[i][0];
        const py = pts[i][1];
        if (px < x0) x0 = px;
        if (px > x1) x1 = px;
        if (py < y0) y0 = py;
        if (py > y1) y1 = py;
      }
      return {
        x: x0 - pad,
        y: y0 - pad,
        w: (x1 - x0) + pad * 2,
        h: (y1 - y0) + pad * 2,
      };
    };

    const finishOnce = () => {
      if (finished || my !== runId) return;
      finished = true;
      releaseTransient();
      if (hasMask) c.setPetMask(null);
      if (isOut && !dual) {
        c.setPetPose({ opacity: 0 });
        if (c.layer) c.layer.style.opacity = '0';
      } else {
        c.setPetPose(null);
        if (c.layer) c.layer.style.opacity = '';
      }
    };

    c.submitPass({
      id: '__transition__:stardust_behind',
      engine: 'webgl2',
      layer: 'behind',
      durationMs: dur,
      bounds: getScissorBounds,
      render: ({ gl, quadVao, setBlend, w, h, p, elapsed: elapsedMs }) => {
        if (my !== runId) return false;
        const elapsed = elapsedMs * 0.001;
        const geom = computeTargetGeom(targetPosLive, targetTiltRad, w);

        let orbA = 0;
        let groundA = 0;
        let groundP = 0;
        if (flowType === 1.0) {
          orbA = Math.exp(-Math.pow((p - 0.44) * 7.2, 2)) * 0.92;
          const gp = u.clamp01((p - 0.66) / 0.34);
          groundP = u.easeOutCubic(gp);
          groundA = Math.sin(gp * Math.PI) * 0.88;
        } else if (flowType === 2.0) {
          const gp = u.clamp01(p / 0.40);
          groundP = u.easeOutCubic(gp);
          groundA = Math.sin(gp * Math.PI) * 0.88;
          orbA = Math.exp(-Math.pow((p - 0.44) * 7.5, 2)) * 0.55;
        } else {
          const gp = u.clamp01((p - 0.62) / 0.36);
          groundP = u.easeOutCubic(gp);
          groundA = Math.sin(gp * Math.PI) * 0.65;
        }

        gl.bindVertexArray(quadVao);
        setBlend('premultiplied');
        progsBehind.stage.use();
        gl.uniform2f(progsBehind.stage.u('uRes'), w, h);
        gl.uniform2f(progsBehind.stage.u('uOrbPos'), geom.apexPt[0], geom.apexPt[1]);
        gl.uniform1f(progsBehind.stage.u('uOrbA'), orbA);
        gl.uniform2f(progsBehind.stage.u('uGroundPos'), geom.ax, geom.ay + 2);
        gl.uniform1f(progsBehind.stage.u('uGroundP'), groundP);
        gl.uniform1f(progsBehind.stage.u('uGroundA'), groundA);
        gl.uniform1f(progsBehind.stage.u('uTime'), elapsed);
        gl.uniform1f(progsBehind.stage.u('uTilt'), targetTiltRad);
        gl.uniform3fv(progsBehind.stage.u('uColA'), colA);
        gl.uniform3fv(progsBehind.stage.u('uColB'), colB);
        gl.uniform3fv(progsBehind.stage.u('uColC'), colC);
        gl.drawArrays(gl.TRIANGLES, 0, 3);

        drawRibbons(gl, setBlend, progsBehind.ribbon, w, h, geom, p, elapsed, 0.0);
        gl.bindVertexArray(null);
      },
      onDone: finishOnce,
    });

    c.submitPass({
      id: '__transition__:stardust_front',
      engine: 'webgl2',
      layer: 'front',
      durationMs: dur,
      bounds: getScissorBounds,
      render: ({ gl, quadVao, setBlend, w, h, p, elapsed: elapsedMs }) => {
        if (my !== runId) return false;
        const elapsed = elapsedMs * 0.001;
        const geom = computeTargetGeom(targetPosLive, targetTiltRad, w);

        gl.bindVertexArray(quadVao);

        const sinStart = Math.sin(startTiltRad);
        const cosStart = Math.cos(startTiltRad);
        const sinEnd = Math.sin(targetTiltRad);
        const cosEnd = Math.cos(targetTiltRad);

        if (flowType === 1.0) {
          const wk = u.easeInOutCubic(u.clamp01(p / 0.38));
          if (hasMask) {
            c.setPetMask({ type: 'wipe', dir: 'up', mode: 'hide', progress: wk, featherPx: 26, rect: makeMaskRect(startPos) });
            c.setPetPose({ opacity: wk >= 0.995 ? 0 : 1, offsetX: sinStart * 12 * wk, offsetY: -cosStart * 12 * wk });
          } else if (texFront) {
            c.setPetPose({ opacity: 0 });
            if (p < 0.40) drawWeavePet(gl, setBlend, w, h, startPos, u.lerp(-0.08, 1.15, wk), 1.0, 1.0, elapsed, false);
          } else {
            c.setPetPose({ opacity: 1 - wk, offsetX: sinStart * 18 * wk, offsetY: -cosStart * 18 * wk, scale: u.lerp(1, 0.78, wk) });
          }
        } else if (flowType === 2.0) {
          if (c.layer && c.layer.style.opacity === '0') c.layer.style.opacity = '';
          const rk = u.easeOutCubic(u.clamp01((p - 0.46) / 0.44));
          if (hasMask) {
            if (rk <= 0.004) {
              c.setPetPose({ opacity: 0 });
            } else {
              c.setPetMask({ type: 'wipe', dir: 'up', mode: 'reveal', progress: rk, featherPx: 26, rect: makeMaskRect(startPos) });
              c.setPetPose({ opacity: 1, offsetX: sinStart * 10 * (1 - rk), offsetY: -cosStart * 10 * (1 - rk) });
            }
          } else if (texFront) {
            if (p < 0.90) {
              c.setPetPose({ opacity: 0 });
              if (rk > 0) drawWeavePet(gl, setBlend, w, h, startPos, u.lerp(-0.06, 1.12, rk), 0.0, 1.0, elapsed, false);
            } else {
              c.setPetPose({ opacity: 1 });
            }
          } else {
            c.setPetPose({ opacity: rk, scale: u.lerp(0.84, 1, rk) });
          }
        } else {
          if (p < 0.40) {
            const wk = u.easeInOutCubic(u.clamp01(p / 0.34));
            if (hasMask) {
              c.setPetMask({ type: 'wipe', dir: 'up', mode: 'hide', progress: wk, featherPx: 26, rect: makeMaskRect(startPos) });
              c.setPetPose({ opacity: wk >= 0.995 ? 0 : 1, offsetX: sinStart * 10 * wk, offsetY: -cosStart * 10 * wk });
            } else if (texFront) {
              c.setPetPose({ opacity: 0 });
              if (p < 0.36) drawWeavePet(gl, setBlend, w, h, startPos, u.lerp(-0.08, 1.15, wk), 1.0, 1.0, elapsed, false);
            } else {
              c.setPetPose({ opacity: 1 - wk, offsetX: sinStart * 16 * wk, offsetY: -cosStart * 16 * wk });
            }
          } else {
            if (!committed) triggerCommitPerch();
            const rk = u.easeOutCubic(u.clamp01((p - 0.62) / 0.30));
            if (hasMask) {
              if (rk <= 0.004) {
                c.setPetPose({ opacity: 0 });
              } else {
                c.setPetMask({ type: 'wipe', dir: 'up', mode: 'reveal', progress: rk, featherPx: 26, rect: makeMaskRect(endPosLive) });
                c.setPetPose({ opacity: 1, offsetX: sinEnd * 8 * (1 - rk), offsetY: -cosEnd * 8 * (1 - rk) });
              }
            } else if (endTex || texFront) {
              if (p < 0.92) {
                c.setPetPose({ opacity: 0 });
                if (rk > 0) drawWeavePet(gl, setBlend, w, h, endPosLive, u.lerp(-0.06, 1.12, rk), 0.0, 1.0, elapsed, true);
              } else {
                c.setPetPose({ opacity: 1 });
              }
            } else {
              c.setPetPose({ opacity: rk, scale: u.lerp(0.84, 1, rk) });
            }
          }
        }

        drawRibbons(gl, setBlend, progsFront.ribbon, w, h, geom, p, elapsed, 1.0);
        gl.bindVertexArray(null);
      },
      onDone: finishOnce,
    });
  }

  function cleanup() {
    runId += 1;
    releaseTransient();
  }

  globalThis.__coopanionRegisterTransition({
    id: 'stardust_stream',
    name: '星尘织流',
    weight: 23,
    scenes: ['perch', 'transfer'],
    syncMode: 'serial',
    durationMs: 1240,
    prepareTimeoutMs: 380,
    renderer: 'webgl2',
    layer: 'dual',
    fallbackEffectId: 'cyber_glitch',
    shaders: {
      stage: [VS_FULL, FS_STAGE],
      weave: [VS_PET, FS_WEAVE_PET],
      ribbon: [VS_RIBBON, FS_RIBBON],
    },
    capture: {
      out: { padRatio: 0.20, timeoutMs: 320, flipY: false, premultiplyAlpha: true },
      in: { padRatio: 0.20, timeoutMs: 320, flipY: false, premultiplyAlpha: true },
      perch: { padRatio: 0.20, timeoutMs: 320, flipY: false, premultiplyAlpha: true },
    },
    lockMotion: true,
    cues: {
      out: [{ at: 0.05, actions: ['happy', 'jump'] }],
      in: [{ at: 0.72, actions: ['love', 'hop'] }],
      perch: [
        { at: 0.04, actions: ['happy', 'jump'] },
        { at: 0.80, actions: ['love', 'hop'] },
      ],
    },
    playOut(c) { return runStardust(c, 'out'); },
    playIn(c) { return runStardust(c, 'in'); },
    playPerch(c) { return runStardust(c, 'perch'); },
    cleanup,
  });
})();