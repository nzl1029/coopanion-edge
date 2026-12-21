/* 传送特效：次元门·真彩洪流（real_dust_warp，V2.3 双层夹心 + WebGL2 uTilt 贴边倾角适配） */
(() => {
  if (typeof globalThis.__coopanionRegisterTransition !== 'function') return;

  const TORRENT_COLS = 54;
  const TORRENT_ROWS = 60;
  const TORRENT_COUNT = TORRENT_COLS * TORRENT_ROWS; // 3,240 true-color pixel torrent motes
  const SPARK_COUNT = 440;                           // Tangential sparks for Sling-Ring & Yamato rift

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

  function shiftContrast01(rgb01, degShift, satFloor, lightTarget) {
    const [h, s, l] = rgbToHsl(rgb01[0], rgb01[1], rgb01[2]);
    const nh = h + degShift / 360;
    const ns = Math.max(satFloor, Math.min(1, s * 1.28 + 0.16));
    const nl = lightTarget != null ? (l * 0.30 + lightTarget * 0.70) : Math.max(0.45, Math.min(0.68, l));
    return hslToRgb(nh, ns, nl);
  }

  function extractPortalColors(pal, styleIdx, randSign) {
    const defA = [0.46, 0.72, 1.0];
    const defB = [0.85, 0.45, 0.98];
    const list = pal && Array.isArray(pal.colors) ? pal.colors : [];
    const c0 = parseColor255(list[0]) || (pal && parseColor255(pal.primary));
    const c1 = parseColor255(list[1]) || (pal && parseColor255(pal.secondary)) || c0;
    const c2 = parseColor255(list[2]) || (pal && parseColor255(pal.accent)) || c1 || c0;
    const baseA = c0 ? [c0[0] / 255, c0[1] / 255, c0[2] / 255] : defA;
    const baseB = c2 ? [c2[0] / 255, c2[1] / 255, c2[2] / 255] : defB;

    if (styleIdx === 0) {
      const col1 = shiftContrast01(baseA, randSign * 56, 0.86, 0.58);
      const col2 = shiftContrast01(baseB, randSign * 94, 0.90, 0.52);
      return [col1, col2];
    }
    if (styleIdx === 1) {
      const warmLinked = shiftContrast01(baseA, randSign * 46, 0.92, 0.58);
      const fieryCore = [
        Math.min(1, warmLinked[0] * 0.38 + 0.68),
        Math.min(1, warmLinked[1] * 0.38 + 0.42),
        Math.min(1, warmLinked[2] * 0.38 + 0.10),
      ];
      return [warmLinked, fieryCore];
    }
    const offset = randSign * (44 + Math.random() * 28);
    const col1 = shiftContrast01(baseA, offset, 0.82, 0.60);
    const col2 = shiftContrast01(baseB, offset + randSign * 36, 0.86, 0.54);
    return [col1, col2];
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

  // === Pass 1: Unified 3-Style Portal Shader with uTilt wall-plane alignment ===
  const VS_FULL = `#version 300 es
precision highp float;
out vec2 vUv;
void main() {
  vec2 p = vec2((gl_VertexID == 1) ? 3.0 : -1.0, (gl_VertexID == 2) ? 3.0 : -1.0);
  vUv = p * 0.5 + 0.5;
  gl_Position = vec4(p, 0.0, 1.0);
}
`;

  const FS_PORTAL = `#version 300 es
precision highp float;

in vec2 vUv;
uniform vec2 uRes;
uniform vec2 uCenter;
uniform float uRadius;
uniform float uOpen;
uniform float uFlux;
uniform float uStyle;
uniform float uSeed;
uniform float uTime;
uniform float uTilt;
uniform vec3 uCol1;
uniform vec3 uCol2;

out vec4 oCol;

float hash21(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

float vnoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(hash21(i), hash21(i + vec2(1.0, 0.0)), f.x),
    mix(hash21(i + vec2(0.0, 1.0)), hash21(i + vec2(1.0, 1.0)), f.x),
    f.y
  );
}

float fbm(vec2 p) {
  float v = 0.0;
  float a = 0.5;
  for (int i = 0; i < 3; i++) {
    v += a * vnoise(p);
    p = p * 2.06 + vec2(13.1, 7.7);
    a *= 0.5;
  }
  return v;
}

float ridge(vec2 p) {
  float n = vnoise(p);
  float r = 1.0 - abs(n * 2.0 - 1.0);
  return r * r;
}

float ridgeFbm(vec2 p) {
  float v = 0.0;
  float a = 0.56;
  for (int i = 0; i < 4; i++) {
    v += a * ridge(p);
    p = p * 2.12 + vec2(17.3, 9.1);
    a *= 0.50;
  }
  return v;
}

mat2 rot2(float a) {
  float c = cos(a);
  float s = sin(a);
  return mat2(c, -s, s, c);
}

vec4 sharedAstralSky(vec2 px, float t, vec3 c1, vec3 c2, float localR) {
  vec2 skyP = px / 190.0;
  vec2 drift = vec2(t * 0.07, -t * 0.045);

  float nebA = fbm(skyP * 1.45 + drift);
  float nebB = ridgeFbm(skyP * 2.10 - drift * 1.3);
  float milky = smoothstep(0.28, 0.85, nebA * 0.65 + nebB * 0.45);

  vec2 cell1 = floor(px / 11.0);
  vec2 f1 = fract(px / 11.0) - 0.5;
  float h1 = hash21(cell1 + vec2(17.1, 31.7));
  float star1 = step(0.955, h1) * exp(-dot(f1, f1) * 28.0) * (0.65 + 0.35 * sin(t * 5.0 + h1 * 40.0));

  vec2 cell2 = floor(px / 21.0);
  vec2 f2 = fract(px / 21.0) - 0.5;
  float h2 = hash21(cell2 + vec2(53.3, 9.4));
  float star2 = step(0.968, h2) * exp(-dot(f2, f2) * 22.0) * (0.72 + 0.28 * sin(t * 3.8 + h2 * 30.0));

  vec3 cosmicBase = vec3(0.045, 0.055, 0.145);
  vec3 nebTint = mix(vec3(0.26, 0.36, 0.72), mix(c1, c2, nebA), 0.38);
  vec3 col = cosmicBase
           + nebTint * milky * 0.48
           + mix(vec3(0.86, 0.94, 1.0), c1, 0.25) * (star1 * 0.95 + star2 * 1.15);

  float alpha = mix(0.56, 0.68, clamp(localR, 0.0, 1.0)) + (star1 + star2) * 0.25;
  return vec4(clamp(col, 0.0, 1.0), clamp(alpha, 0.0, 0.92));
}

void main() {
  if (uOpen <= 0.003) discard;
  vec2 px = vec2(vUv.x * uRes.x, (1.0 - vUv.y) * uRes.y);
  float pulseR = uRadius * (1.0 + uFlux * 0.045 * sin(uTime * 15.0));
  vec2 rawRel = (px - uCenter) / max(pulseR, 1.0);
  if (length(rawRel) > 2.45) discard;

  // Inverse-rotate portal plane by uTilt so it tilts naturally along wall-hanging pose
  float ct = cos(uTilt);
  float st = sin(uTilt);
  vec2 rel = vec2(rawRel.x * ct + rawRel.y * st, -rawRel.x * st + rawRel.y * ct);

  float fluxBoost = 1.0 + uFlux * 0.30;
  vec3 lit = vec3(0.0);
  float voidMask = 0.0;
  float localR = length(rel);

  if (uStyle < 0.5) {
    float slashK = smoothstep(0.0, 0.32, uOpen);
    float tearK = smoothstep(0.22, 1.0, uOpen);
    vec2 p = rot2(0.14) * rel;
    vec2 ps = vec2(p.x * 0.78, p.y * 1.02);

    float nEdge = fbm(ps * 4.8 + vec2(uTime * 1.8, -uTime * 2.4)) - 0.5;
    float rFlame = ridgeFbm(ps * 7.5 - vec2(uTime * 2.8, -uTime * 2.2));

    float ax = abs(ps.x);
    float ay = abs(ps.y);
    float astroid = pow(max(ax, 0.0001), 0.58) + pow(max(ay, 0.0001), 0.58);
    float riftR = 0.20 + tearK * 0.96 + nEdge * 0.14;
    float distRift = astroid - riftR;
    localR = clamp(astroid / max(riftR, 0.01), 0.0, 1.0);

    voidMask = (1.0 - smoothstep(-0.04, 0.04, distRift)) * smoothstep(0.16, 0.50, uOpen);

    float flame = exp(-((distRift - 0.03) * 7.5) * ((distRift - 0.03) * 7.5)) * (0.45 + 1.15 * rFlame);
    float hotBlade = exp(-(distRift * 28.0) * (distRift * 28.0));

    float tipLen = 0.68 + slashK * 1.38;
    float hCut = exp(-(ay * 22.0) * (ay * 22.0)) * smoothstep(tipLen, 0.0, ax);
    float vCut = exp(-(ax * 22.0) * (ax * 22.0)) * smoothstep(tipLen * 0.86, 0.0, ay);
    float cutAura = (exp(-ay * 7.2) * smoothstep(tipLen, 0.0, ax)
                   + exp(-ax * 7.2) * smoothstep(tipLen * 0.86, 0.0, ay)) * (0.40 + 0.85 * rFlame);

    vec3 flameCol = mix(uCol2, uCol1, clamp(rFlame, 0.0, 1.0));
    lit += flameCol * (flame * 1.35 + cutAura * 0.72) * slashK * fluxBoost;
    lit += mix(uCol1, vec3(1.0), 0.82) * (hotBlade * 1.25 + (hCut + vCut) * 1.0) * slashK * fluxBoost;
  } else if (uStyle < 1.5) {
    float radScale = 0.20 + 0.80 * uOpen;
    vec2 p = rel / max(radScale, 0.08);
    float r = length(p);
    float ang = atan(p.y, p.x);
    localR = clamp(r / 0.86, 0.0, 1.0);

    float arcProg = smoothstep(0.0, 0.42, uOpen);
    float arcAng = fract((ang + uTime * 4.2) / 6.2831853);
    float arcMask = mix(smoothstep(arcProg, arcProg - 0.24, arcAng), 1.0, smoothstep(0.36, 0.62, uOpen));

    float fireSilk1 = ridgeFbm(vec2(ang * 3.5 - uTime * 5.6, r * 6.5));
    float fireSilk2 = ridgeFbm(vec2(ang * 6.0 - uTime * 8.4, r * 11.0));
    float ringD = r - (0.86 + (fireSilk1 - 0.5) * 0.07);

    voidMask = (1.0 - smoothstep(0.76, 0.86, r)) * smoothstep(0.24, 0.66, uOpen);

    float coreArc = exp(-(ringD * 18.0) * (ringD * 18.0));
    float outerFire = exp(-((ringD - 0.05) * 5.8) * ((ringD - 0.05) * 5.8)) * (0.35 + 1.25 * fireSilk1);
    float whipSparks = exp(-((ringD - 0.14) * 5.0) * ((ringD - 0.14) * 5.0)) * fireSilk2 * 0.95;

    lit += uCol1 * (outerFire + whipSparks * 0.8) * arcMask * fluxBoost;
    lit += uCol2 * (coreArc * 1.30 + fireSilk2 * outerFire * 0.75) * arcMask * fluxBoost;
    lit += vec3(1.0, 0.96, 0.86) * exp(-(ringD * 32.0) * (ringD * 32.0)) * 0.95 * arcMask * fluxBoost;
  } else {
    float radScale = 0.12 + 0.88 * uOpen;
    vec2 p = rel / max(radScale, 0.06);
    vec2 ps = vec2(p.x * 1.12, p.y * 0.90);
    float r = length(ps);
    float ang = atan(ps.y, ps.x);

    float irreg = 0.14 * sin(ang * 3.0 + uSeed * 6.2831)
                + 0.09 * cos(ang * 5.0 - uSeed * 4.1)
                + 0.06 * sin(ang * 2.0 + uTime * 1.5);
    float warpN = fbm(vec2(ang * 3.2, r * 3.2 - uTime * 1.6));
    float borderR = 0.78 + irreg + (warpN - 0.5) * 0.15;
    float d = r - borderR;
    localR = clamp(r / max(borderR, 0.01), 0.0, 1.0);

    voidMask = (1.0 - smoothstep(-0.04, 0.035, d)) * smoothstep(0.10, 0.40, uOpen);

    vec2 polarA = vec2(ang * 4.8 + sin(r * 4.5 - uTime * 2.6) * 0.55, r * 4.2 - uTime * 2.8);
    vec2 polarB = vec2(ang * 8.2 - uTime * 2.2, r * 6.8 - uTime * 3.6);
    float silk1 = ridgeFbm(polarA);
    float silk2 = ridgeFbm(polarB);
    float caustic = silk1 * 0.65 + silk2 * 0.55;

    float outerPlume = smoothstep(-0.04, 0.04, d) * exp(-max(d, 0.0) * 2.65);
    float liquidRim = exp(-(d * 24.0) * (d * 24.0));
    float pearlCrest = smoothstep(0.62, 0.96, caustic) * outerPlume;

    vec3 flowCol = mix(uCol1, uCol2, clamp(d * 1.6 + silk1 * 0.45, 0.0, 1.0));
    lit += flowCol * outerPlume * (0.30 + 1.35 * caustic) * 1.25 * fluxBoost;
    lit += mix(uCol1, vec3(0.95, 0.98, 1.0), 0.76) * (liquidRim * 1.25 + pearlCrest * 0.85) * fluxBoost;
  }

  vec4 sky = sharedAstralSky(px, uTime, uCol1, uCol2, localR);
  float skyA = sky.a * voidMask * smoothstep(0.0, 0.12, uOpen);

  vec3 mappedLit = lit / (vec3(1.0) + lit);
  float glowA = clamp(max(mappedLit.r, max(mappedLit.g, mappedLit.b)), 0.0, 0.96) * smoothstep(0.0, 0.12, uOpen);

  vec3 skyPremul = sky.rgb * skyA;
  vec3 litPremul = mappedLit * smoothstep(0.0, 0.12, uOpen);
  vec3 outRgb = litPremul + skyPremul * (1.0 - glowA);
  float outA = clamp(glowA + skyA * (1.0 - glowA), 0.0, 0.97);

  oCol = vec4(outRgb, outA);
}
`;

  // === Pass 2: Tangential Ring Sparks aligned with uTilt ===
  const VS_SPARKS = `#version 300 es
precision highp float;

uniform vec2 uRes;
uniform vec2 uCenter;
uniform float uRadius;
uniform float uOpen;
uniform float uFlux;
uniform float uStyle;
uniform float uTime;
uniform float uTilt;
uniform vec3 uCol1;
uniform vec3 uCol2;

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

  if (uOpen <= 0.05 || uStyle >= 1.5) {
    gl_Position = vec4(-2.0, -2.0, 0.0, 1.0);
    vAlpha = 0.0;
    vColor = vec3(0.0);
    return;
  }

  float fid = float(gl_InstanceID);
  float h1 = hash11(fid * 1.73 + 0.17);
  float h2 = hash11(fid * 3.91 + 5.13);
  float h3 = hash11(fid * 6.47 + 13.7);

  float life = fract(uTime * (1.35 + 1.15 * h2) + h1);
  float emitAng = h1 * 6.2831853 - uTime * 4.2 + uTilt;
  float ringR = uRadius * (0.20 + 0.80 * uOpen) * (uStyle < 0.5 ? 0.74 : 0.86);

  vec2 emitPos = uCenter + vec2(cos(emitAng), sin(emitAng)) * ringR;
  vec2 tang = vec2(-sin(emitAng), cos(emitAng));
  vec2 radOut = vec2(cos(emitAng), sin(emitAng));

  float speed = (48.0 + 82.0 * h3) * (1.0 + uFlux * 0.25) * (uStyle < 0.5 ? 0.72 : 1.0);
  vec2 vel = tang * speed + radOut * (16.0 + 30.0 * h2);
  vec2 grav = vec2(0.0, (uStyle < 0.5 ? 18.0 : 92.0) * life * life);
  vec2 posPx = emitPos + vel * life + grav;

  vec2 curVel = vel + vec2(0.0, (uStyle < 0.5 ? 36.0 : 184.0) * life);
  vec2 fwd = curVel / max(length(curVel), 0.001);
  vec2 nrm = vec2(-fwd.y, fwd.x);

  float len = mix(4.8, 14.5, h3) * (1.0 - life * 0.42);
  float thick = mix(1.0, 2.3, h2) * (1.0 - life * 0.35);

  vec2 finalPx = posPx + fwd * (corner.x * len) + nrm * (corner.y * thick);
  vec2 ndc = vec2((finalPx.x / uRes.x) * 2.0 - 1.0, 1.0 - (finalPx.y / uRes.y) * 2.0);
  gl_Position = vec4(ndc, 0.0, 1.0);

  vColor = mix(uCol2, uCol1, life * 0.72 + h2 * 0.28);
  vAlpha = (1.0 - life) * smoothstep(0.0, 0.12, life) * uOpen * (1.0 + uFlux * 0.25) * (uStyle < 0.5 ? 0.58 : 0.94);
}
`;

  const FS_SPARKS = `#version 300 es
precision highp float;

in vec2 vUv;
in vec3 vColor;
in float vAlpha;

out vec4 oCol;

void main() {
  float xFade = 1.0 - vUv.x * vUv.x;
  float yCore = exp(-(vUv.y * 2.4) * (vUv.y * 2.4));
  float a = clamp(xFade * yCore * vAlpha, 0.0, 1.0);
  vec3 col = mix(vColor, vec3(1.0, 0.96, 0.88), yCore * 0.55);
  oCol = vec4(col * a, a);
}
`;

  // === Pass 3: Character Silhouette Dissolve Fallback ===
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

  const FS_DISSOLVE = `#version 300 es
precision highp float;

in vec2 vUv;
uniform sampler2D uTex;
uniform float uGather;
uniform float uAlpha;
uniform vec3 uEdgeCol;

out vec4 oCol;

float hash21(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

float vnoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(hash21(i), hash21(i + vec2(1.0, 0.0)), f.x),
    mix(hash21(i + vec2(0.0, 1.0)), hash21(i + vec2(1.0, 1.0)), f.x),
    f.y
  );
}

void main() {
  if (uAlpha <= 0.004 || uGather >= 0.66) discard;
  vec4 samp = texture(uTex, vUv);
  if (samp.a <= 0.004) discard;
  vec3 baseCol = samp.rgb / samp.a;

  vec2 rel = vUv - vec2(0.5, 0.52);
  float rad = clamp(length(rel) * 1.48, 0.0, 1.0);
  float n = vnoise(vUv * 9.0) * 0.65 + vnoise(vUv * 19.0) * 0.35;
  float field = (1.0 - rad) * 0.68 + n * 0.32;

  float dissolveT = clamp(uGather / 0.62, 0.0, 1.0);
  float sweep = dissolveT * 1.14 - 0.06;
  float diff = field - sweep;
  float mask = smoothstep(-0.055, 0.065, diff);
  if (mask <= 0.004) discard;

  float edge = exp(-((diff - 0.018) * 24.0) * ((diff - 0.018) * 24.0)) * smoothstep(0.01, 0.10, dissolveT);
  vec3 col = mix(baseCol, uEdgeCol * 0.78 + vec3(0.45), edge * 0.48);

  float finalA = samp.a * mask * uAlpha;
  oCol = vec4(col * finalA, finalA);
}
`;

  // === Pass 4: 3-Stage Progressive True-Color Pixel Torrent ===
  const VS_TORRENT = `#version 300 es
precision highp float;

uniform sampler2D uTex;
uniform vec4 uRect;
uniform vec2 uRes;
uniform vec2 uPortal;
uniform float uGather;
uniform float uRush;
uniform float uTime;
uniform float uFlipX;

out vec2 vUv;
out vec3 vColor;
out float vAlpha;

float hash21(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

float vnoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(hash21(i), hash21(i + vec2(1.0, 0.0)), f.x),
    mix(hash21(i + vec2(0.0, 1.0)), hash21(i + vec2(1.0, 1.0)), f.x),
    f.y
  );
}

void main() {
  int vid = gl_VertexID;
  vec2 corner = vec2((vid == 1 || vid == 4 || vid == 5) ? 1.0 : -1.0,
                     (vid == 2 || vid == 3 || vid == 5) ? 1.0 : -1.0);
  vUv = corner;

  int iid = gl_InstanceID;
  int colIdx = iid % 54;
  int rowIdx = iid / 54;

  vec2 gridUv = vec2((float(colIdx) + 0.5) / 54.0, (float(rowIdx) + 0.5) / 60.0);
  float r1 = hash21(gridUv * 97.3 + 1.1);
  float r2 = hash21(gridUv * 61.7 + 7.9);
  float r3 = hash21(gridUv * 43.1 + 19.3);
  vec2 sampleUv = clamp(gridUv + (vec2(r1, r2) - 0.5) * vec2(0.011, 0.010), 0.01, 0.99);

  vec2 texUv = vec2(uFlipX < 0.0 ? (1.0 - sampleUv.x) : sampleUv.x, sampleUv.y);
  vec4 samp = texture(uTex, texUv);
  if (samp.a < 0.14) {
    gl_Position = vec4(-2.0, -2.0, 0.0, 1.0);
    vAlpha = 0.0;
    vColor = vec3(0.0);
    return;
  }

  vec2 rel = sampleUv - vec2(0.5, 0.52);
  float rad = clamp(length(rel) * 1.48, 0.0, 1.0);
  float n = vnoise(sampleUv * 9.0) * 0.65 + vnoise(sampleUv * 19.0) * 0.35;
  float field = (1.0 - rad) * 0.68 + n * 0.32;

  float detach = clamp((uGather * 1.84 - 0.06 - field) / 0.42, 0.0, 1.0);
  if (detach <= 0.002) {
    gl_Position = vec4(-2.0, -2.0, 0.0, 1.0);
    vAlpha = 0.0;
    vColor = vec3(0.0);
    return;
  }

  vec2 originPx = uRect.xy + sampleUv * uRect.zw;
  vec2 centerPx = uRect.xy + vec2(0.5, 0.48) * uRect.zw;
  vec2 fromC = originPx - centerPx;
  float baseR = max(length(fromC), 2.0);
  float baseAng = atan(fromC.y, fromC.x);
  vec2 radDir = fromC / baseR;

  vec2 toPortal = uPortal - centerPx;
  float pDist = max(length(toPortal), 1.0);
  vec2 leanDir = toPortal / pDist;
  float facingBias = clamp(dot(radDir, leanDir) * 0.5 + 0.5, 0.0, 1.0);

  float eDetach = detach * detach * (3.0 - 2.0 * detach);
  float expandPx = (10.0 + 12.0 * r2) * eDetach;
  float flutterAng = uTime * (1.8 + 1.2 * r3) + r1 * 6.2831;
  vec2 flutter = vec2(cos(flutterAng), sin(flutterAng) * 0.75) * (4.5 + 5.5 * r1) * eDetach;
  vec2 driftPx = originPx + radDir * expandPx + vec2(0.0, -(6.0 + 6.0 * r3) * eDetach) + flutter;

  float swirlK = smoothstep(0.32, 0.96, uGather) * smoothstep(0.22, 1.0, detach);
  float eSwirl = swirlK * swirlK * (3.0 - 2.0 * swirlK);
  float driftedR = baseR + expandPx;
  float nebulaR = 24.0 + 32.0 * r2;
  float orbitR = mix(driftedR, nebulaR, eSwirl);
  float swirlAng = baseAng + eSwirl * (1.85 + 1.15 * r1) + uTime * (1.15 + 0.65 * r3) * eSwirl;

  float tendrilPull = smoothstep(0.72, 1.0, uGather) * smoothstep(0.52, 0.96, facingBias) * (0.28 + 0.24 * r3);
  vec2 swirlTargetPx = centerPx + vec2(cos(swirlAng), sin(swirlAng) * 0.88) * orbitR
                     + vec2(0.0, -10.0 * eSwirl) + leanDir * (pDist * tendrilPull * 0.34);
  vec2 vortexPx = mix(driftPx, swirlTargetPx, eSwirl);

  float rushDelay = (1.0 - facingBias) * 0.28 + r1 * 0.20;
  float rushT = clamp((uRush - rushDelay) / 0.52, 0.0, 1.0);
  if (rushT >= 0.998) {
    gl_Position = vec4(-2.0, -2.0, 0.0, 1.0);
    vAlpha = 0.0;
    vColor = vec3(0.0);
    return;
  }

  float eRush = mix(rushT, rushT * rushT * (3.0 - 2.0 * rushT), 0.72);
  vec2 riverVec = uPortal - vortexPx;
  float riverDist = max(length(riverVec), 1.0);
  vec2 rFwd = riverVec / riverDist;
  vec2 rPerp = vec2(-rFwd.y, rFwd.x);

  float arcAmp = (r2 - 0.5) * min(92.0, riverDist * 0.46);
  float wave = sin(rushT * 7.2 + r1 * 6.2831 - uTime * 7.5) * (8.5 + 7.5 * r3);
  vec2 ctrlPx = mix(vortexPx, uPortal, 0.46) + rPerp * (arcAmp + wave * 0.55);

  float it = 1.0 - eRush;
  vec2 riverPx = it * it * vortexPx + 2.0 * it * eRush * ctrlPx + eRush * eRush * uPortal;
  vec2 riverTang = 2.0 * it * (ctrlPx - vortexPx) + 2.0 * eRush * (uPortal - ctrlPx);

  vec2 posPx = mix(vortexPx, riverPx, step(0.001, rushT));

  vec2 driftTang = normalize(radDir + vec2(0.0, -0.35));
  vec2 orbitTang = vec2(-sin(swirlAng), cos(swirlAng) * 0.88);
  vec2 preFwd = normalize(mix(driftTang, mix(orbitTang, leanDir, tendrilPull), eSwirl));
  vec2 fwd = (rushT > 0.001)
    ? (riverTang / max(length(riverTang), 0.001))
    : preFwd;
  vec2 nrm = vec2(-fwd.y, fwd.x);

  float midRush = sin(rushT * 3.14159265);
  float sz = mix(1.9, 3.2, r2) * (1.0 - eRush * 0.36);
  float stretch = mix(1.0 + 0.35 * eSwirl + tendrilPull * 1.35, 1.0 + 2.45 * midRush, smoothstep(0.0, 0.16, rushT));

  vec2 finalPx = posPx + fwd * (corner.x * sz * stretch) + nrm * (corner.y * sz * 0.88);
  vec2 ndc = vec2((finalPx.x / uRes.x) * 2.0 - 1.0, 1.0 - (finalPx.y / uRes.y) * 2.0);
  gl_Position = vec4(ndc, 0.0, 1.0);

  vec3 pixCol = samp.rgb / max(samp.a, 0.01);
  vColor = clamp(pixCol * (1.04 + 0.12 * midRush), 0.0, 1.0);

  float appear = smoothstep(0.0, 0.14, detach);
  float absorb = 1.0 - smoothstep(0.78, 1.0, rushT);
  vAlpha = samp.a * appear * absorb * 0.96;
}
`;

  const FS_TORRENT = `#version 300 es
precision highp float;

in vec2 vUv;
in vec3 vColor;
in float vAlpha;

out vec4 oCol;

void main() {
  float d = length(vUv);
  if (d > 1.0) discard;
  float shape = smoothstep(1.0, 0.25, d);
  float a = clamp(shape * vAlpha, 0.0, 1.0);
  oCol = vec4(vColor * a, a);
}
`;

  let activeCap2 = null;
  let activeTex2 = null;
  let runId = 0;

  function releaseTransient() {
    if (activeTex2) { try { activeTex2.destroy(); } catch {} activeTex2 = null; }
    if (activeCap2) { try { activeCap2.close(); } catch {} activeCap2 = null; }
  }

  function clampVal(v, lo, hi) {
    return Math.max(lo, Math.min(hi, v));
  }

  function pickPortalPos(pos, w, h, portalR, isDual) {
    const bodyW = Math.max(84, pos.bodyW || 136);
    const bodyH = Math.max(96, pos.bodyH || 140);
    const edgeDir = getEdgeDir(pos);
    // When hanging on mobile edge, ALWAYS open the portal strictly toward the screen interior
    const openSide = edgeDir !== 0 ? edgeDir : (pos.xPx < w * 0.5 ? 1 : -1);
    const marginX = Math.max(portalR + 20, 90);
    const marginY = Math.max(portalR + 20, 90);

    if (isDual || edgeDir !== 0) {
      const dist = clampVal(bodyW * (edgeDir !== 0 ? 1.12 : 1.18), 124, 184);
      const px = clampVal(pos.xPx + openSide * dist, marginX, w - marginX);
      const py = clampVal(pos.feetY - Math.min(portalR * 0.92, bodyH * 0.56), marginY, h - marginY);
      return [px, py];
    }

    const ang = 0.06 + Math.random() * (Math.PI * 0.44);
    const dist = 140 + Math.random() * 46;
    const px = clampVal(pos.xPx + openSide * Math.cos(ang) * dist, marginX, w - marginX);
    const py = clampVal(pos.centerY - Math.sin(ang) * dist, marginY, h - marginY);
    return [px, py];
  }

  function runDustWarp(c, mode) {
    const my = ++runId;
    const u = c.utils;
    const dual = mode === 'perch';
    const isOut = mode !== 'in';
    releaseTransient();

    const progsBehind = typeof c.getPrograms === 'function' ? c.getPrograms('behind') : null;
    const progsFront = typeof c.getPrograms === 'function' ? c.getPrograms('front') : null;
    if (
      !progsBehind || !progsBehind.portal || !progsBehind.sparks ||
      !progsFront || !progsFront.dissolve || !progsFront.torrent
    ) {
      throw new Error('webgl2_unavailable');
    }

    if (!isOut && !dual) {
      c.setPetPose({ opacity: 0 });
      if (c.layer) c.layer.style.opacity = '0';
    }

    const styleIdx = Math.floor(Math.random() * 3);
    const randSign = Math.random() < 0.5 ? 1 : -1;
    const portalSeed = Math.random();

    const [gateCol1, gateCol2] = extractPortalColors(c.palette, styleIdx, randSign);
    const cap = c.petCap || null;
    const texFront = typeof c.getPetTex === 'function' ? c.getPetTex('front') : null;

    const initW = (typeof window !== 'undefined' && window.innerWidth) || 1280;
    const initH = (typeof window !== 'undefined' && window.innerHeight) || 720;

    const startPos = c.pos;
    const endPos = c.toPos || c.pos;
    const rectW = cap && cap.rect ? cap.rect.width : (startPos.bodyW || 140) * 1.48;
    const rectH = cap && cap.rect ? cap.rect.height : (startPos.bodyH || 140) * 1.48;
    const baseDx = cap && cap.rect ? cap.rect.x - startPos.xPx : -rectW * 0.5;
    const baseDy = cap && cap.rect ? cap.rect.y - startPos.feetY : -rectH * 0.84;
    const portalR = clampVal((startPos.bodyH || 140) * 0.60, 68, 106);

    const startTiltRad = getTiltDeg(startPos) * Math.PI / 180;
    let endTiltRad = getTiltDeg(endPos) * Math.PI / 180;

    const portalA = pickPortalPos(startPos, initW, initH, portalR, dual);
    const portalB = dual ? pickPortalPos(endPos, initW, initH, portalR, true) : portalA;

    let endPosLive = endPos;
    let endTex = texFront;
    let endRectW = rectW;
    let endRectH = rectH;
    let endBaseDx = baseDx;
    let endBaseDy = baseDy;
    let endFlipX = (endPos && endPos.facingChanged && !endPos.formChanged) ? -1.0 : 1.0;

    const dur = Math.max(900, c.ms || (dual ? 2550 : 2250));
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
          if (landed.formChanged) {
            try {
              const cap2 = await c.capturePetBitmap({ padRatio: 0.24, timeoutMs: 220 });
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
                endFlipX = 1.0;
              }
            } catch {}
          } else if (landed.facingChanged) {
            endFlipX = -1.0;
          } else {
            endFlipX = 1.0;
          }
        }).catch(() => {});
      } else {
        c.placePet(endPos.xPx, endPos.feetY, endPos.facing);
      }
    }

    function drawPortal(gl, setBlend, w, h, pt, openK, fluxK, elapsed, tiltRad) {
      if (openK <= 0.003) return;
      setBlend('premultiplied');
      progsBehind.portal.use();
      gl.uniform2f(progsBehind.portal.u('uRes'), w, h);
      gl.uniform2f(progsBehind.portal.u('uCenter'), pt[0], pt[1]);
      gl.uniform1f(progsBehind.portal.u('uRadius'), portalR);
      gl.uniform1f(progsBehind.portal.u('uOpen'), openK);
      gl.uniform1f(progsBehind.portal.u('uFlux'), fluxK);
      gl.uniform1f(progsBehind.portal.u('uStyle'), styleIdx);
      gl.uniform1f(progsBehind.portal.u('uSeed'), portalSeed);
      gl.uniform1f(progsBehind.portal.u('uTime'), elapsed);
      gl.uniform1f(progsBehind.portal.u('uTilt'), tiltRad);
      gl.uniform3fv(progsBehind.portal.u('uCol1'), gateCol1);
      gl.uniform3fv(progsBehind.portal.u('uCol2'), gateCol2);
      gl.drawArrays(gl.TRIANGLES, 0, 3);

      if (styleIdx < 2) {
        setBlend('additive');
        progsBehind.sparks.use();
        gl.uniform2f(progsBehind.sparks.u('uRes'), w, h);
        gl.uniform2f(progsBehind.sparks.u('uCenter'), pt[0], pt[1]);
        gl.uniform1f(progsBehind.sparks.u('uRadius'), portalR);
        gl.uniform1f(progsBehind.sparks.u('uOpen'), openK);
        gl.uniform1f(progsBehind.sparks.u('uFlux'), fluxK);
        gl.uniform1f(progsBehind.sparks.u('uStyle'), styleIdx);
        gl.uniform1f(progsBehind.sparks.u('uTime'), elapsed);
        gl.uniform1f(progsBehind.sparks.u('uTilt'), tiltRad);
        gl.uniform3fv(progsBehind.sparks.u('uCol1'), gateCol1);
        gl.uniform3fv(progsBehind.sparks.u('uCol2'), gateCol2);
        gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, SPARK_COUNT);
      }
    }

    function drawStage(gl, setBlend, w, h, anchorPos, portalPt, gather, rush, elapsed, useEnd) {
      const tObj = useEnd ? endTex : texFront;
      if (!tObj) return;
      const rx = anchorPos.xPx + (useEnd ? endBaseDx : baseDx);
      const ry = anchorPos.feetY + (useEnd ? endBaseDy : baseDy);
      const rw = useEnd ? endRectW : rectW;
      const rh = useEnd ? endRectH : rectH;
      const fx = useEnd ? endFlipX : 1.0;

      if (gather < 0.66 && typeof c.setPetMask !== 'function') {
        setBlend('premultiplied');
        progsFront.dissolve.use();
        tObj.bind(0);
        gl.uniform1i(progsFront.dissolve.u('uTex'), 0);
        gl.uniform4f(progsFront.dissolve.u('uRect'), rx, ry, rw, rh);
        gl.uniform2f(progsFront.dissolve.u('uRes'), w, h);
        gl.uniform1f(progsFront.dissolve.u('uFlipX'), fx);
        gl.uniform1f(progsFront.dissolve.u('uGather'), gather);
        gl.uniform1f(progsFront.dissolve.u('uAlpha'), 1.0);
        gl.uniform3fv(progsFront.dissolve.u('uEdgeCol'), gateCol1);
        gl.drawArrays(gl.TRIANGLES, 0, 6);
      }

      if (gather > 0.002 && rush < 0.998) {
        setBlend('premultiplied');
        progsFront.torrent.use();
        tObj.bind(0);
        gl.uniform1i(progsFront.torrent.u('uTex'), 0);
        gl.uniform4f(progsFront.torrent.u('uRect'), rx, ry, rw, rh);
        gl.uniform2f(progsFront.torrent.u('uRes'), w, h);
        gl.uniform2f(progsFront.torrent.u('uPortal'), portalPt[0], portalPt[1]);
        gl.uniform1f(progsFront.torrent.u('uGather'), gather);
        gl.uniform1f(progsFront.torrent.u('uRush'), rush);
        gl.uniform1f(progsFront.torrent.u('uTime'), elapsed);
        gl.uniform1f(progsFront.torrent.u('uFlipX'), fx);
        gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, TORRENT_COUNT);
      }
    }

    const hasMask = typeof c.setPetMask === 'function';
    const makeMaskRect = (posObj) => {
      const bw = Math.max(88, posObj.bodyW || 140);
      const bh = Math.max(96, posObj.bodyH || 140);
      const isHang = getEdgeDir(posObj) !== 0;
      const padX = isHang ? bw * 0.96 : bw * 0.68;
      return { x: posObj.xPx - padX, y: posObj.feetY - bh * 1.22, width: padX * 2, height: bh * 1.36 };
    };

    const unionBox = (a, b) => {
      if (!a) return b;
      if (!b) return a;
      const x0 = Math.min(a.x, b.x);
      const y0 = Math.min(a.y, b.y);
      const x1 = Math.max(a.x + a.w, b.x + b.w);
      const y1 = Math.max(a.y + a.h, b.y + b.h);
      return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
    };

    const portalBox = (pt) => {
      const r = portalR * 2.4 + 44;
      return { x: pt[0] - r, y: pt[1] - r, w: r * 2, h: r * 2 };
    };

    const getBehindBounds = () => (dual && isOut ? unionBox(portalBox(portalA), portalBox(portalB)) : portalBox(portalA));

    const getFrontBounds = () => {
      const pad = Math.max(125, portalR * 1.35);
      const sBox = {
        x: startPos.xPx + baseDx - pad,
        y: startPos.feetY + baseDy - pad,
        w: rectW + pad * 2,
        h: rectH + pad * 2,
      };
      let b = unionBox(sBox, portalBox(portalA));
      if (dual && isOut) {
        const eBox = {
          x: endPosLive.xPx + endBaseDx - pad,
          y: endPosLive.feetY + endBaseDy - pad,
          w: endRectW + pad * 2,
          h: endRectH + pad * 2,
        };
        b = unionBox(b, unionBox(eBox, portalBox(portalB)));
      }
      return b;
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
      id: '__transition__:dust_warp_behind',
      engine: 'webgl2',
      layer: 'behind',
      durationMs: dur,
      bounds: getBehindBounds,
      render: ({ gl, quadVao, setBlend, w, h, p, elapsed: elapsedMs }) => {
        if (my !== runId) return false;
        const elapsed = elapsedMs * 0.001;
        gl.bindVertexArray(quadVao);

        if (dual && isOut) {
          const openA = u.easeOutCubic(u.clamp01(p / 0.20)) * (1 - u.easeInOutCubic(u.clamp01((p - 0.68) / 0.16)));
          const openB = u.easeOutCubic(u.clamp01((p - 0.04) / 0.20)) * (1 - u.easeInOutCubic(u.clamp01((p - 0.86) / 0.14)));
          const rushA = u.clamp01((p - 0.36) / 0.32);
          const fluxA = Math.sin(rushA * Math.PI);
          const rushProgB = u.clamp01((p - 0.48) / 0.26);
          const fluxB = Math.sin(rushProgB * Math.PI);

          drawPortal(gl, setBlend, w, h, portalA, openA, fluxA, elapsed, startTiltRad);
          drawPortal(gl, setBlend, w, h, portalB, openB, fluxB, elapsed, endTiltRad);
        } else if (isOut) {
          const openK = u.easeOutCubic(u.clamp01(p / 0.26)) * (1 - u.easeInOutCubic(u.clamp01((p - 0.84) / 0.16)));
          const rush = u.clamp01((p - 0.44) / 0.40);
          const flux = Math.sin(rush * Math.PI);
          drawPortal(gl, setBlend, w, h, portalA, openK, flux, elapsed, startTiltRad);
        } else {
          const openK = u.easeOutCubic(u.clamp01(p / 0.24)) * (1 - u.easeInOutCubic(u.clamp01((p - 0.84) / 0.16)));
          const rushProg = u.clamp01((p - 0.20) / 0.36);
          const flux = Math.sin(rushProg * Math.PI);
          drawPortal(gl, setBlend, w, h, portalA, openK, flux, elapsed, startTiltRad);
        }

        gl.bindVertexArray(null);
      },
      onDone: finishOnce,
    });

    c.submitPass({
      id: '__transition__:dust_warp_front',
      engine: 'webgl2',
      layer: 'front',
      durationMs: dur,
      bounds: getFrontBounds,
      render: ({ gl, quadVao, setBlend, w, h, p, elapsed: elapsedMs }) => {
        if (my !== runId) return false;
        const elapsed = elapsedMs * 0.001;
        gl.bindVertexArray(quadVao);

        if (dual && isOut) {
          const gatherA = u.clamp01((p - 0.02) / 0.36);
          const rushA = u.clamp01((p - 0.36) / 0.32);
          const rushProgB = u.clamp01((p - 0.48) / 0.26);
          const rushB = 1 - rushProgB;
          const gatherB = 1 - u.clamp01((p - 0.68) / 0.24);

          if (!committed && gatherA >= 0.68) triggerCommitPerch();

          if (texFront) {
            if (hasMask) {
              if (gatherA < 0.66) {
                const hideK = u.clamp01(gatherA / 0.64);
                c.setPetMask({ type: 'radial', mode: 'hide', invert: true, progress: hideK, featherPx: 26, rect: makeMaskRect(startPos) });
                c.setPetPose({ opacity: hideK >= 0.995 ? 0 : 1 });
              } else if (p >= 0.76) {
                const revK = u.clamp01(1 - gatherB / 0.64);
                if (revK <= 0.004) {
                  c.setPetPose({ opacity: 0 });
                } else if (revK >= 0.995) {
                  c.setPetMask(null);
                  c.setPetPose({ opacity: 1 });
                } else {
                  c.setPetMask({ type: 'radial', mode: 'reveal', invert: false, progress: revK, featherPx: 26, rect: makeMaskRect(endPosLive) });
                  c.setPetPose({ opacity: 1 });
                }
              } else {
                c.setPetPose({ opacity: 0 });
              }
              if (p < 0.70) drawStage(gl, setBlend, w, h, startPos, portalA, gatherA, rushA, elapsed, false);
              if (p >= 0.48 && p < 0.94) drawStage(gl, setBlend, w, h, endPosLive, portalB, gatherB, rushB, elapsed, true);
            } else {
              if (p >= 0.92) {
                if (!committed) triggerCommitPerch();
                c.setPetPose({ opacity: 1 });
              } else {
                c.setPetPose({ opacity: 0 });
                if (p < 0.70) drawStage(gl, setBlend, w, h, startPos, portalA, gatherA, rushA, elapsed, false);
                if (p >= 0.48) drawStage(gl, setBlend, w, h, endPosLive, portalB, gatherB, rushB, elapsed, true);
              }
            }
          } else {
            if (p < 0.5) c.setPetPose({ opacity: 1 - p * 2 });
            else {
              if (!committed) triggerCommitPerch();
              c.setPetPose({ opacity: (p - 0.5) * 2 });
            }
          }
        } else if (isOut) {
          const gather = u.clamp01((p - 0.02) / 0.44);
          const rush = u.clamp01((p - 0.44) / 0.40);

          if (texFront) {
            if (hasMask) {
              const hideK = u.clamp01(gather / 0.64);
              if (hideK < 0.995) {
                c.setPetMask({ type: 'radial', mode: 'hide', invert: true, progress: hideK, featherPx: 26, rect: makeMaskRect(startPos) });
                c.setPetPose({ opacity: 1 });
              } else {
                c.setPetPose({ opacity: 0 });
              }
            } else {
              c.setPetPose({ opacity: 0 });
            }
            if (p < 0.86) drawStage(gl, setBlend, w, h, startPos, portalA, gather, rush, elapsed, false);
          } else {
            c.setPetPose({ opacity: 1 - gather });
          }
        } else {
          if (c.layer && c.layer.style.opacity === '0') c.layer.style.opacity = '';
          const rushProg = u.clamp01((p - 0.20) / 0.36);
          const rush = 1 - rushProg;
          const gather = 1 - u.clamp01((p - 0.52) / 0.38);

          if (texFront) {
            if (hasMask) {
              const revK = u.clamp01(1 - gather / 0.64);
              if (revK <= 0.004) {
                c.setPetPose({ opacity: 0 });
              } else if (revK >= 0.995) {
                c.setPetMask(null);
                c.setPetPose({ opacity: 1 });
              } else {
                c.setPetMask({ type: 'radial', mode: 'reveal', invert: false, progress: revK, featherPx: 26, rect: makeMaskRect(startPos) });
                c.setPetPose({ opacity: 1 });
              }
              if (p >= 0.20 && p < 0.92) drawStage(gl, setBlend, w, h, startPos, portalA, gather, rush, elapsed, false);
            } else {
              if (p < 0.90) {
                c.setPetPose({ opacity: 0 });
                if (p >= 0.20) drawStage(gl, setBlend, w, h, startPos, portalA, gather, rush, elapsed, false);
              } else {
                c.setPetPose({ opacity: 1 });
              }
            }
          } else {
            c.setPetPose({ opacity: 1 - gather });
          }
        }

        gl.bindVertexArray(null);
      },
      onDone: finishOnce,
    });
  }

  function cleanup(c) {
    runId += 1;
    releaseTransient();
    if (c.layer) {
      c.layer.style.maskImage = '';
      c.layer.style.webkitMaskImage = '';
    }
  }

  globalThis.__coopanionRegisterTransition({
    id: 'real_dust_warp',
    name: '次元门·真彩洪流',
    weight: 13,
    scenes: ['perch', 'transfer'],
    syncMode: 'serial',
    durationMs: 2250,
    prepareTimeoutMs: 420,
    renderer: 'webgl2',
    layer: 'dual',
    fallbackEffectId: 'cyber_glitch',
    shaders: {
      portal: [VS_FULL, FS_PORTAL],
      sparks: [VS_SPARKS, FS_SPARKS],
      dissolve: [VS_PET, FS_DISSOLVE],
      torrent: [VS_TORRENT, FS_TORRENT],
    },
    capture: {
      out: { padRatio: 0.24, timeoutMs: 360, flipY: false, premultiplyAlpha: true },
      in: { padRatio: 0.24, timeoutMs: 360, flipY: false, premultiplyAlpha: true },
      perch: { padRatio: 0.24, timeoutMs: 360, flipY: false, premultiplyAlpha: true },
    },
    lockMotion: true,
    cues: {
      out: [{ at: 0.04, actions: ['shy', 'sit'] }],
      in: [{ at: 0.76, actions: ['surprised', 'hop'] }],
      perch: [
        { at: 0.03, actions: ['shy', 'sit'] },
        { at: 0.88, actions: ['surprised', 'hop'] },
      ],
    },
    playOut(c) { return runDustWarp(c, 'out'); },
    playIn(c) { return runDustWarp(c, 'in'); },
    playPerch(c) { return runDustWarp(c, 'perch'); },
    cleanup,
  });
})();