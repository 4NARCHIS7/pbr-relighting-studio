#version 300 es
precision highp float;

in vec2 vUv;

layout(location = 0) out vec4 outHdr;
layout(location = 1) out vec4 outBounce;
layout(location = 2) out vec4 outShadow;

// 7 PBR Texture Maps
uniform sampler2D uAlbedoMap;
uniform sampler2D uNormalMap;
uniform sampler2D uDepthMap;
uniform sampler2D uMetallicMap;
uniform sampler2D uRoughnessMap;
uniform sampler2D uTransmissionMap;
uniform sampler2D uEmissionMap;

// Scene & texture geometry
uniform float uAspect;
uniform vec2 uTexelSize;

// Primary 3D Key Light (Sun / Movable Tungsten)
uniform vec3 uLightPos;        // (u, v, z)
uniform vec3 uLightColor;      // linear RGB
uniform float uLightIntensity;
uniform float uLightRadius;

// Secondary Practical 3D Room Light (Auto-derived from emission.png!)
uniform vec3 uPracticalPos;    // (u, v, z)
uniform vec3 uPracticalColor;  // linear RGB
uniform float uPracticalIntensity;
uniform float uHasEmission;    // 1.0 if emission map has lit pixels

// Environment & Material Parameters
uniform float uAmbientFill;
uniform vec3 uEnvWindowTint;   // linear cool/warm window IBL tint
uniform float uContactAOStrength;
uniform float uDepthScale;
uniform float uShadowSoftness;
uniform float uShadowBias;
uniform float uNormalStrength;
uniform float uFlipNormalX;
uniform float uFlipNormalY;
uniform float uRoughnessMult;
uniform float uMetallicMult;
uniform float uTranslucencyStrength;
uniform float uCausticStrength;

// Adaptive shadow quality (live interactive = 6x52 for locked 60 FPS; offline MP4 = 12x80 cinema)
uniform int uShadowSamples;
uniform int uShadowSteps;
uniform int uPracShadowSamples;
uniform int uPracShadowSteps;

// Debug view selector:
// 0=Final, 1=Albedo, 2=Normal, 3=Depth, 4=Metallic, 5=Roughness,
// 6=Transmission, 7=Emission, 8=Shadows+Caustics, 9=Contact AO
uniform int uDebugMode;
uniform float uHdrEncodeScale; // 1.0 for RGBA16F, 0.25 for RGBA8 fallback

const float PI = 3.14159265359;
const float TWO_PI = 6.28318530718;
const int SHADOW_STEPS_HARD = 112;
const int SHADOW_STEPS_SOFT = 80;
const int SOFT_SHADOW_SAMPLES = 12;
const int PRACTICAL_SHADOW_STEPS = 44;

// -----------------------------------------------------------------------------
// Helpers & Decoding
// -----------------------------------------------------------------------------
vec3 srgbToLinear(vec3 c) {
  return pow(max(c, vec3(0.0)), vec3(2.2));
}

float interleavedGradientNoise(vec2 fragCoord) {
  vec3 magic = vec3(0.06711056, 0.00583715, 52.9829189);
  return fract(magic.z * fract(dot(fragCoord, magic.xy)));
}

vec3 decodeNormal(vec3 rawRgb, float strength) {
  vec3 n = rawRgb * 2.0 - 1.0;
  if (uFlipNormalX > 0.5) n.x = -n.x;
  if (uFlipNormalY > 0.5) n.y = -n.y;
  n.xy *= strength;
  n.z = max(n.z, 0.015);
  return normalize(n);
}

// Denoised optical transmission filter (strips AI near-black floor noise #050506)
// Explicit mip 0.0 prevents WebGL2 2x2-quad dFdx/dFdy mip-explosion inside divergent raymarch loops!
vec3 sampleTransmission(vec2 uv) {
  vec3 rawT = textureLod(uTransmissionMap, uv, 0.0).rgb;
  vec3 clean = max(rawT - vec3(0.038), vec3(0.0)) / 0.962;
  return srgbToLinear(clean);
}

// Denoised practical emission map (explicit mip 0.0 for loop safety)
vec3 sampleEmission(vec2 uv) {
  vec3 rawE = textureLod(uEmissionMap, uv, 0.0).rgb;
  vec3 clean = max(rawE - vec3(0.045), vec3(0.0)) / 0.955;
  return srgbToLinear(clean);
}

// -----------------------------------------------------------------------------
// Cook-Torrance PBR BRDF
// -----------------------------------------------------------------------------
float D_GGX(float NdotH, float alpha) {
  float a2 = alpha * alpha;
  float denom = NdotH * NdotH * (a2 - 1.0) + 1.0;
  return a2 / max(PI * denom * denom, 1e-7);
}

float G_SchlickGGX(float NdotX, float roughness) {
  float r = roughness + 1.0;
  float k = (r * r) / 8.0;
  return NdotX / max(NdotX * (1.0 - k) + k, 1e-5);
}

float G_Smith(float NdotV, float NdotL, float roughness) {
  return G_SchlickGGX(NdotV, roughness) * G_SchlickGGX(NdotL, roughness);
}

vec3 F_Schlick(float cosTheta, vec3 F0) {
  float f = pow(clamp(1.0 - cosTheta, 0.0, 1.0), 5.0);
  return F0 + (vec3(1.0) - F0) * f;
}

vec3 F_SchlickRoughness(float cosTheta, vec3 F0, float roughness) {
  float f = pow(clamp(1.0 - cosTheta, 0.0, 1.0), 5.0);
  return F0 + (max(vec3(1.0 - roughness), F0) - F0) * f;
}

