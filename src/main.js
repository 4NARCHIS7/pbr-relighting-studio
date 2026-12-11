// =============================================================================
// 2.5D PBR Dynamic Relighting Studio v2 — Multi-Pass HDR WebGL2 Cinema Engine
//   - 7 PBR Maps (Albedo, Normal, Depth, Metallic, Roughness, Transmission, Emission)
//   - Colored Translucent Shadows + Glass Caustics + Backlit Curtain SSS
//   - Auto-Detected 3D Practical Room Light from emission.png
//   - Analytic Directional Window/Room IBL + Depth-Horizon Contact AO
//   - Quarter-Res Volumetric God-Rays + 1-Bounce Color Bleed + Dual-Kawase Bloom
//   - Live Diagonal Breakdown Wipe + Seamless 11-Second X/Twitter Demo Reel
// =============================================================================

import {
  NANO_BANANA_MODEL,
  PBR_MAP_SPECS,
  isAllowedRasterMime,
  prepareSourcePhoto,
  requestMapFromGemini,
  postProcessGeneratedMap,
  buildStoreZip,
} from './pbr-generator.js';

const MAP_NAMES = [
  'albedo',
  'normal',
  'depth',
  'metallic',
  'roughness',
  'transmission',
  'emission',
];

const DEFAULTS = {
  lightX: 0.68,
  lightY: 0.64,
  lightZ: 0.22,
  lightColor: '#ffd49b',
  lightIntensity: 1.85,
  lightRadius: 0.036,
  ambientFill: 0.036,
  envWindowColor: '#efe2ce',
  practicalIntensity: 0.0,
  practicalColor: '#ffc67a',
  translucencyStrength: 0.95,
  causticStrength: 1.45,
  volumetricStrength: 0.30,
  bounceStrength: 0.45,
  bloomStrength: 0.16,
  contactAO: 0.75,
  depthScale: 0.40,
  shadowSoftness: 0.28,
  shadowBias: 0.0065,
  normalStrength: 1.0,
  flipNormalX: false,
  flipNormalY: false,
  roughnessMult: 1.0,
  metallicMult: 1.0,
  debugMode: 0,
  autoAnimate: false,
  animSpeed: 0.55,
  showGizmo: true,
  showVfxLabels: true,
  wipeProgress: 0.0,
  bloomThreshold: 1.02,
  exposure: 1.0,
  vignette: 0.14,
  camZoom: 1.0,
  camCenterX: 0.48,
  camCenterY: 0.36,
};

const state = { ...DEFAULTS };

// Runtime studio VFX composite & 2D slate state (driven by 11s Director's Cut or manual wipe)
const reelComposite = {
  layerLeft: 0,
  layerRight: 0,
  leftExtra: [0, 0],
  leftCuts: [2.0, 2.0],
  rightExtra: [0, 0],
  rightCuts: [2.0, 2.0],
  blendLayer: 0,
  blendAmt: 0.0,
  slateMainColor: '',
  columnLabels: [],
  splitPos: 0.0,
  splitActive: false,
  splitDir: 1.0,
  gizmoAlpha: 0.0,
  slateTop: '',
  slateMain: '',
  slateSub: '',
  slateAlpha: 0.0,
  splitLabelLeft: '',
  splitLabelRight: '',
  splitLabelAlpha: 1.0,
  soloRightLabel: '',
  soloRightAlpha: 0.0,
  progress: 0.0,
};

// Auto-computed practical 3D emitter extracted from emission.png + depth.png
const practical = {
  hasEmission: false,
  u: 0.16,
  v: 0.46,
  depthNorm: 0.68,
};

// DOM References
const canvas = document.getElementById('gl-canvas');
const overlayCanvas = document.getElementById('vfx-overlay-canvas');
const overlayCtx = overlayCanvas.getContext('2d');
const exportCanvas = document.createElement('canvas');
const exportCtx = exportCanvas.getContext('2d', { alpha: false });
const canvasWrap = document.getElementById('canvas-wrap');
const sceneMetaEl = document.getElementById('scene-meta');
const emissionStatusEl = document.getElementById('emission-status');
const lightReticle = document.getElementById('light-reticle');
const lightReticleLabel = document.getElementById('light-reticle-label');
const globalDropOverlay = document.getElementById('global-drop-overlay');
const toastEl = document.getElementById('toast');
const recPill = document.getElementById('rec-pill');
const recTimerEl = document.getElementById('rec-timer');
const exportBtn = document.getElementById('export-btn');
const exportBtnLabel = document.getElementById('export-btn-label');
const reelPreviewBtn = document.getElementById('reel-preview-btn');
const reelRecordBtn = document.getElementById('reel-record-btn');
const reelRenderBtn = document.getElementById('reel-render-btn');

// Scene dimensions (updated automatically from albedo.png)
let sceneWidth = 1024;
let sceneHeight = 768;

// WebGL2 objects
let gl = null;
let vao = null;
let hdrInternalFormat = 0;
let hdrPixelType = 0;
let hdrEncodeScale = 1.0;
let hdrDecodeScale = 1.0;
let maxTextureSize = 4096;
let glContextLost = false;
let cachedShaderSources = null;
let overlayBlitWidth = 0;
let overlayBlitHeight = 0;

const NON_COLOR_MAPS = new Set(['normal', 'depth', 'metallic', 'roughness', 'transmission']);

const programs = {};
const uniforms = {};
const textures = {};
const loadedImages = {};
const activeObjectUrls = {};
const mapLoadSeq = {};
let hasOriginalPhoto = false;
let isDemoSceneActive = true;

// Multi-pass HDR framebuffers
let fboState = {
  width: 0,
  height: 0,
  main: null,
  bounceHalf: null,
  bounceQuarter: null,
  vol: null,
  volEighth: null,
  volBlur: null,
  bloomDown: [],
};

// Animation, keyboard, reel & recording state
let animPhase = 0;
let lastFrameTime = performance.now();
let fpsFrames = 0;
let fpsLastStamp = performance.now();
let currentFps = 0;
let lastDynamicUiSync = 0;
const heldKeys = new Set();

let reelActive = false;
let reelElapsed = 0;
let reelPaused = false; // frame-accurate review via window.reelSeek(t) from the console
let offlineRendering = false; // true while renderReelToMp4() drives the GPU frame by frame
let offlineAbort = false;
let reelRecordOneShot = false;
let reelPendingRecordStart = false;
const REEL_DURATION = 28.6;

let mediaRecorder = null;
let recStartTime = 0;
let recTimerHandle = null;
let hudWasHiddenBeforeRec = false;
let recFilenamePrefix = 'relighting-studio';
let toastTimeout = null;
let dragDepth = 0;

// Local server capabilities (probed only on loopback so static hosts get zero 404s)
const serverCaps = {
  mp4Export: false,
  generateProxy: false,
  hasEnvKey: false,
};

// BYOK AI Map Generator runtime state
const AI_SESSION_KEY_STORAGE = 'pbr_studio_gemini_key_session';
let aiSourcePhoto = null;
let aiSourceIsNewScene = false;
let aiStageReqSeq = 0;
let aiPhotoSeq = 0;
let aiAppliedPhotoSeq = 0;
let aiAbortController = null;
let aiRunning = false;
const aiGeneratedBlobs = {};

// -----------------------------------------------------------------------------
// Utilities
// -----------------------------------------------------------------------------
function showToast(msg, duration = 2400) {
  toastEl.textContent = msg;
  toastEl.classList.add('visible');
  clearTimeout(toastTimeout);
  toastTimeout = setTimeout(() => {
    toastEl.classList.remove('visible');
  }, duration);
}

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function lerp(a, b, t) {
  return a + (b - a) * t;
}

function smoothstep(edge0, edge1, x) {
  const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

// Quintic C2-smooth step (f'=0, f''=0 at endpoints; calmer 1.875 peak velocity vs cubic's 3.0)
function smootherstep(edge0, edge1, x) {
  const c = clamp((x - edge0) / (edge1 - edge0), 0, 1);
  return c * c * c * (c * (c * 6 - 15) + 10);
}

// Time-aware Catmull-Rom (X/Y) + PCHIP monotone (Z & optical scalars) spline evaluator.
// Gives continuous heavy Technocrane motion with ZERO mid-flight stops and ZERO Z-overshoot!
function evalTrackSpline(keys, t, clampEnds = true) {
  const n = keys.length;
  if (t <= keys[0].t) return { ...keys[0] };
  if (t >= keys[n - 1].t) return { ...keys[n - 1] };

  let i = 0;
  while (i < n - 2 && t > keys[i + 1].t) i++;

  const k0 = keys[i];
  const k1 = keys[i + 1];
  const dt = k1.t - k0.t;
  const u = clamp((t - k0.t) / dt, 0, 1);
  const u2 = u * u;
  const u3 = u2 * u;
  const h00 = 2 * u3 - 3 * u2 + 1;
  const h10 = u3 - 2 * u2 + u;
  const h01 = -2 * u3 + 3 * u2;
  const h11 = u3 - u2;

  const slopeAt = (idx, prop, monotone) => {
    if (idx <= 0) {
      if (clampEnds) return 0;
      return (keys[1][prop] - keys[0][prop]) / (keys[1].t - keys[0].t);
    }
    if (idx >= n - 1) {
      if (clampEnds) return 0;
      return (keys[n - 1][prop] - keys[n - 2][prop]) / (keys[n - 1].t - keys[n - 2].t);
    }
    const dtPrev = keys[idx].t - keys[idx - 1].t;
    const dtNext = keys[idx + 1].t - keys[idx].t;
    const vPrev = (keys[idx][prop] - keys[idx - 1][prop]) / dtPrev;
    const vNext = (keys[idx + 1][prop] - keys[idx][prop]) / dtNext;
    if (monotone) {
      if (vPrev * vNext <= 0) return 0; // PCHIP: mathematically zero Z-overshoot!
      return (2 * vPrev * vNext) / (vPrev + vNext);
    }
    return 0.5 * (vPrev + vNext) * 0.88; // tension 0.12 for weighted cinema X/Y arcs
  };

  const interp = (prop, monotone) => {
    const m0 = slopeAt(i, prop, monotone);
    const m1 = slopeAt(i + 1, prop, monotone);
    return h00 * k0[prop] + h10 * (m0 * dt) + h01 * k1[prop] + h11 * (m1 * dt);
  };

  const uSmooth = smoothstep(0, 1, u);
  return {
    x: interp('x', false),
    y: interp('y', false),
    z: interp('z', true),
    inten: interp('inten', true),
    col: lerpHexColor(k0.col, k1.col, uSmooth),
    envCol: lerpHexColor(k0.envCol, k1.envCol, uSmooth),
    ambFill: interp('ambFill', true),
    lightRad: interp('lightRad', true),
    shadSoft: interp('shadSoft', true),
    volStr: interp('volStr', true),
    caustStr: interp('caustStr', true),
    transStr: interp('transStr', true),
  };
}

function easeOutCubic(t) {
  const c = clamp(t, 0, 1);
  return 1 - Math.pow(1 - c, 3);
}

function easeInOutCubic(t) {
  const c = clamp(t, 0, 1);
  return c < 0.5 ? 4 * c * c * c : 1 - Math.pow(-2 * c + 2, 3) / 2;
}

function easeInOutQuart(t) {
  const c = clamp(t, 0, 1);
  return c < 0.5 ? 8 * c * c * c * c : 1 - Math.pow(-2 * c + 2, 4) / 2;
}

function easeOutExpo(t) {
  const c = clamp(t, 0, 1);
  return c >= 1 ? 1 : 1 - Math.pow(2, -10 * c);
}

function easeInOutSine(t) {
  const c = clamp(t, 0, 1);
  return -(Math.cos(Math.PI * c) - 1) / 2;
}

function hexToRgb01(hex) {
  const clean = hex.replace('#', '');
  return [
    parseInt(clean.slice(0, 2), 16) / 255,
    parseInt(clean.slice(2, 4), 16) / 255,
    parseInt(clean.slice(4, 6), 16) / 255,
  ];
}

function rgb01ToHex(r, g, b) {
  const toHex = (c) =>
    Math.round(clamp(c, 0, 1) * 255)
      .toString(16)
      .padStart(2, '0');
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
}

function hexToLinearRgb(hex) {
  const [r, g, b] = hexToRgb01(hex);
  return [Math.pow(r, 2.2), Math.pow(g, 2.2), Math.pow(b, 2.2)];
}

function lerpHexColor(hexA, hexB, t) {
  const a = hexToRgb01(hexA);
  const b = hexToRgb01(hexB);
  return rgb01ToHex(lerp(a[0], b[0], t), lerp(a[1], b[1], t), lerp(a[2], b[2], t));
}

function formatTimecode(ms) {
  const totalSec = Math.floor(ms / 1000);
  const mins = String(Math.floor(totalSec / 60)).padStart(2, '0');
  const secs = String(totalSec % 60).padStart(2, '0');
  return `${mins}:${secs}`;
}

// -----------------------------------------------------------------------------
// WebGL2 Compilation & Framebuffer Management
// -----------------------------------------------------------------------------
function compileShader(type, source, label) {
  const shader = gl.createShader(type);
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(shader);
    gl.deleteShader(shader);
    throw new Error(`${label} compile error:\n${log}`);
  }
  return shader;
}

function createProgram(vertSrc, fragSrc, label) {
  const vert = compileShader(gl.VERTEX_SHADER, vertSrc, 'relight.vert');
  const frag = compileShader(gl.FRAGMENT_SHADER, fragSrc, label);
  const prog = gl.createProgram();
  gl.attachShader(prog, vert);
  gl.attachShader(prog, frag);
  gl.linkProgram(prog);
  gl.deleteShader(vert);
  gl.deleteShader(frag);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    const log = gl.getProgramInfoLog(prog);
    gl.deleteProgram(prog);
    throw new Error(`${label} link error:\n${log}`);
  }
  return prog;
}

function cacheUniforms(prog, names) {
  const map = {};
  for (const name of names) {
    map[name] = gl.getUniformLocation(prog, name);
  }
  return map;
}

function createColorTexture(w, h) {
  const tex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texImage2D(gl.TEXTURE_2D, 0, hdrInternalFormat, w, h, 0, gl.RGBA, hdrPixelType, null);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  return tex;
}

function createFbo(w, h, numAttachments = 1) {
  const fbo = gl.createFramebuffer();
  gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
  const texs = [];
  const drawBufs = [];
  for (let i = 0; i < numAttachments; i++) {
    const tex = createColorTexture(w, h);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0 + i, gl.TEXTURE_2D, tex, 0);
    texs.push(tex);
    drawBufs.push(gl.COLOR_ATTACHMENT0 + i);
  }
  gl.drawBuffers(drawBufs);
  const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  if (status !== gl.FRAMEBUFFER_COMPLETE) {
    for (const tex of texs) gl.deleteTexture(tex);
    gl.deleteFramebuffer(fbo);
    throw new Error(`Framebuffer incomplete (${w}x${h}): 0x${status.toString(16)}`);
  }
  return { fbo, textures: texs, tex: texs[0], width: w, height: h };
}

function destroyFbo(target) {
  if (!target || !gl) return;
  for (const tex of target.textures) gl.deleteTexture(tex);
  gl.deleteFramebuffer(target.fbo);
}

function destroyFboBundle(bundle) {
  if (!bundle) return;
  destroyFbo(bundle.main);
  destroyFbo(bundle.bounceHalf);
  destroyFbo(bundle.bounceQuarter);
  destroyFbo(bundle.vol);
  destroyFbo(bundle.volEighth);
  destroyFbo(bundle.volBlur);
  for (const b of bundle.bloomDown || []) destroyFbo(b);
}

function allocateFboBundle(w, h) {
  const hw = Math.max(1, w >> 1);
  const hh = Math.max(1, h >> 1);
  const qw = Math.max(1, w >> 2);
  const qh = Math.max(1, h >> 2);
  const ew = Math.max(1, w >> 3);
  const eh = Math.max(1, h >> 3);
  const sw = Math.max(1, w >> 4);
  const sh = Math.max(1, h >> 4);

  const created = [];
  const track = (fbo) => {
    created.push(fbo);
    return fbo;
  };
  try {
    return {
      width: w,
      height: h,
      main: track(createFbo(w, h, 3)), // [0]=HDR beauty, [1]=Diffuse/Emission bounce, [2]=Live Shadows+Caustics AOV
      bounceHalf: track(createFbo(hw, hh, 1)),
      bounceQuarter: track(createFbo(qw, qh, 1)),
      vol: track(createFbo(qw, qh, 1)),
      volEighth: track(createFbo(ew, eh, 1)),
      volBlur: track(createFbo(qw, qh, 1)),
      bloomDown: [
        track(createFbo(hw, hh, 1)),
        track(createFbo(qw, qh, 1)),
        track(createFbo(ew, eh, 1)),
        track(createFbo(sw, sh, 1)),
      ],
    };
  } catch (err) {
    for (const fbo of created) destroyFbo(fbo);
    throw err;
  }
}

function resizeFramebuffers(w, h) {
  if (!gl || glContextLost || gl.isContextLost() || w < 1 || h < 1) return;
  if (fboState.width === w && fboState.height === h && fboState.main) return;

  let nextBundle;
  try {
    nextBundle = allocateFboBundle(w, h);
  } catch (err) {
    // Fallback cleanly to RGBA8 if 3-attachment RGBA16F MRT fails on this GPU/driver
    if (hdrInternalFormat === gl.RGBA16F) {
      console.warn('RGBA16F MRT framebuffer failed; falling back to scaled RGBA8:', err);
      hdrInternalFormat = gl.RGBA8;
      hdrPixelType = gl.UNSIGNED_BYTE;
      hdrEncodeScale = 0.25;
      hdrDecodeScale = 4.0;
      nextBundle = allocateFboBundle(w, h);
    } else {
      throw err;
    }
  }

  const prev = fboState;
  fboState = nextBundle;
  destroyFboBundle(prev);
}

