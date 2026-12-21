/* 传送特效：引力奇点·黑白洞跃迁（gravity_singularity，双层夹心 + WebGL2 uTilt 贴边倾角 + 引擎内置串行 perch） */
(() => {
  if (typeof globalThis.__coopanionRegisterTransition !== 'function') return;

  const VS_FULL = `#version 300 es
precision highp float;
out vec2 vUv;
void main() {
  vec2 p = vec2((gl_VertexID == 1) ? 3.0 : -1.0, (gl_VertexID == 2) ? 3.0 : -1.0);
  vUv = p * 0.5 + 0.5;
  gl_Position = vec4(p, 0.0, 1.0);
}
`;

  // Interstellar-style black hole with uTilt alignment & dual-layer split (uLayer: 0=back, 1=front)
  const FS_DISK = `#version 300 es
precision highp float;

in vec2 vUv;
uniform vec2 uRes;
uniform vec2 uCenter;
uniform float uRadius;
uniform float uOpen;
uniform float uTime;
uniform float uCollapseFlash;
uniform float uTilt;
uniform float uLayer; // 0.0 = back disk + lensing + void behind pet, 1.0 = front disk + collapse flash
uniform vec3 uColA;
uniform vec3 uColB;
uniform vec3 uColC;

out vec4 oCol;

void main() {
  if (uOpen <= 0.003 && uCollapseFlash <= 0.003) discard;
  vec2 px = vec2(vUv.x * uRes.x, (1.0 - vUv.y) * uRes.y);
  vec2 rawD = (px - uCenter) / max(uRadius, 1.0);
  float r = length(rawD);
  if (r > 1.95) discard;

  // Inverse-rotate into wall-tilted local coordinates
  float ct = cos(uTilt);
  float st = sin(uTilt);
  vec2 d = vec2(rawD.x * ct + rawD.y * st, -rawD.x * st + rawD.y * ct);
  float ang = atan(d.y, d.x);

  // Artistic ~18 deg accretion plane tilt on top of wall tilt
  float rotX = d.x * 0.951 + d.y * 0.309;
  float rotY = d.y * 0.951 - d.x * 0.309;
  vec2 tiltD = vec2(rotX, rotY * 2.65);
  float tr = length(tiltD);
  float tang = atan(tiltD.y, tiltD.x);

  float doppler = clamp(-rotX / max(tr, 0.25), -1.0, 1.0);
  float dopplerBoost = mix(0.68, 1.42, doppler * 0.5 + 0.5);
  float dopplerCool = smoothstep(-0.2, 0.85, doppler);

  float spiral1 = 0.5 + 0.5 * sin(tang * 3.0 - tr * 10.5 + uTime * 8.2);
  float spiral2 = 0.5 + 0.5 * sin(tang * 5.0 - tr * 16.5 + uTime * 12.0);
  float filaments = mix(0.54, 1.18, spiral1 * 0.65 + spiral2 * 0.35);

  float dDisk = (tr - 0.56) * 3.8;
  float diskBand = exp(-(dDisk * dDisk)) * filaments * dopplerBoost;

  float dOuter = (tr - 0.82) * 3.1;
  float outerBand = exp(-(dOuter * dOuter)) * (0.45 + 0.55 * spiral2) * 0.52 * dopplerBoost;

  float backMask = smoothstep(-0.08, 0.22, -rotY);
  float dArch = (r - 0.42) * 7.2;
  float lensArch = exp(-(dArch * dArch)) * (0.55 + 0.45 * sin(ang * 2.0 - uTime * 4.5)) * (0.36 + 0.34 * backMask) * dopplerBoost;

  float dPhoton = (r - 0.27) * 16.0;
  float photonRing = exp(-(dPhoton * dPhoton)) * mix(0.85, 1.25, dopplerCool);

  float voidCore = 1.0 - smoothstep(0.185, 0.275, r);
  float rimGlow = exp(-((r - 0.265) * 19.0) * ((r - 0.265) * 19.0));

  float frontHalf = smoothstep(-0.04, 0.10, rotY);
  float frontDiskVis = diskBand * frontHalf * smoothstep(0.24, 0.42, tr);
  float backDiskVis = diskBand * (1.0 - frontHalf);

  vec3 warmDisk = mix(uColA, uColC, 0.42);
  vec3 coolDisk = mix(uColB, vec3(0.92, 0.96, 1.0), 0.45);
  vec3 diskCol = mix(warmDisk, coolDisk, dopplerCool);

  if (uLayer < 0.5) {
    // Back layer: back accretion disk + lensing halo + photon ring + event horizon void
    vec3 backAcc = diskCol * backDiskVis * 0.92
                 + uColC * outerBand * 0.65
                 + mix(uColA, vec3(1.0), 0.72) * (photonRing * 0.98 + rimGlow * 0.58)
                 + mix(uColB, vec3(0.9, 0.95, 1.0), 0.35) * lensArch;
    vec3 backLit = backAcc / (vec3(1.0) + backAcc);
    vec3 voidCol = vec3(0.025, 0.018, 0.075);
    vec3 composed = mix(backLit, voidCol, voidCore * (1.0 - rimGlow * 0.82));
    float glowA = clamp(max(composed.r, max(composed.g, composed.b)), 0.0, 0.96);
    float finalA = clamp(max(glowA, voidCore * 0.94) * uOpen, 0.0, 0.98);
    if (finalA <= 0.003) discard;
    oCol = vec4(composed * finalA, finalA);
  } else {
    // Front layer: front accretion disk arc crossing over + snap-collapse annihilation flash
    vec3 frontAcc = diskCol * frontDiskVis * 1.12;
    float cFlashR = exp(-(r * r) * 32.0) * uCollapseFlash;
    float cCrossX = exp(-abs(d.y) * 28.0) * exp(-abs(d.x) * 4.2);
    float cCrossY = exp(-abs(d.x) * 28.0) * exp(-abs(d.y) * 4.2);
    vec3 collapseGlow = mix(uColB, vec3(1.0), 0.78) * (cFlashR * 1.65 + (cCrossX + cCrossY) * uCollapseFlash * 0.95);

    vec3 frontLit = frontAcc / (vec3(1.0) + frontAcc);
    vec3 composed = frontLit + collapseGlow;
    composed = composed / (vec3(1.0) + composed * 0.42);

    float diskA = clamp(max(frontLit.r, max(frontLit.g, frontLit.b)) * 1.15, 0.0, 0.95) * uOpen;
    float flashA = clamp((cFlashR + (cCrossX + cCrossY) * 0.55) * uCollapseFlash, 0.0, 0.98);
    float finalA = clamp(max(diskA, flashA), 0.0, 0.98);
    if (finalA <= 0.003) discard;
    oCol = vec4(composed * finalA, finalA);
  }
}
`;

  // White hole entrance with uTilt alignment & dual-layer split (uLayer: 0=back bloom/core, 1=front shockwave/flare)
  const FS_WHITE_HOLE = `#version 300 es
precision highp float;

in vec2 vUv;
uniform vec2 uRes;
uniform vec2 uCenter;
uniform float uRadius;
uniform float uProgress;
uniform float uTime;
uniform float uTilt;
uniform float uLayer;
uniform vec3 uColA;
uniform vec3 uColB;
uniform vec3 uColC;

out vec4 oCol;

void main() {
  vec2 px = vec2(vUv.x * uRes.x, (1.0 - vUv.y) * uRes.y);
  vec2 rawD = (px - uCenter) / max(uRadius, 1.0);
  float r = length(rawD);
  if (r > 2.35) discard;

  float ct = cos(uTilt);
  float st = sin(uTilt);
  vec2 d = vec2(rawD.x * ct + rawD.y * st, -rawD.x * st + rawD.y * ct);

  float p = uProgress;
  float ang = atan(d.y, d.x);

  float coreBuild = smoothstep(0.0, 0.18, p);
  float coreHold = 1.0 - smoothstep(0.32, 0.72, p);
  float coreLife = coreBuild * coreHold;
  float coreSize = mix(0.06, 0.34, smoothstep(0.0, 0.24, p)) * mix(1.0, 0.22, smoothstep(0.36, 0.74, p));

  float coreGlow = exp(-(r * r) / max(coreSize * coreSize, 0.003)) * coreLife;
  float whiteKernel = exp(-(r * r) / max(coreSize * coreSize * 0.24, 0.0012)) * coreLife;

  float flareEnv = smoothstep(0.02, 0.16, p) * (1.0 - smoothstep(0.20, 0.44, p));
  float rotA = ang + 0.18 * sin(uTime * 3.0);
  vec2 fd = vec2(cos(rotA), sin(rotA)) * r;
  float rayH = exp(-abs(fd.y) * 26.0) * exp(-abs(fd.x) * 2.8);
  float rayV = exp(-abs(fd.x) * 26.0) * exp(-abs(fd.y) * 2.8);
  float diag1 = exp(-abs(fd.x + fd.y) * 24.0) * exp(-r * 5.2) * 0.45;
  float diag2 = exp(-abs(fd.x - fd.y) * 24.0) * exp(-r * 5.2) * 0.45;
  float starFlare = (rayH + rayV + diag1 + diag2) * flareEnv;

  float waveP = clamp((p - 0.16) / 0.66, 0.0, 1.0);
  float waveEase = 1.0 - (1.0 - waveP) * (1.0 - waveP) * (1.0 - waveP);
  float waveR = mix(0.14, 1.72, waveEase);
  float waveFade = smoothstep(0.0, 0.08, waveP) * (1.0 - smoothstep(0.45, 1.0, waveP));

  float ringW = mix(18.0, 9.5, waveEase);
  float shimmer = 0.84 + 0.16 * sin(ang * 6.0 - uTime * 11.0);
  float dWave = (r - waveR) * ringW;
  float einsteinRing = exp(-(dWave * dWave)) * waveFade * shimmer;

  float dWaveIn = (r - (waveR - 0.045)) * (ringW * 0.9);
  float dWaveOut = (r - (waveR + 0.04)) * (ringW * 1.15);
  float rimIn = exp(-(dWaveIn * dWaveIn)) * waveFade * 0.58;
  float rimOut = exp(-(dWaveOut * dWaveOut)) * waveFade * 0.52;

  float wave2P = clamp((p - 0.28) / 0.68, 0.0, 1.0);
  float wave2Ease = 1.0 - (1.0 - wave2P) * (1.0 - wave2P);
  float wave2R = mix(0.10, 1.38, wave2Ease);
  float wave2Fade = smoothstep(0.0, 0.12, wave2P) * (1.0 - smoothstep(0.42, 1.0, wave2P));
  float dWave2 = (r - wave2R) * 12.0;
  float ripple2 = exp(-(dWave2 * dWave2)) * wave2Fade * 0.46;

  float bloomEnv = smoothstep(0.12, 0.30, p) * (1.0 - smoothstep(0.48, 0.92, p));
  float softHalo = exp(-(r * r) * 2.4) * bloomEnv * 0.42;

  vec3 colWhite = vec3(0.97, 0.99, 1.0);
  vec3 acc;
  if (uLayer < 0.5) {
    acc = colWhite * (whiteKernel * 1.10)
        + mix(uColB, colWhite, 0.45) * (coreGlow * 0.95 + ripple2 * 0.72)
        + mix(uColA, uColC, 0.45) * softHalo;
  } else {
    acc = colWhite * (starFlare * 1.15 + einsteinRing * 0.88)
        + mix(uColB, colWhite, 0.45) * (rimOut * 0.85)
        + mix(uColA, uColC, 0.45) * (rimIn * 0.85);
  }

  vec3 lit = acc / (vec3(1.0) + acc * 0.65);
  float finalA = clamp(max(lit.r, max(lit.g, lit.b)) * 1.05, 0.0, 0.96);
  if (finalA <= 0.003) discard;

  oCol = vec4(lit * finalA, finalA);
}
`;

  const VS_PET = `#version 300 es
precision highp float;
uniform vec4 uRect;
uniform vec2 uRes;
out vec2 vUv;

void main() {
  int vid = gl_VertexID;
  vec2 uv = vec2((vid == 1 || vid == 4 || vid == 5) ? 1.0 : 0.0,
                 (vid == 2 || vid == 3 || vid == 5) ? 1.0 : 0.0);
  vUv = uv;
  vec2 px = uRect.xy + uv * uRect.zw;
  vec2 ndc = vec2((px.x / uRes.x) * 2.0 - 1.0, 1.0 - (px.y / uRes.y) * 2.0);
  gl_Position = vec4(ndc, 0.0, 1.0);
}
`;

  const FS_FLUID_PET = `#version 300 es
precision highp float;

in vec2 vUv;
uniform sampler2D uTex;
uniform float uSwirl;
uniform float uAlpha;
uniform float uTime;
uniform vec3 uColA;
uniform vec3 uColB;

out vec4 oCol;

void main() {
  if (uAlpha <= 0.004) discard;

  vec2 center = vec2(0.5, 0.52);
  vec2 rel = vUv - center;
  float r = length(rel);
  float ang = atan(rel.y, rel.x);

  float swirlPower = uSwirl * uSwirl;
  float twist = uSwirl * (6.8 / (r + 0.16)) + swirlPower * 3.4;

  float wave1 = sin(ang * 3.0 - r * 14.0 + uTime * 9.0) * 0.055 * uSwirl;
  float wave2 = cos(ang * 5.0 - r * 22.0 + uTime * 13.0) * 0.028 * swirlPower;

  float radialScale = mix(1.0, 2.35, swirlPower);
  float pulledR = max(0.0, (r + wave1 + wave2) * radialScale);
  float warpedAng = ang + twist;

  vec2 sampleUv = center + vec2(cos(warpedAng), sin(warpedAng)) * pulledR;

  if (sampleUv.x < 0.0 || sampleUv.x > 1.0 || sampleUv.y < 0.0 || sampleUv.y > 1.0) {
    discard;
  }

  vec2 tang = vec2(-sin(warpedAng), cos(warpedAng)) * (0.014 * uSwirl);
  vec4 s0 = texture(uTex, sampleUv);
  vec4 s1 = texture(uTex, clamp(sampleUv + tang, 0.0, 1.0));
  vec4 s2 = texture(uTex, clamp(sampleUv - tang, 0.0, 1.0));
  vec4 samp = s0 * 0.52 + (s1 + s2) * 0.24;

  if (samp.a <= 0.004) discard;
  vec3 baseCol = samp.rgb / samp.a;

  float ribbonSheen = (0.5 + 0.5 * sin(warpedAng * 3.0 - r * 18.0 + uTime * 8.0)) * uSwirl;
  vec3 fluidTint = mix(uColA, uColB, clamp(r * 2.2, 0.0, 1.0));
  vec3 col = mix(baseCol, fluidTint * 1.15 + vec3(0.18), ribbonSheen * 0.52 + swirlPower * 0.35);

  float centerAbsorb = 1.0 - smoothstep(0.16, 0.02, r) * smoothstep(0.55, 1.0, uSwirl);
  float finalA = samp.a * centerAbsorb * uAlpha;
  oCol = vec4(col * finalA, finalA);
}
`;

  const VS_MOTE = `#version 300 es
precision highp float;

uniform vec2 uRes;
uniform vec2 uCenter;
uniform float uRadius;
uniform float uProgress;
uniform float uDpr;
uniform float uMode; // 0 = black hole inward spiral, 1 = white hole radial burst
uniform float uTilt;
uniform vec3 uColA;
uniform vec3 uColB;
uniform vec3 uColC;

out vec3 vCol;
out float vAlpha;
out float vHot;

float hash1(float n) {
  return fract(sin(n * 127.1 + 311.7) * 43758.5453123);
}

void main() {
  float id = float(gl_VertexID);
  float h1 = hash1(id * 1.13 + 0.7);
  float h2 = hash1(id * 2.37 + 4.1);
  float h3 = hash1(id * 3.91 + 9.3);
  float h4 = hash1(id * 5.17 + 13.7);

  vec3 baseCol = (h4 < 0.36) ? uColA : ((h4 < 0.74) ? uColB : uColC);
  vec2 offset = vec2(0.0);
  float alpha = 0.0;
  float sz = 4.0;
  float hot = 0.3;

  if (uMode < 0.5) {
    float startT = h2 * 0.32;
    float span = 0.56 + h3 * 0.28;
    float lt = clamp((uProgress - startT) / span, 0.0, 1.0);
    float easeIn = lt * lt * (0.45 + 0.55 * lt);

    float r0 = uRadius * (1.35 + h1 * 1.25);
    float rCur = mix(r0, uRadius * 0.14, easeIn);
    float ang0 = h1 * 6.2831853 + h4 * 6.2831853;
    float ang = ang0 + (2.4 + h3 * 2.6) * easeIn + 1.2 * lt;

    vec2 local = vec2(cos(ang), sin(ang) * 0.58) * rCur;
    offset = vec2(local.x * 0.951 - local.y * 0.309, local.x * 0.309 + local.y * 0.951);

    float fadeIn = smoothstep(0.0, 0.18, lt);
    float fadeOut = 1.0 - smoothstep(0.82, 1.0, lt);
    float globalOut = 1.0 - smoothstep(0.86, 0.98, uProgress);
    alpha = fadeIn * fadeOut * globalOut * (0.55 + 0.45 * h2);
    sz = mix(2.6 + h3 * 3.8, 1.8, easeIn);
    hot = mix(0.25, 0.85, easeIn);
  } else {
    float startT = 0.15 + h2 * 0.09;
    float lt = clamp((uProgress - startT) / (0.72 + h3 * 0.14), 0.0, 1.0);
    float drag = 1.0 - exp(-lt * (3.6 + h3 * 1.4));

    float ang = h1 * 6.2831853 + (h4 - 0.5) * 0.5;
    float maxDist = uRadius * (1.05 + h3 * 1.45);
    float dist = maxDist * drag;
    float driftAng = ang + 0.28 * drag * (h4 > 0.5 ? 1.0 : -1.0);
    offset = vec2(cos(driftAng), sin(driftAng)) * dist;

    float fadeIn = smoothstep(0.0, 0.08, lt);
    float fadeOut = 1.0 - smoothstep(0.42, 1.0, lt);
    float twinkle = 0.72 + 0.28 * sin(uProgress * 34.0 + id * 2.1);
    alpha = fadeIn * fadeOut * twinkle * (0.62 + 0.38 * h1);
    sz = mix(6.8 + h1 * 4.5, 2.0, drag);
    hot = mix(0.95, 0.28, drag);
  }

  // Forward-rotate local offset by wall tilt angle uTilt
  float ct = cos(uTilt);
  float st = sin(uTilt);
  vec2 pos = uCenter + vec2(offset.x * ct - offset.y * st, offset.x * st + offset.y * ct);

  vCol = mix(baseCol, vec3(0.96, 0.99, 1.0), hot);
  vAlpha = alpha;
  vHot = hot;

  vec2 ndc = vec2((pos.x / uRes.x) * 2.0 - 1.0, 1.0 - (pos.y / uRes.y) * 2.0);
  gl_Position = vec4(ndc, 0.0, 1.0);
  gl_PointSize = clamp(sz * uDpr, 1.5, 20.0);
}
`;

  const FS_MOTE = `#version 300 es
precision highp float;

in vec3 vCol;
in float vAlpha;
in float vHot;
out vec4 oCol;

void main() {
  if (vAlpha <= 0.004) discard;
  vec2 p = gl_PointCoord * 2.0 - 1.0;
  float r2 = dot(p, p);
  if (r2 > 1.0) discard;

  float core = exp(-r2 * 6.5);
  float halo = exp(-r2 * 2.2) * 0.55;
  float spark = (core + halo) * vAlpha;
  vec3 col = mix(vCol, vec3(1.0), core * vHot * 0.7);
  oCol = vec4(col * spark, spark);
}
`;

  const MOTE_COUNT = 108;
  const IN_POSE_SETTLE_MS = 800;
  let runId = 0;
  let inSettleTimer = null;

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

  function extractPalette01(pal, defA, defB, defC) {
    if (!pal) return [defA, defB, defC];
    const list = Array.isArray(pal.colors) ? pal.colors : [];
    const cA = parseColor255(list[0]) || parseColor255(pal.primary);
    const cB = parseColor255(list[1]) || parseColor255(pal.secondary) || cA;
    const cC = parseColor255(list[2]) || parseColor255(pal.accent) || cB || cA;
    const to01 = (arr, def) => (arr ? [arr[0] / 255, arr[1] / 255, arr[2] / 255] : def);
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

  function makeGeom(posObj, tiltOverrideDeg) {
    const bodyW = Math.max(88, (posObj && posObj.bodyW) || 140);
    const bodyH = Math.max(96, (posObj && posObj.bodyH) || 140);
    const tiltDeg = (typeof tiltOverrideDeg === 'number' && Number.isFinite(tiltOverrideDeg))
      ? tiltOverrideDeg
      : getTiltDeg(posObj);
    const tiltRad = tiltDeg * Math.PI / 180;
    const edgeDir = getEdgeDir(posObj);
    const isHanging = edgeDir !== 0;
    // Shift singularity core slightly inward when half-body is behind mobile screen border
    const coreX = posObj.xPx + (isHanging ? edgeDir * bodyW * 0.18 : 0);
    const coreY = posObj.centerY;
    const diskR = Math.max(76, Math.min(138, bodyH * 0.74));
    const maskPadX = isHanging ? bodyW * 0.96 : bodyW * 0.65;
    const maskRect = {
      x: posObj.xPx - maskPadX,
      y: posObj.feetY - bodyH * 1.22,
      width: maskPadX * 2,
      height: bodyH * 1.36,
    };
    return { pos: posObj, bodyW, bodyH, tiltRad, edgeDir, isHanging, coreX, coreY, diskR, maskRect };
  }

  function runSingularity(c, isOut) {
    const my = ++runId;
    if (inSettleTimer) {
      clearTimeout(inSettleTimer);
      inSettleTimer = null;
    }
    const u = c.utils;

    const progsBehind = typeof c.getPrograms === 'function' ? c.getPrograms('behind') : null;
    const progsFront = typeof c.getPrograms === 'function' ? c.getPrograms('front') : null;
    if (
      !progsBehind || !progsBehind.disk || !progsBehind.white || !progsBehind.mote ||
      !progsFront || !progsFront.disk || !progsFront.white || !progsFront.pet || !progsFront.mote
    ) {
      throw new Error('webgl2_unavailable');
    }

    if (!isOut) {
      c.setPetPose({ opacity: 0 });
    }

    const [colA, colB, colC] = extractPalette01(
      c.palette,
      [0.55, 0.45, 0.98],
      [0.28, 0.86, 1.0],
      [0.96, 0.48, 0.82]
    );
    const cap = isOut ? (c.petCap || null) : null;
    const texFront = isOut && typeof c.getPetTex === 'function' ? c.getPetTex('front') : null;

    const anchorPos = c.pos;
    const geom = makeGeom(anchorPos);

    const rectW = cap && cap.rect ? cap.rect.width : geom.bodyW * 1.84;
    const rectH = cap && cap.rect ? cap.rect.height : geom.bodyH * 1.84;
    const baseDx = cap && cap.rect ? cap.rect.x - anchorPos.xPx : -rectW * 0.5;
    const baseDy = cap && cap.rect ? cap.rect.y - anchorPos.feetY : -rectH * 0.84;
    const hasMask = typeof c.setPetMask === 'function';

    // 放宽局部 scissor 裁剪边界：覆盖粒子最远扩散(diskR*2.95+28px)与扭曲角色矩形并集
    const scissorBounds = (() => {
      const halfSpan = Math.ceil(geom.diskR * 2.95 + 28);
      let x0 = geom.coreX - halfSpan;
      let y0 = geom.coreY - halfSpan;
      let x1 = geom.coreX + halfSpan;
      let y1 = geom.coreY + halfSpan;
      if (isOut) {
        const px0 = anchorPos.xPx + baseDx - 24;
        const py0 = anchorPos.feetY + baseDy - 24;
        x0 = Math.min(x0, px0);
        y0 = Math.min(y0, py0);
        x1 = Math.max(x1, px0 + rectW + 48);
        y1 = Math.max(y1, py0 + rectH + 48);
      }
      return {
        x: Math.floor(x0),
        y: Math.floor(y0),
        w: Math.ceil(x1 - x0),
        h: Math.ceil(y1 - y0),
      };
    })();

    const dur = Math.max(540, c.ms || (isOut ? 1200 : 1020));
    const easeInCubic = (t) => t * t * t;

    function drawDisk(gl, setBlend, progs, w, h, cx, cy, radius, open, collapseFlash, elapsed, layerIdx) {
      if (open <= 0.003 && collapseFlash <= 0.003) return;
      setBlend('alpha');
      progs.disk.use();
      gl.uniform2f(progs.disk.u('uRes'), w, h);
      gl.uniform2f(progs.disk.u('uCenter'), cx, cy);
      gl.uniform1f(progs.disk.u('uRadius'), radius);
      gl.uniform1f(progs.disk.u('uOpen'), open);
      gl.uniform1f(progs.disk.u('uTime'), elapsed);
      gl.uniform1f(progs.disk.u('uCollapseFlash'), collapseFlash);
      gl.uniform1f(progs.disk.u('uTilt'), geom.tiltRad);
      gl.uniform1f(progs.disk.u('uLayer'), layerIdx);
      gl.uniform3fv(progs.disk.u('uColA'), colA);
      gl.uniform3fv(progs.disk.u('uColB'), colB);
      gl.uniform3fv(progs.disk.u('uColC'), colC);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    }

    function drawWhiteHole(gl, setBlend, progs, w, h, cx, cy, radius, progress, elapsed, layerIdx) {
      setBlend('alpha');
      progs.white.use();
      gl.uniform2f(progs.white.u('uRes'), w, h);
      gl.uniform2f(progs.white.u('uCenter'), cx, cy);
      gl.uniform1f(progs.white.u('uRadius'), radius);
      gl.uniform1f(progs.white.u('uProgress'), progress);
      gl.uniform1f(progs.white.u('uTime'), elapsed);
      gl.uniform1f(progs.white.u('uTilt'), geom.tiltRad);
      gl.uniform1f(progs.white.u('uLayer'), layerIdx);
      gl.uniform3fv(progs.white.u('uColA'), colA);
      gl.uniform3fv(progs.white.u('uColB'), colB);
      gl.uniform3fv(progs.white.u('uColC'), colC);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    }

    function drawFluidPet(gl, setBlend, progs, w, h, swirl, alpha, elapsed) {
      if (!texFront || alpha <= 0.004) return;
      const rx = anchorPos.xPx + baseDx;
      const ry = anchorPos.feetY + baseDy;
      setBlend('alpha');
      progs.pet.use();
      texFront.bind(0);
      gl.uniform1i(progs.pet.u('uTex'), 0);
      gl.uniform4f(progs.pet.u('uRect'), rx, ry, rectW, rectH);
      gl.uniform2f(progs.pet.u('uRes'), w, h);
      gl.uniform1f(progs.pet.u('uSwirl'), swirl);
      gl.uniform1f(progs.pet.u('uAlpha'), alpha);
      gl.uniform1f(progs.pet.u('uTime'), elapsed);
      gl.uniform3fv(progs.pet.u('uColA'), colA);
      gl.uniform3fv(progs.pet.u('uColB'), colB);
      gl.drawArrays(gl.TRIANGLES, 0, 6);
    }

    function drawMotes(gl, setBlend, progs, w, h, dpr, cx, cy, radius, progress, moteMode) {
      setBlend('add');
      progs.mote.use();
      gl.uniform2f(progs.mote.u('uRes'), w, h);
      gl.uniform2f(progs.mote.u('uCenter'), cx, cy);
      gl.uniform1f(progs.mote.u('uRadius'), radius);
      gl.uniform1f(progs.mote.u('uProgress'), progress);
      gl.uniform1f(progs.mote.u('uDpr'), dpr);
      gl.uniform1f(progs.mote.u('uMode'), moteMode);
      gl.uniform1f(progs.mote.u('uTilt'), geom.tiltRad);
      gl.uniform3fv(progs.mote.u('uColA'), colA);
      gl.uniform3fv(progs.mote.u('uColB'), colB);
      gl.uniform3fv(progs.mote.u('uColC'), colC);
      gl.drawArrays(gl.POINTS, 0, MOTE_COUNT);
    }

    let lastPoseNow = -1;
    function updatePetOverlay(p, now) {
      if (now === lastPoseNow) return;
      lastPoseNow = now;
      if (isOut) {
        const swirl = u.easeInOutCubic(u.clamp01((p - 0.08) / 0.72));
        const petA = 1 - easeInCubic(u.clamp01((p - 0.68) / 0.20));
        if (texFront) {
          const handoff = u.clamp01(p / 0.24);
          if (handoff < 1) {
            if (hasMask) {
              c.setPetMask({ type: 'radial', mode: 'hide', invert: true, progress: handoff, featherPx: 24, rect: geom.maskRect });
            }
            c.setPetPose({
              opacity: 1 - handoff,
              scale: 1 - handoff * 0.08,
              rotateDeg: geom.isHanging ? handoff * 5 * geom.edgeDir : handoff * 18,
            });
          } else {
            if (hasMask) c.setPetMask(null);
            c.setPetPose({ opacity: 0 });
          }
        } else {
          c.setPetPose({ opacity: petA, scale: 1 - swirl * 0.85, rotateDeg: geom.isHanging ? swirl * 24 * geom.edgeDir : swirl * 260 });
        }
      } else {
        if (p < 0.16) {
          c.setPetPose({ opacity: 0 });
          if (hasMask) c.setPetMask(null);
        } else {
          const revealP = u.easeOutCubic(u.clamp01((p - 0.16) / 0.38));
          if (hasMask) {
            if (revealP < 0.995) {
              c.setPetMask({ type: 'radial', mode: 'reveal', invert: false, progress: revealP, featherPx: 26, rect: geom.maskRect });
            } else {
              c.setPetMask(null);
            }
          }

          const popT = u.clamp01((p - 0.16) / 0.68);
          const overshoot = geom.isHanging ? 1.04 : 1.075;
          let scale = 1;
          if (popT < 0.45) {
            scale = u.lerp(0.16, overshoot, u.easeOutCubic(popT / 0.45));
          } else if (popT < 0.72) {
            scale = u.lerp(overshoot, 0.985, u.easeInOutCubic((popT - 0.45) / 0.27));
          } else {
            scale = u.lerp(0.985, 1.0, u.easeOutCubic((popT - 0.72) / 0.28));
          }

          const hopT = u.clamp01((p - 0.18) / 0.54);
          let offsetX = 0;
          let offsetY = 0;
          let rotateDeg = 0;
          if (geom.isHanging) {
            offsetX = geom.edgeDir * Math.sin(hopT * Math.PI) * 10 * (1 - hopT * 0.35);
            rotateDeg = geom.edgeDir * Math.sin(hopT * Math.PI * 1.5) * 4 * (1 - hopT);
          } else {
            offsetY = -Math.sin(hopT * Math.PI) * 14 * (1 - hopT * 0.25);
            rotateDeg = Math.sin(hopT * Math.PI * 1.5) * 7 * (1 - hopT);
          }

          const opacity = u.clamp01((p - 0.16) / 0.14);
          c.setPetPose({ opacity, scale, offsetX, offsetY, rotateDeg });
        }
      }
    }

    let finished = false;
    const finishOnce = () => {
      if (finished || my !== runId) return;
      finished = true;
      if (hasMask) c.setPetMask(null);
      if (isOut) {
        c.setPetPose({ opacity: 0 });
      } else {
        c.setPetPose(null);
      }
    };

    const startPasses = () => {
      if (my !== runId) return;

      c.submitPass({
        id: '__transition__:gravity_behind',
        engine: 'webgl2',
        layer: 'behind',
        durationMs: dur,
        bounds: () => scissorBounds,
        render: ({ gl, setBlend, w, h, dpr, p, elapsed: elapsedMs, now }) => {
          if (my !== runId) return false;
          const elapsed = elapsedMs * 0.001;
          updatePetOverlay(p, now);

          if (isOut) {
            const openIn = u.easeOutCubic(u.clamp01(p / 0.18));
            const snapClose = 1 - easeInCubic(u.clamp01((p - 0.84) / 0.14));
            const open = openIn * snapClose;
            const flashP = u.clamp01((p - 0.86) / 0.14);
            const collapseFlash = Math.sin(flashP * Math.PI) * (1 - flashP * 0.35);
            const rScale = (0.48 + 0.66 * openIn) * (0.28 + 0.72 * snapClose);

            drawMotes(gl, setBlend, progsBehind, w, h, dpr, geom.coreX, geom.coreY, geom.diskR, p, 0.0);
            drawDisk(gl, setBlend, progsBehind, w, h, geom.coreX, geom.coreY, geom.diskR * rScale, open, collapseFlash, elapsed, 0.0);
          } else {
            drawWhiteHole(gl, setBlend, progsBehind, w, h, geom.coreX, geom.coreY, geom.diskR * 1.08, p, elapsed, 0.0);
          }
        },
        onDone: finishOnce,
      });

      c.submitPass({
        id: '__transition__:gravity_front',
        engine: 'webgl2',
        layer: 'front',
        durationMs: dur,
        bounds: () => scissorBounds,
        render: ({ gl, setBlend, w, h, dpr, p, elapsed: elapsedMs, now }) => {
          if (my !== runId) return false;
          const elapsed = elapsedMs * 0.001;
          updatePetOverlay(p, now);

          if (isOut) {
            const openIn = u.easeOutCubic(u.clamp01(p / 0.18));
            const snapClose = 1 - easeInCubic(u.clamp01((p - 0.84) / 0.14));
            const open = openIn * snapClose;
            const flashP = u.clamp01((p - 0.86) / 0.14);
            const collapseFlash = Math.sin(flashP * Math.PI) * (1 - flashP * 0.35);
            const swirl = u.easeInOutCubic(u.clamp01((p - 0.08) / 0.72));
            const petA = 1 - easeInCubic(u.clamp01((p - 0.68) / 0.20));
            const rScale = (0.48 + 0.66 * openIn) * (0.28 + 0.72 * snapClose);

            if (texFront) {
              drawFluidPet(gl, setBlend, progsFront, w, h, swirl, petA * u.clamp01(p / 0.18), elapsed);
            }
            drawDisk(gl, setBlend, progsFront, w, h, geom.coreX, geom.coreY, geom.diskR * rScale, open, collapseFlash, elapsed, 1.0);
          } else {
            drawWhiteHole(gl, setBlend, progsFront, w, h, geom.coreX, geom.coreY, geom.diskR * 1.08, p, elapsed, 1.0);
            drawMotes(gl, setBlend, progsFront, w, h, dpr, geom.coreX, geom.coreY, geom.diskR * 1.05, p, 1.0);
          }
        },
        onDone: finishOnce,
      });
    };

    if (isOut) {
      startPasses();
    } else {
      // 隐身状态下先切 dizzy 姿势，等姿势稳定后再提交白洞 pass 完整播放
      if (typeof c.act === 'function') c.act(['dizzy', 'pout']);
      inSettleTimer = setTimeout(() => {
        inSettleTimer = null;
        startPasses();
      }, IN_POSE_SETTLE_MS);
    }
  }

  function cleanup() {
    runId += 1;
    if (inSettleTimer) {
      clearTimeout(inSettleTimer);
      inSettleTimer = null;
    }
  }

  globalThis.__coopanionRegisterTransition({
    id: 'gravity_singularity',
    name: '引力奇点·黑白洞跃迁',
    weight: 17,
    scenes: ['perch', 'transfer'],
    syncMode: 'serial',
    durationMs: 1200,
    prepareTimeoutMs: 400,
    renderer: 'webgl2',
    layer: 'dual',
    fallbackEffectId: 'cyber_glitch',
    shaders: {
      disk: [VS_FULL, FS_DISK],
      white: [VS_FULL, FS_WHITE_HOLE],
      pet: [VS_PET, FS_FLUID_PET],
      mote: [VS_MOTE, FS_MOTE],
    },
    capture: {
      out: { padRatio: 0.42, timeoutMs: 360, flipY: false, premultiplyAlpha: true },
    },
    lockMotion: true,
    cues: {
      out: [{ at: 0.04, actions: ['flustered', 'flap'] }],
    },
    playOut(c) { return runSingularity(c, true); },
    playIn(c) { return runSingularity(c, false); },
    cleanup,
  });
})();