// -----------------------------------------------------------------------------
// 8-Tap Depth-Horizon Contact AO (grounds objects cleanly onto table/wall)
// -----------------------------------------------------------------------------
float computeContactAO(vec2 uv, float fragZ, vec3 N, float ign) {
  if (uDepthScale <= 0.001 || uContactAOStrength <= 0.001) {
    return 1.0;
  }
  float occ = 0.0;
  float rot = ign * TWO_PI;
  vec2 maxRad = uTexelSize * 16.0;

  for (int i = 0; i < 8; i++) {
    float frac = (float(i) + 0.5) / 8.0;
    float r = (0.22 + 0.78 * sqrt(frac));
    float theta = float(i) * 2.39996323 + rot;
    vec2 dir2 = vec2(cos(theta), sin(theta));
    vec2 sampleUv = clamp(uv + dir2 * maxRad * r, vec2(0.001), vec2(0.999));

    float sampleZ = textureLod(uDepthMap, sampleUv, 0.0).r * uDepthScale;
    float dz = sampleZ - fragZ;

    // Ignore huge distant foreground silhouettes (avoid dark halos around far background)
    float rangeFade = 1.0 - smoothstep(0.025 * uDepthScale, 0.14 * uDepthScale, abs(dz));
    if (dz > 0.0025 * uDepthScale) {
      vec3 dPos = vec3(dir2.x * r * 0.022 * uAspect, dir2.y * r * 0.022, dz);
      float nd = max(dot(N, normalize(dPos)), 0.0);
      float distAtten = 1.0 / (1.0 + 18.0 * dot(dPos, dPos));
      occ += nd * rangeFade * distAtten;
    }
  }

  float ao = 1.0 - clamp((occ / 8.0) * 2.4 * uContactAOStrength, 0.0, 0.88);
  return ao;
}

// -----------------------------------------------------------------------------
// High-Contrast Parisian Room HDR IBL (brushed aluminum & silver reflection bands!)
// -----------------------------------------------------------------------------
vec3 evaluateRoomIBL(
  vec3 dir,
  float roughness,
  vec3 keyBounceTint,
  vec3 windowTint,
  vec3 pracCol,
  float pracStr,
  vec3 keyDir
) {
  // Architectural light/dark reflection bands matching the real Parisian room:
  // 1. Bright sunlit window + backlit linen curtain panel (back-right & upper-right)
  vec3 winDir = normalize(vec3(0.72, 0.42, -0.55));
  // 2. Upper window / sky bounce strip (catches top lid, lamp base top & concave spoon bowl)
  vec3 skyStripDir = normalize(vec3(-0.18, 0.78, -0.60));
  // 3. Right curtain wrap (lights right octagonal facets of Bialetti & right side of lamp cylinder)
  vec3 rightCurtainDir = normalize(vec3(0.94, 0.12, 0.32));
  // 4. Warm limewash plaster wall on left (plus practical mushroom lamp reflection)
  vec3 leftWallDir = normalize(vec3(-0.92, 0.14, 0.36));

  // Dark interior room behind camera (+Z): essential dark band so brushed metal never reads as flat gray clay!
  float darkRoomMask = smoothstep(-0.15, 0.78, dir.z) * (1.0 - smoothstep(0.32, 0.82, abs(dir.y)));

  float r2 = roughness * roughness;
  float sharpWin = mix(34.0, 2.2, r2);
  float sharpStrip = mix(22.0, 1.8, r2);
  float sharpWall = mix(10.0, 1.4, r2);

  float winLobe = pow(max(dot(dir, winDir), 0.0), sharpWin) * mix(2.55, 0.92, roughness);
  float skyLobe = pow(max(dot(dir, skyStripDir), 0.0), sharpStrip) * mix(1.40, 0.62, roughness);
  float rightCurtain = pow(max(dot(dir, rightCurtainDir), 0.0), sharpWall) * mix(1.60, 0.75, roughness);
  float leftWall = pow(max(dot(dir, leftWallDir), 0.0), sharpWall) * mix(0.85, 0.48, roughness);

  // Live dynamic bounce following the movable 3D key light across metallic facets
  vec3 dynBounceDir = normalize(vec3(keyDir.x * 0.85, max(keyDir.y, 0.18), -0.42 + keyDir.z * 0.45));
  float dynLobe = pow(max(dot(dir, dynBounceDir), 0.0), mix(18.0, 2.0, r2)) * mix(1.30, 0.52, roughness);

  // Crisp metallic horizon split: warm room/window above, rich dark walnut wood table below
  float aboveHorizon = smoothstep(-0.12, 0.22, dir.y);
  float tableFocus = pow(max(-dir.y, 0.0), 0.75);

  // When the 2650K practical lamp is ON inside Blue Hour, it warms the ceiling & table reflections
  // so upward-facing metals (concave silver spoon, lamp base) reflect warm tungsten instead of acid blue,
  // while the right window/curtain lobes stay cool cobalt for authentic Deakins dual-tone split!
  float pracWarmMix = clamp(pracStr * 0.44, 0.0, 0.80);
  vec3 ceilingTint = mix(mix(windowTint, keyBounceTint, 0.50), pracCol * 0.96, pracWarmMix);
  vec3 walnutTable = vec3(0.18, 0.085, 0.032) * (0.45 + keyBounceTint * 0.90 + pracCol * pracStr * 0.35);
  vec3 upperBase = ceilingTint * 0.14;
  vec3 darkRoomFloor = mix(vec3(0.028, 0.024, 0.021), ceilingTint * 0.05, 0.30);

  vec3 env = mix(walnutTable * (0.55 + tableFocus * 0.85), upperBase, aboveHorizon);
  env *= mix(1.0, 0.26, darkRoomMask * (1.0 - roughness * 0.55));
  env += darkRoomFloor;

  // Warm-balanced sunlit architectural highlights (right window stays cool cobalt in Blue Hour!)
  vec3 brightWindow = mix(windowTint, keyBounceTint, 0.65);
  env += brightWindow * (winLobe + rightCurtain * 0.72);
  env += ceilingTint * skyLobe * 0.66;
  env += keyBounceTint * dynLobe * 0.75;
  env += mix(vec3(0.46, 0.41, 0.35), keyBounceTint * 0.62, 0.58) * leftWall * 0.42;

  // Practical 2650K mushroom lamp reflection on BOTH left-facing facets AND upward-facing spoon/base!
  if (pracStr > 0.01) {
    float pracSideLobe = pow(max(dot(dir, normalize(vec3(-0.84, 0.20, 0.50))), 0.0), mix(14.0, 1.8, r2));
    float pracUpLobe = pow(max(dot(dir, normalize(vec3(-0.46, 0.78, 0.42))), 0.0), mix(8.0, 1.5, r2));
    env += pracCol * pracStr * (0.16 * leftWall + pracSideLobe * 1.45 + pracUpLobe * 0.92);
  }

  return env;
}