// -----------------------------------------------------------------------------
// PBR Texture Loading & Practical Emission Centroid Analyzer
// -----------------------------------------------------------------------------
function getPlaceholderPixel(mapName) {
  if (mapName === 'normal') return new Uint8Array([128, 128, 255, 255]);
  if (mapName === 'depth') return new Uint8Array([128, 128, 128, 255]);
  if (mapName === 'metallic') return new Uint8Array([0, 0, 0, 255]);
  if (mapName === 'roughness') return new Uint8Array([140, 140, 140, 255]);
  if (mapName === 'transmission') return new Uint8Array([0, 0, 0, 255]);
  if (mapName === 'emission') return new Uint8Array([0, 0, 0, 255]);
  return new Uint8Array([160, 160, 160, 255]);
}

function createPlaceholderTexture(mapName) {
  const tex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, tex);
  const pixel = getPlaceholderPixel(mapName);

  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  return tex;
}

function resetTextureToPlaceholder(mapName) {
  delete loadedImages[mapName];
  if (mapName === 'original') {
    hasOriginalPhoto = false;
  }
  if (activeObjectUrls[mapName]) {
    URL.revokeObjectURL(activeObjectUrls[mapName]);
    delete activeObjectUrls[mapName];
  }
  const tex = textures[mapName];
  if (tex && gl && !glContextLost && !gl.isContextLost()) {
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, getPlaceholderPixel(mapName));
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  }
  const dz = document.querySelector(`.dropzone[data-map="${mapName}"]`);
  const thumb = dz?.querySelector('.drop-thumb');
  if (thumb) thumb.removeAttribute('src');
  if (mapName === 'emission' || mapName === 'depth') {
    analyzeEmissionLight();
  }
}

function analyzeEmissionLight() {
  const emImg = loadedImages.emission;
  if (!emImg) {
    practical.hasEmission = false;
    emissionStatusEl.textContent = 'No map';
    return;
  }

  const size = 128;
  const eCanvas = document.createElement('canvas');
  eCanvas.width = size;
  eCanvas.height = size;
  const eCtx = eCanvas.getContext('2d', { willReadFrequently: true });
  eCtx.drawImage(emImg, 0, 0, size, size);
  const eData = eCtx.getImageData(0, 0, size, size).data;

  let dData = null;
  if (loadedImages.depth) {
    const dCanvas = document.createElement('canvas');
    dCanvas.width = size;
    dCanvas.height = size;
    const dCtx = dCanvas.getContext('2d', { willReadFrequently: true });
    dCtx.drawImage(loadedImages.depth, 0, 0, size, size);
    dData = dCtx.getImageData(0, 0, size, size).data;
  }

  let sumW = 0;
  let sumU = 0;
  let sumV = 0;
  let sumD = 0;
  let sumR = 0;
  let sumG = 0;
  let sumB = 0;

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const idx = (y * size + x) * 4;
      const r = eData[idx];
      const g = eData[idx + 1];
      const b = eData[idx + 2];
      const maxC = Math.max(r, g, b);
      if (maxC < 20) continue; // ignore near-black AI floor noise

      const w = (maxC - 16) / 239;
      const u = (x + 0.5) / size;
      const v = 1.0 - (y + 0.5) / size;
      const depthNorm = dData ? dData[idx] / 255 : 0.65;

      sumW += w;
      sumU += u * w;
      sumV += v * w;
      sumD += depthNorm * w;
      sumR += (r / 255) * w;
      sumG += (g / 255) * w;
      sumB += (b / 255) * w;
    }
  }

  if (sumW > 0.25) {
    practical.hasEmission = true;
    practical.u = sumU / sumW;
    practical.v = sumV / sumW;
    practical.depthNorm = sumD / sumW;

    // Normalize extracted tint so it stays luminous & natural
    let avgR = sumR / sumW;
    let avgG = sumG / sumW;
    let avgB = sumB / sumW;
    const peak = Math.max(avgR, avgG, avgB, 0.001);
    avgR /= peak;
    avgG /= peak;
    avgB /= peak;
    setPracticalColor(rgb01ToHex(avgR, avgG, avgB));
    emissionStatusEl.textContent = `3D (${practical.u.toFixed(2)}, ${practical.v.toFixed(2)})`;
  } else {
    practical.hasEmission = false;
    emissionStatusEl.textContent = 'Empty map';
  }
}

function clampImageToMaxTextureSize(img) {
  const w = img.naturalWidth || img.width || 0;
  const h = img.naturalHeight || img.height || 0;
  if (!w || !h || (w <= maxTextureSize && h <= maxTextureSize)) {
    return { source: img, width: w, height: h };
  }
  const scale = maxTextureSize / Math.max(w, h);
  const tw = Math.max(1, Math.floor(w * scale));
  const th = Math.max(1, Math.floor(h * scale));
  const c = document.createElement('canvas');
  c.width = tw;
  c.height = th;
  const ctx = c.getContext('2d');
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(img, 0, 0, tw, th);
  return { source: c, width: tw, height: th, tempCanvas: c };
}

function uploadTextureImage(mapName, img) {
  loadedImages[mapName] = img;
  if (!gl || glContextLost || gl.isContextLost()) {
    if (mapName === 'original') hasOriginalPhoto = true;
    return;
  }
  const tex = textures[mapName];
  if (!tex) return;

  const { source, width, height, tempCanvas } = clampImageToMaxTextureSize(img);
  const isDataMap = NON_COLOR_MAPS.has(mapName);

  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
  gl.pixelStorei(
    gl.UNPACK_COLORSPACE_CONVERSION_WEBGL,
    isDataMap ? gl.NONE : gl.BROWSER_DEFAULT_WEBGL
  );
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
  gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
  gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.BROWSER_DEFAULT_WEBGL);
  if (tempCanvas) {
    tempCanvas.width = 0;
    tempCanvas.height = 0;
  }

  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);

  // Generate mipmaps on normal, depth & transmission (smooth glass curvature, zero shadow acne, zero IBL flicker!)
  if (mapName === 'normal' || mapName === 'depth' || mapName === 'transmission') {
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.generateMipmap(gl.TEXTURE_2D);
  } else {
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  }

  if (mapName === 'original') {
    hasOriginalPhoto = true;
    return;
  }

  if (mapName === 'albedo') {
    sceneWidth = width || 1024;
    sceneHeight = height || 768;
    updateCanvasLayout();
  }

  if (mapName === 'emission' || mapName === 'depth') {
    analyzeEmissionLight();
  }

  updateSceneMeta();
}

function updateSceneMeta() {
  const count = MAP_NAMES.filter((m) => Boolean(loadedImages[m])).length;
  const fpsSuffix = currentFps > 0 ? ` · ${currentFps} fps` : '';
  sceneMetaEl.textContent = `${sceneWidth} × ${sceneHeight} · ${count}/7 Maps${fpsSuffix}`;
}

async function loadImage(url) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error(`Failed to load image: ${url}`));
    img.src = url;
  });
}

function isLoopbackOrigin() {
  const host = window.location.hostname;
  return host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '::1';
}

let cachedDefaultPrefix = null;

async function loadMapFromDefaults(mapName, { bustCache = false } = {}) {
  const seq = (mapLoadSeq[mapName] || 0) + 1;
  mapLoadSeq[mapName] = seq;

  const exts = mapName === 'original' ? ['jpeg', 'jpg', 'png', 'webp'] : ['png', 'webp', 'jpg', 'jpeg'];
  const prefixes = cachedDefaultPrefix
    ? [cachedDefaultPrefix, ...['./maps', './public/maps'].filter((p) => p !== cachedDefaultPrefix)]
    : ['./maps', './public/maps'];
  const query = bustCache || isLoopbackOrigin() ? `?t=${Date.now()}` : '';

  for (const prefix of prefixes) {
    for (const ext of exts) {
      const url = `${prefix}/${mapName}.${ext}${query}`;
      try {
        const img = await loadImage(url);
        if (mapLoadSeq[mapName] !== seq) return false;
        cachedDefaultPrefix = prefix;
        if (activeObjectUrls[mapName]) {
          URL.revokeObjectURL(activeObjectUrls[mapName]);
          delete activeObjectUrls[mapName];
        }
        uploadTextureImage(mapName, img);
        updateDropzoneThumb(mapName, url);
        return true;
      } catch {
        if (mapLoadSeq[mapName] !== seq) return false;
        // Try next extension / path
      }
    }
  }
  return false;
}

function updateDropzoneThumb(mapName, src) {
  const dz = document.querySelector(`.dropzone[data-map="${mapName}"]`);
  if (!dz) return;
  const img = dz.querySelector('.drop-thumb');
  if (img) img.src = src;
}

async function loadMapFromFile(mapName, file) {
  if (offlineRendering) return;
  if (aiRunning) {
    showToast('Wait for or cancel AI map generation before replacing maps');
    return;
  }
  if (!file || !isAllowedRasterMime(file.type)) {
    showToast(`Ignored unsupported file for ${mapName} (use PNG, JPEG, WebP, or AVIF)`);
    return;
  }
  const seq = (mapLoadSeq[mapName] || 0) + 1;
  mapLoadSeq[mapName] = seq;

  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await loadImage(objectUrl);
    if (mapLoadSeq[mapName] !== seq) {
      URL.revokeObjectURL(objectUrl);
      return;
    }
    if (activeObjectUrls[mapName]) {
      URL.revokeObjectURL(activeObjectUrls[mapName]);
    }
    activeObjectUrls[mapName] = objectUrl;
    if (isDemoSceneActive && mapName !== 'original') {
      // Dropping custom non-demo maps without a matching original photo clears stale demo original.jpeg
      isDemoSceneActive = false;
      resetTextureToPlaceholder('original');
    }
    uploadTextureImage(mapName, img);
    updateDropzoneThumb(mapName, objectUrl);
    showToast(`Loaded ${mapName} (${img.naturalWidth}×${img.naturalHeight})`);
  } catch (err) {
    URL.revokeObjectURL(objectUrl);
    console.error(err);
    showToast(`Failed to decode ${file.name}`);
  }
}

// -----------------------------------------------------------------------------
// Aspect-Ratio-Locked Full-Viewport Canvas Sizing
// -----------------------------------------------------------------------------
function updateCanvasLayout() {
  if (offlineRendering) return;

  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const imgAspect = sceneWidth / sceneHeight;
  const viewAspect = vw / vh;

  let displayW;
  let displayH;
  if (viewAspect > imgAspect) {
    displayH = vh;
    displayW = Math.round(vh * imgAspect);
  } else {
    displayW = vw;
    displayH = Math.round(vw / imgAspect);
  }

  canvasWrap.style.width = `${displayW}px`;
  canvasWrap.style.height = `${displayH}px`;

  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const maxDim = 1440;
  let bufW = Math.round(displayW * dpr);
  let bufH = Math.round(displayH * dpr);
  const scale = Math.min(1, maxDim / Math.max(bufW, bufH));
  bufW = Math.max(1, Math.round(bufW * scale));
  bufH = Math.max(1, Math.round(bufH * scale));

  const isRecordingNow = Boolean(mediaRecorder && mediaRecorder.state === 'recording');
  if (canvas.width !== bufW || canvas.height !== bufH) {
    canvas.width = bufW;
    canvas.height = bufH;
    overlayCanvas.width = bufW;
    overlayCanvas.height = bufH;
    if (!isRecordingNow) {
      exportCanvas.width = bufW;
      exportCanvas.height = bufH;
    }
  }
  if (gl && !glContextLost && !gl.isContextLost()) {
    resizeFramebuffers(canvas.width, canvas.height);
  }
  updateLightReticle();
}

// -----------------------------------------------------------------------------
// Light Reticle Overlay
// -----------------------------------------------------------------------------
function updateLightReticle() {
  const pctX = clamp(state.lightX, -0.05, 1.05) * 100;
  const pctY = (1 - clamp(state.lightY, -0.05, 1.05)) * 100;
  lightReticle.style.left = `${pctX}%`;
  lightReticle.style.top = `${pctY}%`;
  lightReticle.style.setProperty('--reticle-color', state.lightColor);

  const ringPx = Math.round(16 + state.lightZ * 30);
  lightReticle.style.setProperty('--reticle-size', `${ringPx}px`);

  const isBehindForeground = state.lightZ < state.depthScale * 0.82;
  lightReticle.classList.toggle('is-behind', isBehindForeground);
  lightReticleLabel.textContent = isBehindForeground
    ? `Z ${state.lightZ.toFixed(2)} · BACK`
    : `Z ${state.lightZ.toFixed(2)}`;
}

// -----------------------------------------------------------------------------
// 28.6-Second X (Twitter) Master Cut — Villeneuve / Deakins Slow Cinema Pacing
//   1716 exact frames @ 60 FPS:
//   0.00-1.00s    THE PROOF: 100% full-frame flat original.jpeg (every viewer sees the real photo first!)
//   1.00-1.95s    L->R IGNITE: Slow quintic wipe (0.00 -> 1.00) turns the flat photo into live 3D light
//   1.95-20.60s   ACT I — Deliberate, hypnotic C2 3D light journey (zero rush, zero clips!):
//                 1) Left plaster wall micro-bumps (1.00-4.00s) -> weighted descent past lamp
//                 2) Low walnut table skim over @notmarat, around fig bowl & spoon (4.00-7.20s)
//                 3) Dive & linger INSIDE amber tea liquid (Z=0.29 BACK, 7.20-10.60s -> Blade Runner caustics!)
//                 4) Slow levitation UP out of fluted crystal glass (10.60-11.95s)
//                 5) Majestic 360° 3D orbit around Bialetti strictly IN FRONT of curtain (11.95-16.20s)
//                 6) Second climb HIGH UP -> slip BEHIND sheer linen -> serene backlit circle (16.20-20.60s)
//   20.60-24.40s  ACT II — Weighted Nano Banana 7 PBR maps proof (0.42-0.46s quintic wipes)
//   24.40-28.60s  ACT III — Blue Hour R->L -> 0.70s Villeneuve stillness -> 2650K click-on -> 1.85s Hero Hold!
// -----------------------------------------------------------------------------
const REEL_OPEN_HOLD = 1.00;
const REEL_OPEN_WIPE_END = 1.95;
const REEL_ZOOM_PEAK = 1.038;
const REEL_CAM_CENTER = [0.46, 0.28]; // keeps @notmarat cleanly above X's bottom-left video timer
const LAMP_ON_POWER = 1.90;
const REEL_LAMP_OFF_AMBIENT = 0.18;

// Act I: Villeneuve / Deakins slow continuous 3D light journey (verified 0 solid traps, 0 orbit clips!)
const ACT1_SPLINE = [
  // Stage 1: Raking left limewash plaster wall micro-bumps -> slow hypnotic descent past lamp
  { t: 1.00,  x: 0.040, y: 0.890, z: 0.285, inten: 1.85, col: '#ffd49b', envCol: '#efe2ce', ambFill: 0.030, lightRad: 0.024, shadSoft: 0.22, volStr: 0.17, caustStr: 1.65, transStr: 1.05 },
  { t: 2.50,  x: 0.045, y: 0.720, z: 0.295, inten: 1.88, col: '#ffd49b', envCol: '#efe2ce', ambFill: 0.028, lightRad: 0.024, shadSoft: 0.22, volStr: 0.17, caustStr: 1.65, transStr: 1.05 },
  { t: 4.00,  x: 0.055, y: 0.420, z: 0.380, inten: 1.86, col: '#ffd69e', envCol: '#efe2ce', ambFill: 0.026, lightRad: 0.024, shadSoft: 0.20, volStr: 0.14, caustStr: 1.75, transStr: 1.05 },
  // Stage 2: Weighted walnut table skim over @notmarat -> around ceramic fig bowl -> past silver spoon
  { t: 5.15,  x: 0.175, y: 0.200, z: 0.520, inten: 1.85, col: '#ffd8a4', envCol: '#efe2ce', ambFill: 0.024, lightRad: 0.022, shadSoft: 0.18, volStr: 0.10, caustStr: 1.85, transStr: 1.05 },
  { t: 6.25,  x: 0.335, y: 0.130, z: 0.610, inten: 1.85, col: '#ffd8a4', envCol: '#efe2ce', ambFill: 0.024, lightRad: 0.022, shadSoft: 0.18, volStr: 0.09, caustStr: 1.95, transStr: 1.08 },
  { t: 7.20,  x: 0.435, y: 0.085, z: 0.660, inten: 1.88, col: '#ffd69e', envCol: '#efe2ce', ambFill: 0.024, lightRad: 0.022, shadSoft: 0.16, volStr: 0.09, caustStr: 2.15, transStr: 1.12 },
  // Stage 3: Enter & linger INSIDE the amber tea liquid (Z=0.29 BACK -> molten crimson/amber caustics!)
  { t: 8.15,  x: 0.494, y: 0.168, z: 0.355, inten: 1.94, col: '#ffcf90', envCol: '#efe0ca', ambFill: 0.022, lightRad: 0.022, shadSoft: 0.16, volStr: 0.12, caustStr: 2.38, transStr: 1.22 },
  { t: 8.90,  x: 0.484, y: 0.184, z: 0.292, inten: 2.04, col: '#ffc274', envCol: '#eed6ba', ambFill: 0.020, lightRad: 0.024, shadSoft: 0.18, volStr: 0.18, caustStr: 2.58, transStr: 1.30 },
  { t: 9.80,  x: 0.514, y: 0.174, z: 0.290, inten: 2.06, col: '#ffc070', envCol: '#eed6ba', ambFill: 0.020, lightRad: 0.024, shadSoft: 0.18, volStr: 0.18, caustStr: 2.58, transStr: 1.30 },
  { t: 10.60, x: 0.498, y: 0.198, z: 0.298, inten: 1.98, col: '#ffce8c', envCol: '#efdec8', ambFill: 0.021, lightRad: 0.024, shadSoft: 0.16, volStr: 0.16, caustStr: 2.42, transStr: 1.24 },
  // Stage 4: Slow sculptural levitation UP out of the fluted glass rim
  { t: 11.95, x: 0.512, y: 0.345, z: 0.355, inten: 1.92, col: '#ffd49b', envCol: '#efe2ce', ambFill: 0.022, lightRad: 0.022, shadSoft: 0.14, volStr: 0.14, caustStr: 2.25, transStr: 1.12 },
  // Stage 5: Majestic 360° 3D orbit AROUND Bialetti strictly IN FRONT of curtain (Z >= 0.295 >> curtain 0.224!)
  { t: 12.90, x: 0.530, y: 0.455, z: 0.315, inten: 1.95, col: '#ffd69e', envCol: '#efe2ce', ambFill: 0.022, lightRad: 0.022, shadSoft: 0.13, volStr: 0.14, caustStr: 2.25, transStr: 1.08 },
  { t: 13.75, x: 0.625, y: 0.505, z: 0.295, inten: 1.98, col: '#ffd69e', envCol: '#efe2ce', ambFill: 0.022, lightRad: 0.022, shadSoft: 0.13, volStr: 0.15, caustStr: 2.20, transStr: 1.08 },
  { t: 14.55, x: 0.745, y: 0.390, z: 0.335, inten: 1.96, col: '#ffd69e', envCol: '#efe2ce', ambFill: 0.022, lightRad: 0.022, shadSoft: 0.13, volStr: 0.15, caustStr: 2.15, transStr: 1.08 },
  { t: 15.40, x: 0.620, y: 0.195, z: 0.495, inten: 1.92, col: '#ffdaa8', envCol: '#efe2ce', ambFill: 0.023, lightRad: 0.022, shadSoft: 0.14, volStr: 0.12, caustStr: 2.05, transStr: 1.06 },
  { t: 16.20, x: 0.535, y: 0.380, z: 0.385, inten: 1.94, col: '#ffd69e', envCol: '#efe2ce', ambFill: 0.023, lightRad: 0.022, shadSoft: 0.14, volStr: 0.15, caustStr: 2.15, transStr: 1.10 },
  // Stage 6: Second climb HIGH UP -> slip BEHIND sheer linen curtain -> serene golden backlit circle!
  { t: 17.10, x: 0.610, y: 0.575, z: 0.310, inten: 1.96, col: '#ffd092', envCol: '#efe0ca', ambFill: 0.024, lightRad: 0.024, shadSoft: 0.16, volStr: 0.22, caustStr: 1.95, transStr: 1.16 },
  { t: 18.00, x: 0.745, y: 0.725, z: 0.125, inten: 1.96, col: '#ffc47a', envCol: '#ead6bc', ambFill: 0.026, lightRad: 0.025, shadSoft: 0.18, volStr: 0.35, caustStr: 1.75, transStr: 1.24 },
  { t: 18.90, x: 0.620, y: 0.755, z: 0.088, inten: 1.94, col: '#ffbe70', envCol: '#e6d0b4', ambFill: 0.026, lightRad: 0.026, shadSoft: 0.18, volStr: 0.37, caustStr: 1.65, transStr: 1.26 },
  { t: 19.80, x: 0.555, y: 0.655, z: 0.092, inten: 1.92, col: '#ffc074', envCol: '#e8d2b6', ambFill: 0.026, lightRad: 0.026, shadSoft: 0.18, volStr: 0.36, caustStr: 1.70, transStr: 1.25 },
  { t: 20.60, x: 0.680, y: 0.615, z: 0.095, inten: 1.90, col: '#ffc278', envCol: '#ead6bc', ambFill: 0.026, lightRad: 0.026, shadSoft: 0.18, volStr: 0.35, caustStr: 1.70, transStr: 1.24 },
];

