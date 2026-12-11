#version 300 es
precision highp float;

in vec2 vUv;
out vec4 fragColor;

uniform sampler2D uSourceTex;
uniform vec2 uTexelSize;
uniform int uMode;       // 0 = soft-knee prefilter, 1 = Kawase downsample, 2 = Kawase upsample
uniform float uThreshold;
uniform float uSoftKnee;
uniform float uHdrEncodeScale; // 1.0 for RGBA16F, 0.25 for RGBA8 fallback
uniform float uHdrDecodeScale; // 1.0 for RGBA16F, 4.0 for RGBA8 fallback

vec3 softPrefilter(vec3 c) {
  float br = max(c.r, max(c.g, c.b));
  float knee = uThreshold * uSoftKnee + 1e-4;
  float soft = clamp(br - uThreshold + knee, 0.0, 2.0 * knee);
  soft = (soft * soft) / (4.0 * knee + 1e-5);
  float contrib = max(soft, br - uThreshold) / max(br, 1e-4);
  return c * clamp(contrib, 0.0, 4.0);
}

void main() {
  if (uMode == 0) {
    // 4-tap box prefilter suppresses single-pixel specular fireflies cleanly
    vec2 o = uTexelSize * 0.5;
    vec3 c = (
      texture(uSourceTex, vUv + vec2(-o.x, -o.y)).rgb +
      texture(uSourceTex, vUv + vec2( o.x, -o.y)).rgb +
      texture(uSourceTex, vUv + vec2(-o.x,  o.y)).rgb +
      texture(uSourceTex, vUv + vec2( o.x,  o.y)).rgb
    ) * 0.25;
    // Decode RGBA8-compressed HDR back into linear range before soft-knee threshold
    c *= uHdrDecodeScale;
    // Clamp extreme HDR spikes before bloom to keep halation filmic
    c = min(c, vec3(12.0));
    fragColor = vec4(softPrefilter(c) * uHdrEncodeScale, 1.0);
    return;
  }

  if (uMode == 1) {
    // Dual-Kawase 5-tap downsample (also reused to cleanly blur 1-Bounce GI!)
    vec2 hp = uTexelSize * 0.5;
    vec3 sum = texture(uSourceTex, vUv).rgb * 4.0;
    sum += texture(uSourceTex, vUv - hp).rgb;
    sum += texture(uSourceTex, vUv + hp).rgb;
    sum += texture(uSourceTex, vUv + vec2(hp.x, -hp.y)).rgb;
    sum += texture(uSourceTex, vUv + vec2(-hp.x, hp.y)).rgb;
    fragColor = vec4(sum / 8.0, 1.0);
    return;
  }

  // Dual-Kawase 8-tap tent upsample
  vec2 hp = uTexelSize * 0.5;
  vec3 sum = vec3(0.0);
  sum += texture(uSourceTex, vUv + vec2(-hp.x * 2.0, 0.0)).rgb;
  sum += texture(uSourceTex, vUv + vec2(-hp.x, hp.y)).rgb * 2.0;
  sum += texture(uSourceTex, vUv + vec2(0.0, hp.y * 2.0)).rgb;
  sum += texture(uSourceTex, vUv + vec2(hp.x, hp.y)).rgb * 2.0;
  sum += texture(uSourceTex, vUv + vec2(hp.x * 2.0, 0.0)).rgb;
  sum += texture(uSourceTex, vUv + vec2(hp.x, -hp.y)).rgb * 2.0;
  sum += texture(uSourceTex, vUv + vec2(0.0, -hp.y * 2.0)).rgb;
  sum += texture(uSourceTex, vUv + vec2(-hp.x, -hp.y)).rgb * 2.0;
  fragColor = vec4(sum / 12.0, 1.0);
}
