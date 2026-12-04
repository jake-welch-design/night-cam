const VERT_QUAD = `
precision highp float;
attribute vec3 aPosition;
void main() {
  gl_Position = vec4(aPosition.xy * 2.0 - 1.0, 0.0, 1.0);
}
`;

const FRAG_HEAD = `
precision highp float;
uniform vec2 uResolution;
`;

// Pass 1: Aspect-correct crop, optical zoom (for 2x / 8x sensor crops), and Catmull-Rom bicubic sampling
const FRAG_SOURCE =
  FRAG_HEAD +
  `
uniform sampler2D uTex;
uniform vec2 uSrcSize;
uniform float uMirror;
uniform float uFlipY;
uniform float uZoom;

vec3 sampleBicubic(sampler2D tex, vec2 uv, vec2 texSize) {
  vec2 pixel = uv * texSize - 0.5;
  vec2 f = fract(pixel);
  vec2 base = (floor(pixel) + 0.5) / texSize;
  vec2 texel = 1.0 / texSize;

  vec2 w0 = f * (-0.5 + f * (1.0 - 0.5 * f));
  vec2 w1 = 1.0 + f * f * (-2.5 + 1.5 * f);
  vec2 w2 = f * (0.5 + f * (2.0 - 1.5 * f));
  vec2 w3 = f * f * (-0.5 + 0.5 * f);

  vec2 g0 = w0 + w1;
  vec2 g1 = w2 + w3;
  vec2 h0 = (w1 / max(g0, vec2(0.0001))) - 1.0;
  vec2 h1 = (w3 / max(g1, vec2(0.0001))) + 1.0;

  vec2 uv00 = clamp(base + vec2(h0.x, h0.y) * texel, vec2(0.001), vec2(0.999));
  vec2 uv10 = clamp(base + vec2(h1.x, h0.y) * texel, vec2(0.001), vec2(0.999));
  vec2 uv01 = clamp(base + vec2(h0.x, h1.y) * texel, vec2(0.001), vec2(0.999));
  vec2 uv11 = clamp(base + vec2(h1.x, h1.y) * texel, vec2(0.001), vec2(0.999));

  vec3 c00 = texture2D(tex, uv00).rgb;
  vec3 c10 = texture2D(tex, uv10).rgb;
  vec3 c01 = texture2D(tex, uv01).rgb;
  vec3 c11 = texture2D(tex, uv11).rgb;

  vec3 row0 = c00 * g0.x + c10 * g1.x;
  vec3 row1 = c01 * g0.x + c11 * g1.x;
  return max(row0 * g0.y + row1 * g1.y, vec3(0.0));
}

void main() {
  vec2 uv = gl_FragCoord.xy / uResolution;

  float srcAspect = uSrcSize.x / max(uSrcSize.y, 1.0);
  float dstAspect = uResolution.x / max(uResolution.y, 1.0);
  vec2 scale = vec2(1.0);
  if (srcAspect > dstAspect) {
    scale.x = dstAspect / srcAspect;
  } else {
    scale.y = srcAspect / dstAspect;
  }

  float zoom = max(uZoom, 1.0);
  vec2 tuv = (uv - 0.5) * (scale / zoom) + 0.5;

  if (uMirror > 0.5) tuv.x = 1.0 - tuv.x;
  if (uFlipY > 0.5) tuv.y = 1.0 - tuv.y;

  tuv = clamp(tuv, vec2(0.001), vec2(0.999));
  vec3 col = sampleBicubic(uTex, tuv, max(uSrcSize, vec2(2.0)));
  gl_FragColor = vec4(col, 1.0);
}
`;

// Box downsample pass
const FRAG_DOWN =
  FRAG_HEAD +
  `
uniform sampler2D uTex;
uniform vec2 uSrcTexel;

void main() {
  vec2 uv = gl_FragCoord.xy / uResolution;
  vec3 c = texture2D(uTex, uv + uSrcTexel * vec2(-0.5, -0.5)).rgb;
  c += texture2D(uTex, uv + uSrcTexel * vec2( 0.5, -0.5)).rgb;
  c += texture2D(uTex, uv + uSrcTexel * vec2(-0.5,  0.5)).rgb;
  c += texture2D(uTex, uv + uSrcTexel * vec2( 0.5,  0.5)).rgb;
  gl_FragColor = vec4(c * 0.25, 1.0);
}
`;