// Act III Blue Hour: Serene moonlight circling behind curtain -> emerging gently to z=0.320 on Hero Hold!
const ACT3_MOON_SPLINE = [
  { t: 24.40, x: 0.68, y: 0.62, z: 0.100, inten: 1.12, col: '#5690ff', envCol: '#4472c8', ambFill: 0.085, lightRad: 0.034, shadSoft: 0.24, volStr: 0.28, caustStr: 1.35, transStr: 1.18 },
  { t: 25.65, x: 0.56, y: 0.68, z: 0.105, inten: 1.34, col: '#5e99ff', envCol: '#4674c8', ambFill: 0.020, lightRad: 0.032, shadSoft: 0.22, volStr: 0.33, caustStr: 1.40, transStr: 1.22 },
  { t: 27.05, x: 0.74, y: 0.61, z: 0.235, inten: 1.58, col: '#6aa4ff', envCol: '#4876ca', ambFill: 0.017, lightRad: 0.030, shadSoft: 0.20, volStr: 0.28, caustStr: 1.45, transStr: 1.18 },
  { t: 28.10, x: 0.79, y: 0.56, z: 0.315, inten: 1.68, col: '#74aeff', envCol: '#4a78cc', ambFill: 0.016, lightRad: 0.028, shadSoft: 0.18, volStr: 0.22, caustStr: 1.50, transStr: 1.14 },
  { t: 28.60, x: 0.80, y: 0.555, z: 0.320, inten: 1.70, col: '#76b0ff', envCol: '#4a78cc', ambFill: 0.016, lightRad: 0.028, shadSoft: 0.18, volStr: 0.22, caustStr: 1.50, transStr: 1.14 },
];

// Static views: p = column-1 layer, e = columns 2/3, c = screen-X cuts ((2,2) = one layer)
const VIEW_PBR = { p: 0, e: [0, 0], c: [2.0, 2.0] };
const VIEW_EMISSION = { p: 9, e: [9, 9], c: [2.0, 2.0] };

const REEL_MAP_BEATS = [
  {
    start: 20.60, end: 21.80, wipe: 0.44,
    view: { p: 2, e: [3, 3], c: [0.38, 2.0] },
    kicker: 'NANO BANANA · 7 PBR MAPS', main: '',
    columns: [
      { text: '1/7 ALBEDO', a: 0.0, b: 0.38 },
      { text: '2/7 NORMAL', a: 0.38, b: 1.0 },
    ],
  },
  {
    start: 21.80, end: 23.25, wipe: 0.46,
    view: { p: 4, e: [10, 7], c: [0.38, 0.72] },
    kicker: 'NANO BANANA · 7 PBR MAPS', main: '',
    columns: [
      { text: '3/7 DEPTH', a: 0.0, b: 0.38 },
      { text: '4–5/7 METAL · ROUGH', a: 0.38, b: 0.72 },
      { text: '6/7 TRANSMISSION', a: 0.72, b: 1.0 },
    ],
  },
  {
    start: 23.25, end: 24.40, wipe: 0.42,
    view: VIEW_EMISSION,
    kicker: 'NANO BANANA · 7 PBR MAPS', main: '7/7 EMISSION',
    columns: [],
  },
];

function resetReelComposite() {
  reelComposite.layerLeft = 0;
  reelComposite.layerRight = 0;
  reelComposite.leftExtra = [0, 0];
  reelComposite.leftCuts = [2.0, 2.0];
  reelComposite.rightExtra = [0, 0];
  reelComposite.rightCuts = [2.0, 2.0];
  reelComposite.blendLayer = 0;
  reelComposite.blendAmt = 0.0;
  reelComposite.splitPos = 0.0;
  reelComposite.splitActive = false;
  reelComposite.splitDir = 1.0;
  reelComposite.gizmoAlpha = 0.0;
  reelComposite.slateTop = '';
  reelComposite.slateMain = '';
  reelComposite.slateMainColor = '';
  reelComposite.slateSub = '';
  reelComposite.slateAlpha = 0.0;
  reelComposite.splitLabelLeft = '';
  reelComposite.splitLabelRight = '';
  reelComposite.splitLabelAlpha = 1.0;
  reelComposite.soloRightLabel = '';
  reelComposite.soloRightAlpha = 0.0;
  reelComposite.columnLabels = [];
  reelComposite.progress = 0.0;
}

// Disjoint entering/leaving fade windows guarantee zero text overlap on shared column centers!
function columnLabelsFor(columns, side, splitPos) {
  return columns.map((c) => {
    const center = (c.a + c.b) * 0.5;
    let alpha = 1.0;
    if (side === 'entering') alpha = smoothstep(center + 0.01, center + 0.08, splitPos);
    if (side === 'leaving') alpha = 1.0 - smoothstep(center - 0.08, center - 0.01, splitPos);
    return { text: c.text, center, alpha };
  });
}

function applyReelAtTime(t) {
  const loopT = ((t % REEL_DURATION) + REEL_DURATION) % REEL_DURATION;
  reelComposite.progress = loopT / REEL_DURATION;

  // Defaults for this frame
  let x = 0.68;
  let y = 0.64;
  let z = 0.22;
  let inten = 1.85;
  let col = '#ffd49b';
  let envCol = '#efe2ce';
  let ambFill = 0.022;
  let lightRad = 0.024;
  let shadSoft = 0.16;
  let transStr = 1.10;
  let caustStr = 1.85;
  let volStr = 0.26;
  let bounceStr = 0.48;
  let bloomStr = 0.16;
  let bloomThr = 1.02;
  let lampPow = 0.0;
  let lampCol = '#ffc274';
  let exposure = 1.02;
  let vignette = 0.22;
  // Subconscious slow Technocrane push-in from 1.000 -> 1.038 across the full cut
  let camZoom = lerp(1.0, REEL_ZOOM_PEAK, smootherstep(REEL_OPEN_WIPE_END, 27.90, loopT));

  let layerLeft = 0;
  let layerRight = 0;
  let leftView = null;
  let rightView = null;
  let splitPos = 0.0;
  let splitActive = false;
  let splitDir = 1.0;
  let blendLayer = 0;
  let blendAmt = 0.0;
  let gizmoAlpha = 0.0;
  let kicker = '';
  let main = '';
  let mainColor = '';
  let slateAlpha = 1.0;
  let splitLabelLeft = '';
  let splitLabelRight = '';
  let splitLabelAlpha = 1.0;
  let soloRightLabel = '';
  let soloRightAlpha = 0.0;
  let columnLabels = [];

  const applySample = (s) => {
    x = s.x;
    y = s.y;
    z = s.z;
    inten = s.inten;
    col = s.col;
    envCol = s.envCol;
    ambFill = s.ambFill;
    lightRad = s.lightRad;
    shadSoft = s.shadSoft;
    volStr = s.volStr;
    caustStr = s.caustStr;
    transStr = s.transStr;
  };

  const setLampOn = () => {
    lampPow = practical.hasEmission ? LAMP_ON_POWER : 0.0;
    lampCol = '#ffc274';
    bloomStr = 0.23;
    bloomThr = 0.93;
    bounceStr = 0.58;
  };

  if (loopT < 20.60) {
    // OPENING (0.00-1.00s FULL ORIGINAL PHOTO -> 1.00-1.95s L->R wipe 0->100%) + ACT I (1.95-20.60s)
    applySample(evalTrackSpline(ACT1_SPLINE, loopT, true));
    bounceStr = 0.52;
    bloomStr = 0.17;

    if (loopT < REEL_OPEN_HOLD) {
      // 100% full-frame flat original photograph so every viewer sees the real input photo completely!
      layerLeft = 1;
      camZoom = 1.0;
      slateAlpha = 0.0;
      soloRightLabel = 'ORIGINAL PHOTO';
      soloRightAlpha = 1.0;
    } else if (loopT < REEL_OPEN_WIPE_END) {
      // Slow quintic L->R sweep from 0.00 -> 1.00 transforming the full photo into live 3D light!
      const wipeT = smootherstep(REEL_OPEN_HOLD, REEL_OPEN_WIPE_END, loopT);
      splitActive = true;
      splitDir = 1.0;
      splitPos = wipeT;
      layerLeft = 0;
      layerRight = 1;
      camZoom = 1.0;
      slateAlpha = 0.0;
      splitLabelLeft = 'REAL-TIME RELIGHT';
      splitLabelRight = 'ORIGINAL PHOTO';
      // Gently dissolve REAL-TIME RELIGHT right at end of wipe before Act I slate enters (ORIGINAL PHOTO already cleared!)
      splitLabelAlpha = 1.0 - smoothstep(1.68, 1.92, loopT);
    } else {
      layerLeft = 0;
      kicker = 'NANO BANANA · 1 PHOTO';
      main = 'REAL-TIME 3D LIGHT';
      slateAlpha = smoothstep(1.95, 2.35, loopT);
    }

    gizmoAlpha = 0.86 * smoothstep(1.28, 1.62, loopT) * (1.0 - smoothstep(20.20, 20.60, loopT));
  } else if (loopT < 24.40) {
    // ACT II: Weighted Nano Banana 7 PBR maps proof while light stays poised behind curtain
    applySample(ACT1_SPLINE[ACT1_SPLINE.length - 1]);
    gizmoAlpha = 0.0;

    let prev = { view: VIEW_PBR, columns: [] };
    for (const beat of REEL_MAP_BEATS) {
      if (loopT >= beat.start && loopT < beat.end) {
        const localT = loopT - beat.start;
        kicker = beat.kicker;
        main = beat.main;
        if (localT < beat.wipe) {
          splitActive = true;
          splitDir = 1.0;
          splitPos = smootherstep(0, 1, localT / beat.wipe);
          leftView = beat.view;
          rightView = prev.view;
          columnLabels = [
            ...columnLabelsFor(beat.columns, 'entering', splitPos),
            ...columnLabelsFor(prev.columns, 'leaving', splitPos),
          ];
        } else {
          leftView = beat.view;
          columnLabels = columnLabelsFor(beat.columns, 'full', 1.0);
        }
        break;
      }
      prev = beat;
    }
  } else {
    // ACT III: Deakins Blue Hour -> 0.70s Villeneuve stillness -> 130ms 2650K click-on -> 1.85s Hero Hold!
    applySample(evalTrackSpline(ACT3_MOON_SPLINE, loopT, true));
    exposure = 1.06;
    vignette = 0.23;
    bloomStr = 0.16;
    bloomThr = 1.00;
    bounceStr = 0.48;
    ambFill = lerp(REEL_LAMP_OFF_AMBIENT, ambFill, smoothstep(25.65, 26.25, loopT));

    if (loopT < 25.65) {
      if (loopT < 24.95) {
        const e = smootherstep(24.40, 24.95, loopT);
        splitActive = true;
        splitDir = -1.0;
        splitPos = 1.0 - e;
        leftView = VIEW_EMISSION;
        rightView = VIEW_PBR;
      }
      kicker = 'FROM EMISSION MAP';
      main = 'LAMP OFF';
    } else if (loopT < 25.78) {
      // 130ms tungsten filament inrush glow!
      const pClick = easeOutExpo((loopT - 25.65) / 0.13);
      lampPow = practical.hasEmission ? lerp(0.0, 2.25, pClick) : 0.0;
      lampCol = lerpHexColor('#ff6e22', '#ffb558', pClick);
      bloomStr = lerp(0.16, 0.32, pClick);
      bloomThr = lerp(1.00, 0.82, pClick);
      bounceStr = lerp(0.48, 0.68, pClick);
    } else if (loopT < 26.02) {
      // 240ms thermal settle into warm 2650K
      const pSettle = smoothstep(25.78, 26.02, loopT);
      lampPow = practical.hasEmission ? lerp(2.25, LAMP_ON_POWER, pSettle) : 0.0;
      lampCol = lerpHexColor('#ffb558', '#ffc274', pSettle);
      bloomStr = lerp(0.32, 0.23, pSettle);
      bloomThr = lerp(0.82, 0.93, pSettle);
      bounceStr = lerp(0.68, 0.58, pSettle);
    } else {
      setLampOn();
    }

    if (loopT >= 25.65) {
      kicker = 'FROM EMISSION MAP';
      main = 'LAMP ON';
      mainColor = '#ffe2b4';
      // Dissolve all HUD by 26.75s -> 1.85s of pure, uninterrupted text-free Villeneuve Hero Hold!
      slateAlpha = 1.0 - smoothstep(26.40, 26.75, loopT);
    }
  }

  state.lightX = x;
  state.lightY = y;
  state.lightZ = z;
  state.lightIntensity = inten;
  state.lightColor = col;
  state.envWindowColor = envCol;
  state.ambientFill = ambFill;
  state.lightRadius = lightRad;
  state.shadowSoftness = shadSoft;
  state.translucencyStrength = transStr;
  state.causticStrength = caustStr;
  state.volumetricStrength = volStr;
  state.bounceStrength = bounceStr;
  state.bloomStrength = bloomStr;
  state.bloomThreshold = bloomThr;
  state.practicalIntensity = lampPow;
  state.practicalColor = lampCol;
  state.exposure = exposure;
  state.vignette = vignette;
  state.camZoom = camZoom;
  state.camCenterX = REEL_CAM_CENTER[0];
  state.camCenterY = REEL_CAM_CENTER[1];
  state.wipeProgress = 0.0;
  state.debugMode = 0;

  const lv = leftView || { p: layerLeft, e: [layerLeft, layerLeft], c: [2.0, 2.0] };
  const rv = rightView || { p: layerRight, e: [layerRight, layerRight], c: [2.0, 2.0] };
  reelComposite.layerLeft = lv.p;
  reelComposite.leftExtra = lv.e;
  reelComposite.leftCuts = lv.c;
  reelComposite.layerRight = rv.p;
  reelComposite.rightExtra = rv.e;
  reelComposite.rightCuts = rv.c;
  reelComposite.blendLayer = blendLayer;
  reelComposite.blendAmt = blendAmt;
  reelComposite.splitPos = splitPos;
  reelComposite.splitActive = splitActive;
  reelComposite.splitDir = splitDir;
  reelComposite.gizmoAlpha = state.showGizmo ? gizmoAlpha : 0.0;
  reelComposite.slateTop = kicker;
  reelComposite.slateMain = main;
  reelComposite.slateMainColor = mainColor;
  reelComposite.slateSub = '';
  reelComposite.slateAlpha = slateAlpha;
  reelComposite.splitLabelLeft = splitLabelLeft;
  reelComposite.splitLabelRight = splitLabelRight;
  reelComposite.splitLabelAlpha = splitLabelAlpha;
  reelComposite.soloRightLabel = soloRightLabel;
  reelComposite.soloRightAlpha = soloRightAlpha;
  reelComposite.columnLabels = columnLabels;

  if (!offlineRendering) {
    const nowMs = performance.now();
    if (!document.body.classList.contains('hud-hidden') && nowMs - lastDynamicUiSync >= 100) {
      lastDynamicUiSync = nowMs;
      syncDynamicReelUi();
    }
    if (!reelActive) {
      updateLightReticle();
    }
  }
}

