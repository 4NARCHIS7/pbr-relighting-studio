#version 300 es
precision highp float;

in vec2 vUv;
out vec4 fragColor;

// HDR Multi-Pass Buffers
uniform sampler2D uHdrTex;
uniform sampler2D uBounceTex;
uniform sampler2D uVolTex;
uniform sampler2D uBloomTex;
uniform sampler2D uShadowTex;

// Direct PBR Maps + Original Input Photo for Studio VFX Breakdown
uniform sampler2D uAlbedoMap;
uniform sampler2D uNormalMap;
uniform sampler2D uDepthMap;
uniform sampler2D uMetallicMap;
uniform sampler2D uRoughnessMap;
uniform sampler2D uTransmissionMap;
uniform sampler2D uEmissionMap;
uniform sampler2D uOriginalMap;

uniform float uAspect;
uniform float uDepthScale;
uniform float uFlipNormalX;
uniform float uFlipNormalY;
uniform float uNormalStrength;

// Post-FX strengths & Cinema 2D Optics (100% 2.5D-safe zoom/vignette/exposure)
uniform float uBounceStrength;
uniform float uBloomStrength;
uniform float uGrainStrength;
uniform float uExposure;
uniform float uVignette;
uniform float uCamZoom;
uniform vec2 uCamCenter;
uniform int uDebugMode;
uniform float uHdrDecodeScale; // 1.0 for RGBA16F, 4.0 for RGBA8 fallback

// Studio Dual-Layer Vertical Scanner (supports both Director's Cut & manual Breakdown Wipe!)
// Layer IDs:
//   0=Final HDR PBR, 1=Original Photo, 2=Albedo, 3=Normal, 4=Studio Depth,
//   5=Roughness, 6=Metallic, 7=Transmission, 8=Live Shadows+Caustics, 9=Emission,
//   10=Metallic + Roughness (combined material pass)
uniform int uLayerLeft;
uniform int uLayerRight;
uniform float uSplitPos;       // 0.0 .. 1.0 in screen X
uniform float uSplitActive;    // 0.0 = full screen uLayerLeft, 1.0 = dual-layer vertical wipe
uniform float uSplitDir;       // +1.0 (L->R) or -1.0 (R->L) for trailing optical sheen

// Static multi-column views: each side of the wipe can hold up to 3 layers cut in screen X.
// Column 1 = uLayerLeft/uLayerRight, columns 2 & 3 = *Extra. Cuts of (2.0, 2.0) = single layer.
uniform ivec2 uLeftExtra;
uniform vec2 uLeftCuts;
uniform ivec2 uRightExtra;
uniform vec2 uRightCuts;

// Optical cross-dissolve into another layer (replaces the old near-black blackout)
uniform int uBlendLayer;
uniform float uBlendAmt;

// Optional Baked-In Minimalist Light Gizmo (uses real depth map & zoom projection!)
uniform float uGizmoAlpha;
uniform vec3 uLightPos;
uniform vec3 uLightColor;

const float TWO_PI = 6.28318530718;

vec3 srgbToLinear(vec3 c) {
  return pow(max(c, vec3(0.0)), vec3(2.2));
}

vec3 linearToSrgb(vec3 c) {
  return pow(max(c, vec3(1e-6)), vec3(1.0 / 2.2));
}

// ACES Filmic Tone Mapping (Krzysztof Narkowicz)
vec3 acesFilm(vec3 x) {
  const float a = 2.51;
  const float b = 0.03;
  const float c = 2.43;
  const float d = 0.59;
  const float e = 0.14;
  return clamp((x * (a * x + b)) / (x * (c * x + d) + e), 0.0, 1.0);
}

float interleavedGradientNoise(vec2 fragCoord) {
  vec3 magic = vec3(0.06711056, 0.00583715, 52.9829189);
  return fract(magic.z * fract(dot(fragCoord, magic.xy)));
}

vec3 decodeNormal(vec3 rawRgb) {
  vec3 n = rawRgb * 2.0 - 1.0;
  if (uFlipNormalX > 0.5) n.x = -n.x;
  if (uFlipNormalY > 0.5) n.y = -n.y;
  n.xy *= uNormalStrength;
  n.z = max(n.z, 0.015);
  return normalize(n);
}

