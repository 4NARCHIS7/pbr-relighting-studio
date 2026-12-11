#version 300 es
precision highp float;

in vec2 vUv;
out vec4 fragColor;

uniform sampler2D uDepthMap;
uniform sampler2D uTransmissionMap;

uniform float uAspect;
uniform vec3 uLightPos;
uniform vec3 uLightColor;
uniform float uLightIntensity;
uniform float uDepthScale;
uniform float uVolumetricStrength;
uniform float uHdrEncodeScale; // 1.0 for RGBA16F, 0.25 for RGBA8 fallback

const int VOL_STEPS = 18;
const int OCC_STEPS = 16;

vec3 srgbToLinear(vec3 c) {
  return pow(max(c, vec3(0.0)), vec3(2.2));
}

vec3 sampleTransmission(vec2 uv) {
  vec3 rawT = textureLod(uTransmissionMap, uv, 0.0).rgb;
  return srgbToLinear(max(rawT - vec3(0.03), vec3(0.0)) / 0.97);
}

float interleavedGradientNoise(vec2 fragCoord) {
  vec3 magic = vec3(0.06711056, 0.00583715, 52.9829189);
  return fract(magic.z * fract(dot(fragCoord, magic.xy)));
}

// Henyey-Greenstein scattering phase function (anisotropic forward haze)
float phaseHG(float cosTheta, float g) {
  float g2 = g * g;
  float denom = max(1.0 + g2 - 2.0 * g * cosTheta, 0.05);
  return (1.0 - g2) / (4.0 * 3.14159265 * pow(denom, 1.5));
}

void main() {
  if (uVolumetricStrength <= 0.002 || uLightIntensity <= 0.01) {
    fragColor = vec4(0.0);
    return;
  }

  // If the light is buried behind/under a solid opaque surface (e.g. under the table),
  // smoothly suppress volumetric scatter so light NEVER leaks through solid geometry!
  // Smooth mip-5 check (~bulb radius) prevents any 1-frame popping across curtain folds or muntins.
  vec2 lightUv = clamp(uLightPos.xy, vec2(0.002), vec2(0.998));
  float lightSurfZ = textureLod(uDepthMap, lightUv, 5.0).r * uDepthScale;
  vec3 lightSurfRawT = textureLod(uTransmissionMap, lightUv, 5.0).rgb;
  vec3 lightSurfT = srgbToLinear(max(lightSurfRawT - vec3(0.03), vec3(0.0)) / 0.97);
  float lightSurfMaxT = max(lightSurfT.r, max(lightSurfT.g, lightSurfT.b));
  float volInFront = smoothstep(lightSurfZ - 0.018, lightSurfZ + 0.004, uLightPos.z);
  float volThroughTrans = smoothstep(0.003, 0.020, lightSurfMaxT);
  float lightExposed = max(volInFront, volThroughTrans);

  if (lightExposed <= 0.001) {
    fragColor = vec4(0.0);
    return;
  }

  float ign = interleavedGradientNoise(gl_FragCoord.xy);
  float surfaceZ = texture(uDepthMap, vUv).r * uDepthScale;

  // Camera sits in front of the scene; march air column in front of visible surface
  float camZ = max(uDepthScale + 0.55, 0.95);

  vec3 lightPos3D = vec3((uLightPos.x - 0.5) * uAspect, uLightPos.y - 0.5, uLightPos.z);
  vec3 camPos3D = vec3(0.0, 0.0, 2.2);

  vec3 accum = vec3(0.0);

  for (int i = 0; i < VOL_STEPS; i++) {
    float frac = (float(i) + ign) / float(VOL_STEPS);
    // Concentrate samples slightly closer to the scene objects & curtain
    float zSample = mix(surfaceZ + 0.015, camZ, frac * frac);

    vec3 samplePos3D = vec3((vUv.x - 0.5) * uAspect, vUv.y - 0.5, zSample);
    vec3 toLight = lightPos3D - samplePos3D;
    float dist = length(toLight);
    vec3 L = toLight / max(dist, 1e-4);
    vec3 V = normalize(camPos3D - samplePos3D);

    // True 2.5D heightfield visibility from air voxel toward 3D light
    vec3 startUvZ = vec3(vUv, zSample);
    vec3 rayVec = uLightPos - startUvZ;
    float rayMaxZ = max(zSample, uLightPos.z);
    vec3 vis = vec3(1.0);
    float occJitter = fract(ign + float(i) * 0.381966);

    for (int j = 0; j < OCC_STEPS; j++) {
      float tj = (float(j) + 0.25 + occJitter * 0.72) / float(OCC_STEPS);
      vec3 sp = startUvZ + rayVec * tj;
      if (sp.x < 0.0 || sp.x > 1.0 || sp.y < 0.0 || sp.y > 1.0) break;

      float mapZ = textureLod(uDepthMap, sp.xy, 0.0).r * uDepthScale;
      if (mapZ - rayMaxZ > 0.14 * uDepthScale) continue;
      if (sp.z < mapZ - 0.004) {
        vec3 T = sampleTransmission(sp.xy);
        float maxT = max(T.r, max(T.g, T.b));
        if (maxT <= 0.012) {
          vis = vec3(0.0);
          break;
        }
        vis = min(vis, T * 0.92);
      }
    }

    float atten = 1.0 / (dist * dist + 0.12);
    float phase = phaseHG(dot(-V, L), 0.58);
    accum += vis * atten * phase;
  }

  vec3 shafts = (accum / float(VOL_STEPS)) * uLightColor * uLightIntensity * uVolumetricStrength * lightExposed * 0.42;
  fragColor = vec4(min(shafts, vec3(2.5)) * uHdrEncodeScale, 1.0);
}