function drawVfxOverlay() {
  const w = overlayCanvas.width;
  const h = overlayCanvas.height;
  overlayCtx.clearRect(0, 0, w, h);

  if (!state.showVfxLabels || state.debugMode !== 0) return;

  const isManualWipe = !reelActive && state.wipeProgress > 0.001 && state.wipeProgress < 0.999;
  if (!reelActive && !isManualWipe) return;

  // Scale uniformly from both width and height so portrait/narrow scenes never clip pills
  const s = Math.max(Math.min(w / 1440, h / 1080), 0.45);
  const monoFont = '"SF Mono", "JetBrains Mono", ui-monospace, Menlo, monospace';
  const marginX = 36 * s;
  const marginY = 34 * s;
  const rad = 6 * s;
  const inkSoft = 'rgba(248, 244, 236, 0.80)';
  const ink = 'rgba(248, 244, 236, 0.96)';

  overlayCtx.save();
  overlayCtx.textBaseline = 'middle';

  const boxStyle = () => {
    overlayCtx.fillStyle = 'rgba(8, 10, 14, 0.66)';
    overlayCtx.strokeStyle = 'rgba(255, 248, 236, 0.14)';
    overlayCtx.lineWidth = Math.max(1, s);
  };
  const pillSize = (text, size, weight) => {
    overlayCtx.font = `${weight} ${size}px ${monoFont}`;
    const padX = 16 * s;
    const padY = 9 * s;
    return { w: overlayCtx.measureText(text).width + padX * 2, h: size * 1.15 + padY * 2, padX };
  };
  const drawPill = (x, y, text, size, weight, color, alpha) => {
    const m = pillSize(text, size, weight);
    overlayCtx.globalAlpha = alpha;
    boxStyle();
    overlayCtx.beginPath();
    overlayCtx.roundRect(x, y, m.w, m.h, rad);
    overlayCtx.fill();
    overlayCtx.stroke();
    overlayCtx.fillStyle = color;
    overlayCtx.fillText(text, x + m.padX, y + m.h * 0.5 + 0.5 * s);
  };

  // 1. Slate: kicker (20px) + main (30px) in one box at a fixed top-left anchor
  let slateBottom = marginY;
  const slateOn = reelActive && (reelComposite.slateTop || reelComposite.slateMain) &&
    reelComposite.slateAlpha > 0.01;
  if (slateOn) {
    const kickerSize = Math.round(20 * s);
    const mainSize = Math.round(30 * s);
    const padX = 20 * s;
    const padY = 12 * s;
    const lineGap = 6 * s;
    const lines = [
      reelComposite.slateTop ? { text: reelComposite.slateTop, size: kickerSize, weight: 500, color: inkSoft } : null,
      reelComposite.slateMain
        ? { text: reelComposite.slateMain, size: mainSize, weight: 600, color: reelComposite.slateMainColor || ink }
        : null,
    ].filter(Boolean);

    let maxW = 0;
    for (const line of lines) {
      overlayCtx.font = `${line.weight} ${line.size}px ${monoFont}`;
      maxW = Math.max(maxW, overlayCtx.measureText(line.text).width);
    }
    const contentH = lines.reduce((acc, l) => acc + l.size * 1.15, 0) + lineGap * (lines.length - 1);
    const boxW = maxW + padX * 2;
    const boxH = contentH + padY * 2;

    overlayCtx.globalAlpha = reelComposite.slateAlpha;
    boxStyle();
    overlayCtx.beginPath();
    overlayCtx.roundRect(marginX, marginY, boxW, boxH, rad);
    overlayCtx.fill();
    overlayCtx.stroke();

    let curY = marginY + padY;
    for (const line of lines) {
      overlayCtx.font = `${line.weight} ${line.size}px ${monoFont}`;
      overlayCtx.fillStyle = line.color;
      overlayCtx.fillText(line.text, marginX + padX, curY + line.size * 0.58);
      curY += line.size * 1.15 + lineGap;
    }
    slateBottom = marginY + boxH;
  }

  // 2. Static column labels for multi-column map views (one row, centred per column)
  if (reelActive && reelComposite.columnLabels.length) {
    const size = Math.round(24 * s);
    const rowY = slateBottom + 14 * s;
    for (const lab of reelComposite.columnLabels) {
      if (lab.alpha <= 0.01) continue;
      const m = pillSize(lab.text, size, 600);
      const lx = clamp(lab.center * w - m.w * 0.5, marginX, w - marginX - m.w);
      drawPill(lx, rowY, lab.text, size, 600, ink, lab.alpha);
    }
  }

  // 3. Static corner labels for the Reality Wipe / manual Before-After (no label riding the
  //    fast wipe line = no retinal smear). Each fades out just before the line reaches it.
  const showSplitLabels =
    (reelActive && reelComposite.splitActive && reelComposite.splitLabelLeft && reelComposite.splitLabelRight) ||
    isManualWipe;

  if (showSplitLabels) {
    const splitPos = reelActive ? reelComposite.splitPos : state.wipeProgress;
    const leftText = reelActive ? reelComposite.splitLabelLeft : 'ORIGINAL PHOTO';
    const rightText = reelActive ? reelComposite.splitLabelRight : 'REAL-TIME RELIGHT';
    const size = Math.round(26 * s);
    const lm = pillSize(leftText, size, 600);
    const rm = pillSize(rightText, size, 600);
    const lx = marginX;
    const rx = w - marginX - rm.w;
    const leftEdge = (lx + lm.w) / w;
    const rightEdge = rx / w;
    const labelAlpha = reelActive ? (reelComposite.splitLabelAlpha ?? 1.0) : 1.0;
    const leftAlpha = labelAlpha * smoothstep(leftEdge + 0.005, leftEdge + 0.06, splitPos);
    const rightAlpha = labelAlpha * (1.0 - smoothstep(rightEdge - 0.06, rightEdge - 0.005, splitPos));
    if (leftAlpha > 0.01) drawPill(lx, marginY, leftText, size, 600, ink, leftAlpha);
    if (rightAlpha > 0.01) drawPill(rx, marginY, rightText, size, 600, ink, rightAlpha);
  } else if (reelActive && reelComposite.soloRightLabel && reelComposite.soloRightAlpha > 0.01) {
    // Calmly holds ORIGINAL PHOTO across the 0.40s proof beat & smoothly fades out on dawn dissolve
    const size = Math.round(26 * s);
    const rm = pillSize(reelComposite.soloRightLabel, size, 600);
    const rx = w - marginX - rm.w;
    drawPill(rx, marginY, reelComposite.soloRightLabel, size, 600, ink, reelComposite.soloRightAlpha);
  }

  overlayCtx.restore();
}

// Expose look-dev debug hooks only on loopback or when explicitly requested via ?debug=1
if (isLoopbackOrigin() || new URLSearchParams(window.location.search).has('debug')) {
  window.reelSeek = (t) => {
    if (!reelActive) startReel(false);
    if (t === null || t === undefined) {
      reelPaused = false;
      return;
    }
    reelPaused = true;
    reelElapsed = Number(t);
    applyReelAtTime(reelElapsed);
  };

  window.studioDebug = {
    state,
    practical,
    reelComposite,
    frame() {
      drawFrame(false);
    },
    snapshot(maxWidth = 960) {
      drawFrame(false);
      const scale = Math.min(1, maxWidth / canvas.width);
      const c = document.createElement('canvas');
      c.width = Math.round(canvas.width * scale);
      c.height = Math.round(canvas.height * scale);
      const ctx = c.getContext('2d');
      ctx.drawImage(canvas, 0, 0, c.width, c.height);
      ctx.drawImage(overlayCanvas, 0, 0, c.width, c.height);
      const dataUrl = c.toDataURL('image/jpeg', 0.9);
      c.width = 0;
      c.height = 0;
      return dataUrl;
    },
  };
}

function stopReel() {
  if (!reelActive) return;
  const wasRecordingOneShot = reelRecordOneShot;
  reelActive = false;
  reelPaused = false;
  reelRecordOneShot = false;
  reelPendingRecordStart = false;
  if (wasRecordingOneShot && mediaRecorder && mediaRecorder.state === 'recording') {
    stopRecording();
  }
  document.body.classList.remove('is-reel-active');
  state.wipeProgress = 0.0;
  state.camZoom = 1.0;
  state.exposure = 1.0;
  state.vignette = 0.14;
  state.bloomThreshold = 1.02;
  state.camCenterX = DEFAULTS.camCenterX;
  state.camCenterY = DEFAULTS.camCenterY;
  resetReelComposite();
  overlayCtx.clearRect(0, 0, overlayCanvas.width, overlayCanvas.height);
  reelPreviewBtn.classList.remove('active');
  reelPreviewBtn.textContent = '▶ 28.6s Cut';
  syncAllUiFromState();
}

function startReel(recordOneShot = false) {
  state.autoAnimate = false;
  document.getElementById('auto-animate').checked = false;
  setDebugMode(0);
  reelActive = true;
  reelElapsed = 0;
  reelRecordOneShot = recordOneShot;
  reelPendingRecordStart = recordOneShot;
  document.body.classList.add('is-reel-active');
  reelPreviewBtn.classList.add('active');
  reelPreviewBtn.textContent = '■ Stop Cut';
  applyReelAtTime(0);

  if (recordOneShot) {
    recFilenamePrefix = isDemoSceneActive ? 'notmarat-pbr-x-master-28_6s' : 'pbr-relighting-cut-28_6s';
  }
}

// -----------------------------------------------------------------------------
// Cinema Mood Presets
// -----------------------------------------------------------------------------
const PRESETS = {
  'golden-window': {
    label: 'Golden Window (Backlit Linen)',
    lightX: 0.68,
    lightY: 0.64,
    lightZ: 0.22,
    lightColor: '#ffd49b',
    lightIntensity: 1.85,
    ambientFill: 0.036,
    envWindowColor: '#efe2ce',
    practicalIntensity: 0.0,
    translucencyStrength: 0.95,
    causticStrength: 1.45,
    volumetricStrength: 0.30,
    bounceStrength: 0.45,
    bloomStrength: 0.16,
  },
  'blue-hour-lamp': {
    label: 'Blue Hour + Room Lamp',
    lightX: 0.78,
    lightY: 0.72,
    lightZ: 0.26,
    lightColor: '#7daeff',
    lightIntensity: 0.78,
    ambientFill: 0.032,
    envWindowColor: '#6090ea',
    practicalIntensity: 1.55,
    translucencyStrength: 0.95,
    causticStrength: 1.20,
    volumetricStrength: 0.22,
    bounceStrength: 0.52,
    bloomStrength: 0.18,
  },
  'studio-key': {
    label: 'Studio Key (Facets & Caustics)',
    lightX: 0.24,
    lightY: 0.68,
    lightZ: 0.56,
    lightColor: '#ffe6c8',
    lightIntensity: 1.65,
    ambientFill: 0.038,
    envWindowColor: '#ebe3d5',
    practicalIntensity: 0.0,
    translucencyStrength: 0.85,
    causticStrength: 1.55,
    volumetricStrength: 0.15,
    bounceStrength: 0.42,
    bloomStrength: 0.14,
  },
  'noir-spot': {
    label: 'Noir Spotlight',
    lightX: 0.30,
    lightY: 0.58,
    lightZ: 0.40,
    lightColor: '#ffcb8c',
    lightIntensity: 1.95,
    ambientFill: 0.012,
    envWindowColor: '#6f84b0',
    practicalIntensity: 0.55,
    translucencyStrength: 1.05,
    causticStrength: 1.55,
    volumetricStrength: 0.28,
    bounceStrength: 0.35,
    bloomStrength: 0.18,
  },
};

function applyPreset(presetKey) {
  const p = PRESETS[presetKey];
  if (!p) return;
  stopReel();
  state.autoAnimate = false;
  Object.assign(state, {
    lightX: p.lightX,
    lightY: p.lightY,
    lightZ: p.lightZ,
    lightColor: p.lightColor,
    lightIntensity: p.lightIntensity,
    ambientFill: p.ambientFill,
    envWindowColor: p.envWindowColor,
    practicalIntensity: practical.hasEmission ? p.practicalIntensity : 0.0,
    translucencyStrength: p.translucencyStrength,
    causticStrength: p.causticStrength,
    volumetricStrength: p.volumetricStrength,
    bounceStrength: p.bounceStrength,
    bloomStrength: p.bloomStrength,
    debugMode: 0,
  });
  document.querySelectorAll('.preset-btn').forEach((b) => {
    b.classList.toggle('active', b.dataset.preset === presetKey);
  });
  syncAllUiFromState();
  showToast(p.label, 1800);
}

// -----------------------------------------------------------------------------
// Multi-Pass HDR Render Loop
// -----------------------------------------------------------------------------
function bindPbrTextures() {
  MAP_NAMES.forEach((name, unit) => {
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, textures[name]);
  });
}

function runBloomPass(srcTex, dstFbo, mode, threshold = 1.05, softKnee = 0.5, additive = false) {
  gl.bindFramebuffer(gl.FRAMEBUFFER, dstFbo.fbo);
  gl.viewport(0, 0, dstFbo.width, dstFbo.height);
  if (additive) {
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE);
  } else {
    gl.disable(gl.BLEND);
  }
  gl.useProgram(programs.bloom);
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, srcTex);
  gl.uniform1i(uniforms.bloom.uSourceTex, 0);
  gl.uniform2f(uniforms.bloom.uTexelSize, 1.0 / dstFbo.width, 1.0 / dstFbo.height);
  gl.uniform1i(uniforms.bloom.uMode, mode);
  gl.uniform1f(uniforms.bloom.uThreshold, threshold);
  gl.uniform1f(uniforms.bloom.uSoftKnee, softKnee);
  gl.uniform1f(uniforms.bloom.uHdrEncodeScale, hdrEncodeScale);
  gl.uniform1f(uniforms.bloom.uHdrDecodeScale, hdrDecodeScale);
  gl.drawArrays(gl.TRIANGLES, 0, 6);
  if (additive) gl.disable(gl.BLEND);
}

// Helper: checks whether a composite view (primary + optional columns) references targetLayer
function viewReferencesLayer(primary, extra, cuts, targetLayer) {
  return (
    primary === targetLayer ||
    (cuts[0] < 1.5 && extra[0] === targetLayer) ||
    (cuts[1] < 1.5 && extra[1] === targetLayer)
  );
}