// 1-Bounce Screen-Space Color Bleed (10 Vogel taps on pre-blurred low-res bounce buffer)
vec3 computeColorBleed(vec2 uv, vec3 N, float fragZ, vec3 albedo, float metallic, float ign) {
  if (uBounceStrength <= 0.002 || metallic > 0.98) {
    return vec3(0.0);
  }
  vec3 bounceAccum = vec3(0.0);
  float weightSum = 0.001;
  float rot = ign * TWO_PI;

  for (int i = 0; i < 10; i++) {
    float r = 0.035 + 0.135 * sqrt((float(i) + 0.5) / 10.0);
    float theta = float(i) * 2.39996323 + rot;
    vec2 dir2 = vec2(cos(theta) / max(uAspect, 0.25), sin(theta));
    vec2 sUv = clamp(uv + dir2 * r, vec2(0.002), vec2(0.998));

    float sZ = textureLod(uDepthMap, sUv, 0.0).r * uDepthScale;
    vec3 dPos = vec3((sUv.x - uv.x) * uAspect, sUv.y - uv.y, sZ - fragZ);
    float dist2 = dot(dPos, dPos);
    vec3 toSample = dPos / max(sqrt(dist2), 1e-4);

    float facing = max(dot(N, toSample), 0.0) * 0.75 + 0.25;
    float falloff = 1.0 / (1.0 + dist2 * 22.0);
    float w = facing * falloff;

    bounceAccum += texture(uBounceTex, sUv).rgb * w;
    weightSum += w;
  }

  vec3 indirectIrradiance = bounceAccum / weightSum;
  return (1.0 - metallic) * albedo * indirectIrradiance * uBounceStrength * 0.55;
}

// Clean Studio AOV Layer Sampler (pure, unmixed maps — zero rainbow clutter!)
vec3 sampleLayer(int id, vec2 uv, vec3 beautySrgb, vec3 N) {
  if (id == 0) return beautySrgb;
  if (id == 1) return texture(uOriginalMap, uv).rgb;
  if (id == 2) return texture(uAlbedoMap, uv).rgb;
  if (id == 3) return N * 0.5 + 0.5;
  if (id == 4) {
    // Studio Z-Depth with crisp contrast & subtle 7% topographic isolines
    float d = texture(uDepthMap, uv).r;
    float remapped = smoothstep(0.015, 0.965, d);
    float iso = 1.0 - smoothstep(0.0, 0.045, abs(fract(d * 20.0) - 0.5));
    vec3 coolDepth = vec3(remapped * 0.94, remapped * 0.96, remapped);
    return mix(coolDepth, vec3(1.0), iso * 0.07);
  }
  if (id == 5) return vec3(texture(uRoughnessMap, uv).r);
  if (id == 6) {
    // Pure Metallic AOV (highlights white Bialetti aluminum with crisp black cut-out logo!)
    float m = texture(uMetallicMap, uv).r;
    float ghost = dot(texture(uAlbedoMap, uv).rgb, vec3(0.299, 0.587, 0.114)) * 0.06;
    return clamp(vec3(ghost) + vec3(m), 0.0, 1.0);
  }
  if (id == 7) {
    // Pure Transmission AOV (sheer linen Beer-Lambert folds + amber tea glass!)
    // Ghost lifted so opaque areas stay readable after social-media H.264 (no black mush)
    vec3 t = texture(uTransmissionMap, uv).rgb;
    float lum = dot(texture(uAlbedoMap, uv).rgb, vec3(0.299, 0.587, 0.114));
    vec3 ghost = vec3(0.07, 0.08, 0.10) * (0.30 + lum * 0.80);
    return clamp(ghost + t * 1.08, 0.0, 1.0);
  }
  if (id == 8) {
    // LIVE Raymarched Colored Shadows + Fluted-Glass Caustics MRT Buffer!
    // Studio slate-matte exposure (~0.42 linear -> calm warm gray, NO #FFFFFF flashbang!)
    // while boosting chromatic amber glass caustics so refracted tea light pops vividly.
    vec4 sh = texture(uShadowTex, uv);
    float lum = dot(texture(uAlbedoMap, uv).rgb, vec3(0.299, 0.587, 0.114));
    float ao = mix(0.45, 1.0, sh.a);
    vec3 clayBase = vec3(0.36, 0.35, 0.34) * mix(0.82, 1.08, lum);
    float shMax = max(sh.r, max(sh.g, sh.b));
    float shMin = min(sh.r, min(sh.g, sh.b));
    float causticChroma = clamp((shMax - shMin) * 1.8, 0.0, 1.5);
    vec3 shadowMatte = sh.rgb * clayBase * ao;
    vec3 causticGlow = vec3(1.15, 0.48, 0.10) * causticChroma * 0.72;
    return linearToSrgb(acesFilm(shadowMatte + causticGlow));
  }
  if (id == 9) {
    // Pure Emission AOV (Chekhov's Gun: pitch-black room, ONLY dead lamp dome glows warm!)
    // Cobalt "midnight blueprint" ghost keeps the room readable (RGB ~25..60) instead of 96% black
    vec3 e = texture(uEmissionMap, uv).rgb;
    float lum = dot(texture(uAlbedoMap, uv).rgb, vec3(0.299, 0.587, 0.114));
    vec3 blueGhost = vec3(0.075, 0.115, 0.195) * (0.35 + lum * 0.85);
    return clamp(blueGhost + e * 1.18, 0.0, 1.0);
  }
  if (id == 10) {
    // Metallic + Roughness in one pass: roughness as contrasty grayscale,
    // metal tinted cold silver-cyan (Bialetti + spoon pop, logo cut-out stays untinted)
    float r = pow(texture(uRoughnessMap, uv).r, 0.85);
    float m = texture(uMetallicMap, uv).r;
    vec3 metalTint = vec3(0.76, 0.89, 1.0) * (0.70 + 0.30 * r);
    return clamp(mix(vec3(r), metalTint, m), 0.0, 1.0);
  }
  return beautySrgb;
}