// Physical remjet-free halation & night mist extraction:
// Responds strongly to incandescent/white lights AND saturated neon (red/amber/cyan)
// while keeping midtones completely halation-free for maximum crispness.
const FRAG_HALATION_SEED =
  FRAG_HEAD +
  `
uniform sampler2D uTex;
uniform vec2 uSrcTexel;
uniform float uThreshold;
uniform float uKnee;

vec3 fetch4(vec2 uv) {
  vec3 c = texture2D(uTex, uv + uSrcTexel * vec2(-0.5, -0.5)).rgb;
  c += texture2D(uTex, uv + uSrcTexel * vec2( 0.5, -0.5)).rgb;
  c += texture2D(uTex, uv + uSrcTexel * vec2(-0.5,  0.5)).rgb;
  c += texture2D(uTex, uv + uSrcTexel * vec2( 0.5,  0.5)).rgb;
  return c * 0.25;
}

void main() {
  vec2 uv = gl_FragCoord.xy / uResolution;
  vec3 c = fetch4(uv);

  float luma = dot(c, vec3(0.2126, 0.7152, 0.0722));
  float peak = max(c.r, max(c.g, c.b));
  float warmEnergy = c.r * 0.64 + c.g * 0.28 + c.b * 0.08;
  float energy = max(luma, max(warmEnergy * 1.08, peak * 0.90));

  float knee = max(uKnee, 0.0001);
  float soft = clamp(energy - uThreshold + knee, 0.0, 2.0 * knee);
  soft = (soft * soft) / (4.0 * knee);
  float baseContrib = max(soft, energy - uThreshold);

  // Non-linear highlight punch so real light sources (bulbs, neon, brake lights) bloom vividly
  float hotHighlight = pow(clamp((energy - uThreshold) / max(1.0 - uThreshold, 0.05), 0.0, 1.0), 1.45);
  float contrib = baseContrib * 2.25 + hotHighlight * 0.85;

  // R = primary remjet backscatter energy (strongest on white, warm tungsten, and red neon)
  // G = tight inner amber-orange transition collar
  // B = cool cyan/teal atmospheric mist for fluorescent night canopies
  float redBias = 0.68 + 0.58 * (c.r / max(peak, 0.001));
  float warmCore = 0.42 + 0.45 * ((c.r + c.g * 0.5) / max(peak, 0.001));
  float coolRatio = clamp((c.b * 0.58 + c.g * 0.42 - c.r * 0.50) / max(peak, 0.001), 0.0, 1.0);

  gl_FragColor = vec4(
    contrib * redBias,
    contrib * warmCore,
    contrib * 0.65 * coolRatio,
    1.0
  );
}
`;

// 9-tap separable Gaussian blur
const FRAG_BLUR =
  FRAG_HEAD +
  `
uniform sampler2D uTex;
uniform vec2 uDir;

void main() {
  vec2 uv = gl_FragCoord.xy / uResolution;
  vec3 c = texture2D(uTex, uv).rgb * 0.1964825501511404;
  c += (texture2D(uTex, uv + uDir * 1.411764705882353).rgb +
        texture2D(uTex, uv - uDir * 1.411764705882353).rgb) * 0.2969069646728344;
  c += (texture2D(uTex, uv + uDir * 3.2941176470588234).rgb +
        texture2D(uTex, uv - uDir * 3.2941176470588234).rgb) * 0.09447039785044732;
  c += (texture2D(uTex, uv + uDir * 5.176470588235294).rgb +
        texture2D(uTex, uv - uDir * 5.176470588235294).rgb) * 0.010381362401148057;
  gl_FragColor = vec4(c, 1.0);
}
`;