// Draws one complete frame (all GPU passes + 2D VFX overlay) for the current state.
// Shared by the live rAF loop and the frame-accurate offline renderer.
function drawFrame(isRecordingNow = false) {
  if (!gl || glContextLost || gl.isContextLost() || !fboState.main) return;
  gl.bindVertexArray(vao);
  gl.disable(gl.BLEND);

  const aspect = sceneWidth / sceneHeight;
  const [lr, lg, lb] = hexToLinearRgb(state.lightColor);
  const [pr, pg, pb] = hexToLinearRgb(state.practicalColor);
  const [er, eg, eb] = hexToLinearRgb(state.envWindowColor);
  const pracZ = practical.depthNorm * state.depthScale + 0.045;

  // Resolve composite layers up front so pure raw-map beats skip expensive raymarch passes!
  let layerL = 0;
  let layerR = 0;
  let leftExtra = [0, 0];
  let leftCuts = [2.0, 2.0];
  let rightExtra = [0, 0];
  let rightCuts = [2.0, 2.0];
  let blendLayer = 0;
  let blendAmt = 0.0;
  let splitPos = 0.0;
  let splitAct = 0.0;
  let splitDir = 1.0;
  let gizmoA = 0.0;

  if (reelActive) {
    layerL = reelComposite.layerLeft;
    layerR = reelComposite.layerRight;
    leftExtra = reelComposite.leftExtra;
    leftCuts = reelComposite.leftCuts;
    rightExtra = reelComposite.rightExtra;
    rightCuts = reelComposite.rightCuts;
    blendLayer = reelComposite.blendLayer;
    blendAmt = reelComposite.blendAmt;
    splitPos = reelComposite.splitPos;
    splitAct = reelComposite.splitActive ? 1.0 : 0.0;
    splitDir = reelComposite.splitDir;
    gizmoA = reelComposite.gizmoAlpha;
  } else {
    const manualWipe = state.wipeProgress > 0.001 && state.wipeProgress < 0.999;
    if (manualWipe) {
      layerL = 1; // Original photo on left
      layerR = 0; // Live PBR on right
      splitPos = state.wipeProgress;
      splitAct = 1.0;
      splitDir = 1.0;
    }
    if (state.showGizmo && isRecordingNow) {
      gizmoA = 0.85;
    }
  }

  const needBeauty =
    !reelActive ||
    viewReferencesLayer(layerL, leftExtra, leftCuts, 0) ||
    (splitAct > 0.5 && viewReferencesLayer(layerR, rightExtra, rightCuts, 0)) ||
    (blendAmt > 0.001 && blendLayer === 0);
  const needShadow =
    reelActive &&
    (viewReferencesLayer(layerL, leftExtra, leftCuts, 8) ||
      (splitAct > 0.5 && viewReferencesLayer(layerR, rightExtra, rightCuts, 8)) ||
      (blendAmt > 0.001 && blendLayer === 8));
  const runPass1 = state.debugMode !== 0 || needBeauty || needShadow;
  const runPostPasses = state.debugMode === 0 && needBeauty;

  // ---------------------------------------------------------------------------
  // PASS 1: Main PBR + Translucency + Caustics + Practical Light (HDR MRT)
  // ---------------------------------------------------------------------------
  if (runPass1) {
    gl.bindFramebuffer(gl.FRAMEBUFFER, fboState.main.fbo);
    gl.viewport(0, 0, fboState.main.width, fboState.main.height);
    gl.useProgram(programs.relight);
    bindPbrTextures();

    const uR = uniforms.relight;
    gl.uniform1f(uR.uAspect, aspect);
    gl.uniform2f(uR.uTexelSize, 1.0 / sceneWidth, 1.0 / sceneHeight);
    gl.uniform3f(uR.uLightPos, state.lightX, state.lightY, state.lightZ);
    gl.uniform3f(uR.uLightColor, lr, lg, lb);
    gl.uniform1f(uR.uLightIntensity, state.lightIntensity);
    gl.uniform1f(uR.uLightRadius, state.lightRadius);
    gl.uniform3f(uR.uPracticalPos, practical.u, practical.v, pracZ);
    gl.uniform3f(uR.uPracticalColor, pr, pg, pb);
    gl.uniform1f(uR.uPracticalIntensity, state.practicalIntensity);
    gl.uniform1f(uR.uHasEmission, practical.hasEmission ? 1.0 : 0.0);
    gl.uniform1f(uR.uAmbientFill, state.ambientFill);
    gl.uniform3f(uR.uEnvWindowTint, er, eg, eb);
    gl.uniform1f(uR.uContactAOStrength, state.contactAO);
    gl.uniform1f(uR.uDepthScale, state.depthScale);
    gl.uniform1f(uR.uShadowSoftness, state.shadowSoftness);
    gl.uniform1f(uR.uShadowBias, state.shadowBias);
    gl.uniform1f(uR.uNormalStrength, state.normalStrength);
    gl.uniform1f(uR.uFlipNormalX, state.flipNormalX ? 1.0 : 0.0);
    gl.uniform1f(uR.uFlipNormalY, state.flipNormalY ? 1.0 : 0.0);
    gl.uniform1f(uR.uRoughnessMult, state.roughnessMult);
    gl.uniform1f(uR.uMetallicMult, state.metallicMult);
    gl.uniform1f(uR.uTranslucencyStrength, state.translucencyStrength);
    gl.uniform1f(uR.uCausticStrength, state.causticStrength);
    // Creamy noise-free golden-angle penumbras (8x48 = 384 taps/px; identical smoothness & 2x faster MP4!)
    gl.uniform1i(uR.uShadowSamples, 8);
    gl.uniform1i(uR.uShadowSteps, 48);
    gl.uniform1i(uR.uPracShadowSamples, offlineRendering ? 4 : 3);
    gl.uniform1i(uR.uPracShadowSteps, offlineRendering ? 36 : 32);
    gl.uniform1i(uR.uDebugMode, state.debugMode);
    gl.uniform1f(uR.uHdrEncodeScale, hdrEncodeScale);
    gl.drawArrays(gl.TRIANGLES, 0, 6);
  }

  // Skip volumetric/bounce/bloom passes in raw debug & static-map views for zero overhead
  if (runPostPasses) {
    // -------------------------------------------------------------------------
    // PASS 2: Downsample 1-Bounce GI Buffer (W -> W/2 -> W/4)
    // -------------------------------------------------------------------------
    runBloomPass(fboState.main.textures[1], fboState.bounceHalf, 1);
    runBloomPass(fboState.bounceHalf.tex, fboState.bounceQuarter, 1);

    // -------------------------------------------------------------------------
    // PASS 3: Quarter-Res Volumetric God-Rays
    // -------------------------------------------------------------------------
    gl.bindFramebuffer(gl.FRAMEBUFFER, fboState.vol.fbo);
    gl.viewport(0, 0, fboState.vol.width, fboState.vol.height);
    gl.useProgram(programs.volumetric);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, textures.depth);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, textures.transmission);
    const uV = uniforms.volumetric;
    gl.uniform1i(uV.uDepthMap, 0);
    gl.uniform1i(uV.uTransmissionMap, 1);
    gl.uniform1f(uV.uAspect, aspect);
    gl.uniform3f(uV.uLightPos, state.lightX, state.lightY, state.lightZ);
    gl.uniform3f(uV.uLightColor, lr, lg, lb);
    gl.uniform1f(uV.uLightIntensity, state.lightIntensity);
    gl.uniform1f(uV.uDepthScale, state.depthScale);
    gl.uniform1f(uV.uVolumetricStrength, state.volumetricStrength);
    gl.uniform1f(uV.uHdrEncodeScale, hdrEncodeScale);
    gl.drawArrays(gl.TRIANGLES, 0, 6);

    // Dual-Kawase blur on quarter-res volumetrics (W/4 -> W/8 -> W/4) removes all IGN stipple!
    runBloomPass(fboState.vol.tex, fboState.volEighth, 1);
    runBloomPass(fboState.volEighth.tex, fboState.volBlur, 2);

    // -------------------------------------------------------------------------
    // PASS 4: 4-Level Dual-Kawase HDR Bloom Pyramid
    // -------------------------------------------------------------------------
    if (state.bloomStrength > 0.002) {
      const b = fboState.bloomDown;
      runBloomPass(fboState.main.textures[0], b[0], 0, state.bloomThreshold, 0.55, false);
      runBloomPass(b[0].tex, b[1], 1);
      runBloomPass(b[1].tex, b[2], 1);
      runBloomPass(b[2].tex, b[3], 1);
      // Additive multi-octave Kawase tent upsample back into b[0]
      runBloomPass(b[3].tex, b[2], 2, 1.0, 0.5, true);
      runBloomPass(b[2].tex, b[1], 2, 1.0, 0.5, true);
      runBloomPass(b[1].tex, b[0], 2, 1.0, 0.5, true);
    }
  }

  // ---------------------------------------------------------------------------
  // PASS 5: Final Cinema Composite -> Screen (ACES + GI + Volumetrics + Bloom + VFX Scanner)
  // ---------------------------------------------------------------------------
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  gl.viewport(0, 0, canvas.width, canvas.height);
  gl.useProgram(programs.composite);

  // Units 0..6 = 7 PBR maps; 7..12 = HDR, Bounce, Volumetric, Bloom, Original Photo, Live Shadows+Caustics
  bindPbrTextures();
  gl.activeTexture(gl.TEXTURE7);
  gl.bindTexture(gl.TEXTURE_2D, fboState.main.textures[0]);
  gl.activeTexture(gl.TEXTURE8);
  gl.bindTexture(gl.TEXTURE_2D, fboState.bounceQuarter.tex);
  gl.activeTexture(gl.TEXTURE9);
  gl.bindTexture(gl.TEXTURE_2D, fboState.volBlur.tex);
  gl.activeTexture(gl.TEXTURE10);
  gl.bindTexture(gl.TEXTURE_2D, fboState.bloomDown[0].tex);
  gl.activeTexture(gl.TEXTURE11);
  gl.bindTexture(gl.TEXTURE_2D, hasOriginalPhoto ? textures.original : textures.albedo);
  gl.activeTexture(gl.TEXTURE12);
  gl.bindTexture(gl.TEXTURE_2D, fboState.main.textures[2]);

  const uC = uniforms.composite;
  gl.uniform1f(uC.uAspect, aspect);
  gl.uniform1f(uC.uDepthScale, state.depthScale);
  gl.uniform1f(uC.uFlipNormalX, state.flipNormalX ? 1.0 : 0.0);
  gl.uniform1f(uC.uFlipNormalY, state.flipNormalY ? 1.0 : 0.0);
  gl.uniform1f(uC.uNormalStrength, state.normalStrength);
  gl.uniform1f(uC.uBounceStrength, state.bounceStrength);
  gl.uniform1f(uC.uBloomStrength, state.bloomStrength * 0.45);
  gl.uniform1f(uC.uGrainStrength, 1.35);
  gl.uniform1f(uC.uExposure, state.exposure);
  gl.uniform1f(uC.uVignette, state.vignette);
  gl.uniform1f(uC.uCamZoom, state.camZoom);
  gl.uniform2f(uC.uCamCenter, state.camCenterX, state.camCenterY);
  gl.uniform1i(uC.uDebugMode, state.debugMode);
  gl.uniform1f(uC.uHdrDecodeScale, hdrDecodeScale);

  gl.uniform1i(uC.uLayerLeft, layerL);
  gl.uniform1i(uC.uLayerRight, layerR);
  gl.uniform1f(uC.uSplitPos, splitPos);
  gl.uniform1f(uC.uSplitActive, splitAct);
  gl.uniform1f(uC.uSplitDir, splitDir);
  gl.uniform2i(uC.uLeftExtra, leftExtra[0], leftExtra[1]);
  gl.uniform2f(uC.uLeftCuts, leftCuts[0], leftCuts[1]);
  gl.uniform2i(uC.uRightExtra, rightExtra[0], rightExtra[1]);
  gl.uniform2f(uC.uRightCuts, rightCuts[0], rightCuts[1]);
  gl.uniform1i(uC.uBlendLayer, blendLayer);
  gl.uniform1f(uC.uBlendAmt, blendAmt);
  gl.uniform1f(uC.uGizmoAlpha, gizmoA);
  gl.uniform3f(uC.uLightPos, state.lightX, state.lightY, state.lightZ);
  gl.uniform3f(uC.uLightColor, lr, lg, lb);

  gl.drawArrays(gl.TRIANGLES, 0, 6);

  // Crisp 2D VFX slate & split labels (drawn on screen + blitted into WebM export!)
  drawVfxOverlay();
}

function render(now) {
  // Pause cleanly while WebGL context is lost (resumed on webglcontextrestored)
  if (!gl || glContextLost || gl.isContextLost()) {
    lastFrameTime = now;
    requestAnimationFrame(render);
    return;
  }

  // The frame-accurate offline renderer owns the GPU while it runs
  if (offlineRendering) {
    lastFrameTime = now;
    requestAnimationFrame(render);
    return;
  }

  if (document.hidden && !document.body.classList.contains('is-recording')) {
    lastFrameTime = now;
    requestAnimationFrame(render);
    return;
  }

  const rawDt = (now - lastFrameTime) / 1000;
  const isRecordingNow = Boolean(mediaRecorder && mediaRecorder.state === 'recording');
  const dt = Math.min(rawDt, isRecordingNow ? 1 / 30 : 0.1);
  lastFrameTime = now;

  // Smooth W/S or Up/Down flashlight depth control (works on EN & RU layouts)
  const pushDeeper = heldKeys.has('KeyW') || heldKeys.has('ArrowUp');
  const pullCloser = heldKeys.has('KeyS') || heldKeys.has('ArrowDown');
  if (pushDeeper !== pullCloser) {
    if (reelActive) stopReel();
    if (state.autoAnimate) {
      state.autoAnimate = false;
      document.getElementById('auto-animate').checked = false;
    }
    const zSpeed = heldKeys.has('ShiftLeft') || heldKeys.has('ShiftRight') ? 1.15 : 0.55;
    const dir = pushDeeper ? -1 : 1;
    state.lightZ = clamp(state.lightZ + dir * zSpeed * dt, 0.02, 1.15);
    syncLightZUi();
    updateLightReticle();
  }

  let finishedOneShotReel = false;
  if (reelActive) {
    if (reelPendingRecordStart) {
      applyReelAtTime(0);
    } else {
      if (!reelPaused) reelElapsed += dt;
      if (reelRecordOneShot && reelElapsed >= REEL_DURATION) {
        // Render final Hero Hold frame cleanly before stopping recording (never flash t=0!)
        applyReelAtTime(REEL_DURATION);
        finishedOneShotReel = true;
      } else {
        applyReelAtTime(reelElapsed);
      }
    }
  } else if (state.autoAnimate) {
    animPhase += dt * state.animSpeed * 0.85;
    state.lightX = 0.5 + 0.42 * Math.sin(animPhase);
    state.lightY = 0.56 + 0.26 * Math.sin(animPhase * 0.67 + 0.7);
    const zMin = Math.max(0.12, state.depthScale * 0.42);
    const zMax = Math.max(0.60, state.depthScale * 1.62);
    const zWave = 0.5 + 0.5 * Math.cos(animPhase * 0.53 - 0.4);
    state.lightZ = zMin + (zMax - zMin) * zWave;
    syncLightZUi();
    updateLightReticle();
  }

  drawFrame(isRecordingNow);

  fpsFrames += 1;
  if (now - fpsLastStamp >= 500) {
    currentFps = Math.round((fpsFrames * 1000) / (now - fpsLastStamp));
    fpsFrames = 0;
    fpsLastStamp = now;
    if (!document.body.classList.contains('hud-hidden')) {
      updateSceneMeta();
    }
  }

  if (reelPendingRecordStart) {
    reelPendingRecordStart = false;
    const started = startRecording(true);
    if (!started) stopReel();
  } else if (isRecordingNow) {
    exportCtx.drawImage(canvas, 0, 0);
    if (state.showVfxLabels && state.debugMode === 0) {
      exportCtx.drawImage(overlayCanvas, 0, 0);
    }
    if (finishedOneShotReel) {
      stopRecording();
      stopReel();
    }
  } else if (finishedOneShotReel) {
    stopReel();
  }

  requestAnimationFrame(render);
}

// -----------------------------------------------------------------------------
// UI Controls Binding
// -----------------------------------------------------------------------------
const sliderSpecs = [
  { id: 'anim-speed', key: 'animSpeed', out: 'val-anim-speed', fmt: (v) => `${v.toFixed(2)}×` },
  { id: 'light-intensity', key: 'lightIntensity', out: 'val-light-intensity', fmt: (v) => v.toFixed(2) },
  { id: 'light-z', key: 'lightZ', out: 'val-light-z', fmt: (v) => v.toFixed(2), onChange: updateLightReticle },
  { id: 'light-radius', key: 'lightRadius', out: 'val-light-radius', fmt: (v) => v.toFixed(3) },
  { id: 'ambient-fill', key: 'ambientFill', out: 'val-ambient-fill', fmt: (v) => v.toFixed(3) },
  { id: 'practical-intensity', key: 'practicalIntensity', out: 'val-practical-intensity', fmt: (v) => v.toFixed(2) },
  { id: 'translucency-strength', key: 'translucencyStrength', out: 'val-translucency-strength', fmt: (v) => v.toFixed(2) },
  { id: 'caustic-strength', key: 'causticStrength', out: 'val-caustic-strength', fmt: (v) => v.toFixed(2) },
  { id: 'volumetric-strength', key: 'volumetricStrength', out: 'val-volumetric-strength', fmt: (v) => v.toFixed(2) },
  { id: 'bounce-strength', key: 'bounceStrength', out: 'val-bounce-strength', fmt: (v) => v.toFixed(2) },
  { id: 'bloom-strength', key: 'bloomStrength', out: 'val-bloom-strength', fmt: (v) => v.toFixed(2) },
  { id: 'contact-ao', key: 'contactAO', out: 'val-contact-ao', fmt: (v) => v.toFixed(2) },
  { id: 'depth-scale', key: 'depthScale', out: 'val-depth-scale', fmt: (v) => v.toFixed(2), onChange: updateLightReticle },
  { id: 'shadow-softness', key: 'shadowSoftness', out: 'val-shadow-softness', fmt: (v) => v.toFixed(2) },
  { id: 'shadow-bias', key: 'shadowBias', out: 'val-shadow-bias', fmt: (v) => v.toFixed(4) },
  { id: 'normal-strength', key: 'normalStrength', out: 'val-normal-strength', fmt: (v) => v.toFixed(2) },
  { id: 'roughness-mult', key: 'roughnessMult', out: 'val-roughness-mult', fmt: (v) => v.toFixed(2) },
  { id: 'metallic-mult', key: 'metallicMult', out: 'val-metallic-mult', fmt: (v) => v.toFixed(2) },
  {
    id: 'wipe-progress',
    key: 'wipeProgress',
    out: 'val-wipe-progress',
    fmt: (v) => (v <= 0.001 || v >= 0.999 ? 'Off' : `${Math.round(v * 100)}%`),
  },
];

const lightZInput = document.getElementById('light-z');
const lightZOut = document.getElementById('val-light-z');
const dynUi = {
  lightIntensity: document.getElementById('light-intensity'),
  valLightIntensity: document.getElementById('val-light-intensity'),
  practicalIntensity: document.getElementById('practical-intensity'),
  valPracticalIntensity: document.getElementById('val-practical-intensity'),
  volumetricStrength: document.getElementById('volumetric-strength'),
  valVolumetricStrength: document.getElementById('val-volumetric-strength'),
  wipeProgress: document.getElementById('wipe-progress'),
  valWipeProgress: document.getElementById('val-wipe-progress'),
  lightColor: document.getElementById('light-color'),
  valLightColor: document.getElementById('val-light-color'),
};

function syncLightZUi() {
  lightZInput.value = String(clamp(state.lightZ, 0.02, 1.15));
  lightZOut.textContent = state.lightZ.toFixed(2);
}

function syncDynamicReelUi() {
  syncLightZUi();
  dynUi.lightIntensity.value = String(state.lightIntensity);
  dynUi.valLightIntensity.textContent = state.lightIntensity.toFixed(2);
  dynUi.practicalIntensity.value = String(state.practicalIntensity);
  dynUi.valPracticalIntensity.textContent = state.practicalIntensity.toFixed(2);
  dynUi.volumetricStrength.value = String(state.volumetricStrength);
  dynUi.valVolumetricStrength.textContent = state.volumetricStrength.toFixed(2);
  dynUi.wipeProgress.value = String(state.wipeProgress);
  dynUi.valWipeProgress.textContent =
    state.wipeProgress <= 0.001 || state.wipeProgress >= 0.999
      ? 'Off'
      : `${Math.round(state.wipeProgress * 100)}%`;
  dynUi.lightColor.value = state.lightColor;
  dynUi.valLightColor.textContent = state.lightColor.toUpperCase();
}

function setDebugMode(mode) {
  if (offlineRendering && mode !== 0) return;
  if (mode !== 0 && reelActive) stopReel();
  state.debugMode = mode;
  document.querySelectorAll('#debug-modes .mode-btn').forEach((btn) => {
    const active = Number(btn.dataset.mode) === mode;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-pressed', active ? 'true' : 'false');
  });
}

function setLightColor(hex) {
  state.lightColor = hex.toLowerCase();
  document.getElementById('light-color').value = state.lightColor;
  document.getElementById('val-light-color').textContent = state.lightColor.toUpperCase();
  document.querySelectorAll('.swatch').forEach((sw) => {
    const active = sw.dataset.color.toLowerCase() === state.lightColor;
    sw.classList.toggle('active', active);
    sw.setAttribute('aria-pressed', active ? 'true' : 'false');
  });
  updateLightReticle();
}

function setPracticalColor(hex) {
  state.practicalColor = hex.toLowerCase();
  document.getElementById('practical-color').value = state.practicalColor;
  document.getElementById('val-practical-color').textContent = state.practicalColor.toUpperCase();
}