// Which layer a static multi-column view shows at screen X
int viewLayer(int primary, ivec2 extra, vec2 cuts, float x) {
  if (x < cuts.x) return primary;
  if (x < cuts.y) return extra.x;
  return extra.y;
}

bool viewUsesBeauty(int primary, ivec2 extra, vec2 cuts) {
  return primary == 0 || (cuts.x < 1.5 && extra.x == 0) || (cuts.y < 1.5 && extra.y == 0);
}

// Thin warm divider between static columns of a view
float columnDivider(vec2 cuts, float x) {
  float d = min(abs(x - cuts.x), abs(x - cuts.y));
  return 1.0 - smoothstep(0.0004, 0.0011, d);
}

void main() {
  // Pass-through for standalone manual debug views (1..9)
  if (uDebugMode > 0) {
    fragColor = vec4(texture(uHdrTex, vUv).rgb, 1.0);
    return;
  }

  // Pure 2D camera push-in zoom applied identically to ALL layers (zero 2.5D artifacts!)
  vec2 uv = clamp((vUv - uCamCenter) / max(uCamZoom, 0.5) + uCamCenter, vec2(0.0005), vec2(0.9995));

  float ign = interleavedGradientNoise(gl_FragCoord.xy);
  vec3 albedo = srgbToLinear(texture(uAlbedoMap, uv).rgb);
  vec3 N = decodeNormal(texture(uNormalMap, uv).rgb);
  float fragZ = texture(uDepthMap, uv).r * uDepthScale;
  float metallic = texture(uMetallicMap, uv).r;

  // 1. Evaluate Beauty HDR PBR only when needed by left or right split layer
  bool needBeauty = viewUsesBeauty(uLayerLeft, uLeftExtra, uLeftCuts) ||
                    (uSplitActive > 0.5 && viewUsesBeauty(uLayerRight, uRightExtra, uRightCuts)) ||
                    (uBlendAmt > 0.001 && uBlendLayer == 0);
  vec3 beautySrgb = vec3(0.0);
  if (needBeauty) {
    vec3 hdr = texture(uHdrTex, uv).rgb * uHdrDecodeScale;
    vec3 bleed = computeColorBleed(uv, N, fragZ, albedo, metallic, ign) * uHdrDecodeScale;
    vec3 vol = texture(uVolTex, uv).rgb * uHdrDecodeScale;
    vec3 bloom = texture(uBloomTex, uv).rgb * uHdrDecodeScale * uBloomStrength;

    vec3 totalLinear = (hdr + bleed + vol + bloom) * uExposure;

    // Gentle optical vignette strictly on Beauty (keeps Original & AOVs 100% pure!)
    vec2 vc = (vUv - 0.5) * vec2(uAspect * 0.78, 1.0);
    float vig = 1.0 - clamp(dot(vc, vc) * uVignette, 0.0, 0.38);
    totalLinear *= vig;

    vec3 mapped = acesFilm(clamp(totalLinear, vec3(0.0), vec3(60000.0)));
    beautySrgb = linearToSrgb(mapped);
    float grain = (ign - 0.5) * (uGrainStrength / 255.0);
    beautySrgb = clamp(beautySrgb + vec3(grain), 0.0, 1.0);
  }

  // 2. Dual-Layer Vertical Studio VFX Scanner
  vec3 outColor;
  vec3 dividerCol = vec3(0.98, 0.93, 0.84);
  if (uSplitActive > 0.5) {
    bool isLeft = vUv.x < uSplitPos;
    int leftId = viewLayer(uLayerLeft, uLeftExtra, uLeftCuts, vUv.x);
    int rightId = viewLayer(uLayerRight, uRightExtra, uRightCuts, vUv.x);
    outColor = isLeft
      ? sampleLayer(leftId, uv, beautySrgb, N)
      : sampleLayer(rightId, uv, beautySrgb, N);
    float div = isLeft ? columnDivider(uLeftCuts, vUv.x) : columnDivider(uRightCuts, vUv.x);
    outColor = mix(outColor, dividerCol, div * 0.70);

    // Crisp 1.2px warm optical hairline + subtle directional trailing sheen
    float distEdge = abs(vUv.x - uSplitPos);
    float hairline = 1.0 - smoothstep(0.0005, 0.0014, distEdge);
    float trail = (uSplitPos - vUv.x) * uSplitDir;
    float sheen = step(0.0, trail) * exp(-trail * 58.0) * 0.11;
    outColor = mix(outColor, vec3(0.98, 0.93, 0.84), hairline * 0.85);
    outColor = clamp(outColor + vec3(1.0, 0.94, 0.82) * sheen, 0.0, 1.0);
  } else {
    int id = viewLayer(uLayerLeft, uLeftExtra, uLeftCuts, vUv.x);
    outColor = sampleLayer(id, uv, beautySrgb, N);
    outColor = mix(outColor, dividerCol, columnDivider(uLeftCuts, vUv.x) * 0.70);
  }

  // Optical cross-dissolve (e.g. flat original.jpeg melting into live cobalt dusk — never #000)
  if (uBlendAmt > 0.001) {
    outColor = mix(outColor, sampleLayer(uBlendLayer, uv, beautySrgb, N), clamp(uBlendAmt, 0.0, 1.0));
  }

  // 3. Optional Minimalist Light Gizmo (zoom-projected + real depth check!)
  if (uGizmoAlpha > 0.005) {
    vec2 lightScreen = (uLightPos.xy - uCamCenter) * uCamZoom + uCamCenter;
    vec2 p = vec2((vUv.x - lightScreen.x) * uAspect, vUv.y - lightScreen.y);
    float dist = length(p);
    // Larger ring + 4 crosshair ticks so it reads as a 3D light handle on a 390px phone
    float ringR = 0.011 + clamp(uLightPos.z, 0.0, 1.0) * 0.013;
    float lightSurfZ = texture(uDepthMap, clamp(uLightPos.xy, vec2(0.002), vec2(0.998))).r * uDepthScale;
    bool behind = uLightPos.z < lightSurfZ;

    float core = 1.0 - smoothstep(0.0018, 0.0034, dist);
    float halo = exp(-dist * 110.0) * 0.24;
    float ringMask = 1.0 - smoothstep(0.0007, 0.0019, abs(dist - ringR));
    float darkRim = 1.0 - smoothstep(0.0018, 0.0036, abs(dist - ringR));
    float darkCore = 1.0 - smoothstep(0.0032, 0.0052, dist);
    if (behind && dist > 1e-4) {
      float ang = atan(p.y, p.x);
      float dash = step(0.0, sin(ang * 10.0));
      ringMask *= dash;
      darkRim *= dash;
    }
    vec2 ap = abs(p);
    float tickIn = ringR + 0.0035;
    float tickOut = ringR + 0.0115;
    float tickH = (1.0 - smoothstep(0.0006, 0.0014, ap.y)) * step(tickIn, ap.x) * step(ap.x, tickOut);
    float tickV = (1.0 - smoothstep(0.0006, 0.0014, ap.x)) * step(tickIn, ap.y) * step(ap.y, tickOut);
    ringMask = max(ringMask, max(tickH, tickV));

    // Subtle dark contrast backing so the 3D gizmo stays crisp over bright linen & studio gray AOVs
    float contrastBack = max(darkRim, darkCore);
    outColor = mix(outColor, outColor * 0.22, contrastBack * 0.58 * uGizmoAlpha);

    vec3 gizmoCol = linearToSrgb(clamp(uLightColor, 0.0, 1.0));
    outColor = mix(outColor, vec3(1.0, 0.97, 0.92), core * 0.92 * uGizmoAlpha);
    outColor = mix(outColor, gizmoCol, ringMask * 0.78 * uGizmoAlpha);
    outColor += gizmoCol * halo * uGizmoAlpha;
    outColor = clamp(outColor, 0.0, 1.0);
  }

  fragColor = vec4(outColor, 1.0);
}