// Final pass: High-acutance lab scanner sharpening, CineStill 800T x Portra 800 night color grade,
// rich obsidian film toe, crimson-vermilion halation with creamy white cores, and fine 35mm grain.
const FRAG_COMPOSITE =
  FRAG_HEAD +
  `
uniform sampler2D uSrc;
uniform sampler2D uLocalAvg;
uniform sampler2D uHalNear;
uniform sampler2D uHalMid;
uniform sampler2D uHalWide;
uniform sampler2D uHalAtmos;

uniform float uHalation;
uniform float uCrispness;
uniform float uWarmth;
uniform float uGrain;
uniform float uFlash;
uniform float uTime;

float getLuma(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

// High-contrast nocturnal film S-curve:
// Crushes murky gray phone-camera night skies into glossy obsidian blacks
// while preserving midtone street detail and rolling off highlights smoothly.
vec3 filmicCurve(vec3 x) {
  x = max(x - 0.028, vec3(0.0)) * 1.035;
  vec3 num = x * (x * 2.85 + 0.018);
  vec3 den = x * (x * 2.55 + 0.56) + 0.088;
  return clamp(num / den, 0.0, 1.0);
}

void main() {
  vec2 uv = gl_FragCoord.xy / uResolution;
  vec2 texel = 1.0 / uResolution;
  vec2 centered = uv - 0.5;
  float r = length(centered);

  // 1. Noritsu/Frontier lab-scanner optical acutance (luminance-only so dark chroma noise stays silky)
  vec3 base = texture2D(uSrc, uv).rgb;
  vec3 n = texture2D(uSrc, uv + vec2(0.0, texel.y)).rgb;
  vec3 s = texture2D(uSrc, uv - vec2(0.0, texel.y)).rgb;
  vec3 e = texture2D(uSrc, uv + vec2(texel.x, 0.0)).rgb;
  vec3 w = texture2D(uSrc, uv - vec2(texel.x, 0.0)).rgb;
  vec3 ne = texture2D(uSrc, uv + texel * 0.85).rgb;
  vec3 nw = texture2D(uSrc, uv + vec2(-texel.x, texel.y) * 0.85).rgb;
  vec3 se = texture2D(uSrc, uv + vec2(texel.x, -texel.y) * 0.85).rgb;
  vec3 sw = texture2D(uSrc, uv - texel * 0.85).rgb;

  float baseLuma = getLuma(base);
  float ringLuma = (getLuma(n) + getLuma(s) + getLuma(e) + getLuma(w)) * 0.16 +
                   (getLuma(ne) + getLuma(nw) + getLuma(se) + getLuma(sw)) * 0.09;
  float fineDetail = baseLuma - ringLuma;

  float sharpMask = smoothstep(0.045, 0.16, baseLuma) * (1.0 - smoothstep(0.86, 0.99, baseLuma));
  vec3 localAvg = texture2D(uLocalAvg, uv).rgb;
  float localDetail = baseLuma - getLuma(localAvg);
  float clarityMask = smoothstep(0.05, 0.20, baseLuma) * (1.0 - smoothstep(0.80, 0.96, baseLuma));

  float lumaBoost = (fineDetail * 0.88 * sharpMask + localDetail * 0.28 * clarityMask) * uCrispness;
  vec3 col = clamp(base + vec3(lumaBoost), 0.0, 1.0);

  // 2. CineStill 800T x Portra 800 Spectral Crosstalk Matrix
  mat3 filmMatrix = mat3(
     1.075, -0.036, -0.026,
    -0.026,  1.028,  0.040,
    -0.046,  0.058,  1.022
  );
  col = max(filmMatrix * col, vec3(0.0));

  float luma = getLuma(col);
  // Portra warm midtone & skin protection (golden-amber warmth under street/shop lights)
  float isWarm = clamp((col.r - col.b) * 2.2, 0.0, 1.0) * smoothstep(0.08, 0.36, luma);
  col += vec3(0.020, 0.008, -0.012) * isWarm * uWarmth;

  // Cyan/emerald-teal shift on cool fluorescent & LED lights (HUZAR canopy / storefront look)
  float isCool = clamp((col.b + col.g * 0.55 - col.r * 1.1) * 1.8, 0.0, 1.0);
  col += vec3(-0.028, 0.026, 0.022) * isCool;

  // 3. Apply deep nocturnal film S-curve
  col = filmicCurve(col);

  // 4. Tungsten Shadow & Cool Pavement Split-Tone
  // Strictly vanishes in deep blacks (<0.02) so night skies & black cars stay rich jet-black
  float gradedLuma = getLuma(col);
  float shadowBand = smoothstep(0.022, 0.11, gradedLuma) * (1.0 - smoothstep(0.18, 0.50, gradedLuma));
  shadowBand *= (1.0 - isWarm * 0.70);
  col += vec3(-0.018, 0.012, 0.026) * shadowBand;

  // Color vibrancy boost in midtones with gentle roll-off in extreme highlights
  float postLuma = getLuma(col);
  float satCurve = mix(1.15, 0.95, smoothstep(0.45, 0.92, postLuma));
  col = mix(vec3(postLuma), col, satCurve);

  // 5. Multi-Scale Physical Crimson-Vermilion Red Halation
  vec3 hNear = texture2D(uHalNear, uv).rgb;
  vec3 hMid = texture2D(uHalMid, uv).rgb;
  vec3 hWide = texture2D(uHalWide, uv).rgb;
  vec3 hAtmos = texture2D(uHalAtmos, uv).rgb;

  vec3 halationLight = vec3(0.0);
  // Tight neon/chrome collar: fiery vermilion-orange right on the light boundary
  halationLight += vec3(1.00, 0.18, 0.028) * hNear.r * 0.82;
  halationLight += vec3(1.00, 0.42, 0.10)  * hNear.g * 0.22;
  // Classic CineStill 800T mid-radius crimson-red halation
  halationLight += vec3(1.00, 0.095, 0.018) * hMid.r * 1.25;
  halationLight += vec3(1.00, 0.26, 0.045)  * hMid.g * 0.14;
  // Wide deep red emulsion scatter into dark night surroundings
  halationLight += vec3(0.96, 0.060, 0.014) * hWide.r * 1.12;
  // Atmospheric night mist (crimson point-light scatter + turquoise mist on cool fluorescent canopies)
  halationLight += vec3(0.88, 0.050, 0.016) * hAtmos.r * 0.72;
  halationLight += vec3(0.04, 0.52, 0.62)   * hAtmos.b * 0.75;

  halationLight *= uHalation;

  // Photochemical exposure blend: vivid red-vermilion halo around lights while keeping
  // bright white neon letters & headlight filaments creamy incandescent white at their core!
  vec3 halationSoft = 1.0 - exp(-halationLight * 1.25);
  float whiteCore = smoothstep(0.74, 0.97, min(col.r, min(col.g, col.b)));
  float coreProtect = 1.0 - whiteCore * 0.72;
  col = 1.0 - (1.0 - col) * (1.0 - halationSoft * coreProtect);

  // Warm incandescent cream highlight core
  float specCore = smoothstep(0.82, 0.995, getLuma(col));
  col = mix(col, vec3(1.0, 0.975, 0.925), specCore * 0.25);

  // 6. Natural 35mm Lens Vignette
  col *= 1.0 - smoothstep(0.38, 1.02, r) * 0.28;

  // 7. Ultra-Fine 35mm 800-Speed Film Grain (clean in deep blacks & specular cores)
  vec2 grainCoord = floor(gl_FragCoord.xy * 0.85) + vec2(uTime * 17.3, uTime * 31.7);
  float g1 = fract(sin(dot(grainCoord, vec2(12.9898, 78.233))) * 43758.5453);
  float g2 = fract(sin(dot(grainCoord + vec2(41.2, 19.7), vec2(39.346, 11.135))) * 24634.6345);
  float gChroma = fract(sin(dot(grainCoord, vec2(93.989, 67.345))) * 19283.4729) - 0.5;
  float triGrain = (g1 + g2 - 1.0);
  float finalLuma = getLuma(col);
  float grainWeight = smoothstep(0.025, 0.18, finalLuma) * (1.0 - smoothstep(0.72, 0.98, finalLuma));
  col += (vec3(triGrain) + vec3(gChroma * 0.22, -gChroma * 0.10, -gChroma * 0.18)) * uGrain * grainWeight;

  // Shutter flash
  col = mix(clamp(col, 0.0, 1.0), vec3(1.0, 0.97, 0.94), uFlash);

  gl_FragColor = vec4(clamp(col, 0.0, 1.0), 1.0);
}
`;