function syncAllUiFromState() {
  sliderSpecs.forEach(({ id, key, out, fmt }) => {
    const input = document.getElementById(id);
    const outEl = document.getElementById(out);
    input.value = String(state[key]);
    outEl.textContent = fmt(state[key]);
  });
  document.getElementById('auto-animate').checked = state.autoAnimate;
  document.getElementById('flip-normal-x').checked = state.flipNormalX;
  document.getElementById('flip-normal-y').checked = state.flipNormalY;
  document.getElementById('show-gizmo').checked = state.showGizmo;
  document.getElementById('show-vfx-labels').checked = state.showVfxLabels;
  setLightColor(state.lightColor);
  setPracticalColor(state.practicalColor);
  setDebugMode(state.debugMode);
  updateLightReticle();
}

function toggleHud(forceHidden) {
  const hidden =
    typeof forceHidden === 'boolean'
      ? forceHidden
      : !document.body.classList.contains('hud-hidden');
  document.body.classList.toggle('hud-hidden', hidden);
}

function resetGlobalDragOverlay() {
  dragDepth = 0;
  globalDropOverlay.classList.remove('visible');
}

function bindControls() {
  // Sliders (capture value BEFORE stopReel() so stopReel's UI sync never discards the change)
  sliderSpecs.forEach(({ id, key, out, fmt, onChange }) => {
    const input = document.getElementById(id);
    const outEl = document.getElementById(out);
    input.addEventListener('input', () => {
      if (offlineRendering) return;
      const val = parseFloat(input.value);
      if (reelActive && key !== 'showGizmo') stopReel();
      state[key] = val;
      input.value = String(val);
      outEl.textContent = fmt(val);
      if (onChange) onChange();
    });
  });

  // Presets & 28.6s Cut buttons
  document.querySelectorAll('.preset-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (offlineRendering) return;
      applyPreset(btn.dataset.preset);
    });
  });

  reelPreviewBtn.addEventListener('click', () => {
    if (offlineRendering) return;
    if (reelActive) stopReel();
    else startReel(false);
  });

  reelRenderBtn.addEventListener('click', () => {
    renderReelToMp4();
  });

  reelRecordBtn.addEventListener('click', () => {
    if (offlineRendering) return;
    if (mediaRecorder && mediaRecorder.state === 'recording') {
      stopRecording();
      stopReel();
    } else {
      startReel(true);
    }
  });

  // Toggles
  const autoAnimateEl = document.getElementById('auto-animate');
  autoAnimateEl.addEventListener('change', () => {
    if (offlineRendering) {
      autoAnimateEl.checked = false;
      return;
    }
    const checked = autoAnimateEl.checked;
    if (checked && reelActive) stopReel();
    state.autoAnimate = checked;
    autoAnimateEl.checked = checked;
  });

  const flipNormalXEl = document.getElementById('flip-normal-x');
  flipNormalXEl.addEventListener('change', () => {
    if (offlineRendering) return;
    state.flipNormalX = flipNormalXEl.checked;
  });

  const flipNormalYEl = document.getElementById('flip-normal-y');
  flipNormalYEl.addEventListener('change', () => {
    if (offlineRendering) return;
    state.flipNormalY = flipNormalYEl.checked;
  });

  const showGizmoEl = document.getElementById('show-gizmo');
  showGizmoEl.addEventListener('change', () => {
    state.showGizmo = showGizmoEl.checked;
  });

  const showVfxLabelsEl = document.getElementById('show-vfx-labels');
  showVfxLabelsEl.addEventListener('change', () => {
    state.showVfxLabels = showVfxLabelsEl.checked;
    if (!state.showVfxLabels) {
      overlayCtx.clearRect(0, 0, overlayCanvas.width, overlayCanvas.height);
    }
  });

  // Color pickers & swatches (capture picked hex BEFORE stopReel)
  document.getElementById('light-color').addEventListener('input', (e) => {
    if (offlineRendering) return;
    const picked = e.target.value;
    if (reelActive) stopReel();
    setLightColor(picked);
  });

  document.getElementById('practical-color').addEventListener('input', (e) => {
    if (offlineRendering) return;
    setPracticalColor(e.target.value);
  });

  document.querySelectorAll('.swatch').forEach((sw) => {
    sw.addEventListener('click', () => {
      if (offlineRendering) return;
      if (reelActive) stopReel();
      setLightColor(sw.dataset.color);
    });
  });

  // Debug modes
  document.querySelectorAll('#debug-modes .mode-btn').forEach((btn) => {
    btn.addEventListener('click', () => setDebugMode(Number(btn.dataset.mode)));
  });

  // HUD collapse / reopen
  document.getElementById('hud-hide-btn').addEventListener('click', () => toggleHud(true));
  document.getElementById('hud-show-btn').addEventListener('click', () => toggleHud(false));

  // Reset
  document.getElementById('reset-btn').addEventListener('click', () => {
    if (offlineRendering) return;
    stopReel();
    Object.assign(state, DEFAULTS);
    document.querySelectorAll('.preset-btn').forEach((b) => b.classList.remove('active'));
    syncAllUiFromState();
    showToast('Restored cinematic defaults');
  });

  // Interactive Pointer Light Control (X/Y)
  function updateLightFromPointer(e) {
    const rect = canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const u = (e.clientX - rect.left) / rect.width;
    const v = 1.0 - (e.clientY - rect.top) / rect.height;
    state.lightX = clamp(u, -0.15, 1.15);
    state.lightY = clamp(v, -0.15, 1.15);
    updateLightReticle();
  }

  canvas.addEventListener('pointermove', (e) => {
    if (offlineRendering) return;
    if ((state.autoAnimate || reelActive) && e.buttons === 0) return;
    if (e.buttons !== 0) {
      if (reelActive) stopReel();
      if (state.autoAnimate) {
        state.autoAnimate = false;
        document.getElementById('auto-animate').checked = false;
      }
    }
    updateLightFromPointer(e);
  });

  canvas.addEventListener('pointerdown', (e) => {
    if (offlineRendering) return;
    try {
      canvas.setPointerCapture(e.pointerId);
    } catch {
      // Optional on synthetic pointer events
    }
    if (reelActive) stopReel();
    if (state.autoAnimate) {
      state.autoAnimate = false;
      document.getElementById('auto-animate').checked = false;
    }
    updateLightFromPointer(e);
  });

  // Trackpad two-finger swipe / mouse wheel anywhere outside control panel controls Light Z
  window.addEventListener(
    'wheel',
    (e) => {
      if (offlineRendering || e.ctrlKey) return;
      const targetEl = e.target instanceof Element ? e.target : e.target?.parentElement;
      if (targetEl?.closest('#control-panel')) return;
      e.preventDefault();
      if (reelActive) stopReel();
      if (state.autoAnimate) {
        state.autoAnimate = false;
        document.getElementById('auto-animate').checked = false;
      }
      const rawY = e.deltaMode === 1 ? e.deltaY * 18 : e.deltaMode === 2 ? e.deltaY * 120 : e.deltaY;
      const delta = clamp(-rawY * 0.0016, -0.08, 0.08);
      state.lightZ = clamp(state.lightZ + delta, 0.02, 1.15);
      syncLightZUi();
      updateLightReticle();
    },
    { passive: false }
  );

  // Keyboard shortcuts (e.code works on both EN and RU keyboard layouts!)
  window.addEventListener('keydown', (e) => {
    if (offlineRendering || e.metaKey || e.ctrlKey || e.altKey) return;
    const target = e.target instanceof Element ? e.target : null;
    if (
      target?.matches(
        'input[type="text"], input[type="password"], input[type="search"], input[type="url"], textarea, select'
      )
    ) {
      return;
    }

    const isInteractiveEl = Boolean(
      target?.matches('button, a, summary, input, label[tabindex], [role="button"]')
    );

    if (
      e.code === 'KeyW' ||
      e.code === 'KeyS' ||
      e.code === 'ArrowUp' ||
      e.code === 'ArrowDown' ||
      e.code === 'ShiftLeft' ||
      e.code === 'ShiftRight'
    ) {
      if ((e.code === 'ArrowUp' || e.code === 'ArrowDown') && isInteractiveEl) return;
      if (e.code === 'ArrowUp' || e.code === 'ArrowDown') e.preventDefault();
      heldKeys.add(e.code);
      return;
    }

    if (e.code === 'KeyH') {
      e.preventDefault();
      toggleHud();
    } else if (e.code === 'Space') {
      if (isInteractiveEl) return;
      e.preventDefault();
      if (reelActive) stopReel();
      state.autoAnimate = !state.autoAnimate;
      document.getElementById('auto-animate').checked = state.autoAnimate;
      showToast(state.autoAnimate ? 'Auto-Animate ON' : 'Auto-Animate OFF', 1400);
    } else if (e.code === 'KeyR' && mediaRecorder && mediaRecorder.state === 'recording') {
      e.preventDefault();
      stopRecording();
      if (reelActive) stopReel();
    } else if (e.code.startsWith('Digit') && e.code.length === 6) {
      const digit = Number(e.code[5]);
      if (digit >= 1 && digit <= 9) setDebugMode(digit - 1);
      else if (digit === 0) setDebugMode(9);
    }
  });

  window.addEventListener('keyup', (e) => {
    if (e.code === 'MetaLeft' || e.code === 'MetaRight') {
      heldKeys.clear();
      return;
    }
    heldKeys.delete(e.code);
  });
  window.addEventListener('blur', () => heldKeys.clear());

  // Individual 7-map Dropzones
  document.querySelectorAll('.dropzone').forEach((dz) => {
    const mapName = dz.dataset.map;
    const fileInput = dz.querySelector('input[type="file"]');

    fileInput.addEventListener('change', () => {
      if (fileInput.files && fileInput.files[0]) {
        loadMapFromFile(mapName, fileInput.files[0]);
        fileInput.value = '';
      }
    });

    dz.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        fileInput.click();
      }
    });

    dz.addEventListener('dragover', (e) => {
      e.preventDefault();
      e.stopPropagation();
      dz.classList.add('dragover');
    });
    dz.addEventListener('dragleave', () => dz.classList.remove('dragover'));
    dz.addEventListener('drop', (e) => {
      e.preventDefault();
      e.stopPropagation();
      dz.classList.remove('dragover');
      resetGlobalDragOverlay();
      const file = e.dataTransfer?.files?.[0];
      if (file) loadMapFromFile(mapName, file);
    });
  });

  // Global viewport multi-file Drag-and-Drop (auto-match all 7 map names)
  window.addEventListener('dragenter', (e) => {
    if (!Array.from(e.dataTransfer?.types || []).includes('Files')) return;
    e.preventDefault();
    dragDepth += 1;
    globalDropOverlay.classList.add('visible');
  });
  window.addEventListener('dragover', (e) => {
    if (!Array.from(e.dataTransfer?.types || []).includes('Files')) return;
    e.preventDefault();
  });
  window.addEventListener('dragleave', (e) => {
    if (dragDepth === 0) return;
    e.preventDefault();
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) globalDropOverlay.classList.remove('visible');
  });
  window.addEventListener('dragend', resetGlobalDragOverlay);
  window.addEventListener('drop', (e) => {
    e.preventDefault();
    resetGlobalDragOverlay();
    if (offlineRendering) return;
    const files = Array.from(e.dataTransfer?.files || []);
    if (!files.length) return;
    if (aiRunning) {
      showToast('Wait for or cancel AI map generation before dropping files');
      return;
    }

    let matched = 0;
    const matchedEntries = [];
    for (const file of files) {
      const lower = file.name.toLowerCase();
      const targetMap = lower.includes('original')
        ? 'original'
        : MAP_NAMES.find((m) => lower.includes(m));
      if (targetMap) {
        matchedEntries.push([targetMap, file]);
        matched += 1;
      }
    }
    if (matched > 0) {
      const hasExplicitOriginal = matchedEntries.some(([m]) => m === 'original');
      if (isDemoSceneActive && !hasExplicitOriginal) {
        isDemoSceneActive = false;
        resetTextureToPlaceholder('original');
      } else if (hasExplicitOriginal) {
        isDemoSceneActive = false;
      }
      for (const [targetMap, file] of matchedEntries) {
        loadMapFromFile(targetMap, file);
      }
      return;
    }

    const singleImage = files.length === 1 && isAllowedRasterMime(files[0].type) ? files[0] : null;
    if (singleImage) {
      stageAiSourcePhoto(singleImage, true, true);
    } else {
      showToast('Drop onto a specific slot or include map name in filename');
    }
  });

  // Reload built-in demo scene button
  const reloadDemoBtn = document.getElementById('reload-demo-btn');
  if (reloadDemoBtn) {
    reloadDemoBtn.addEventListener('click', async () => {
      if (aiRunning || offlineRendering) return;
      stopReel();
      isDemoSceneActive = true;
      await Promise.all([
        ...MAP_NAMES.map((m) => loadMapFromDefaults(m, { bustCache: true })),
        loadMapFromDefaults('original', { bustCache: true }),
      ]);
      aiAppliedPhotoSeq = 0;
      updateSceneMeta();
      showToast('Loaded built-in demo scene');
    });
  }

  bindAiGeneratorControls();

  // Manual Export 60 FPS WebM / MP4
  exportBtn.addEventListener('click', () => {
    if (offlineRendering) return;
    if (mediaRecorder && mediaRecorder.state === 'recording') {
      stopRecording();
      if (reelActive) stopReel();
    } else {
      recFilenamePrefix = 'relighting-studio';
      startRecording(false);
    }
  });
  recPill.addEventListener('click', () => {
    stopRecording();
    if (reelActive) stopReel();
  });

  window.addEventListener('resize', updateCanvasLayout);
}

// -----------------------------------------------------------------------------
// One-Click 60 FPS Canvas Video Export (WebM with Safari MP4 fallback)
// -----------------------------------------------------------------------------
function pickRecordingMimeType() {
  const preferred = [
    'video/webm;codecs=vp9',
    'video/webm;codecs=vp8',
    'video/webm',
    'video/mp4;codecs=avc1.42E01E',
    'video/mp4;codecs=avc1',
    'video/mp4',
  ];
  for (const mime of preferred) {
    if (typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(mime)) {
      return mime;
    }
  }
  return '';
}

function resetRecordingUi() {
  clearInterval(recTimerHandle);
  recTimerHandle = null;
  recPill.classList.add('hidden');
  document.body.classList.remove('is-recording');
  toggleHud(hudWasHiddenBeforeRec);
  exportBtnLabel.textContent = 'Export 60 FPS WebM';
}

function startRecording(alreadyRenderedFrame = false) {
  if (offlineRendering) return false;
  if (mediaRecorder && mediaRecorder.state === 'recording') return false;
  if (typeof exportCanvas.captureStream !== 'function' || typeof MediaRecorder === 'undefined') {
    showToast('MediaRecorder is not supported in this browser');
    return false;
  }

  // Ensure offscreen composite buffer matches current WebGL resolution & prime frame 0 freshly
  if (exportCanvas.width !== canvas.width || exportCanvas.height !== canvas.height) {
    exportCanvas.width = canvas.width;
    exportCanvas.height = canvas.height;
  }
  if (!alreadyRenderedFrame) {
    // Re-draw synchronously so preserveDrawingBuffer:false never captures a cleared black frame 0
    drawFrame(true);
  }
  exportCtx.drawImage(canvas, 0, 0);
  if (state.showVfxLabels && state.debugMode === 0) {
    exportCtx.drawImage(overlayCanvas, 0, 0);
  }

  const mimeType = pickRecordingMimeType();
  const stream = exportCanvas.captureStream(60);
  const chunks = [];
  let recorder;

  try {
    const options = { videoBitsPerSecond: 20_000_000 };
    if (mimeType) options.mimeType = mimeType;
    recorder = new MediaRecorder(stream, options);
  } catch (err) {
    stream.getTracks().forEach((t) => t.stop());
    console.error('MediaRecorder start failed:', err);
    showToast('Could not start video recording');
    return false;
  }

  mediaRecorder = recorder;

  recorder.ondataavailable = (e) => {
    if (e.data && e.data.size > 0) chunks.push(e.data);
  };

  recorder.onerror = (e) => {
    console.error('MediaRecorder error:', e);
    stream.getTracks().forEach((t) => t.stop());
    if (mediaRecorder === recorder) mediaRecorder = null;
    resetRecordingUi();
    showToast('Video recording failed');
  };

  recorder.onstop = () => {
    stream.getTracks().forEach((t) => t.stop());
    if (mediaRecorder === recorder) mediaRecorder = null;
    if (!chunks.length) {
      updateCanvasLayout();
      return;
    }
    const actualMime = mimeType || recorder.mimeType || chunks[0]?.type || 'video/webm';
    const isMp4 = actualMime.toLowerCase().includes('mp4');
    const ext = isMp4 ? 'mp4' : 'webm';
    const label = isMp4 ? 'MP4' : 'WebM';
    const blob = new Blob(chunks, { type: actualMime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    a.href = url;
    a.download = `${recFilenamePrefix}-${stamp}.${ext}`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);

    updateCanvasLayout();
    showToast(`Exported ${(blob.size / (1024 * 1024)).toFixed(2)} MB ${label} clip`);
  };

  hudWasHiddenBeforeRec = document.body.classList.contains('hud-hidden');
  document.body.classList.add('is-recording');
  toggleHud(true);

  recPill.classList.remove('hidden');
  recStartTime = performance.now();
  recTimerEl.textContent = 'REC 00:00';
  recTimerHandle = setInterval(() => {
    recTimerEl.textContent = `REC ${formatTimecode(performance.now() - recStartTime)}`;
  }, 200);

  exportBtnLabel.textContent = 'Stop Recording';
  recorder.start(250);
  return true;
}

function stopRecording() {
  if (!mediaRecorder || mediaRecorder.state !== 'recording') return;
  const activeRecorder = mediaRecorder;
  resetRecordingUi();
  activeRecorder.stop();
}

// -----------------------------------------------------------------------------
// Frame-Accurate Offline Render -> H.264 MP4 (no dropped frames, ever)
//   Real-time MediaRecorder capture drops/duplicates frames whenever the GPU misses
//   16.6ms. Here every frame i is computed at exactly t = i / fps at a fixed delivery
//   size, read back, and streamed to scripts/dev_server.py, which pipes it into the
//   native AVFoundation encoder (scripts/encode_mp4.swift). Output: renders/*.mp4.
//   1600x1200 4:3 fits X's 1920x1200 limit; 660 frames = one seamless 11.0s loop.
// -----------------------------------------------------------------------------
// Native 4:3 1080p (exact 1:1 with X's max 1080p playback, zero re-scale softness, 24 Mbps H.264 High)
const RENDER_PRESET = { width: 1440, height: 1080, fps: 60, bitrate: 24_000_000 };

// Offline capture reads the finished frame straight out of WebGL into ONE reused buffer.
// The old path (2D canvas drawImage(webgl) + getImageData per frame) made Chromium keep a
// GPU snapshot per frame while the loop never yields a real frame: ~15 MB/frame in the GPU
// process, so the tab died around frame ~1000 (~58%) of a 1716-frame render.
const OVERLAY_BLIT_FRAG = `#version 300 es
precision highp float;
in vec2 vUv;
uniform sampler2D uOverlay;
out vec4 fragColor;
void main() { fragColor = texture(uOverlay, vUv); }
`;
let overlayBlitTex = null;

// Draws the 2D VFX label canvas over the WebGL default framebuffer (premultiplied alpha)
function blitOverlayIntoGl() {
  if (!programs.overlayBlit || !gl || glContextLost || gl.isContextLost()) return;
  if (!overlayBlitTex) {
    overlayBlitTex = gl.createTexture();
    overlayBlitWidth = 0;
    overlayBlitHeight = 0;
    gl.activeTexture(gl.TEXTURE15);
    gl.bindTexture(gl.TEXTURE_2D, overlayBlitTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  }
  gl.activeTexture(gl.TEXTURE15);
  gl.bindTexture(gl.TEXTURE_2D, overlayBlitTex);
  gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
  gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
  if (overlayBlitWidth !== overlayCanvas.width || overlayBlitHeight !== overlayCanvas.height) {
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, overlayCanvas);
    overlayBlitWidth = overlayCanvas.width;
    overlayBlitHeight = overlayCanvas.height;
  } else {
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, overlayCanvas);
  }
  gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
  gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);

  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  gl.viewport(0, 0, canvas.width, canvas.height);
  gl.useProgram(programs.overlayBlit);
  gl.uniform1i(uniforms.overlayBlit.uOverlay, 15);
  gl.bindVertexArray(vao);
  gl.enable(gl.BLEND);
  gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
  gl.drawArrays(gl.TRIANGLES, 0, 6);
  gl.disable(gl.BLEND);
}

