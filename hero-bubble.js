/**
 * Hero Bubble & Cross-Section Liquid Glass Morphing Engine (WebGL2)
 * Staged prototype (Option B: Morph-to-Reveal)
 *
 * 1. Keeps the initial #Union_bg_0 glass texture at scrollY = 0.
 * 2. Precomputes 4 Signed Distance Field (SDF) textures:
 *    - Shape 0: Hero "I'm Tomas Chen" (#Union_bg_0)
 *    - Shape 1: About pointing hand (about_base.svg)
 *    - Shape 2: Works pointing hand (works_base.svg)
 *    - Shape 3: Contact profile head (contact_base.svg)
 * 3. On scroll, renders a full-viewport WebGL2 liquid-glass layer (#liquid-morph-canvas)
 *    that melts Shape A into a flowing Bezier liquid stream + droplets, merges via
 *    smooth-minimum (smin) into Shape B's exact silhouette, and dissolves (Option B)
 *    to reveal the crisp SVG illustration underneath.
 */

(function () {
  'use strict';

  const UNION_WIDTH = 1466;
  const UNION_HEIGHT = 160;
  const BEVEL_RADIUS = 18;
  const SDF_MAX_DIST = 44.0; // Max signed distance in texels encoded into [0, 1]

  const DEFAULTS = {
    shine: 0.46,
    rim: 0.72,
    iridescence: 0.45,
    intensity: 0.85,
    colorA: [0.90, 0.90, 0.92],
    colorB: [0.62, 0.62, 0.65],
    tint: [1.0, 1.0, 1.0],
    tintStrength: 0.0,
    fallbackAlpha: 1.0,
    baseTime: 1.2,
  };

  const VERT = `#version 300 es
precision highp float;
layout(location = 0) in vec2 aPos;
out vec2 vUv;
void main () {
  vUv = aPos * 0.5 + 0.5;
  vUv.y = 1.0 - vUv.y;
  gl_Position = vec4(aPos, 0.0, 1.0);
}`;

  // Full-Viewport Cross-Section Liquid Glass Morphing Fragment Shader
  const MORPH_FRAG = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 outColor;

uniform sampler2D uSdfA;
uniform sampler2D uSdfB;
uniform vec2 uViewport;
uniform float uTime;
uniform float uProgress;    // Transition progress T in [0, 1]
uniform float uGlassAlpha;  // Overall glass opacity (Option B dissolve at arrival)

uniform vec2 uPosA;
uniform vec2 uSizeA;
uniform float uRotA;
uniform vec2 uTexPadScaleA; // Ratio of inner SVG box to padded SDF texture
uniform float uTexResA;     // Min dimension of SDF texture A in texels
uniform float uAlphaModeA;  // 1.0 = GPU-smoothed HD alpha field (Hero); 0.0 = 2-pass Chamfer SDF

uniform vec2 uPosB;
uniform vec2 uSizeB;
uniform float uRotB;
uniform vec2 uTexPadScaleB;
uniform float uTexResB;

uniform vec2 uCtrl1;        // Cubic Bezier control point 1
uniform vec2 uCtrl2;        // Cubic Bezier control point 2

// Interactive viscous wake uniforms (6 decaying wake nodes)
uniform vec4 uWakePos[6];   // xy = pos (px), z = radius (px), w = energy [0..1]
uniform vec4 uWakeVel[6];   // xy = elastic viscous stretch (px), z = age (s), w = norm speed
uniform float uWakeTotal;   // max wake energy (0.0 fast-paths rest state)
uniform float uWakeTime;    // active wake shimmer clock (s)

float rnd3D (vec3 p) {
  return fract(sin(dot(p, vec3(12.9898, 78.233, 37.719))) * 43758.5453123);
}

float noise3D (vec3 p) {
  vec3 i = floor(p);
  vec3 f = fract(p);
  float a000 = rnd3D(i);
  float a100 = rnd3D(i + vec3(1.0, 0.0, 0.0));
  float a010 = rnd3D(i + vec3(0.0, 1.0, 0.0));
  float a110 = rnd3D(i + vec3(1.0, 1.0, 0.0));
  float a001 = rnd3D(i + vec3(0.0, 0.0, 1.0));
  float a101 = rnd3D(i + vec3(1.0, 0.0, 1.0));
  float a011 = rnd3D(i + vec3(0.0, 1.0, 1.0));
  float a111 = rnd3D(i + vec3(1.0, 1.0, 1.0));
  vec3 u = f * f * (3.0 - 2.0 * f);
  float k0 = a000;
  float k1 = a100 - a000;
  float k2 = a010 - a000;
  float k3 = a001 - a000;
  float k4 = a000 - a100 - a010 + a110;
  float k5 = a000 - a010 - a001 + a011;
  float k6 = a000 - a100 - a001 + a101;
  float k7 = -a000 + a100 + a010 - a110 + a001 - a101 - a011 + a111;
  return k0 + k1 * u.x + k2 * u.y + k3 * u.z + k4 * u.x * u.y +
    k5 * u.y * u.z + k6 * u.z * u.x + k7 * u.x * u.y * u.z;
}

// Polynomial smooth minimum (metaball surface tension union)
float smin (float a, float b, float k) {
  float h = max(k - abs(a - b), 0.0) / max(k, 0.0001);
  return min(a, b) - h * h * k * 0.25;
}

vec2 evalBezier (float t, vec2 p0, vec2 p1, vec2 p2, vec2 p3) {
  float u = 1.0 - t;
  float tt = t * t;
  float uu = u * u;
  return (uu * u) * p0 + (3.0 * uu * t) * p1 + (3.0 * u * tt) * p2 + (tt * t) * p3;
}

float sampleShapeSDF (
  sampler2D sdfTex,
  vec2 p,
  vec2 center,
  vec2 size,
  float rotAngle,
  vec2 padScale,
  float texRes,
  float alphaMode
) {
  vec2 rel = p - center;
  float c = cos(-rotAngle);
  float s = sin(-rotAngle);
  vec2 local = vec2(c * rel.x - s * rel.y, s * rel.x + c * rel.y);

  // Full padded texture size in screen pixels
  vec2 fullSize = size / max(padScale, vec2(0.01));
  vec2 uv = local / fullSize + 0.5;

  vec2 boxExcess = max(abs(local) - fullSize * 0.48, 0.0);
  float outsidePx = length(boxExcess);

  vec2 clampedUv = clamp(uv, vec2(0.005), vec2(0.995));
  if (alphaMode > 0.5) {
    // Early-out outside Hero text bounding box
    if (outsidePx > 2.0) {
      return 48.0 + outsidePx;
    }
    // Cross-browser GPU 13-tap Gaussian disc smoothing (identical glossy 3D crystal bevel on iOS WebKit & Desktop Chrome)
    vec2 tStep = vec2(1.0 / (texRes > 120.0 ? 1024.0 : 512.0), 1.0 / texRes);
    float r1 = texRes > 120.0 ? 2.0 : 1.3;
    float r2 = texRes > 120.0 ? 4.4 : 2.7;
    float a = texture(sdfTex, clampedUv).a * 0.20;
    a += texture(sdfTex, clamp(clampedUv + vec2( r1, 0.0) * tStep, 0.003, 0.997)).a * 0.10;
    a += texture(sdfTex, clamp(clampedUv + vec2(-r1, 0.0) * tStep, 0.003, 0.997)).a * 0.10;
    a += texture(sdfTex, clamp(clampedUv + vec2(0.0,  r1) * tStep, 0.003, 0.997)).a * 0.10;
    a += texture(sdfTex, clamp(clampedUv + vec2(0.0, -r1) * tStep, 0.003, 0.997)).a * 0.10;
    float d2 = r2 * 0.7071;
    a += texture(sdfTex, clamp(clampedUv + vec2( r2, 0.0) * tStep, 0.003, 0.997)).a * 0.05;
    a += texture(sdfTex, clamp(clampedUv + vec2(-r2, 0.0) * tStep, 0.003, 0.997)).a * 0.05;
    a += texture(sdfTex, clamp(clampedUv + vec2(0.0,  r2) * tStep, 0.003, 0.997)).a * 0.05;
    a += texture(sdfTex, clamp(clampedUv + vec2(0.0, -r2) * tStep, 0.003, 0.997)).a * 0.05;
    a += texture(sdfTex, clamp(clampedUv + vec2( d2,  d2) * tStep, 0.003, 0.997)).a * 0.05;
    a += texture(sdfTex, clamp(clampedUv + vec2(-d2,  d2) * tStep, 0.003, 0.997)).a * 0.05;
    a += texture(sdfTex, clamp(clampedUv + vec2( d2, -d2) * tStep, 0.003, 0.997)).a * 0.05;
    a += texture(sdfTex, clamp(clampedUv + vec2(-d2, -d2) * tStep, 0.003, 0.997)).a * 0.05;
    if (a < 0.015) {
      return 48.0 + outsidePx;
    }
    float pxPerTexel = min(fullSize.x, fullSize.y) / texRes;
    float sdPx = (0.48 - a) * (18.0 * pxPerTexel);
    return sdPx + outsidePx;
  }

  float encoded = texture(sdfTex, clampedUv).r;
  float sdTexels = (encoded - 0.5) * (2.0 * ${SDF_MAX_DIST.toFixed(1)});
  float pxPerTexel = min(fullSize.x, fullSize.y) / texRes;

  return sdTexels * pxPerTexel + outsidePx;
}

// Single-pass viscous wake field + exact analytic gradients (eliminates 4x shader loop duplication)
void evalWakeField (
  vec2 p,
  out vec2 warpOffset,
  out float rippleOffset,
  out vec2 rippleGrad,
  out float dMeniscus,
  out vec2 meniscusGrad,
  out float disturb
) {
  warpOffset = vec2(0.0);
  rippleOffset = 0.0;
  rippleGrad = vec2(0.0);
  dMeniscus = 1e5;
  meniscusGrad = vec2(0.0);
  disturb = 0.0;
  if (uWakeTotal < 0.001) return;

  for (int i = 0; i < 6; i++) {
    float en = uWakePos[i].w;
    if (en < 0.002) continue;
    vec2 wPos = uWakePos[i].xy;
    float wRad = max(uWakePos[i].z, 16.0);
    vec2 diff = p - wPos;
    float dist2 = dot(diff, diff);
    if (dist2 > wRad * wRad * 5.76) continue;

    float invR2 = 1.0 / (wRad * wRad);
    float g = exp(-dist2 * invR2 * 1.45);
    vec2 vel = uWakeVel[i].xy;
    float age = uWakeVel[i].z;

    // Viscous domain stretch along swipe velocity + subtle radial liquid displacement bulge
    warpOffset += vel * g + diff * (0.22 * en * g);

    // Radial surface ripple + analytic gradient
    float dist = sqrt(dist2);
    vec2 rDir = dist > 0.001 ? (diff / dist) : vec2(0.0);
    float env = exp(-dist / (wRad * 0.96)) * en * 6.5;
    float phase = dist * 0.20 - age * 15.0;
    rippleOffset += sin(phase) * env;
    rippleGrad += rDir * (cos(phase) * 0.20 * env);

    // Cohesive meniscus lobe + exact smin gradient: grad(smin(a,b,k)) = mix(gB, gA, h)
    float vLen = length(vel);
    vec2 pullCenter = wPos + (vLen > 0.2 ? (vel * 0.50) : vec2(0.0));
    float lobeR = (12.0 + 20.0 * en) * clamp(wRad / 68.0, 0.72, 1.35);
    vec2 mDiff = p - pullCenter;
    float mDist = length(mDiff);
    float dLobe = mDist - lobeR;
    vec2 gLobe = mDist > 0.001 ? (mDiff / mDist) : vec2(0.0);
    float k = 28.0;
    float h = clamp(0.5 + 0.5 * (dLobe - dMeniscus) / k, 0.0, 1.0);
    dMeniscus = mix(dLobe, dMeniscus, h) - k * h * (1.0 - h);
    meniscusGrad = mix(gLobe, meniscusGrad, h);

    disturb += g * en;
  }

  // Soft-clip combined warp so stacked nodes stretch smoothly without folding the SDF
  float wLen = length(warpOffset);
  if (wLen > 0.001) {
    float clampedLen = (wLen * 56.0) / (wLen + 56.0);
    warpOffset *= clampedLen / wLen;
  }
}

float evalBaseSDF (vec2 pw) {
  float T = clamp(uProgress, 0.0, 1.0);
  float dTotal = 1e5;

  // 1. Source Shape A (live Hero text/#logo HD alpha field or About/Works Hand SDF; melts & drains over T in [0.0, 0.56])
  if (T < 0.58) {
    float meltA = smoothstep(0.02, 0.48, T);
    vec2 relA = pw - uPosA;
    float normY = clamp(relA.y / max(uSizeA.y * 0.5, 1.0), -1.0, 1.5);
    float funnelPinch = 1.0 + meltA * 0.55 * smoothstep(-0.6, 1.0, normY);
    float gravitySag = -pow(meltA, 1.25) * 46.0 * smoothstep(-0.8, 0.9, normY);

    vec2 warpedPA = uPosA + vec2(relA.x * funnelPinch, relA.y + gravitySag);
    float rawDA = sampleShapeSDF(uSdfA, warpedPA, uPosA, uSizeA, uRotA, uTexPadScaleA, uTexResA, uAlphaModeA);
    // Gate surface ripples strictly to pixels near the actual liquid body — mathematically impossible to create stray splashes
    float surfaceMaskA = smoothstep(14.0, -4.0, rawDA);
    float liquidWaveA = (
      sin(pw.x * 0.042 + uTime * 2.4) * cos(pw.y * 0.042 - uTime * 1.9)
    ) * (9.0 * sin(meltA * 3.14159265) * surfaceMaskA);

    float drainA = pow(meltA, 1.55) * 48.0;
    float dA = rawDA + liquidWaveA + drainA;
    dTotal = dA;
  }

  // 2. Cohesive, Splash-Free Molten Glass Ribbon along Bezier Curve (T in [0.02, 0.84])
  if (T > 0.02 && T < 0.86) {
    float streamPhase = clamp((T - 0.02) / 0.80, 0.0, 1.0);
    float streamEnv = pow(sin(streamPhase * 3.14159265), 0.58);
    float headT = smoothstep(0.0, 0.84, streamPhase);

    float dStream = 1e5;
    // 9 tightly overlapping metaballs forming one smooth, continuous molten glass ribbon (zero detached splashes/droplets)
    for (int i = 0; i < 9; i++) {
      float fi = float(i);
      float lag = fi * 0.044;
      float nodeT = clamp(headT * 1.28 - lag, 0.0, 1.0);
      vec2 nodePos = evalBezier(nodeT, uPosA, uCtrl1, uCtrl2, uPosB);

      // Gentle cohesive curve oscillation (same phase across neighbors so the ribbon never splits)
      float wobble = sin(nodeT * 6.5 - uTime * 2.2) * (10.0 * streamEnv * sin(nodeT * 3.14159265));
      float wobbleY = cos(nodeT * 5.0 + uTime * 1.8) * (6.0 * streamEnv * sin(nodeT * 3.14159265));
      nodePos += vec2(wobble, wobbleY);

      float profile = 1.04 - fi * 0.055;
      float localEnv = smoothstep(0.0, 0.08, nodeT) * (1.0 - 0.25 * smoothstep(0.88, 1.0, nodeT));
      float radius = (34.0 * profile * streamEnv * localEnv) + 6.0 * streamEnv;

      float dDrop = length(pw - nodePos) - radius;
      dStream = smin(dStream, dDrop, 38.0);
    }

    float bridgeK = 42.0 * streamEnv + 12.0;
    dTotal = smin(dTotal, dStream, bridgeK);
  }

  // 3. Target Shape B (coalesces & solidifies cleanly by T = 0.78 so T in [0.78, 1.0] crossfades with SVG)
  if (T > 0.30) {
    float formB = smoothstep(0.32, 0.78, T);
    float meltB = 1.0 - formB;
    vec2 relB = pw - uPosB;

    vec2 warpedPB = uPosB + relB * (1.0 + meltB * 0.20);
    float rawDB = sampleShapeSDF(uSdfB, warpedPB, uPosB, uSizeB, uRotB, uTexPadScaleB, uTexResB, 0.0);
    float surfaceMaskB = smoothstep(14.0, -4.0, rawDB);
    float liquidWaveB = (
      sin(pw.x * 0.048 - uTime * 2.2) * cos(pw.y * 0.048 + uTime * 1.8)
    ) * (9.0 * sin(formB * 3.14159265) * surfaceMaskB);

    float fillB = pow(meltB, 1.5) * 48.0;
    float dB = rawDB + liquidWaveB + fillB;
    float mergeK = 36.0 * (1.0 - formB * 0.88) + 3.0;
    dTotal = smin(dTotal, dB, mergeK);
  }

  return dTotal;
}

  vec3 dropletColor (vec3 normal, vec3 rayDir) {
  vec3 reflectDir = reflect(rayDir, normal);
  float noisePosTime = noise3D(reflectDir * 2.2 + uTime * 0.6);
  float noiseNegTime = noise3D(reflectDir * 2.2 - uTime * 0.6);
  // Pure neutral crystal/silver reflections (zero blue cast)
  vec3 colorA = vec3(0.98, 0.98, 0.98);
  vec3 colorB = vec3(0.74, 0.74, 0.74);
  return (colorA * noisePosTime + colorB * noiseNegTime) * 0.85;
}

// Sample smooth sculpted 3D crystal inner relief (stored in G channel of icon SDF textures)
vec3 sampleShapeRelief (
  sampler2D sdfTex,
  vec2 p,
  vec2 center,
  vec2 size,
  float rotAngle,
  vec2 padScale
) {
  vec2 rel = p - center;
  float c = cos(-rotAngle);
  float s = sin(-rotAngle);
  vec2 local = vec2(c * rel.x - s * rel.y, s * rel.x + c * rel.y);
  vec2 fullSize = size / max(padScale, vec2(0.01));
  vec2 uv = local / fullSize + 0.5;
  if (uv.x < 0.01 || uv.x > 0.99 || uv.y < 0.01 || uv.y > 0.99) {
    return vec3(0.0);
  }
  vec2 du = vec2(2.0 / max(fullSize.x, 1.0), 0.0);
  vec2 dv = vec2(0.0, 2.0 / max(fullSize.y, 1.0));
  float hC = texture(sdfTex, uv).g;
  float hR = texture(sdfTex, clamp(uv + du, 0.005, 0.995)).g;
  float hL = texture(sdfTex, clamp(uv - du, 0.005, 0.995)).g;
  float hD = texture(sdfTex, clamp(uv + dv, 0.005, 0.995)).g;
  float hU = texture(sdfTex, clamp(uv - dv, 0.005, 0.995)).g;
  // Rotate local gradient back to screen space
  vec2 gLocal = vec2(hR - hL, hD - hU);
  float cr = cos(rotAngle);
  float sr = sin(rotAngle);
  vec2 gScreen = vec2(cr * gLocal.x - sr * gLocal.y, sr * gLocal.x + cr * gLocal.y);
  return vec3(gScreen, hC);
}

void main () {
  if (uGlassAlpha < 0.004) {
    outColor = vec4(0.0);
    return;
  }

  // Screen pixel coordinate (top-left origin matching getBoundingClientRect)
  vec2 p = vUv * uViewport;
  vec2 wakeWarp;
  float wakeRipple;
  vec2 wakeRippleGrad;
  float dWakeMeniscus;
  vec2 wakeMeniscusGrad;
  float wakeDisturb;
  evalWakeField(p, wakeWarp, wakeRipple, wakeRippleGrad, dWakeMeniscus, wakeMeniscusGrad, wakeDisturb);

  vec2 pw = p - wakeWarp;
  float dBase = evalBaseSDF(pw);
  float d0 = dBase;
  float rippleMask = 0.0;
  float meniscusBlendH = 1.0;

  if (uWakeTotal > 0.001 && wakeDisturb > 0.002) {
    rippleMask = smoothstep(18.0, -6.0, d0);
    d0 += wakeRipple * rippleMask;

    float edgeGate = smoothstep(26.0, -4.0, d0);
    float meniscusPull = clamp(wakeDisturb, 0.0, 1.0);
    float dMeniscusGated = max(dWakeMeniscus, d0 - 19.0 * meniscusPull);
    float meniscusK = 30.0 * clamp(uWakeTotal, 0.0, 1.0) * edgeGate;
    if (meniscusK > 0.1) {
      meniscusBlendH = clamp(0.5 + 0.5 * (dMeniscusGated - d0) / meniscusK, 0.0, 1.0);
      d0 = mix(dMeniscusGated, d0, meniscusBlendH) - meniscusK * meniscusBlendH * (1.0 - meniscusBlendH);
    }
  }

  // Fast early exit outside liquid glass contour
  if (d0 > 1.8) {
    outColor = vec4(0.0);
    return;
  }

  // Anti-aliased boundary coverage & 3D cushion dome depth
  float cov = smoothstep(1.4, -1.4, d0);
  float bevelR = 22.0;
  float d = clamp(-d0 / bevelR, 0.0, 1.0);

  // Finite-difference base gradient + exact analytic wake/meniscus gradient
  float eps = 2.0;
  float dBaseC = clamp(-dBase / bevelR, 0.0, 1.0);
  float dRight = clamp(-evalBaseSDF(pw + vec2(eps, 0.0)) / bevelR, 0.0, 1.0);
  float dDown  = clamp(-evalBaseSDF(pw + vec2(0.0, eps)) / bevelR, 0.0, 1.0);
  vec2 grad = vec2(dRight - dBaseC, dDown - dBaseC) * 2.2;

  float wakeShimmer = 0.0;
  vec2 shimmerTilt = vec2(0.0);
  if (uWakeTotal > 0.001 && wakeDisturb > 0.002) {
    float bevelSlope = smoothstep(-bevelR - 2.0, -bevelR + 4.0, d0);
    float gScale = (eps / bevelR) * 2.2 * bevelSlope;
    vec2 rGrad = grad - (wakeRippleGrad * rippleMask) * gScale;
    vec2 mGrad = -wakeMeniscusGrad * gScale;
    grad = mix(mGrad, rGrad, meniscusBlendH);

    float dMask = clamp(wakeDisturb, 0.0, 1.0);
    if (dMask > 0.004) {
      float caustic1 = 0.5 + 0.5 * sin(p.x * 0.11 + p.y * 0.09 - uWakeTime * 10.5 - wakeRipple * 0.85);
      float caustic2 = 0.5 + 0.5 * cos(p.x * 0.08 - p.y * 0.12 + uWakeTime * 8.2 + wakeRipple * 0.65);
      wakeShimmer = dMask * (0.14 + 0.32 * caustic1 * caustic2);
      shimmerTilt = vec2(
        sin(p.x * 0.14 - uWakeTime * 9.0) * cos(p.y * 0.11 + uWakeTime * 7.0),
        cos(p.x * 0.12 + uWakeTime * 8.0) * sin(p.y * 0.14 - uWakeTime * 6.5)
      ) * (0.30 * dMask);
    }
  }
  vec2 pRelief = pw;

  // Sculpted 3D inner crystal relief (fingers, hair, facial features) fades in smoothly as shape solidifies
  float T = clamp(uProgress, 0.0, 1.0);
  vec2 reliefGrad = vec2(0.0);
  float reliefHeight = 0.0;
  float reliefMask = 0.0;
  if (uAlphaModeA < 0.5 && T < 0.36) {
    float wA = 1.0 - smoothstep(0.02, 0.34, T);
    vec3 rA = sampleShapeRelief(uSdfA, pRelief, uPosA, uSizeA, uRotA, uTexPadScaleA);
    reliefGrad += rA.xy * wA;
    reliefHeight += rA.z * wA;
    reliefMask = max(reliefMask, wA);
  }
  if (T > 0.42) {
    float wB = smoothstep(0.46, 0.84, T);
    vec3 rB = sampleShapeRelief(uSdfB, pRelief, uPosB, uSizeB, uRotB, uTexPadScaleB);
    reliefGrad += rB.xy * wB;
    reliefHeight += rB.z * wB;
    reliefMask = max(reliefMask, wB);
  }

  float z = sqrt(max(0.02, 1.0 - (1.0 - d) * (1.0 - d)));
  vec3 n = normalize(vec3(
    -grad.x * 4.6 - reliefGrad.x * 3.2 + shimmerTilt.x,
    -grad.y * 4.6 - reliefGrad.y * 3.2 + shimmerTilt.y,
    z * 1.55
  ));

  vec3 rayDir = vec3(0.0, 0.0, -1.0);
  vec3 glints = pow(max(dropletColor(n, rayDir), 0.0), vec3(6.5));

  // Pure neutral studio speculars & crystal-clear center so Hero black text stays crisp underneath,
  // while sculpted Hand/Head silhouettes catch luminous internal crystal highlights along carved features
  vec3 L1 = normalize(vec3(-0.5, -0.65, 0.58));
  vec3 L2 = normalize(vec3(0.48, 0.52, 0.70));
  vec3 L3 = normalize(vec3(0.0, -0.85, 0.52));
  float spec1 = pow(max(dot(reflect(-L1, n), vec3(0.0, 0.0, 1.0)), 0.0), 48.0);
  float spec2 = pow(max(dot(reflect(-L2, n), vec3(0.0, 0.0, 1.0)), 0.0), 26.0) * 0.55;
  float spec3 = pow(max(dot(reflect(-L3, n), vec3(0.0, 0.0, 1.0)), 0.0), 20.0) * 0.35;

  float edge = pow(1.0 - clamp(n.z, 0.0, 1.0), 1.4);
  float innerDome = 0.02 + 0.08 * pow(1.0 - d, 2.2) + reliefHeight * 0.34 * reliefMask;
  vec3 neutralCrystal = vec3(0.97, 0.97, 0.97);

  float fade = cov * clamp(uGlassAlpha, 0.0, 1.0);
  float totalSpec = spec1 * 1.45 + spec2 + spec3 + wakeShimmer * 0.85;
  vec3 light = glints * 0.30 +
               vec3(totalSpec) +
               neutralCrystal * (0.84 * edge + innerDome);
  // Hero stays crystal clear in center (0.05); sculpted SVG glass adds subtle frosted relief luminance
  float baseAlpha = 0.05 + reliefMask * (0.09 + reliefHeight * 0.36);
  float a = fade * clamp(baseAlpha + 0.84 * edge + totalSpec * 0.80, 0.0, 1.0);

  outColor = vec4(light * a, a);
}`;

  function createProgramAsync(gl, vsSrc, fsSrc, onReady) {
    const vs = gl.createShader(gl.VERTEX_SHADER);
    gl.shaderSource(vs, vsSrc);
    gl.compileShader(vs);
    const fs = gl.createShader(gl.FRAGMENT_SHADER);
    gl.shaderSource(fs, fsSrc);
    gl.compileShader(fs);
    const p = gl.createProgram();
    gl.attachShader(p, vs);
    gl.attachShader(p, fs);
    gl.linkProgram(p);

    const parallelExt = gl.getExtension('KHR_parallel_shader_compile');
    const finish = () => {
      if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
        if (!gl.getShaderParameter(vs, gl.COMPILE_STATUS)) {
          console.error('VS compile error:', gl.getShaderInfoLog(vs));
        }
        if (!gl.getShaderParameter(fs, gl.COMPILE_STATUS)) {
          console.error('FS compile error:', gl.getShaderInfoLog(fs));
        }
        console.error('Program link error:', gl.getProgramInfoLog(p));
        gl.deleteProgram(p);
        gl.deleteShader(vs);
        gl.deleteShader(fs);
        onReady(null);
        return;
      }
      gl.deleteShader(vs);
      gl.deleteShader(fs);
      onReady(p);
    };

    if (parallelExt) {
      const poll = () => {
        if (gl.getProgramParameter(p, parallelExt.COMPLETION_STATUS_KHR)) {
          setTimeout(finish, 0);
        } else {
          requestAnimationFrame(poll);
        }
      };
      requestAnimationFrame(poll);
    } else {
      setTimeout(finish, 0);
    }
  }

  // O(1)-per-pixel separable box morphological dilation / erosion (40x faster than O(R^2) nested loops)
  function morphBoxSeparable(src, width, height, radius, targetVal) {
    const total = width * height;
    const tmp = new Uint8Array(total);
    const dst = new Uint8Array(total);
    const fillDefault = targetVal ? 0 : 1;
    tmp.fill(fillDefault);
    dst.fill(fillDefault);

    // Horizontal sliding window
    for (let y = 0; y < height; y++) {
      const row = y * width;
      let count = 0;
      const initEnd = Math.min(width - 1, radius);
      for (let x = 0; x <= initEnd; x++) {
        if (src[row + x] === targetVal) count++;
      }
      for (let x = 0; x < width; x++) {
        if (count > 0) tmp[row + x] = targetVal;
        const outX = x - radius;
        const inX = x + radius + 1;
        if (outX >= 0 && src[row + outX] === targetVal) count--;
        if (inX < width && src[row + inX] === targetVal) count++;
      }
    }

    // Vertical sliding window
    for (let x = 0; x < width; x++) {
      let count = 0;
      const initEnd = Math.min(height - 1, radius);
      for (let y = 0; y <= initEnd; y++) {
        if (tmp[y * width + x] === targetVal) count++;
      }
      for (let y = 0; y < height; y++) {
        if (count > 0) dst[y * width + x] = targetVal;
        const outY = y - radius;
        const inY = y + radius + 1;
        if (outY >= 0 && tmp[outY * width + x] === targetVal) count--;
        if (inY < height && tmp[inY * width + x] === targetVal) count++;
      }
    }
    return dst;
  }

  // Chunked, yielding 2-pass Signed Distance Field (d_out - d_in) encoded around 0.5 in R channel.
  // Yields between phases via setTimeout(0) so baking never blocks main thread (>50ms TBT = 0).
  function computeSignedDistanceFieldFromCanvasAsync(canvas, maxDist, closeHalftoneGaps, onDone) {
    const width = canvas.width;
    const height = canvas.height;
    const ctx = canvas.getContext('2d');
    const imgData = ctx.getImageData(0, 0, width, height);
    const data = imgData.data;
    const total = width * height;

    let mask = new Uint8Array(total);
    for (let i = 0; i < total; i++) {
      const a = data[i * 4 + 3];
      const r = data[i * 4];
      const g = data[i * 4 + 1];
      const b = data[i * 4 + 2];
      const isFg = closeHalftoneGaps
        ? (a > 36 && (r > 18 || g > 18 || b > 18))
        : (a > 48);
      mask[i] = isFg ? 1 : 0;
    }

    const stepFloodAndErode = () => {
      if (closeHalftoneGaps) {
        const dilateR = Math.max(4, Math.round(width / 64));
        const dilated = morphBoxSeparable(mask, width, height, dilateR, 1);

        // Exterior BFS flood-fill from (0, 0) so internal palm/face shadows become solid interior
        const ext = new Uint8Array(total);
        const queue = new Int32Array(total);
        let head = 0, tail = 0;
        ext[0] = 1;
        queue[tail++] = 0;
        while (head < tail) {
          const curr = queue[head++];
          const cx = curr % width;
          const cy = (curr - cx) / width;
          if (cx > 0) {
            const n = curr - 1;
            if (!ext[n] && !dilated[n]) { ext[n] = 1; queue[tail++] = n; }
          }
          if (cx < width - 1) {
            const n = curr + 1;
            if (!ext[n] && !dilated[n]) { ext[n] = 1; queue[tail++] = n; }
          }
          if (cy > 0) {
            const n = curr - width;
            if (!ext[n] && !dilated[n]) { ext[n] = 1; queue[tail++] = n; }
          }
          if (cy < height - 1) {
            const n = curr + width;
            if (!ext[n] && !dilated[n]) { ext[n] = 1; queue[tail++] = n; }
          }
        }

        const solid = new Uint8Array(total);
        for (let i = 0; i < total; i++) {
          solid[i] = ext[i] ? 0 : 1;
        }
        mask = morphBoxSeparable(solid, width, height, 4, 0);
      }
      setTimeout(stepChamfer, 0);
    };

    let dIn, dOut;
    const stepChamfer = () => {
      dIn = new Float32Array(total);
      dOut = new Float32Array(total);
      for (let i = 0; i < total; i++) {
        const inside = mask[i] === 1;
        dIn[i] = inside ? 1e6 : 0;
        dOut[i] = inside ? 0 : 1e6;
      }

      const runChamfer = (arr) => {
        for (let y = 0; y < height; y++) {
          for (let x = 0; x < width; x++) {
            const idx = y * width + x;
            let d = arr[idx];
            if (d > 0) {
              if (x > 0) d = Math.min(d, arr[idx - 1] + 1);
              if (y > 0) d = Math.min(d, arr[idx - width] + 1);
              if (x > 0 && y > 0) d = Math.min(d, arr[idx - width - 1] + 1.4142);
              if (x < width - 1 && y > 0) d = Math.min(d, arr[idx - width + 1] + 1.4142);
              arr[idx] = d;
            }
          }
        }
        for (let y = height - 1; y >= 0; y--) {
          for (let x = width - 1; x >= 0; x--) {
            const idx = y * width + x;
            let d = arr[idx];
            if (d > 0) {
              if (x < width - 1) d = Math.min(d, arr[idx + 1] + 1);
              if (y < height - 1) d = Math.min(d, arr[idx + width] + 1);
              if (x < width - 1 && y < height - 1) d = Math.min(d, arr[idx + width + 1] + 1.4142);
              if (x > 0 && y < height - 1) d = Math.min(d, arr[idx + width - 1] + 1.4142);
              arr[idx] = d;
            }
          }
        }
      };

      runChamfer(dIn);
      runChamfer(dOut);
      setTimeout(stepPack, 0);
    };

    const stepPack = () => {
      const rawSdf = new Float32Array(total);
      const rawLuma = new Float32Array(total);
      for (let i = 0; i < total; i++) {
        const sd = dIn[i] > 0 ? -(dIn[i] - 0.5) : (dOut[i] - 0.5);
        rawSdf[i] = Math.max(0, Math.min(1, 0.5 + sd / (2.0 * maxDist)));
        const oIdx = i * 4;
        const aNorm = data[oIdx + 3] / 255;
        const lum = (0.299 * data[oIdx] + 0.587 * data[oIdx + 1] + 0.114 * data[oIdx + 2]) / 255;
        rawLuma[i] = lum * aNorm;
      }

      const blurR = closeHalftoneGaps ? Math.max(2, Math.round(width / 128)) : 1;
      const tmpLuma = new Float32Array(total);
      const smoothLuma = new Float32Array(total);
      for (let y = 0; y < height; y++) {
        const row = y * width;
        for (let x = 0; x < width; x++) {
          let sum = 0, cnt = 0;
          const x0 = Math.max(0, x - blurR), x1 = Math.min(width - 1, x + blurR);
          for (let xx = x0; xx <= x1; xx++) { sum += rawLuma[row + xx]; cnt++; }
          tmpLuma[row + x] = sum / cnt;
        }
      }
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          let sum = 0, cnt = 0;
          const y0 = Math.max(0, y - blurR), y1 = Math.min(height - 1, y + blurR);
          for (let yy = y0; yy <= y1; yy++) { sum += tmpLuma[yy * width + x]; cnt++; }
          smoothLuma[y * width + x] = sum / cnt;
        }
      }

      const out = new Uint8Array(total * 4);
      for (let y = 0; y < height; y++) {
        const row = y * width;
        for (let x = 0; x < width; x++) {
          const i = row + x;
          let sSum = 0, sCnt = 0;
          const y0 = Math.max(0, y - 1), y1 = Math.min(height - 1, y + 1);
          const x0 = Math.max(0, x - 1), x1 = Math.min(width - 1, x + 1);
          for (let yy = y0; yy <= y1; yy++) {
            const rOff = yy * width;
            for (let xx = x0; xx <= x1; xx++) { sSum += rawSdf[rOff + xx]; sCnt++; }
          }
          const oIdx = i * 4;
          out[oIdx] = Math.round((sSum / sCnt) * 255);
          out[oIdx + 1] = Math.min(255, Math.round(smoothLuma[i] * 285));
          out[oIdx + 2] = 0;
          out[oIdx + 3] = 255;
        }
      }
      onDone(out);
    };

    setTimeout(stepFloodAndErode, 0);
  }

  function createSdfTexture(gl, width, height, pixels) {
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
    return tex;
  }

  function initHeroBubble() {
    const unionBgPath = document.getElementById('Union_bg_0');
    if (!unionBgPath) return;
    const pathD = unionBgPath.getAttribute('d');
    if (!pathD) return;

    const unionEl = document.getElementById('Union');
    if (unionEl) {
      unionEl.style.display = 'none';
    }

    // Initialize Full-Viewport Liquid Glass Morphing Canvas (#liquid-morph-canvas)
    // Single WebGL2 context handles Hero HD live glass (from scrollY = 0) and all cross-section morphs
    let morphLayer = document.getElementById('liquid-morph-layer');
    if (!morphLayer) {
      morphLayer = document.createElement('div');
      morphLayer.id = 'liquid-morph-layer';
      morphLayer.setAttribute('aria-hidden', 'true');
      document.body.appendChild(morphLayer);
    }
    let morphCanvas = document.getElementById('liquid-morph-canvas');
    if (!morphCanvas) {
      morphCanvas = document.createElement('canvas');
      morphCanvas.id = 'liquid-morph-canvas';
      morphLayer.appendChild(morphCanvas);
    }

    const gl = morphCanvas.getContext('webgl2', {
      alpha: true,
      antialias: true,
      premultipliedAlpha: true,
      powerPreference: 'high-performance',
    });
    if (!gl) return;

    // Non-blocking parallel shader compilation (eliminates main-thread TBT spike on Mobile Lighthouse)
    createProgramAsync(gl, VERT, MORPH_FRAG, (morphProg) => {
      if (!morphProg) return;
      setupHeroBubbleEngine(gl, morphCanvas, morphProg, pathD);
    });
  }

  function setupHeroBubbleEngine(gl, morphCanvas, morphProg, pathD) {
    const quadBuf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, quadBuf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, -1, 1, 1, -1, 1, 1]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

    // Adaptive resolution for Desktop vs. Mobile (Lighthouse 90+ & smooth mobile GPU)
    const isMobileTier = window.innerWidth <= 767 || (navigator.hardwareConcurrency && navigator.hardwareConcurrency <= 4);

    // Build SDF 0: High-Res Live Hero Alpha Field (zero CPU getImageData/SDF loop, zero ctx.filter dependency!)
    // Desktop: 1024x160; Mobile: 512x96 — smoothed in GPU fragment shader so iOS WebKit & Desktop look identical
    const SDF0_W = isMobileTier ? 512 : 1024;
    const SDF0_H = isMobileTier ? 96 : 160;
    const SDF0_INNER_W = isMobileTier ? 460 : 920;
    const SDF0_INNER_H = SDF0_INNER_W * (UNION_HEIGHT / UNION_WIDTH); // exact 1466:160 aspect ratio
    const SDF0_PAD_X = SDF0_INNER_W / SDF0_W;
    const SDF0_PAD_Y = SDF0_INNER_H / SDF0_H;

    const c0 = document.createElement('canvas');
    c0.width = SDF0_W;
    c0.height = SDF0_H;
    const ctx0 = c0.getContext('2d');

    // Lazily parse Path2D objects for animated Hero letters only once scroll begins (heroP > 0.008)
    const heroSvgEl = document.getElementById('hero-svg');
    const heroLetterIds = [
      'Vector', 'Vector_2', 'Vector_3', 'Vector_4', 'Vector_5', 'Vector_6',
      'Vector_7', 'Vector_8', 'Vector_9', 'Vector_10', 'Vector_11', 'Vector_12'
    ];
    let heroLetterItems = null;
    let heroLogoEl = null;
    let heroLogoPath = null;
    const unionPath2D = new Path2D(pathD);

    function ensureHeroLetterPaths() {
      if (heroLetterItems !== null) return;
      heroLetterItems = heroLetterIds.map((id) => {
        const el = heroSvgEl ? heroSvgEl.getElementById(id) : null;
        const d = el ? el.getAttribute('d') : null;
        return el && d ? { el, path: new Path2D(d) } : null;
      }).filter(Boolean);
      heroLogoEl = heroSvgEl ? heroSvgEl.getElementById('logo') : null;
      const heroLogoPathEl = heroSvgEl ? heroSvgEl.getElementById('Vector_13') : null;
      heroLogoPath = (heroLogoPathEl && heroLogoPathEl.getAttribute('d')) ? new Path2D(heroLogoPathEl.getAttribute('d')) : null;
    }

    // Draw crisp un-blurred Hero letters + #logo (smoothed in GPU fragment shader — 100% WebKit/iOS consistent!)
    function drawHeroLiveCanvas(heroP) {
      ctx0.clearRect(0, 0, SDF0_W, SDF0_H);
      ctx0.save();

      const ox = (SDF0_W - SDF0_INNER_W) * 0.5;
      const oy = (SDF0_H - SDF0_INNER_H) * 0.5;
      const sx = SDF0_INNER_W / UNION_WIDTH;
      const sy = SDF0_INNER_H / UNION_HEIGHT;

      if (heroP <= 0.008) {
        ctx0.translate(ox, oy);
        ctx0.scale(sx, sy);
        ctx0.fillStyle = '#ffffff';
        ctx0.fill(unionPath2D);
        ctx0.restore();
        return;
      }

      ensureHeroLetterPaths();
      if (!heroLetterItems || heroLetterItems.length === 0) {
        ctx0.translate(ox, oy);
        ctx0.scale(sx, sy);
        ctx0.fillStyle = '#ffffff';
        ctx0.fill(unionPath2D);
        ctx0.restore();
        return;
      }

      ctx0.translate(ox, oy);
      ctx0.scale(sx, sy);
      ctx0.translate(-226.5, -460.5);
      ctx0.fillStyle = '#ffffff';
      ctx0.strokeStyle = '#ffffff';
      ctx0.lineJoin = 'round';
      ctx0.lineCap = 'round';

      // 1. Draw each live animated letter (#Vector..#Vector_12) matching #Union's 15.5-unit outer rim (lineWidth = 30)
      for (let i = 0; i < heroLetterItems.length; i++) {
        const { el, path } = heroLetterItems[i];
        const cs = getComputedStyle(el);
        const op = parseFloat(cs.opacity || '1');
        if (op < 0.04) continue;
        ctx0.save();
        ctx0.translate(242, 476);
        if (cs.transform && cs.transform !== 'none') {
          const m = new DOMMatrix(cs.transform);
          ctx0.transform(m.a, m.b, m.c, m.d, m.e, m.f);
        }
        ctx0.globalAlpha = Math.min(1, op * 1.15);
        ctx0.lineWidth = 30 * Math.min(1, 0.4 + op * 0.6);
        ctx0.stroke(path);
        ctx0.fill(path);
        ctx0.restore();
      }

      // 2. Draw live animated #logo (#Vector_13) as "Tomas" merges into it
      if (heroLogoEl && heroLogoPath) {
        const csL = getComputedStyle(heroLogoEl);
        const opL = parseFloat(csL.opacity || '0');
        if (opL > 0.04) {
          ctx0.save();
          if (csL.transform && csL.transform !== 'none') {
            const mL = new DOMMatrix(csL.transform);
            ctx0.transform(mL.a, mL.b, mL.c, mL.d, mL.e, mL.f);
          } else {
            ctx0.translate(907, 481);
          }
          ctx0.globalAlpha = Math.min(1, opL * 1.2);
          ctx0.lineWidth = 30 * Math.min(1, 0.4 + opL * 0.6);
          ctx0.stroke(heroLogoPath);
          ctx0.fill(heroLogoPath);
          ctx0.restore();
        }
      }

      ctx0.restore();
    }

    drawHeroLiveCanvas(0);
    const sdfTex0 = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, sdfTex0);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, c0);

    let lastHeroSdfKey = -1;
    function syncHeroLiveSdfTexture(heroP) {
      const key = Math.round(Math.min(0.56, Math.max(0, heroP)) * 300);
      if (key === lastHeroSdfKey) return;
      lastHeroSdfKey = key;
      drawHeroLiveCanvas(heroP);
      gl.bindTexture(gl.TEXTURE_2D, sdfTex0);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, c0);
    }

    // Adaptive sculpted icon SDF resolution: 224 on mobile, 448 on desktop for faithful silhouettes & 3D relief
    const ICON_RES = isMobileTier ? 224 : 448;
    const ICON_INNER = Math.round(ICON_RES * 0.78);
    const ICON_PAD_SCALE = ICON_INNER / ICON_RES; // 0.78

    // Zero-cost 32x32 analytical fallback circle SDF (<0.1ms vs 3x 288x288 Chamfer loops!)
    function createFastFallbackCircleSdf() {
      const sz = 32;
      const out = new Uint8Array(sz * sz * 4);
      const c = (sz - 1) * 0.5;
      const r = sz * 0.30;
      for (let y = 0; y < sz; y++) {
        for (let x = 0; x < sz; x++) {
          const sd = Math.hypot(x - c, y - c) - r;
          const enc = Math.max(0, Math.min(255, Math.round((0.5 + sd / (2.0 * SDF_MAX_DIST)) * 255)));
          const o = (y * sz + x) * 4;
          out[o] = enc;
          out[o + 1] = 0;
          out[o + 2] = 0;
          out[o + 3] = 255;
        }
      }
      return createSdfTexture(gl, sz, sz, out);
    }
    const fallbackCircleTex = createFastFallbackCircleSdf();

    const shapes = [
      { tex: sdfTex0, padScale: [SDF0_PAD_X, SDF0_PAD_Y], texRes: SDF0_H },
      { tex: fallbackCircleTex, padScale: [ICON_PAD_SCALE, ICON_PAD_SCALE], texRes: 32 },
      { tex: fallbackCircleTex, padScale: [ICON_PAD_SCALE, ICON_PAD_SCALE], texRes: 32 },
      { tex: fallbackCircleTex, padScale: [ICON_PAD_SCALE, ICON_PAD_SCALE], texRes: 32 },
    ];

    // On-demand 3G & file://-safe loading (~74 KB inline WebP data URIs via morph-shapes.js):
    // Deferred until first scroll / navigation / interaction so initial Hero load on 3G/4G & Lighthouse
    // has 0 KB morph-shapes contention and 0 ms SDF TBT.
    const morphSources = [
      { idx: 1, key: 'about', src: 'morph_about.webp', fallback: 'about_base.svg' },
      { idx: 2, key: 'works', src: 'morph_works.webp', fallback: 'works_base.svg' },
      { idx: 3, key: 'contact', src: 'morph_contact.webp', fallback: 'contact_base.svg' },
    ];
    let morphShapesRequested = false;

    function loadNextMorphSource(step) {
      if (step >= morphSources.length) return;
      const { idx, key, src, fallback } = morphSources[step];
      const inlineUri = window.__MORPH_SHAPES__ && window.__MORPH_SHAPES__[key];
      const loadImg = (url, allowFallback) => {
        const img = new Image();
        img.decoding = 'async';
        img.onload = () => {
          try {
            const c = document.createElement('canvas');
            c.width = ICON_RES;
            c.height = ICON_RES;
            const ctx = c.getContext('2d');
            const offset = (ICON_RES - ICON_INNER) * 0.5;
            ctx.clearRect(0, 0, ICON_RES, ICON_RES);
            ctx.drawImage(img, offset, offset, ICON_INNER, ICON_INNER);
            computeSignedDistanceFieldFromCanvasAsync(c, SDF_MAX_DIST, true, (pixels) => {
              try {
                if (shapes[idx].tex !== fallbackCircleTex) {
                  gl.deleteTexture(shapes[idx].tex);
                }
                shapes[idx].tex = createSdfTexture(gl, ICON_RES, ICON_RES, pixels);
                shapes[idx].texRes = ICON_RES;
                requestMorphRender();
              } catch (_) { }
              setTimeout(() => loadNextMorphSource(step + 1), 16);
            });
          } catch (_) {
            setTimeout(() => loadNextMorphSource(step + 1), 16);
          }
        };
        img.onerror = () => {
          if (allowFallback && fallback) {
            loadImg(fallback, false);
          } else {
            setTimeout(() => loadNextMorphSource(step + 1), 16);
          }
        };
        img.src = url;
      };
      loadImg(inlineUri || src, true);
    }

    function ensureMorphShapesLoaded() {
      if (morphShapesRequested) return;
      morphShapesRequested = true;
      window.removeEventListener('scroll', onMorphShapesTrigger, { passive: true });
      window.removeEventListener('wheel', onMorphShapesTrigger, { passive: true });
      window.removeEventListener('touchstart', onMorphShapesTrigger, { passive: true });
      window.removeEventListener('keydown', onMorphShapesTrigger, { passive: true });

      if (window.__MORPH_SHAPES__) {
        loadNextMorphSource(0);
      } else {
        const shapesScript = document.createElement('script');
        shapesScript.src = 'morph-shapes.js';
        shapesScript.async = true;
        shapesScript.onload = () => loadNextMorphSource(0);
        shapesScript.onerror = () => loadNextMorphSource(0);
        (document.head || document.body).appendChild(shapesScript);
      }
    }

    function onMorphShapesTrigger() {
      ensureMorphShapesLoaded();
    }
    if (window.scrollY > 10) {
      ensureMorphShapesLoaded();
    } else {
      window.addEventListener('scroll', onMorphShapesTrigger, { passive: true, once: true });
      window.addEventListener('wheel', onMorphShapesTrigger, { passive: true, once: true });
      window.addEventListener('touchstart', onMorphShapesTrigger, { passive: true, once: true });
      window.addEventListener('keydown', onMorphShapesTrigger, { passive: true, once: true });
    }

    const uLoc = {
      uSdfA: gl.getUniformLocation(morphProg, 'uSdfA'),
      uSdfB: gl.getUniformLocation(morphProg, 'uSdfB'),
      uViewport: gl.getUniformLocation(morphProg, 'uViewport'),
      uTime: gl.getUniformLocation(morphProg, 'uTime'),
      uProgress: gl.getUniformLocation(morphProg, 'uProgress'),
      uGlassAlpha: gl.getUniformLocation(morphProg, 'uGlassAlpha'),
      uPosA: gl.getUniformLocation(morphProg, 'uPosA'),
      uSizeA: gl.getUniformLocation(morphProg, 'uSizeA'),
      uRotA: gl.getUniformLocation(morphProg, 'uRotA'),
      uTexPadScaleA: gl.getUniformLocation(morphProg, 'uTexPadScaleA'),
      uTexResA: gl.getUniformLocation(morphProg, 'uTexResA'),
      uAlphaModeA: gl.getUniformLocation(morphProg, 'uAlphaModeA'),
      uPosB: gl.getUniformLocation(morphProg, 'uPosB'),
      uSizeB: gl.getUniformLocation(morphProg, 'uSizeB'),
      uRotB: gl.getUniformLocation(morphProg, 'uRotB'),
      uTexPadScaleB: gl.getUniformLocation(morphProg, 'uTexPadScaleB'),
      uTexResB: gl.getUniformLocation(morphProg, 'uTexResB'),
      uCtrl1: gl.getUniformLocation(morphProg, 'uCtrl1'),
      uCtrl2: gl.getUniformLocation(morphProg, 'uCtrl2'),
      uWakePos: gl.getUniformLocation(morphProg, 'uWakePos[0]') || gl.getUniformLocation(morphProg, 'uWakePos'),
      uWakeVel: gl.getUniformLocation(morphProg, 'uWakeVel[0]') || gl.getUniformLocation(morphProg, 'uWakeVel'),
      uWakeTotal: gl.getUniformLocation(morphProg, 'uWakeTotal'),
      uWakeTime: gl.getUniformLocation(morphProg, 'uWakeTime'),
    };

    let canvasLeft = 0;
    let canvasTop = 0;
    let vpW = morphCanvas.clientWidth || window.innerWidth;
    let vpH = morphCanvas.clientHeight || window.innerHeight;
    let dpr = isMobileTier ? 1.0 : Math.min(window.devicePixelRatio || 1, 1.5);

    function syncCanvasSize() {
      // Measure live rendered CSS box (#liquid-morph-layer uses 100dvh on iOS Chrome/Safari,
      // which diverges from window.innerHeight as browser toolbars collapse/expand)
      const rect = morphCanvas.getBoundingClientRect();
      canvasLeft = rect.left || 0;
      canvasTop = rect.top || 0;
      vpW = rect.width || window.innerWidth;
      vpH = rect.height || window.innerHeight;
      dpr = (vpW <= 767 || isMobileTier) ? 1.0 : Math.min(window.devicePixelRatio || 1, 1.5);
      const targetW = Math.max(1, Math.round(vpW * dpr));
      const targetH = Math.max(1, Math.round(vpH * dpr));
      if (morphCanvas.width !== targetW || morphCanvas.height !== targetH) {
        morphCanvas.width = targetW;
        morphCanvas.height = targetH;
      }
    }
    syncCanvasSize();
    const onViewportSync = () => {
      syncCanvasSize();
      if (window.ScrollEngine && window.ScrollEngine.requestTick) {
        window.ScrollEngine.requestTick();
      } else {
        requestMorphRender();
      }
    };
    window.addEventListener('resize', onViewportSync, { passive: true });
    if (window.visualViewport) {
      window.visualViewport.addEventListener('resize', onViewportSync, { passive: true });
    }

    // Current transition state updated by app.js ScrollEngine
    const state = {
      active: false,
      shapeIdxA: 0,
      shapeIdxB: 1,
      progress: 0,
      glassAlpha: 0,
      posA: [vpW * 0.5, vpH * 0.5],
      sizeA: [300, 60],
      rotA: 0,
      posB: [vpW * 0.5, vpH * 0.5],
      sizeB: [200, 200],
      rotB: 0,
      ctrl1: [vpW * 0.5, vpH * 0.6],
      ctrl2: [vpW * 0.5, vpH * 0.4],
      heroP: 0,
    };

    // Interactive viscous wake pool (6 decaying nodes, zero idle rAF)
    const WAKE_COUNT = 6;
    const WAKE_ENERGY_EPS = 0.004;
    const WAKE_DECAY_RATE = 6.5;   // ~0.75-0.85s exponential recovery to < 0.004
    const WAKE_VEL_DAMP = 2.6;     // Viscous momentum carry
    const WAKE_SPRING_FREQ = 9.0;  // Elastic recoil oscillation frequency (rad/s)
    const wakeNodes = Array.from({ length: WAKE_COUNT }, () => ({
      x: 0,
      y: 0,
      vx: 0,
      vy: 0,
      radius: 68,
      energy: 0,
      age: 0,
    }));
    const wakePosBuf = new Float32Array(WAKE_COUNT * 4);
    const wakeVelBuf = new Float32Array(WAKE_COUNT * 4);
    let wakeCursor = 0;
    let wakeActive = false;
    let wakeTotalEnergy = 0;
    let wakeClock = 0;
    let lastWakeTick = 0;
    let lastInjectX = 0;
    let lastInjectY = 0;
    let lastInjectTime = 0;

    function isPointInRotatedBox(x, y, pos, size, rot, margin) {
      const dx = x - pos[0];
      const dy = y - pos[1];
      const c = Math.cos(-rot);
      const s = Math.sin(-rot);
      const lx = c * dx - s * dy;
      const ly = s * dx + c * dy;
      return Math.abs(lx) <= size[0] * 0.5 + margin && Math.abs(ly) <= size[1] * 0.5 + margin;
    }

    function evalBezier2D(t, p0, p1, p2, p3) {
      const u = 1 - t;
      const tt = t * t;
      const uu = u * u;
      return [
        uu * u * p0[0] + 3 * uu * t * p1[0] + 3 * u * tt * p2[0] + tt * t * p3[0],
        uu * u * p0[1] + 3 * uu * t * p1[1] + 3 * u * tt * p2[1] + tt * t * p3[1],
      ];
    }

    function isNearActiveGlass(x, y) {
      if (!state.active || state.glassAlpha < 0.05) return false;
      if (document.body.classList.contains('modal-is-open') || document.body.classList.contains('lightbox-is-open')) {
        return false;
      }
      const T = Math.max(0, Math.min(1, state.progress));
      const margin = vpW <= 767 ? 32 : 42;
      if (T < 0.56 && isPointInRotatedBox(x, y, state.posA, state.sizeA, state.rotA, margin)) {
        return true;
      }
      if (T > 0.32 && isPointInRotatedBox(x, y, state.posB, state.sizeB, state.rotB, margin)) {
        return true;
      }
      if (T > 0.04 && T < 0.84) {
        const ribbonMarginSq = (margin + 24) * (margin + 24);
        for (let k = 1; k <= 5; k++) {
          const pt = evalBezier2D(k / 6, state.posA, state.ctrl1, state.ctrl2, state.posB);
          const dx = x - pt[0];
          const dy = y - pt[1];
          if (dx * dx + dy * dy <= ribbonMarginSq) return true;
        }
      }
      return false;
    }

    function injectWake(x, y, vx, vy, strength, now) {
      const baseRadius = vpW <= 767 ? 54 : Math.max(68, Math.min(96, vpW * 0.068));
      const distSinceLast = Math.hypot(x - lastInjectX, y - lastInjectY);
      const timeSinceLast = now - lastInjectTime;
      const shouldAdvance = !wakeActive || distSinceLast >= (vpW <= 767 ? 20 : 28) || timeSinceLast >= 42;
      if (shouldAdvance) {
        wakeCursor = (wakeCursor + 1) % WAKE_COUNT;
        lastInjectX = x;
        lastInjectY = y;
        lastInjectTime = now;
      }
      const node = wakeNodes[wakeCursor];
      node.x = x;
      node.y = y;
      if (!shouldAdvance && node.energy > 0.1) {
        node.vx = node.vx * 0.35 + vx * 0.65;
        node.vy = node.vy * 0.35 + vy * 0.65;
        node.energy = Math.min(1.0, Math.max(node.energy, strength));
      } else {
        node.vx = vx;
        node.vy = vy;
        node.energy = Math.min(1.0, strength);
      }
      node.radius = baseRadius;
      node.age = 0;

      if (!wakeActive) {
        wakeActive = true;
        lastWakeTick = now;
      }
      requestMorphRender();
    }

    function stepWake(now) {
      if (!wakeActive) {
        wakeTotalEnergy = 0;
        return;
      }
      const dt = Math.max(0, Math.min(0.12, (now - lastWakeTick) * 0.001));
      lastWakeTick = now;
      wakeClock += dt;

      const energyDecay = Math.exp(-dt * WAKE_DECAY_RATE);
      const velDecay = Math.exp(-dt * WAKE_VEL_DAMP);
      const maxDisp = vpW <= 767 ? 28.0 : 38.0;

      let maxEn = 0;
      for (let i = 0; i < WAKE_COUNT; i++) {
        const node = wakeNodes[i];
        const o = i * 4;
        if (node.energy <= WAKE_ENERGY_EPS) {
          node.energy = 0;
          node.vx = 0;
          node.vy = 0;
          wakePosBuf[o] = 0;
          wakePosBuf[o + 1] = 0;
          wakePosBuf[o + 2] = 16;
          wakePosBuf[o + 3] = 0;
          wakeVelBuf[o] = 0;
          wakeVelBuf[o + 1] = 0;
          wakeVelBuf[o + 2] = 0;
          wakeVelBuf[o + 3] = 0;
          continue;
        }

        node.x += node.vx * dt * 0.14;
        node.y += node.vy * dt * 0.14;
        node.vx *= velDecay;
        node.vy *= velDecay;
        node.energy *= energyDecay;
        node.age += dt;

        if (node.energy <= WAKE_ENERGY_EPS) {
          node.energy = 0;
          node.vx = 0;
          node.vy = 0;
          wakePosBuf[o + 3] = 0;
          wakeVelBuf[o] = 0;
          wakeVelBuf[o + 1] = 0;
          wakeVelBuf[o + 2] = 0;
          wakeVelBuf[o + 3] = 0;
          continue;
        }

        if (node.energy > maxEn) maxEn = node.energy;

        const spd = Math.hypot(node.vx, node.vy);
        const elastic = Math.cos(node.age * WAKE_SPRING_FREQ) * node.energy;
        // Sublinear response so both relaxed sweeps (~250 px/s) and fast flicks deform fluidly
        const dispMag = spd > 0.1 ? (maxDisp * (spd / (spd + 360.0)) * elastic) : 0;
        const dx = spd > 0.1 ? (node.vx / spd) * dispMag : 0;
        const dy = spd > 0.1 ? (node.vy / spd) * dispMag : 0;
        const dLen = Math.abs(dispMag);

        wakePosBuf[o] = node.x;
        wakePosBuf[o + 1] = node.y;
        wakePosBuf[o + 2] = node.radius;
        wakePosBuf[o + 3] = node.energy;

        wakeVelBuf[o] = dx;
        wakeVelBuf[o + 1] = dy;
        wakeVelBuf[o + 2] = node.age;
        wakeVelBuf[o + 3] = Math.min(1.0, dLen / maxDisp);
      }

      wakeTotalEnergy = maxEn;
      if (maxEn <= WAKE_ENERGY_EPS) {
        wakeActive = false;
        wakeTotalEnergy = 0;
      }
    }

    let mousePrev = null;
    let touchPrev = null;
    let lastTouchEventMs = 0;

    function processSwipeMove(prev, x, y, now, isTouch) {
      if (!prev) {
        return { x, y, t: now };
      }
      const dx = x - prev.x;
      const dy = y - prev.y;
      const dist = Math.hypot(dx, dy);
      if (dist < 1.5) return prev;

      const dt = Math.max(0.012, Math.min(0.064, (now - prev.t) * 0.001));
      let hitX = x;
      let hitY = y;
      let hit = isNearActiveGlass(x, y);
      if (!hit && dist > 16) {
        const mx = prev.x + dx * 0.5;
        const my = prev.y + dy * 0.5;
        if (isNearActiveGlass(mx, my)) {
          hit = true;
          hitX = mx;
          hitY = my;
        }
      }
      if (hit) {
        const maxSpeed = isTouch ? 1350 : 1500;
        let vx = dx / dt;
        let vy = dy / dt;
        const spd = Math.hypot(vx, vy);
        if (spd > maxSpeed) {
          const s = maxSpeed / spd;
          vx *= s;
          vy *= s;
        }
        const strength = Math.min(1.0, Math.max(0.45, Math.min(spd, maxSpeed) / 750));
        injectWake(hitX, hitY, vx, vy, strength, now);
      }
      return { x, y, t: now };
    }

    function onPointerMove(e) {
      const now = performance.now();
      if (e.pointerType === 'touch' && now - lastTouchEventMs < 120) return;
      const x = e.clientX - canvasLeft;
      const y = e.clientY - canvasTop;
      mousePrev = processSwipeMove(mousePrev, x, y, now, e.pointerType === 'touch');
    }

    function onPointerLeave() {
      mousePrev = null;
    }

    function onTouchStart(e) {
      if (!e.touches || e.touches.length === 0) return;
      const now = performance.now();
      lastTouchEventMs = now;
      const t = e.touches[0];
      const x = t.clientX - canvasLeft;
      const y = t.clientY - canvasTop;
      touchPrev = { id: t.identifier, x, y, t: now };
      if (isNearActiveGlass(x, y)) {
        injectWake(x, y, 0, 0, 0.38, now);
      }
    }

    function onTouchMove(e) {
      if (!e.touches || e.touches.length === 0) return;
      const now = performance.now();
      lastTouchEventMs = now;
      let t = e.touches[0];
      if (touchPrev) {
        for (let i = 0; i < e.touches.length; i++) {
          if (e.touches[i].identifier === touchPrev.id) {
            t = e.touches[i];
            break;
          }
        }
      }
      const x = t.clientX - canvasLeft;
      const y = t.clientY - canvasTop;
      const next = processSwipeMove(touchPrev, x, y, now, true);
      touchPrev = { id: t.identifier, x: next.x, y: next.y, t: next.t };
    }

    function onTouchEnd(e) {
      lastTouchEventMs = performance.now();
      if (!e.touches || e.touches.length === 0) {
        touchPrev = null;
      } else if (touchPrev) {
        let stillActive = false;
        for (let i = 0; i < e.touches.length; i++) {
          if (e.touches[i].identifier === touchPrev.id) {
            stillActive = true;
            break;
          }
        }
        if (!stillActive) {
          const t = e.touches[0];
          touchPrev = { id: t.identifier, x: t.clientX - canvasLeft, y: t.clientY - canvasTop, t: lastTouchEventMs };
        }
      }
    }

    // Passive listeners only: never block mobile vertical scrolling
    window.addEventListener('pointermove', onPointerMove, { passive: true });
    window.addEventListener('pointerleave', onPointerLeave, { passive: true });
    window.addEventListener('touchstart', onTouchStart, { passive: true });
    window.addEventListener('touchmove', onTouchMove, { passive: true });
    window.addEventListener('touchend', onTouchEnd, { passive: true });
    window.addEventListener('touchcancel', onTouchEnd, { passive: true });

    let rafId = null;
    const startTime = performance.now();
    let scrollRenderTime = DEFAULTS.baseTime;

    function renderMorphFrame(fromScroll) {
      if (fromScroll && rafId) {
        cancelAnimationFrame(rafId);
        rafId = null;
      } else if (!fromScroll) {
        rafId = null;
      }
      if (!state.active || state.glassAlpha < 0.004) {
        wakeActive = false;
        wakeTotalEnergy = 0;
        if (morphCanvas.style.visibility !== 'hidden') {
          gl.clearColor(0, 0, 0, 0);
          gl.clear(gl.COLOR_BUFFER_BIT);
          morphCanvas.style.visibility = 'hidden';
        }
        return;
      }
      if (morphCanvas.style.visibility === 'hidden') {
        morphCanvas.style.visibility = 'visible';
      }
      syncCanvasSize();
      const now = performance.now();
      stepWake(now);
      if (fromScroll) {
        scrollRenderTime = DEFAULTS.baseTime + (now - startTime) * 0.001;
      }

      gl.viewport(0, 0, morphCanvas.width, morphCanvas.height);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);

      const shapeA = shapes[state.shapeIdxA] || shapes[0];
      const shapeB = shapes[state.shapeIdxB] || shapes[1];

      gl.useProgram(morphProg);

      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, shapeA.tex);
      gl.uniform1i(uLoc.uSdfA, 0);

      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, shapeB.tex);
      gl.uniform1i(uLoc.uSdfB, 1);

      gl.uniform2f(uLoc.uViewport, vpW, vpH);
      gl.uniform1f(uLoc.uTime, scrollRenderTime);
      gl.uniform1f(uLoc.uProgress, state.progress);
      gl.uniform1f(uLoc.uGlassAlpha, state.glassAlpha);

      gl.uniform2f(uLoc.uPosA, state.posA[0], state.posA[1]);
      gl.uniform2f(uLoc.uSizeA, state.sizeA[0], state.sizeA[1]);
      gl.uniform1f(uLoc.uRotA, state.rotA);
      gl.uniform2f(uLoc.uTexPadScaleA, shapeA.padScale[0], shapeA.padScale[1]);
      gl.uniform1f(uLoc.uTexResA, shapeA.texRes);
      gl.uniform1f(uLoc.uAlphaModeA, state.shapeIdxA === 0 ? 1.0 : 0.0);

      gl.uniform2f(uLoc.uPosB, state.posB[0], state.posB[1]);
      gl.uniform2f(uLoc.uSizeB, state.sizeB[0], state.sizeB[1]);
      gl.uniform1f(uLoc.uRotB, state.rotB);
      gl.uniform2f(uLoc.uTexPadScaleB, shapeB.padScale[0], shapeB.padScale[1]);
      gl.uniform1f(uLoc.uTexResB, shapeB.texRes);

      gl.uniform2f(uLoc.uCtrl1, state.ctrl1[0], state.ctrl1[1]);
      gl.uniform2f(uLoc.uCtrl2, state.ctrl2[0], state.ctrl2[1]);

      if (uLoc.uWakePos) gl.uniform4fv(uLoc.uWakePos, wakePosBuf);
      if (uLoc.uWakeVel) gl.uniform4fv(uLoc.uWakeVel, wakeVelBuf);
      if (uLoc.uWakeTotal) gl.uniform1f(uLoc.uWakeTotal, wakeTotalEnergy);
      if (uLoc.uWakeTime) gl.uniform1f(uLoc.uWakeTime, wakeClock);

      gl.drawArrays(gl.TRIANGLES, 0, 6);

      if (wakeActive) {
        requestMorphRender();
      }
    }

    function requestMorphRender() {
      if (!rafId) {
        rafId = requestAnimationFrame(() => renderMorphFrame(false));
      }
    }

    window.heroBubbleInstance = {
      setScrollProgress() {
        // Legacy hook kept for compatibility; full state is driven by updateLiquidMorph
      },
      updateLiquidMorph(nextState) {
        Object.assign(state, nextState);
        if (state.progress > 0.01 || state.shapeIdxA > 0 || state.shapeIdxB > 1) {
          ensureMorphShapesLoaded();
        }
        // Single unified HD WebGL2 liquid glass from scrollY = 0 through all sections (legacy #Union bake removed)
        if (state.active && state.shapeIdxA === 0 && typeof state.heroP === 'number') {
          syncHeroLiveSdfTexture(state.heroP);
        }
        renderMorphFrame(true);
      },
      render() {
        renderMorphFrame(false);
      },
    };
    document.body.classList.add('liquid-glass-active');
    if (window.ScrollEngine && window.ScrollEngine.requestTick) {
      window.ScrollEngine.requestTick();
    }
  }

  // Lighthouse 90+ Guardrail: defer WebGL2 initialization until after first paint / idle (or first scroll/touch)
  function scheduleHeroBubbleInit() {
    if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      return;
    }
    let started = false;
    const run = () => {
      if (started) return;
      started = true;
      window.removeEventListener('scroll', run, { passive: true });
      window.removeEventListener('touchstart', run, { passive: true });
      initHeroBubble();
    };
    window.addEventListener('scroll', run, { passive: true, once: true });
    window.addEventListener('touchstart', run, { passive: true, once: true });
    if ('requestIdleCallback' in window) {
      requestIdleCallback(run, { timeout: 250 });
    } else {
      requestAnimationFrame(() => setTimeout(run, 0));
    }
  }

  if (document.readyState === 'complete') {
    scheduleHeroBubbleInit();
  } else {
    window.addEventListener('load', scheduleHeroBubbleInit, { once: true });
  }
})();