// -----------------------------------------------------------------------------
// Colored Translucent Raymarched Shadow + Real Glass Refraction Caustics
// -----------------------------------------------------------------------------
vec3 traceColoredShadowRay(
  vec2 uv,
  float fragZ,
  vec3 targetPos,
  vec3 L_3D,
  float localBias,
  float farBias,
  float jitter,
  int steps,
  bool fragIsTranslucent,
  bool computeCaustics,
  bool isPractical,
  float keyInLamp
) {
  vec3 startPos = vec3(uv, fragZ);
  vec3 rayVec = targetPos - startPos;
  float xyDist = length(rayVec.xy);

  if (xyDist < 1e-4) {
    if (fragIsTranslucent) return vec3(1.0);
    return (targetPos.z + localBias >= fragZ) ? vec3(1.0) : vec3(0.0);
  }

  float minTexelStep = max(uTexelSize.x, uTexelSize.y) * 3.0;
  float tStart = clamp(minTexelStep / xyDist, 0.003, 0.08);
  float maxSceneZ = uDepthScale + 0.015;
  float slabThresh = max(0.09 * uDepthScale, 0.025);
  float rayMaxZ = max(fragZ, targetPos.z);
  vec2 peakOff = uTexelSize * 6.0;

  vec3 vis = vec3(1.0);

  for (int i = 0; i < SHADOW_STEPS_HARD; i++) {
    if (i >= steps) break;
    // Quadratic near-receiver step concentration eliminates thin-occluder stepping rings!
    float frac = (float(i) + jitter) / float(steps);
    float t = mix(tStart, 0.995, frac * (0.35 + 0.65 * frac));
    if (t >= 0.995) break;

    vec3 samplePos = startPos + rayVec * t;
    if (
      samplePos.x < 0.0 || samplePos.x > 1.0 ||
      samplePos.y < 0.0 || samplePos.y > 1.0
    ) {
      break;
    }

    if (samplePos.z > maxSceneZ && rayVec.z >= 0.0) {
      break;
    }

    // Mip-1.0 smoothed depth eliminates 8-bit stair-step shadow acne on curved bowl & figs!
    float mapZ = textureLod(uDepthMap, samplePos.xy, 1.0).r * uDepthScale;
    float stepBias = mix(localBias, farBias, smoothstep(0.01, 0.09, t));
    float clearance = (samplePos.z + stepBias) - mapZ;

    float penumbra = uShadowSoftness * t * 0.22;
    float upper = penumbra * 0.20;
    float lower = -max(penumbra, 0.016 * uDepthScale);

    // Lazy transmission lookup ONLY when ray actually intersects or grazes an occluder
    if (clearance < upper) {
      // Physical 3D foreground-slab rejection:
      // In a 2.5D heightfield, foreground props (Bialetti, lamp, glass) sit in front of the
      // curtain/wall — they are NOT infinite solid walls extending behind the curtain to z=-inf!
      // When the light is behind the curtain, a ray from curtain->sun stays strictly inside
      // [targetPos.z, fragZ]. Any foreground object whose true body peak (4-tap cross +/-6px to
      // include 3-4px mip-1 silhouette ramps!) sits strictly in front of rayMaxZ + slabThickness
      // is between the camera and BOTH receiver & light, so it CANNOT occlude the ray!
      float depthValid = 1.0;
      if (isPractical || keyInLamp > 0.01) {
        // A glowing lamp fixture cannot cast a 360-degree shadow on the wall from a bulb INSIDE it!
        // Skip emitter pixels and smoothly ignore the lamp's own globe/collar footprint while
        // keeping 100% real shadows on the bowl, tea glass, and Bialetti (dist > 0.30).
        float fixtureBypass = isPractical ? 1.0 : keyInLamp;
        vec3 occE = sampleEmission(samplePos.xy);
        vec2 refPos = isPractical ? uPracticalPos.xy : uLightPos.xy;
        vec2 dLamp = vec2((samplePos.x - refPos.x) * uAspect, samplePos.y - refPos.y);
        float collarMask = 1.0 - smoothstep(0.085, 0.135, length(dLamp));
        float domeMask = smoothstep(0.015, 0.06, max(occE.r, max(occE.g, occE.b)));
        depthValid *= 1.0 - fixtureBypass * max(collarMask, domeMask);
        if (depthValid <= 0.001) {
          continue;
        }
      }
      if (mapZ > rayMaxZ - 0.015 * uDepthScale) {
        float zL = textureLod(uDepthMap, samplePos.xy - vec2(peakOff.x, 0.0), 0.0).r * uDepthScale;
        float zR = textureLod(uDepthMap, samplePos.xy + vec2(peakOff.x, 0.0), 0.0).r * uDepthScale;
        float zU = textureLod(uDepthMap, samplePos.xy + vec2(0.0, peakOff.y), 0.0).r * uDepthScale;
        float zD = textureLod(uDepthMap, samplePos.xy - vec2(0.0, peakOff.y), 0.0).r * uDepthScale;
        float objPeakZ = max(mapZ, max(max(zL, zR), max(zU, zD)));
        float aheadOfRay = objPeakZ - rayMaxZ;
        depthValid *= 1.0 - smoothstep(0.115 * uDepthScale, 0.165 * uDepthScale, aheadOfRay);
        if (depthValid <= 0.001) {
          continue;
        }
      }

      float occ = (1.0 - smoothstep(lower, upper, clearance)) * depthValid;
      vec3 occT = sampleTransmission(samplePos.xy);
      float maxOccT = max(occT.r, max(occT.g, occT.b));

      // Critical 2.5D backlit fix:
      // In linear space, deep linen folds have transmission ~0.04-0.08 (which is still
      // translucent fabric, NOT an opaque steel wall!). Skip self-intersection across the
      // ENTIRE translucent curtain slab (maxOccT > 0.012) so backlit sun spreads smoothly
      // across ALL folds instead of getting trapped in one vertical stripe!
      // Opaque window muntins / Bialetti (maxOccT <= 0.012) still cast crisp shadows.
      if (fragIsTranslucent && maxOccT > 0.012 && (targetPos.z < fragZ + 0.03 || abs(mapZ - fragZ) < slabThresh)) {
        continue;
      }

      vec3 transmitFilter = occT;

      // Energy-conserving glass caustics inside shadows from low-roughness glass!
      if (computeCaustics && uCausticStrength > 0.01 && maxOccT > 0.16) {
        float occRough = clamp(textureLod(uRoughnessMap, samplePos.xy, 0.0).r * uRoughnessMult, 0.035, 1.0);
        float occIsGlass = 1.0 - smoothstep(0.10, 0.32, occRough);

        if (occIsGlass > 0.05) {
          // Sample smoothed mip-1.8 normal to suppress high-frequency AI normal noise
          vec3 N_occ = decodeNormal(textureLod(uNormalMap, samplePos.xy, 1.8).rgb, 1.0);

          // Estimate lens convergence (curvature) via mip-2 finite differences
          vec2 eps = uTexelSize * 3.5;
          vec3 Nx = decodeNormal(textureLod(uNormalMap, samplePos.xy + vec2(eps.x, 0.0), 2.0).rgb, 1.0);
          vec3 Ny = decodeNormal(textureLod(uNormalMap, samplePos.xy + vec2(0.0, eps.y), 2.0).rgb, 1.0);
          float curvature = length(Nx.xy - N_occ.xy) + length(Ny.xy - N_occ.xy);

          // Fresnel darkens grazing glass rim walls while central fluted ribs focus light!
          float NdotL_occ = abs(dot(N_occ, L_3D));
          float edgeRimDark = 1.0 - pow(1.0 - clamp(NdotL_occ, 0.0, 1.0), 2.6);

          // Directional refracted alignment lobe (orient N_occ against incident ray -L_3D for backlit glass!)
          vec3 N_refr = faceforward(N_occ, -L_3D, N_occ);
          vec3 refrDir = refract(-L_3D, N_refr, 0.67);
          float focusAlign = pow(max(dot(refrDir, -L_3D), 0.0), 3.0);
          float causticCore = (0.35 + curvature * 2.4) * focusAlign * edgeRimDark;

          // Energy-conserving redistribution: darker edges + glowing amber/crystal focus bands
          float causticGain = mix(1.0, (0.48 + causticCore * 2.25 * uCausticStrength), occIsGlass);
          transmitFilter = occT * causticGain;
        }
      }

      vec3 stepTrans = mix(vec3(1.0), transmitFilter, occ);
      vis = min(vis, stepTrans);

      if (max(vis.r, max(vis.g, vis.b)) <= 0.002) {
        return vec3(0.0);
      }
    }
  }

  return vis;
}