function yieldToEventLoop() {
  return new Promise((resolve) => {
    const ch = new MessageChannel();
    ch.port1.onmessage = () => {
      ch.port1.close();
      resolve();
    };
    ch.port2.postMessage(0);
  });
}

// gl.readPixels is bottom-up; the encoder wants top-down rows
function flipRowsInPlace(buf, rowBytes, rows, tmp) {
  for (let top = 0, bottom = rows - 1; top < bottom; top++, bottom--) {
    const a = top * rowBytes;
    const b = bottom * rowBytes;
    tmp.set(buf.subarray(a, a + rowBytes));
    buf.copyWithin(a, b, b + rowBytes);
    buf.set(tmp, b);
  }
}

async function postRenderJson(url, payload) {
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-PBR-Studio': '1',
    },
    body: JSON.stringify(payload),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.ok === false) {
    throw new Error(data.error || data.log || `${url} → HTTP ${res.status} (run scripts/dev_server.py)`);
  }
  return data;
}

function computeMp4ExportSize() {
  // Preserve active scene aspect ratio within a 1440px long-edge 1080p budget (even dims for H.264)
  const aspect = sceneWidth / Math.max(sceneHeight, 1);
  let w;
  let h;
  if (aspect >= 4 / 3) {
    w = 1440;
    h = Math.round(w / aspect);
  } else {
    h = 1080;
    w = Math.round(h * aspect);
  }
  w = Math.max(16, Math.round(w / 2) * 2);
  h = Math.max(16, Math.round(h / 2) * 2);
  return { width: w, height: h };
}

async function renderReelToMp4() {
  if (offlineRendering) {
    offlineAbort = true; // second click cancels
    return;
  }
  if (aiRunning) {
    showToast('Wait for or cancel AI map generation before exporting MP4');
    return;
  }
  if (!serverCaps.mp4Export) {
    showToast('Frame-accurate MP4 export runs via local macOS scripts/dev_server.py — use ● WebM in the browser', 4500);
    return;
  }
  if (!gl || glContextLost || gl.isContextLost()) {
    showToast('WebGL2 context unavailable');
    return;
  }
  if (mediaRecorder && mediaRecorder.state === 'recording') stopRecording();

  const { width, height } = computeMp4ExportSize();
  const { fps, bitrate } = RENDER_PRESET;
  const total = Math.round(REEL_DURATION * fps);
  const idleLabel = reelRenderBtn.textContent;

  offlineRendering = true;
  offlineAbort = false;
  state.autoAnimate = false;
  document.getElementById('auto-animate').checked = false;
  setDebugMode(0);
  if (!reelActive) startReel(false);
  reelPaused = true;

  // Lock the GPU canvas to the delivery size, independent of the window
  canvas.width = width;
  canvas.height = height;
  overlayCanvas.width = width;
  overlayCanvas.height = height;
  resizeFramebuffers(width, height);
  const rowBytes = width * 4;
  const pixels = new Uint8Array(rowBytes * height); // one buffer for the whole render
  const rowTmp = new Uint8Array(rowBytes);
  reelRenderBtn.classList.add('active');
  let wakeLock = null;
  try {
    if (navigator.wakeLock) wakeLock = await navigator.wakeLock.request('screen');
  } catch {
    // Wake Lock optional
  }

  const renderStartMs = performance.now();
  let pendingSend = Promise.resolve();
  try {
    const exportName = isDemoSceneActive
      ? `notmarat-pbr-directors-cut-${Math.round(REEL_DURATION)}s`
      : `pbr-relighting-cut-${Math.round(REEL_DURATION)}s`;
    await postRenderJson('/__render/start', {
      width, height, fps, bitrate, total, name: exportName,
    });
    for (let i = 0; i < total; i++) {
      if (offlineAbort) throw new Error('cancelled');
      if (glContextLost || gl.isContextLost()) throw new Error('WebGL2 context lost during render');
      reelElapsed = i / fps;
      applyReelAtTime(reelElapsed);
      drawFrame(false);
      if (state.showVfxLabels) blitOverlayIntoGl();
      // fetch() below copies the body at call time, so the previous upload never sees this write
      gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
      flipRowsInPlace(pixels, rowBytes, height, rowTmp);
      // Overlap GPU render of frame i with HTTP/encoder transfer of frame i-1
      await pendingSend;
      const frameIdx = i;
      pendingSend = fetch('/__render/frame', {
        method: 'POST',
        headers: { 'X-PBR-Studio': '1' },
        body: pixels,
      }).then(async (res) => {
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || `frame ${frameIdx}: HTTP ${res.status}`);
      });
      // Yield every 16 frames so the button/UI updates. MessageChannel, not setTimeout:
      // background/occluded tabs clamp timers to 1/s (1/min after 5 min) and the render would crawl.
      if ((i & 15) === 15) await yieldToEventLoop();
      const pct = Math.floor(((i + 1) / total) * 100);
      const elapsedSec = (performance.now() - renderStartMs) / 1000;
      if (i >= 30 && elapsedSec > 1) {
        const remSec = Math.max(0, Math.round((elapsedSec / (i + 1)) * (total - i - 1)));
        const eta = remSec >= 60 ? `${Math.floor(remSec / 60)}m${String(remSec % 60).padStart(2, '0')}s` : `${remSec}s`;
        reelRenderBtn.textContent = `■ ${pct}% · ${eta}`;
      } else {
        reelRenderBtn.textContent = `■ ${pct}%`;
      }
    }
    await pendingSend;
    reelRenderBtn.textContent = 'Encoding…';
    const result = await postRenderJson('/__render/finish', {});
    console.info('[render] done', result);
    if (result.path) {
      const a = document.createElement('a');
      a.href = `./${result.path}`;
      a.download = result.path.split('/').pop() || 'pbr-master-cut.mp4';
      document.body.appendChild(a);
      a.click();
      a.remove();
    }
    showToast(`MP4 ready: ${result.path} · ${result.frames} frames @ 60fps · ${(result.bytes / 1048576).toFixed(1)} MB`, 8000);
  } catch (err) {
    console.error('[render] failed', err);
    await pendingSend.catch(() => {});
    fetch('/__render/abort', { method: 'POST', headers: { 'X-PBR-Studio': '1' } }).catch(() => {});
    showToast(`Render stopped: ${err.message}`, 8000);
  } finally {
    if (wakeLock) wakeLock.release().catch(() => {});
    offlineRendering = false;
    reelRenderBtn.classList.remove('active');
    reelRenderBtn.textContent = idleLabel;
    stopReel();
    updateCanvasLayout();
  }
}

// -----------------------------------------------------------------------------
// Local Server Capability Probe & BYOK AI Map Generator (Nano Banana / Gemini)
// -----------------------------------------------------------------------------
async function probeLocalServer() {
  const host = window.location.hostname;
  const isLoopback = host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '::1';
  if (isLoopback) {
    try {
      const res = await fetch('./__capabilities', { cache: 'no-store' });
      if (res.ok) {
        const data = await res.json();
        serverCaps.mp4Export = Boolean(data.mp4Export);
        serverCaps.generateProxy = Boolean(data.generateProxy);
        serverCaps.hasEnvKey = Boolean(data.hasEnvKey);
      }
    } catch {
      // Static server (e.g. Vite) without dev_server.py endpoints
    }
  }

  if (!serverCaps.mp4Export && reelRenderBtn) {
    reelRenderBtn.classList.add('is-local-only');
    reelRenderBtn.title = 'Requires local macOS scripts/dev_server.py — use ● WebM in the browser';
  }

  const keyHintEl = document.getElementById('ai-key-hint');
  if (keyHintEl && serverCaps.hasEnvKey) {
    keyHintEl.textContent = 'Local .env key detected (leave blank or override)';
  }
}

function getSelectedAiModel() {
  return NANO_BANANA_MODEL;
}

function getSelectedAiMaps() {
  return Array.from(document.querySelectorAll('#ai-map-chips input[type="checkbox"]:checked')).map(
    (el) => el.value
  );
}

function setAiStatus(msg, tone = '') {
  const el = document.getElementById('ai-status-text');
  if (!el) return;
  el.textContent = msg;
  el.classList.toggle('is-error', tone === 'error');
  el.classList.toggle('is-ok', tone === 'ok');
}

function setAiChipState(mapName, stateClass = '') {
  const input = document.querySelector(`#ai-map-chips input[value="${mapName}"]`);
  const chip = input?.closest('.ai-chip');
  if (!chip) return;
  chip.classList.remove('is-running', 'is-done', 'is-error');
  if (stateClass) chip.classList.add(stateClass);
}

function updateAiGenerateButtonLabel() {
  const btn = document.getElementById('ai-generate-btn');
  if (!btn) return;
  if (aiRunning) {
    btn.textContent = 'Cancel';
    btn.classList.add('is-running');
    return;
  }
  btn.classList.remove('is-running');
  const n = getSelectedAiMaps().length;
  btn.textContent = n === 1 ? 'Generate 1 Map' : `Generate ${n} Maps`;
}

function updateAiDownloadButton() {
  const btn = document.getElementById('ai-download-btn');
  if (!btn) return;
  const count = MAP_NAMES.filter((m) => Boolean(aiGeneratedBlobs[m])).length;
  btn.disabled = count === 0;
  btn.title = count > 0
    ? `Download ${count} generated PBR map${count === 1 ? '' : 's'} + original as .zip`
    : 'Download generated PBR maps as a .zip archive';
}

function setAiControlsLocked(locked) {
  document.querySelectorAll('#ai-map-chips input[type="checkbox"]').forEach((cb) => {
    cb.disabled = locked;
  });
  const selectAllBtn = document.getElementById('ai-select-all-btn');
  const useCurrentBtn = document.getElementById('ai-use-current-btn');
  const photoInput = document.getElementById('ai-photo-input');
  if (selectAllBtn) selectAllBtn.disabled = locked;
  if (useCurrentBtn) useCurrentBtn.disabled = locked;
  if (photoInput) photoInput.disabled = locked;
}

function sleepAbortable(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Aborted', 'AbortError'));
      return;
    }
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

async function stageAiSourcePhoto(source, openPanel = false, isNewScene = true) {
  if (aiRunning || offlineRendering) {
    showToast('Wait for or cancel the active operation before changing photo');
    return;
  }
  const thumbEl = document.getElementById('ai-photo-thumb');
  const emptyEl = document.getElementById('ai-photo-empty');
  const infoEl = document.getElementById('ai-photo-info');
  const detailsEl = document.getElementById('ai-gen-details');

  const reqSeq = ++aiStageReqSeq;
  try {
    setAiStatus('Preparing photo…');
    const prepared = await prepareSourcePhoto(source, 2048);
    if (reqSeq !== aiStageReqSeq || aiRunning) {
      URL.revokeObjectURL(prepared.previewUrl);
      return;
    }
    if (aiSourcePhoto?.previewUrl) {
      URL.revokeObjectURL(aiSourcePhoto.previewUrl);
    }
    aiSourcePhoto = prepared;
    aiSourceIsNewScene = Boolean(isNewScene);
    aiPhotoSeq += 1;

    if (thumbEl) {
      thumbEl.src = prepared.previewUrl;
      thumbEl.classList.remove('hidden');
    }
    if (emptyEl) emptyEl.classList.add('hidden');
    if (infoEl) {
      const scaled = prepared.width !== prepared.rawWidth ? ' (scaled)' : '';
      infoEl.textContent = `${prepared.width}×${prepared.height}${scaled} · ${prepared.name}`;
    }

    // Clear previous chip badges & generated archive when switching photo
    for (const m of MAP_NAMES) {
      setAiChipState(m, '');
      delete aiGeneratedBlobs[m];
    }
    delete aiGeneratedBlobs.original;
    updateAiDownloadButton();

    if (openPanel && detailsEl) detailsEl.open = true;
    setAiStatus('Photo ready — paste Gemini API key and click Generate.');
    if (openPanel) {
      showToast('Photo staged in AI Map Generator — paste Gemini key & click Generate', 3200);
    }
  } catch (err) {
    if (reqSeq !== aiStageReqSeq) return;
    console.error('Failed to prepare source photo:', err);
    setAiStatus(err.message || 'Could not load image', 'error');
    showToast(err.message || 'Could not load image');
  }
}

async function runAiMapGeneration() {
  if (offlineRendering) return;
  if (aiRunning) {
    aiAbortController?.abort();
    return;
  }

  const selectedMaps = getSelectedAiMaps();
  if (!aiSourcePhoto) {
    setAiStatus('Pick or drop a source photo first.', 'error');
    showToast('Select a source photo first');
    return;
  }
  if (!selectedMaps.length) {
    setAiStatus('Select at least one PBR map to generate.', 'error');
    return;
  }

  const keyInput = document.getElementById('ai-api-key');
  const apiKey = (keyInput?.value || '').trim();
  // Route through local dev_server.py proxy ONLY when using .env fallback (empty key);
  // pasted BYOK keys go directly over HTTPS to generativelanguage.googleapis.com.
  const useLocalProxy = serverCaps.generateProxy && !apiKey && serverCaps.hasEnvKey;

  if (!apiKey && !useLocalProxy) {
    setAiStatus('Paste your Gemini API key (field is empty by default).', 'error');
    keyInput?.focus();
    showToast('Enter a Gemini API key to generate PBR maps');
    return;
  }

  // Snapshot source photo & scene mode so async loop is immune to external mutations
  const source = aiSourcePhoto;
  const sourceSeq = aiPhotoSeq;
  const sourceIsNewScene = aiSourceIsNewScene;
  const model = getSelectedAiModel();

  const progressWrap = document.getElementById('ai-progress-wrap');
  const progressFill = document.getElementById('ai-progress-fill');

  stopReel();
  aiRunning = true;
  aiAbortController = new AbortController();
  const { signal } = aiAbortController;
  setAiControlsLocked(true);
  updateAiGenerateButtonLabel();
  if (progressWrap) progressWrap.classList.remove('hidden');
  if (progressFill) progressFill.style.width = '0%';

  for (const m of selectedMaps) setAiChipState(m, '');

  // Defer switching the live WebGL scene until the first API call succeeds,
  // so an invalid key or network error never blanks the current scene.
  let pendingNewSceneReset = sourceIsNewScene && aiAppliedPhotoSeq !== sourceSeq;
  let completed = 0;
  const completedSet = new Set();
  const failures = [];

  try {
    for (let i = 0; i < selectedMaps.length; i++) {
      const mapName = selectedMaps[i];
      const spec = PBR_MAP_SPECS[mapName];
      setAiChipState(mapName, 'is-running');
      setAiStatus(`Generating ${i + 1}/${selectedMaps.length}: ${spec.label} (${model})…`);

      let attempt = 0;
      while (true) {
        try {
          const raw = await requestMapFromGemini({
            apiKey,
            model,
            mapName,
            imageBase64: source.base64,
            mimeType: source.mimeType,
            signal,
            useLocalProxy,
          });

          const processed = await postProcessGeneratedMap({
            base64: raw.base64,
            mimeType: raw.mimeType,
            targetWidth: source.width,
            targetHeight: source.height,
            grayscale: spec.grayscale,
            mapName,
          });

          if (signal.aborted) {
            URL.revokeObjectURL(processed.objectUrl);
            throw new DOMException('Aborted', 'AbortError');
          }

          if (pendingNewSceneReset) {
            isDemoSceneActive = false;
            for (const m of MAP_NAMES) resetTextureToPlaceholder(m);
            uploadTextureImage('original', source.image);
            aiGeneratedBlobs.original = source.blob;
            if (mapName !== 'albedo') {
              const seedAlbedoUrl = URL.createObjectURL(source.blob);
              if (activeObjectUrls.albedo) URL.revokeObjectURL(activeObjectUrls.albedo);
              activeObjectUrls.albedo = seedAlbedoUrl;
              uploadTextureImage('albedo', source.image);
              updateDropzoneThumb('albedo', seedAlbedoUrl);
            }
            pendingNewSceneReset = false;
          } else if (!aiGeneratedBlobs.original) {
            uploadTextureImage('original', source.image);
            aiGeneratedBlobs.original = source.blob;
          }

          if (activeObjectUrls[mapName]) {
            URL.revokeObjectURL(activeObjectUrls[mapName]);
          }
          activeObjectUrls[mapName] = processed.objectUrl;
          uploadTextureImage(mapName, processed.image);
          updateDropzoneThumb(mapName, processed.objectUrl);
          aiGeneratedBlobs[mapName] = processed.blob;
          aiAppliedPhotoSeq = sourceSeq;

          completed += 1;
          completedSet.add(mapName);
          setAiChipState(mapName, 'is-done');
          updateAiDownloadButton();
          break;
        } catch (err) {
          if (err?.name === 'AbortError' || signal.aborted) {
            setAiChipState(mapName, '');
            if (completed > 0) {
              document.querySelectorAll('#ai-map-chips input[type="checkbox"]').forEach((cb) => {
                if (completedSet.has(cb.value)) cb.checked = false;
              });
            }
            setAiStatus(`Cancelled after ${completed}/${selectedMaps.length} map(s). Remaining maps stay checked.`);
            showToast('AI map generation cancelled');
            return;
          }

          // Retry once with short backoff on HTTP 429 rate limit
          if (err?.status === 429 && attempt === 0) {
            attempt += 1;
            setAiStatus(`Rate limited (HTTP 429) on ${spec.label} — retrying in 4s…`);
            try {
              await sleepAbortable(4000, signal);
              continue;
            } catch {
              setAiChipState(mapName, '');
              if (completed > 0) {
                document.querySelectorAll('#ai-map-chips input[type="checkbox"]').forEach((cb) => {
                  if (completedSet.has(cb.value)) cb.checked = false;
                });
              }
              setAiStatus(`Cancelled after ${completed}/${selectedMaps.length} map(s).`);
              showToast('AI map generation cancelled');
              return;
            }
          }

          console.error(`[ai-gen:${mapName}]`, err);
          setAiChipState(mapName, 'is-error');
          failures.push({ mapName, reason: err.message || 'Unknown error' });

          // Stop immediately on auth / bad model / persistent rate-limit errors
          if (err?.status === 400 || err?.status === 401 || err?.status === 403 || err?.status === 404 || err?.status === 429) {
            if (completed > 0) {
              document.querySelectorAll('#ai-map-chips input[type="checkbox"]').forEach((cb) => {
                if (completedSet.has(cb.value)) cb.checked = false;
              });
            }
            setAiStatus(err.message, 'error');
            showToast(err.message, 4500);
            return;
          }
          break;
        }
      }

      if (progressFill) {
        progressFill.style.width = `${Math.round(((i + 1) / selectedMaps.length) * 100)}%`;
      }
    }

    if (failures.length === 0) {
      setAiStatus(
        `Done — ${completed}/${selectedMaps.length} maps loaded into WebGL2 (${source.width}×${source.height}).`,
        'ok'
      );
      showToast(`Generated ${completed} PBR map${completed === 1 ? '' : 's'}!`, 3000);
    } else {
      // Uncheck already-completed maps so clicking Generate retries only the failed ones
      if (completed > 0) {
        const failedSet = new Set(failures.map((f) => f.mapName));
        document.querySelectorAll('#ai-map-chips input[type="checkbox"]').forEach((cb) => {
          cb.checked = failedSet.has(cb.value);
        });
      }
      const failedNames = failures.map((f) => f.mapName).join(', ');
      setAiStatus(
        `${completed}/${selectedMaps.length} done · retry failed: ${failedNames} (${failures[0].reason})`,
        'error'
      );
      showToast(`Finished with errors on: ${failedNames}`, 4500);
    }
  } finally {
    aiRunning = false;
    aiAbortController = null;
    setAiControlsLocked(false);
    updateAiGenerateButtonLabel();
    updateAiDownloadButton();
  }
}

async function downloadGeneratedMapsZip() {
  const entries = [];
  if (aiGeneratedBlobs.original) {
    entries.push({
      name: 'original.jpg',
      bytes: new Uint8Array(await aiGeneratedBlobs.original.arrayBuffer()),
    });
  }
  for (const mapName of MAP_NAMES) {
    const blob = aiGeneratedBlobs[mapName];
    if (!blob) continue;
    entries.push({
      name: PBR_MAP_SPECS[mapName].filename,
      bytes: new Uint8Array(await blob.arrayBuffer()),
    });
  }
  if (!entries.length) return;

  const zipBlob = buildStoreZip(entries);
  const url = URL.createObjectURL(zipBlob);
  const a = document.createElement('a');
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  a.href = url;
  a.download = `pbr-maps-${stamp}.zip`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
  showToast(`Downloaded ${a.download} (${entries.length} files)`);
}

function bindAiGeneratorControls() {
  const photoDrop = document.getElementById('ai-photo-dropzone');
  const photoInput = document.getElementById('ai-photo-input');
  const useCurrentBtn = document.getElementById('ai-use-current-btn');
  const keyInput = document.getElementById('ai-api-key');
  const keyToggle = document.getElementById('ai-key-toggle');
  const keyRemember = document.getElementById('ai-key-remember');
  const selectAllBtn = document.getElementById('ai-select-all-btn');
  const generateBtn = document.getElementById('ai-generate-btn');
  const downloadBtn = document.getElementById('ai-download-btn');

  if (!photoDrop || !keyInput) return;

  // Restore key ONLY if user explicitly opted into tab-only sessionStorage earlier
  try {
    const saved = sessionStorage.getItem(AI_SESSION_KEY_STORAGE);
    if (saved) {
      keyInput.value = saved;
      if (keyRemember) keyRemember.checked = true;
    }
  } catch {
    // sessionStorage unavailable
  }

  const syncRememberedKey = () => {
    try {
      if (keyRemember?.checked && keyInput.value.trim()) {
        sessionStorage.setItem(AI_SESSION_KEY_STORAGE, keyInput.value.trim());
      } else {
        sessionStorage.removeItem(AI_SESSION_KEY_STORAGE);
      }
    } catch {
      // ignore
    }
  };

  keyInput.addEventListener('input', syncRememberedKey);
  keyRemember?.addEventListener('change', syncRememberedKey);

  keyToggle?.addEventListener('click', () => {
    const isPassword = keyInput.type === 'password';
    keyInput.type = isPassword ? 'text' : 'password';
    keyToggle.textContent = isPassword ? 'Hide' : 'Show';
  });

  photoInput?.addEventListener('change', () => {
    const file = photoInput.files?.[0];
    if (file) {
      stageAiSourcePhoto(file, false, true);
      photoInput.value = '';
    }
  });

  photoDrop.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      photoInput?.click();
    }
  });

  photoDrop.addEventListener('dragover', (e) => {
    e.preventDefault();
    e.stopPropagation();
    photoDrop.classList.add('dragover');
  });
  photoDrop.addEventListener('dragleave', () => photoDrop.classList.remove('dragover'));
  photoDrop.addEventListener('drop', (e) => {
    e.preventDefault();
    e.stopPropagation();
    photoDrop.classList.remove('dragover');
    resetGlobalDragOverlay();
    const file = e.dataTransfer?.files?.[0];
    if (file && isAllowedRasterMime(file.type)) {
      stageAiSourcePhoto(file, false, true);
    } else if (file) {
      showToast('Drop a raster image file (PNG, JPG, WebP, AVIF)');
    }
  });

  useCurrentBtn?.addEventListener('click', () => {
    const currentImg = loadedImages.original || loadedImages.albedo;
    if (!currentImg) {
      showToast('No scene image loaded yet');
      return;
    }
    stageAiSourcePhoto(currentImg, false, false);
  });

  document.querySelectorAll('#ai-map-chips input[type="checkbox"]').forEach((cb) => {
    cb.addEventListener('change', updateAiGenerateButtonLabel);
  });

  selectAllBtn?.addEventListener('click', () => {
    const boxes = Array.from(document.querySelectorAll('#ai-map-chips input[type="checkbox"]'));
    const allChecked = boxes.every((b) => b.checked);
    boxes.forEach((b) => {
      b.checked = !allChecked;
    });
    updateAiGenerateButtonLabel();
  });

  generateBtn?.addEventListener('click', () => {
    runAiMapGeneration();
  });

  downloadBtn?.addEventListener('click', () => {
    downloadGeneratedMapsZip();
  });

  updateAiGenerateButtonLabel();
  updateAiDownloadButton();
}

// -----------------------------------------------------------------------------
// Application Bootstrap
// -----------------------------------------------------------------------------
async function fetchShaderUrl(url, label) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status} loading ${label}`);
  return res.text();
}

function buildWebGlResources(shaderSources) {
  const { vertSrc, relightSrc, volSrc, bloomSrc, compSrc } = shaderSources;

  maxTextureSize = gl.getParameter(gl.MAX_TEXTURE_SIZE) || 4096;

  // Prefer RGBA16F HDR render targets (supports both EXT_color_buffer_float and EXT_color_buffer_half_float)
  const hasHalfFloatRender = Boolean(
    gl.getExtension('EXT_color_buffer_float') || gl.getExtension('EXT_color_buffer_half_float')
  );
  if (hasHalfFloatRender) {
    hdrInternalFormat = gl.RGBA16F;
    hdrPixelType = gl.HALF_FLOAT;
    hdrEncodeScale = 1.0;
    hdrDecodeScale = 1.0;
  } else {
    hdrInternalFormat = gl.RGBA8;
    hdrPixelType = gl.UNSIGNED_BYTE;
    hdrEncodeScale = 0.25;
    hdrDecodeScale = 4.0;
  }

  programs.relight = createProgram(vertSrc, relightSrc, 'relight.frag');
  programs.volumetric = createProgram(vertSrc, volSrc, 'volumetric.frag');
  programs.bloom = createProgram(vertSrc, bloomSrc, 'bloom.frag');
  programs.composite = createProgram(vertSrc, compSrc, 'composite.frag');
  programs.overlayBlit = createProgram(vertSrc, OVERLAY_BLIT_FRAG, 'overlay-blit');
  overlayBlitTex = null;
  overlayBlitWidth = 0;
  overlayBlitHeight = 0;

  // Shared fullscreen quad VAO (location 0 across all programs)
  vao = gl.createVertexArray();
  gl.bindVertexArray(vao);
  const quadBuf = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, quadBuf);
  gl.bufferData(
    gl.ARRAY_BUFFER,
    new Float32Array([-1, -1, 1, -1, -1, 1, -1, 1, 1, -1, 1, 1]),
    gl.STATIC_DRAW
  );
  const posLoc = gl.getAttribLocation(programs.relight, 'aPosition');
  gl.enableVertexAttribArray(posLoc);
  gl.vertexAttribPointer(posLoc, 2, gl.FLOAT, false, 0, 0);

  // Cache uniforms & static sampler slots
  uniforms.relight = cacheUniforms(programs.relight, [
    'uAlbedoMap', 'uNormalMap', 'uDepthMap', 'uMetallicMap', 'uRoughnessMap',
    'uTransmissionMap', 'uEmissionMap', 'uAspect', 'uTexelSize',
    'uLightPos', 'uLightColor', 'uLightIntensity', 'uLightRadius',
    'uPracticalPos', 'uPracticalColor', 'uPracticalIntensity', 'uHasEmission',
    'uAmbientFill', 'uEnvWindowTint', 'uContactAOStrength',
    'uDepthScale', 'uShadowSoftness', 'uShadowBias',
    'uNormalStrength', 'uFlipNormalX', 'uFlipNormalY',
    'uRoughnessMult', 'uMetallicMult', 'uTranslucencyStrength', 'uCausticStrength',
    'uShadowSamples', 'uShadowSteps', 'uPracShadowSamples', 'uPracShadowSteps',
    'uDebugMode', 'uHdrEncodeScale',
  ]);
  gl.useProgram(programs.relight);
  gl.uniform1i(uniforms.relight.uAlbedoMap, 0);
  gl.uniform1i(uniforms.relight.uNormalMap, 1);
  gl.uniform1i(uniforms.relight.uDepthMap, 2);
  gl.uniform1i(uniforms.relight.uMetallicMap, 3);
  gl.uniform1i(uniforms.relight.uRoughnessMap, 4);
  gl.uniform1i(uniforms.relight.uTransmissionMap, 5);
  gl.uniform1i(uniforms.relight.uEmissionMap, 6);

  uniforms.volumetric = cacheUniforms(programs.volumetric, [
    'uDepthMap', 'uTransmissionMap', 'uAspect', 'uLightPos',
    'uLightColor', 'uLightIntensity', 'uDepthScale', 'uVolumetricStrength',
    'uHdrEncodeScale',
  ]);

  uniforms.bloom = cacheUniforms(programs.bloom, [
    'uSourceTex', 'uTexelSize', 'uMode', 'uThreshold', 'uSoftKnee',
    'uHdrEncodeScale', 'uHdrDecodeScale',
  ]);

  uniforms.composite = cacheUniforms(programs.composite, [
    'uAlbedoMap', 'uNormalMap', 'uDepthMap', 'uMetallicMap', 'uRoughnessMap',
    'uTransmissionMap', 'uEmissionMap', 'uOriginalMap',
    'uHdrTex', 'uBounceTex', 'uVolTex', 'uBloomTex', 'uShadowTex',
    'uAspect', 'uDepthScale', 'uFlipNormalX', 'uFlipNormalY', 'uNormalStrength',
    'uBounceStrength', 'uBloomStrength', 'uGrainStrength',
    'uExposure', 'uVignette', 'uCamZoom', 'uCamCenter', 'uDebugMode', 'uHdrDecodeScale',
    'uLayerLeft', 'uLayerRight', 'uSplitPos', 'uSplitActive', 'uSplitDir',
    'uLeftExtra', 'uLeftCuts', 'uRightExtra', 'uRightCuts', 'uBlendLayer', 'uBlendAmt',
    'uGizmoAlpha', 'uLightPos', 'uLightColor',
  ]);
  gl.useProgram(programs.composite);
  gl.uniform1i(uniforms.composite.uAlbedoMap, 0);
  gl.uniform1i(uniforms.composite.uNormalMap, 1);
  gl.uniform1i(uniforms.composite.uDepthMap, 2);
  gl.uniform1i(uniforms.composite.uMetallicMap, 3);
  gl.uniform1i(uniforms.composite.uRoughnessMap, 4);
  gl.uniform1i(uniforms.composite.uTransmissionMap, 5);
  gl.uniform1i(uniforms.composite.uEmissionMap, 6);
  gl.uniform1i(uniforms.composite.uHdrTex, 7);
  gl.uniform1i(uniforms.composite.uBounceTex, 8);
  gl.uniform1i(uniforms.composite.uVolTex, 9);
  gl.uniform1i(uniforms.composite.uBloomTex, 10);
  gl.uniform1i(uniforms.composite.uOriginalMap, 11);
  gl.uniform1i(uniforms.composite.uShadowTex, 12);

  uniforms.overlayBlit = cacheUniforms(programs.overlayBlit, ['uOverlay']);

  fboState = {
    width: 0,
    height: 0,
    main: null,
    bounceHalf: null,
    bounceQuarter: null,
    vol: null,
    volEighth: null,
    volBlur: null,
    bloomDown: [],
  };

  for (const mapName of MAP_NAMES) {
    textures[mapName] = createPlaceholderTexture(mapName);
  }
  textures.original = createPlaceholderTexture('albedo');
}

async function init() {
  gl = canvas.getContext('webgl2', {
    alpha: false,
    antialias: false,
    depth: false,
    stencil: false,
    powerPreference: 'high-performance',
    preserveDrawingBuffer: false,
  });

  if (!gl) {
    sceneMetaEl.textContent = 'WebGL2 unavailable';
    showToast('WebGL2 is required for 2.5D PBR Relighting Studio', 6000);
    return;
  }

  // Handle GPU resets / sleep-wake / mobile backgrounding cleanly
  canvas.addEventListener(
    'webglcontextlost',
    (e) => {
      e.preventDefault();
      glContextLost = true;
      if (offlineRendering) offlineAbort = true;
      if (mediaRecorder && mediaRecorder.state === 'recording') stopRecording();
      showToast('WebGL2 context lost — waiting for GPU restore…', 5000);
    },
    false
  );

  canvas.addEventListener(
    'webglcontextrestored',
    () => {
      glContextLost = false;
      if (!cachedShaderSources) return;
      try {
        buildWebGlResources(cachedShaderSources);
        for (const mapName of [...MAP_NAMES, 'original']) {
          if (loadedImages[mapName]) uploadTextureImage(mapName, loadedImages[mapName]);
        }
        updateCanvasLayout();
        showToast('WebGL2 context restored', 2200);
      } catch (err) {
        console.error('Failed to restore WebGL2 resources:', err);
        showToast('Could not restore WebGL2 context — reload page', 6000);
      }
    },
    false
  );

  // Statically analyzable `new URL(..., import.meta.url)` literals so both native ESM and `vite build` bundle shaders
  const [vertSrc, relightSrc, volSrc, bloomSrc, compSrc] = await Promise.all([
    fetchShaderUrl(new URL('./shaders/relight.vert', import.meta.url), 'relight.vert'),
    fetchShaderUrl(new URL('./shaders/relight.frag', import.meta.url), 'relight.frag'),
    fetchShaderUrl(new URL('./shaders/volumetric.frag', import.meta.url), 'volumetric.frag'),
    fetchShaderUrl(new URL('./shaders/bloom.frag', import.meta.url), 'bloom.frag'),
    fetchShaderUrl(new URL('./shaders/composite.frag', import.meta.url), 'composite.frag'),
  ]);
  cachedShaderSources = { vertSrc, relightSrc, volSrc, bloomSrc, compSrc };

  buildWebGlResources(cachedShaderSources);

  bindControls();
  syncAllUiFromState();
  if (window.innerWidth <= 768) {
    toggleHud(true);
  }
  updateCanvasLayout();

  requestAnimationFrame(render);

  // Load available maps + original input photo from public/maps/ and probe local server
  await Promise.all([
    probeLocalServer(),
    ...MAP_NAMES.map(loadMapFromDefaults),
    loadMapFromDefaults('original'),
  ]);
  updateSceneMeta();
}

init().catch((err) => {
  console.error('Relighting Studio v2 initialization error:', err);
  sceneMetaEl.textContent = 'Init error (see console)';
  showToast(err.message, 6000);
});