vec3 computeKeyLightShadow(vec2 uv, float fragZ, float NdotL_macro, vec3 L_3D, bool fragIsTranslucent, float keyInLamp) {
  if (uDepthScale <= 0.0005) {
    return vec3(1.0);
  }

  // Macro-normal slope bias prevents wood-grain / pottery-ring micro-normals from tearing cast shadows!
  float localBias = uShadowBias * (1.0 + 1.3 * (1.0 - clamp(NdotL_macro, 0.0, 1.0)));
  float farBias = uShadowBias * 0.72;
  float ign = interleavedGradientNoise(gl_FragCoord.xy);

  if (uShadowSoftness <= 0.02) {
    return traceColoredShadowRay(
      uv, fragZ, uLightPos, L_3D, localBias, farBias, ign, SHADOW_STEPS_HARD, fragIsTranslucent, true, false, keyInLamp
    );
  }

  float diskRadius = uShadowSoftness * 0.028;
  float rotAngle = ign * TWO_PI;
  float ign2 = interleavedGradientNoise(gl_FragCoord.xy + vec2(37.0, 17.0));
  int numSamples = clamp(uShadowSamples, 1, SOFT_SHADOW_SAMPLES);
  int numSteps = clamp(uShadowSteps, 16, SHADOW_STEPS_HARD);
  vec3 sumVis = vec3(0.0);

  for (int s = 0; s < SOFT_SHADOW_SAMPLES; s++) {
    if (s >= numSamples) break;
    float r = sqrt((float(s) + 0.5) / float(numSamples)) * diskRadius;
    float theta = float(s) * 2.39996323 + rotAngle;
    vec2 offset = vec2(cos(theta) / max(uAspect, 0.25), sin(theta)) * r;
    vec3 jitteredTarget = vec3(uLightPos.xy + offset, uLightPos.z);
    float rayJitter = fract(ign2 + float(s) * 0.61803398875);
    sumVis += traceColoredShadowRay(
      uv, fragZ, jitteredTarget, L_3D, localBias, farBias, rayJitter, numSteps, fragIsTranslucent, true, false, keyInLamp
    );
  }

  return sumVis / float(numSamples);
}

// -----------------------------------------------------------------------------
// Reusable Cook-Torrance Direct Evaluation (Sphere Bulb + Backlit SSS)
// -----------------------------------------------------------------------------
void evalPointLightPBR(
  vec3 fragPos3D,
  vec3 lightPos3D,
  vec3 lightColor,
  float lightIntensity,
  float lightRadius,
  vec3 N,
  vec3 V,
  vec3 albedo,
  vec3 F0,
  float metallic,
  float roughness,
  vec3 transmission,
  float isGlass,
  vec3 shadowRGB,
  out vec3 outDirectTotal,
  out vec3 outDirectDiffuse
) {
  vec3 lightVec = lightPos3D - fragPos3D;
  float dist = length(lightVec);
  vec3 L = lightVec / max(dist, 1e-5);

  float NdotV = clamp(dot(N, V), 0.001, 1.0);
  float NdotL = max(dot(N, L), 0.0);

  float attenuation = 1.0 / (dist * dist + lightRadius * lightRadius + 0.045);
  vec3 radiance = lightColor * lightIntensity * attenuation;

  // Karis (2013) Representative Point on sphere bulb for crisp reflections
  vec3 R = reflect(-V, N);
  float proj = max(dot(lightVec, R), 0.0);
  vec3 centerToRay = proj * R - lightVec;
  vec3 closestPoint =
    lightVec + centerToRay * clamp(lightRadius / max(length(centerToRay), 1e-5), 0.0, 1.0);
  vec3 L_spec = closestPoint / max(length(closestPoint), 1e-5);

  vec3 hSpecVec = V + L_spec;
  float hSpecLen = length(hSpecVec);
  vec3 H_spec = (hSpecLen > 1e-5) ? (hSpecVec / hSpecLen) : N;
  float NdotL_spec = max(dot(N, L_spec), 0.0);
  float NdotH_spec = max(dot(N, H_spec), 0.0);
  float HdotV_spec = max(dot(H_spec, V), 0.0);

  float alpha = max(roughness * roughness, 0.0022);
  float alphaPrime = clamp(alpha + lightRadius / (2.0 * max(dist, 0.06)), 0.0022, 1.0);
  float sphereNorm = (alpha / alphaPrime) * (alpha / alphaPrime);

  float D = D_GGX(NdotH_spec, alpha) * sphereNorm;
  float G = G_Smith(NdotV, NdotL_spec, roughness);
  vec3 F_spec = F_Schlick(HdotV_spec, F0);

  vec3 specular = (NdotL_spec > 0.0)
    ? ((D * G * F_spec) / max(4.0 * NdotV * NdotL_spec, 0.001))
    : vec3(0.0);
  float horizonFade = smoothstep(-lightRadius / max(dist, 0.06) - 0.02, 0.045, dot(N, L));

  // Diffuse (energy-conserved Lambertian; guard normalize(V + L) for backlit L == -V!)
  vec3 diffuse = vec3(0.0);
  if (NdotL > 0.0) {
    vec3 hDiffVec = V + L;
    float hDiffLen = length(hDiffVec);
    vec3 H_diff = (hDiffLen > 1e-5) ? (hDiffVec / hDiffLen) : N;
    vec3 F_diff = F_Schlick(max(dot(H_diff, V), 0.0), F0);
    vec3 kD = (vec3(1.0) - F_diff) * (1.0 - metallic);
    diffuse = (kD * albedo / PI) * NdotL;
  }

  // Backlit Subsurface Translucency (Barré-Brisebois GDC 2011):
  // - Sheer linen fabric (isGlass ~ 0): rich warm backlit glow through vertical folds
  // - Glass + amber tea (isGlass ~ 1): subtle organic backlit glow driven by REAL photographic
  //   albedo color (zero synthetic orange box or bright border!), keeping glass crystal-real
  vec3 backlit = vec3(0.0);
  float maxT = max(transmission.r, max(transmission.g, transmission.b));

  if (maxT > 0.01 && uTranslucencyStrength > 0.001) {
    vec3 hBackVec = L + N * mix(0.32, 0.22, isGlass);
    float hBackLen = length(hBackVec);
    vec3 H_back = (hBackLen > 1e-5) ? (hBackVec / hBackLen) : L;
    float forwardScatter = pow(clamp(dot(V, -H_back), 0.0, 1.0), mix(1.55, 3.8, isGlass));
    float wrappedBack = clamp((-dot(N, L) + 0.55) / 1.55, 0.0, 1.0);
    float behindFactor = 1.0 - smoothstep(-0.02, 0.16, lightPos3D.z - fragPos3D.z);

    // Sheer linen scatters backlit sun broadly across ALL folds (with Beer-Lambert fold
    // thickness shading from `transmission`, softer distance floor so no white laser beam!)
    float fabricWeight = 1.0 - isGlass;
    float fabricAtten = (dist * dist + lightRadius * lightRadius + 0.045) / (dist * dist + 0.22);
    vec3 fabricTint = mix(albedo * 0.45, vec3(1.0), 0.22) * (0.25 + transmission * 1.65);
    vec3 glassTint = pow(max(albedo, vec3(0.0)), vec3(0.85)) * vec3(1.15, 0.92, 0.72) * maxT;

    float sssPower = mix(0.24, 0.88, behindFactor) * uTranslucencyStrength;
    vec3 fabricGlow = fabricTint * (forwardScatter * 0.65 + wrappedBack * 0.48) * sssPower * fabricAtten * fabricWeight;
    vec3 glassGlow = glassTint * (forwardScatter * 0.42 + wrappedBack * 0.16) * mix(0.12, 0.55, behindFactor) * uTranslucencyStrength * isGlass;
    backlit = fabricGlow + glassGlow;
  }

  vec3 litDiffuse = (diffuse + backlit) * radiance * shadowRGB;
  vec3 litSpecular = (specular * NdotL_spec * horizonFade) * radiance * shadowRGB;

  outDirectDiffuse = litDiffuse;
  outDirectTotal = litDiffuse + litSpecular;
}

// -----------------------------------------------------------------------------
// Main Fragment Shader
// -----------------------------------------------------------------------------
void main() {
  float ign = interleavedGradientNoise(gl_FragCoord.xy);

  // 1. Sample 7 PBR texture maps
  vec3 albedoSrgb = texture(uAlbedoMap, vUv).rgb;
  vec3 albedo = srgbToLinear(albedoSrgb);
  vec3 N = decodeNormal(texture(uNormalMap, vUv).rgb, uNormalStrength);
  float depth = texture(uDepthMap, vUv).r;
  float metallic = clamp(texture(uMetallicMap, vUv).r * uMetallicMult, 0.0, 1.0);
  float roughness = clamp(texture(uRoughnessMap, vUv).r * uRoughnessMult, 0.035, 1.0);
  vec3 transmission = sampleTransmission(vUv);
  vec3 emission = sampleEmission(vUv);

  float maxT = max(transmission.r, max(transmission.g, transmission.b));
  float isGlass = 1.0 - smoothstep(0.12, 0.35, roughness);
  bool fragIsTranslucent = maxT > 0.012;

  // Early-out pure map debug views (outHdr carries raw display values; composite skips ACES)
  if (uDebugMode == 1) { outHdr = vec4(albedoSrgb, 1.0); outBounce = vec4(0.0); outShadow = vec4(1.0); return; }
  if (uDebugMode == 2) { outHdr = vec4(N * 0.5 + 0.5, 1.0); outBounce = vec4(0.0); outShadow = vec4(1.0); return; }
  if (uDebugMode == 3) { outHdr = vec4(vec3(depth), 1.0); outBounce = vec4(0.0); outShadow = vec4(1.0); return; }
  if (uDebugMode == 4) { outHdr = vec4(vec3(metallic), 1.0); outBounce = vec4(0.0); outShadow = vec4(1.0); return; }
  if (uDebugMode == 5) { outHdr = vec4(vec3(roughness), 1.0); outBounce = vec4(0.0); outShadow = vec4(1.0); return; }
  if (uDebugMode == 6) { outHdr = vec4(texture(uTransmissionMap, vUv).rgb, 1.0); outBounce = vec4(0.0); outShadow = vec4(1.0); return; }
  if (uDebugMode == 7) { outHdr = vec4(texture(uEmissionMap, vUv).rgb, 1.0); outBounce = vec4(0.0); outShadow = vec4(1.0); return; }

  // 2. Reconstruct 3D scene geometry
  float fragZ = depth * uDepthScale;
  vec3 fragPos3D = vec3((vUv.x - 0.5) * uAspect, vUv.y - 0.5, fragZ);
  vec3 keyPos3D = vec3((uLightPos.x - 0.5) * uAspect, uLightPos.y - 0.5, uLightPos.z);

  vec3 camPos3D = vec3(0.0, 0.0, 2.2);
  vec3 V = normalize(camPos3D - fragPos3D);
  vec3 R = reflect(-V, N);
  float NdotV = clamp(dot(N, V), 0.001, 1.0);

  // 3. Depth-Horizon Contact AO + Frostbite Specular Occlusion
  float contactAO = computeContactAO(vUv, fragZ, N, ign);
  float specAO = clamp(pow(NdotV + contactAO, exp2(-16.0 * roughness - 1.0)) - 1.0 + contactAO, 0.0, 1.0);

  if (uDebugMode == 9) {
    outHdr = vec4(vec3(contactAO), 1.0);
    outBounce = vec4(0.0);
    outShadow = vec4(1.0);
    return;
  }

  // 4. Primary Key Light Colored Shadows & Caustics
  // Detect if movable 3D key light is placed:
  //   (a) INSIDE the frosted opal lamp dome (emission > 0, Z inside dome cavity) -> lights dome from within!
  //   (b) INSIDE a solid opaque foreground object (e.g. metal Bialetti cavity, trans=0, em=0) -> traps light inside!
  vec2 keySurfUv = clamp(uLightPos.xy, vec2(0.002), vec2(0.998));
  float keySurfZ0 = textureLod(uDepthMap, keySurfUv, 0.0).r * uDepthScale;
  vec3 keySurfE0 = sampleEmission(keySurfUv);
  vec3 keySurfT0 = sampleTransmission(keySurfUv);
  float keySurfMaxE = max(keySurfE0.r, max(keySurfE0.g, keySurfE0.b));
  float keySurfMaxT = max(keySurfT0.r, max(keySurfT0.g, keySurfT0.b));
  float keyInLamp = smoothstep(0.03, 0.14, keySurfMaxE)
    * (1.0 - smoothstep(keySurfZ0 - 0.012, keySurfZ0 + 0.035, uLightPos.z))
    * smoothstep(keySurfZ0 - 0.135, keySurfZ0 - 0.065, uLightPos.z);
  // Solid opaque cavity trapping (e.g. inside solid metal Bialetti z=0.26..0.315, NOT open air behind curtain z<0.22!)
  float isOpaqueSolidSurf = (1.0 - smoothstep(0.008, 0.03, keySurfMaxT)) * (1.0 - smoothstep(0.02, 0.08, keySurfMaxE));
  float depthInsideSolid = keySurfZ0 - uLightPos.z;
  float insideSolidCavity = isOpaqueSolidSurf
    * smoothstep(0.006, 0.020, depthInsideSolid)
    * (1.0 - smoothstep(0.058, 0.082, depthInsideSolid))
    * smoothstep(0.245, 0.275, keySurfZ0);
  float keyEscapeFactor = 1.0 - insideSolidCavity;

  // Use smooth mip-3.0 macro normal & mip-1.0 depth for shadow start so micro wood/ceramic texture never tears shadows!
  vec3 N_macro = decodeNormal(textureLod(uNormalMap, vUv, 3.0).rgb, uNormalStrength);
  float shadowFragZ = textureLod(uDepthMap, vUv, 1.0).r * uDepthScale;
  vec3 keyVec = keyPos3D - fragPos3D;
  vec3 L_key = keyVec / max(length(keyVec), 1e-5);
  float NdotL_macro = max(dot(N_macro, L_key), 0.0);
  vec3 keyShadowRGB = computeKeyLightShadow(vUv, shadowFragZ, NdotL_macro, L_key, fragIsTranslucent, keyInLamp) * keyEscapeFactor;

  if (uDebugMode == 8) {
    // Visualize colored shadows + bright glass caustic highlights cleanly
    outHdr = vec4(clamp(keyShadowRGB * 0.72, 0.0, 1.0), 1.0);
    outBounce = vec4(0.0);
    outShadow = vec4(max(keyShadowRGB, vec3(0.0)), contactAO);
    return;
  }

  // 5. PBR Surface Base Reflectance F0
  float dielectricF0 = mix(0.056, 0.04, smoothstep(0.04, 0.24, roughness));
  vec3 F0 = mix(vec3(dielectricF0), albedo, metallic);

  // Evaluate Key Light (Sun / Movable Light)
  vec3 keyTotal = vec3(0.0);
  vec3 keyDiff = vec3(0.0);
  evalPointLightPBR(
    fragPos3D, keyPos3D, uLightColor, uLightIntensity, uLightRadius,
    N, V, albedo, F0, metallic, roughness, transmission, isGlass,
    keyShadowRGB, keyTotal, keyDiff
  );

  // Frosted opal glass subsurface glow when the movable 3D key light sits INSIDE the mushroom lamp dome!
  if (keyInLamp > 0.005) {
    float maxEmHere = max(emission.r, max(emission.g, emission.b));
    if (maxEmHere > 0.015) {
      float domeDist = length(keyVec);
      float localGlow = 1.0 / (domeDist * domeDist * 14.0 + 0.32);
      vec3 opalGlow = emission * uLightColor * uLightIntensity * keyInLamp * localGlow * 1.45;
      keyTotal += opalGlow;
      keyDiff += opalGlow * 0.55;
    }
  }

  // 6. Evaluate Practical 2nd 3D Room Light (Auto-derived from emission.png!)
  vec3 pracTotal = vec3(0.0);
  vec3 pracDiff = vec3(0.0);
  vec3 selfEmission = vec3(0.0);

  if (uHasEmission > 0.5 && uPracticalIntensity > 0.001) {
    // Self-radiance of the glowing frosted opal lamp dome (triggers lush HDR Bloom!)
    selfEmission = emission * uPracticalColor * uPracticalIntensity * 2.85;

    // Real 3D PBR lighting cast by the wide frosted opal globe (soft 3-sample area shadow!)
    vec3 pracPos3D = vec3((uPracticalPos.x - 0.5) * uAspect, uPracticalPos.y - 0.5, uPracticalPos.z);
    vec3 pracVec = pracPos3D - fragPos3D;
    vec3 L_prac = pracVec / max(length(pracVec), 1e-5);
    float NdotL_prac = max(dot(N, L_prac), 0.0);

    float isEmitter = smoothstep(0.02, 0.15, max(emission.r, max(emission.g, emission.b)));
    float NdotL_pracMacro = max(dot(N_macro, L_prac), 0.0);
    float pracLocalBias = uShadowBias * (1.45 + 1.5 * (1.0 - NdotL_pracMacro));
    float pracFarBias = uShadowBias * 1.05;

    vec3 pracShadow = vec3(1.0);
    if (isEmitter < 0.99 && uDepthScale > 0.0005) {
      int pSamples = clamp(uPracShadowSamples, 1, 4);
      int pSteps = clamp(uPracShadowSteps, 16, PRACTICAL_SHADOW_STEPS);
      vec3 sumPrac = vec3(0.0);
      float rotP = fract(ign + 0.37) * TWO_PI;
      float ignP = interleavedGradientNoise(gl_FragCoord.xy + vec2(53.0, 29.0));
      for (int ps = 0; ps < 4; ps++) {
        if (ps >= pSamples) break;
        float ang = float(ps) * (TWO_PI / float(pSamples)) + rotP;
        vec2 off = vec2(cos(ang) / max(uAspect, 0.25), sin(ang)) * 0.014;
        vec3 pTarget = vec3(uPracticalPos.xy + off, uPracticalPos.z);
        sumPrac += traceColoredShadowRay(
          vUv, shadowFragZ, pTarget, L_prac, pracLocalBias, pracFarBias, fract(ignP + float(ps) * 0.61803398875),
          pSteps, fragIsTranslucent, false, true, 0.0
        );
      }
      pracShadow = mix(sumPrac / float(pSamples), vec3(1.0), isEmitter);
    }

    evalPointLightPBR(
      fragPos3D, pracPos3D, uPracticalColor, uPracticalIntensity * 0.88, 0.095,
      N, V, albedo, F0, metallic, roughness, transmission, isGlass,
      pracShadow, pracTotal, pracDiff
    );
  }

  // 7. High-Contrast Parisian Room HDR IBL (authentic brushed aluminum & polished silver!)
  // Smooth mip-5 room exposure check (~bulb radius): zero flickering across curtain folds,
  // full 1.0 radiance whenever light is in front of geometry, smooth 0.0 when buried under table!
  vec2 clampedLightUv = clamp(uLightPos.xy, vec2(0.002), vec2(0.998));
  float lightSurfZ = textureLod(uDepthMap, clampedLightUv, 5.0).r * uDepthScale;
  vec3 lightSurfRawT = textureLod(uTransmissionMap, clampedLightUv, 5.0).rgb;
  vec3 lightSurfT = srgbToLinear(max(lightSurfRawT - vec3(0.038), vec3(0.0)) / 0.962);
  float lightSurfMaxT = max(lightSurfT.r, max(lightSurfT.g, lightSurfT.b));
  float keyInFrontRoom = smoothstep(lightSurfZ - 0.025, lightSurfZ + 0.005, uLightPos.z);
  float keyThroughTrans = smoothstep(0.003, 0.020, lightSurfMaxT) * 0.88;
  float keyExposed = max(max(keyInFrontRoom, keyThroughTrans), keyInLamp * 0.90) * keyEscapeFactor;

  // Room bounce color tracks the actual key light (warm golden sun = warm cream-amber bounce!)
  vec3 normKeyCol = uLightColor / max(max(uLightColor.r, max(uLightColor.g, uLightColor.b)), 0.05);
  vec3 keyBounceTint = mix(uEnvWindowTint, normKeyCol * 1.08, clamp(uLightIntensity * keyExposed * 0.62, 0.0, 0.88));
  vec3 pracTint = (uHasEmission > 0.5) ? uPracticalColor : vec3(0.0);
  float pracStr = (uHasEmission > 0.5) ? uPracticalIntensity : 0.0;

  vec3 envDiffuse = evaluateRoomIBL(N, 0.92, keyBounceTint, uEnvWindowTint, pracTint, pracStr, L_key);
  vec3 envSpecular = evaluateRoomIBL(R, roughness, keyBounceTint, uEnvWindowTint, pracTint, pracStr, L_key);
  vec3 F_ibl = F_SchlickRoughness(NdotV, F0, roughness);
  vec3 kD_ibl = (vec3(1.0) - F_ibl) * (1.0 - metallic);

  // Bare metals reflect the lit room proportionally to actual foreground illumination:
  // When backlit behind the curtain and sitting in shadow, metals drop into dark grounded silhouette
  // instead of glowing self-luminously, keeping only a subtle Fresnel grazing rim!
  float keyVis = clamp(max(keyShadowRGB.r, max(keyShadowRGB.g, keyShadowRGB.b)), 0.0, 1.0);
  float keyInFront = smoothstep(fragZ - 0.12, fragZ + 0.16, uLightPos.z);
  float litRoomFactor = mix(0.08, 1.0, max(keyVis * 0.90, keyInFront * 0.65));
  float rimFresnel = (1.0 - keyInFront) * pow(max(1.0 - NdotV, 0.0), 2.8) * 0.12;

  float roomRadiance = (uLightIntensity * keyExposed * (0.13 * litRoomFactor + rimFresnel)) + pracStr * 0.15;
  float specIblScale = uAmbientFill * mix(1.10, 0.35, roughness) + metallic * roomRadiance * mix(0.85, 0.35, roughness);

  vec3 ambientDiffuse = kD_ibl * albedo * envDiffuse * uAmbientFill * contactAO;
  vec3 ambientSpec = F_ibl * envSpecular * specIblScale * specAO;

  // Subtle ambient sky backlight through sheer linen curtain only (not empty clear glass)
  vec3 ambientTrans = transmission * uEnvWindowTint * uAmbientFill * (1.0 - isGlass) * 0.52;

  vec3 hdrColor = ambientDiffuse + ambientSpec + ambientTrans + keyTotal + pracTotal + selfEmission;
  vec3 bounceColor = keyDiff + pracDiff + selfEmission * 0.55;

  // Clamp below RGBA16F max (65504) to prevent +Inf -> NaN in ACES, and apply RGBA8 encode scale when active
  vec3 safeHdr = clamp(hdrColor, vec3(0.0), vec3(60000.0)) * uHdrEncodeScale;
  vec3 safeBounce = clamp(bounceColor, vec3(0.0), vec3(60000.0)) * uHdrEncodeScale;
  outHdr = vec4(safeHdr, 1.0);
  outBounce = vec4(safeBounce, 1.0);
  outShadow = vec4(clamp(keyShadowRGB, vec3(0.0), vec3(16.0)), contactAO);
}
