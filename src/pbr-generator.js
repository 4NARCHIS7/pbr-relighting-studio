// =============================================================================
// BYOK AI PBR Map Generator (Nano Banana 3 / Google Gemini Image REST API)
//   - Generates up to 7 pixel-aligned PBR maps from any single photo directly
//     in the browser (or via local scripts/dev_server.py proxy when running
//     locally).
//   - Locked to Nano Banana 3 (`gemini-nano-banana-3`), the only model that
//     preserves pixel-for-pixel geometry across all 7 PBR passes.
//   - API key is NEVER hardcoded and NEVER sent anywhere except Google's
//     generativelanguage.googleapis.com (or the user's own local dev server).
//   - Each map is generated independently from the original source photo
//     (never chaining outputs) to prevent alignment drift, then resized to
//     exact source pixel dimensions and normalized to grayscale where required.
// =============================================================================

export const NANO_BANANA_MODEL = 'gemini-nano-banana-3';

export const ALLOWED_RASTER_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/webp',
  'image/avif',
  'image/bmp',
  'image/gif',
]);

export function isAllowedRasterMime(mime) {
  const clean = String(mime || '').split(';', 1)[0].trim().toLowerCase();
  return ALLOWED_RASTER_MIMES.has(clean);
}

export const ALIGNMENT_PREAMBLE =
  'CRITICAL ALIGNMENT REQUIREMENT: Preserve the EXACT camera angle, framing, ' +
  'crop, aspect ratio, perspective, object positions, silhouettes, and ' +
  'pixel-for-pixel geometry of the input image. Do NOT zoom, crop, shift, ' +
  'recompose, add, remove, or alter any object or edge. Output ONLY the ' +
  'requested technical texture map filling the entire frame edge-to-edge ' +
  'with no borders, watermarks, text, or legends.';

export const PBR_MAP_SPECS = {
  albedo: {
    label: 'Albedo',
    filename: 'albedo.png',
    grayscale: false,
    prompt:
      `${ALIGNMENT_PREAMBLE}\n\n` +
      'Convert this photograph into a completely delighted PBR Albedo ' +
      '(Base Color) texture map. Remove ALL directional lighting, cast shadows, ' +
      'ambient occlusion darkening, bright specular highlights, bulb reflections, ' +
      'and lens glare. Every surface must show its pure, flat, evenly lit ' +
      'intrinsic diffuse color and surface pigment/grain as if photographed ' +
      'under perfectly uniform shadowless diffuse illumination.',
  },
  normal: {
    label: 'Normal',
    filename: 'normal.png',
    grayscale: false,
    prompt:
      `${ALIGNMENT_PREAMBLE}\n\n` +
      'Convert this photograph into an accurate camera-space RGB PBR Normal Map ' +
      '(OpenGL convention, tangent/view aligned). Encode 3D surface orientation ' +
      'strictly by RGB color:\n' +
      '- Surfaces facing directly toward the camera (+Z): soft blue-purple RGB(128, 128, 255)\n' +
      '- Surfaces tilted upward (+Y): bright green RGB(128, 255, 128)\n' +
      '- Surfaces tilted downward (-Y): magenta-purple RGB(128, 0, 128)\n' +
      '- Surfaces tilted right (+X): red-orange/salmon RGB(255, 128, 128)\n' +
      '- Surfaces tilted left (-X): cyan-turquoise RGB(0, 128, 128)\n' +
      'Show smooth, physically continuous surface curvature on rounded objects, ' +
      'crisp planar facets on flat walls/edges, and fine geometric bump detail. ' +
      'Do NOT include albedo colors, photographic lighting, or cast shadows.',
  },
  depth: {
    label: 'Depth',
    filename: 'depth.png',
    grayscale: true,
    prompt:
      `${ALIGNMENT_PREAMBLE}\n\n` +
      'Convert this photograph into a clean, high-precision grayscale Z-Depth Map ' +
      'suitable for 2.5D heightfield raymarched shadows.\n' +
      '- Closest foreground surfaces to the camera: bright white (near 255)\n' +
      '- Midground surfaces: smooth intermediate neutral grays\n' +
      '- Farthest background surfaces: dark gray to near black (near 0)\n' +
      'Maintain razor-sharp object silhouettes at depth boundaries and smooth, ' +
      'monotonically continuous depth gradients across floors, walls, and curved ' +
      'surfaces. Completely ignore painted surface patterns, color, reflections, ' +
      'and shadows — encode ONLY true 3D geometric distance from the camera.',
  },
  metallic: {
    label: 'Metallic',
    filename: 'metallic.png',
    grayscale: true,
    prompt:
      `${ALIGNMENT_PREAMBLE}\n\n` +
      'Convert this photograph into a strict grayscale PBR Metallic mask on a ' +
      'pure black background.\n' +
      '- Bare metals, chrome, brass, gold, steel, aluminum, and silvered mirrors: ' +
      'bright white to light gray (200–255)\n' +
      '- Semi-metallic painted/oxidized metal: medium gray (80–160)\n' +
      '- ALL non-metals (wood, stone, plaster, fabric, plastic, ceramic, glass, ' +
      'skin, foliage, paper, walls): PURE BLACK (0)\n' +
      'Do NOT mistake glossy non-metals like glass or glazed ceramic for metal. ' +
      'Output a clean, crisp black-and-white grayscale material mask only.',
  },
  roughness: {
    label: 'Rough',
    filename: 'roughness.png',
    grayscale: true,
    prompt:
      `${ALIGNMENT_PREAMBLE}\n\n` +
      'Convert this photograph into a physically accurate grayscale PBR Roughness Map.\n' +
      '- Glossy glass, mirrors, polished chrome, wet surfaces, high-gloss lacquer: ' +
      'near-black to very dark gray (10–40)\n' +
      '- Brushed metal, satin ceramics, polished stone, semi-gloss paint: ' +
      'medium-dark gray (50–120)\n' +
      '- Matte wood, raw stone, leather, terracotta, fabric, plaster, chalky walls: ' +
      'light gray to near-white (170–245)\n' +
      'Encode ONLY microsurface roughness; remove all directional lighting, ' +
      'cast shadows, and specular reflections from the map.',
  },
  transmission: {
    label: 'Transm.',
    filename: 'transmission.png',
    grayscale: false,
    prompt:
      `${ALIGNMENT_PREAMBLE}\n\n` +
      'Convert this photograph into an RGB Optical Transmission / Translucency map on a ' +
      'strict pure solid black #000000 background:\n' +
      '- ALL opaque surfaces (wood, walls, metal, stone, ceramic, opaque plastic): ' +
      'PURE SOLID BLACK #000000\n' +
      '- Translucent fabrics / sheer curtains: warm light gray (#D0C8BC) where thin and ' +
      'stretched, darker gray (#7A736A) inside thicker deep folds\n' +
      '- Clear glass: bright neutral light gray (#DCEAE6), slightly darker at thick rims\n' +
      '- Colored glass or translucent liquid (tea, wine, colored glass): saturated optical ' +
      'filter color (e.g., amber #E28E24)\n' +
      'No directional lighting or cast shadows; strictly clean transmission colors on #000000.',
  },
  emission: {
    label: 'Emission',
    filename: 'emission.png',
    grayscale: false,
    prompt:
      `${ALIGNMENT_PREAMBLE}\n\n` +
      'Convert this photograph into an RGB Practical Emission mask on a strict pure solid ' +
      'black #000000 background:\n' +
      '- Over 95% of the entire frame MUST be PURE SOLID BLACK #000000.\n' +
      '- ONLY practical self-luminous light elements (lampshade dome, bulb, candle flame, ' +
      'neon sign, screen) should be colored in their smooth emissive light tint (e.g. warm ' +
      'tungsten #FFC87C).\n' +
      '- Do NOT paint any light spill, glow, or reflections onto nearby tables, walls, or ' +
      'other objects — strictly pure black #000000 everywhere else.',
  },
};

export const PBR_MAP_ORDER = Object.keys(PBR_MAP_SPECS);

function loadImageElement(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('Failed to decode image'));
    img.src = src;
  });
}

function canvasToBlob(canvas, type, quality) {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (blob) resolve(blob);
        else reject(new Error(`Canvas failed to encode ${type}`));
      },
      type,
      quality
    );
  });
}

function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result || '');
      const comma = result.indexOf(',');
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.onerror = () => reject(new Error('Failed to read image bytes'));
    reader.readAsDataURL(blob);
  });
}

/**
 * Prepare a user-selected File or already-loaded HTMLImageElement for Gemini API
 * upload + pixel-aligned post-processing. Caps extreme photos (> maxLongEdge)
 * so payloads stay compact and GPU memory stays smooth.
 */
export async function prepareSourcePhoto(source, maxLongEdge = 2048) {
  let img;
  let tempUrl = null;
  let displayName = 'scene.jpg';

  if (source instanceof Blob) {
    if (source.type && !isAllowedRasterMime(source.type)) {
      throw new Error(`Unsupported image type "${source.type}" (use PNG, JPEG, WebP, or AVIF)`);
    }
    displayName = source.name || 'photo.jpg';
    tempUrl = URL.createObjectURL(source);
    try {
      img = await loadImageElement(tempUrl);
    } finally {
      URL.revokeObjectURL(tempUrl);
    }
  } else if (source && (source.naturalWidth || source.width)) {
    img = source;
  } else {
    throw new Error('Invalid source photo');
  }

  const rawW = img.naturalWidth || img.width;
  const rawH = img.naturalHeight || img.height;
  if (!rawW || !rawH) throw new Error('Image has zero dimensions');

  const scale = Math.min(1, maxLongEdge / Math.max(rawW, rawH));
  const width = Math.max(16, Math.round((rawW * scale) / 2) * 2);
  const height = Math.max(16, Math.round((rawH * scale) / 2) * 2);

  const c = document.createElement('canvas');
  c.width = width;
  c.height = height;
  const ctx = c.getContext('2d');
  // Fill opaque black before compositing PNGs with transparency for deterministic JPEG output
  ctx.fillStyle = '#000000';
  ctx.fillRect(0, 0, width, height);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(img, 0, 0, width, height);

  const mimeType = 'image/jpeg';
  let blob;
  try {
    blob = await canvasToBlob(c, mimeType, 0.92);
  } finally {
    c.width = 0;
    c.height = 0;
  }
  const base64 = await blobToBase64(blob);
  const previewUrl = URL.createObjectURL(blob);
  let preparedImg;
  try {
    preparedImg = await loadImageElement(previewUrl);
  } catch (err) {
    URL.revokeObjectURL(previewUrl);
    throw err;
  }

  return {
    name: displayName,
    width,
    height,
    rawWidth: rawW,
    rawHeight: rawH,
    mimeType,
    base64,
    blob,
    previewUrl,
    image: preparedImg,
  };
}

/**
 * Extract the first non-thought raster inline image payload from a Gemini
 * generateContent response. Supports both camelCase (`inlineData`) and
 * snake_case (`inline_data`).
 */
export function extractInlineImageFromGeminiResponse(payload) {
  const candidates = Array.isArray(payload?.candidates) ? payload.candidates : [];
  const textNotes = [];
  let thoughtFallback = null;

  for (const candidate of candidates) {
    const parts = Array.isArray(candidate?.content?.parts) ? candidate.content.parts : [];
    for (const part of parts) {
      const inline = part?.inlineData || part?.inline_data;
      if (inline && inline.data) {
        const rawMime = inline.mimeType || inline.mime_type || 'image/png';
        const cleanMime = String(rawMime).split(';', 1)[0].trim().toLowerCase();
        if (!isAllowedRasterMime(cleanMime)) continue;
        if (part?.thought === true) {
          if (!thoughtFallback) thoughtFallback = { mimeType: cleanMime, base64: inline.data };
          continue;
        }
        return { mimeType: cleanMime, base64: inline.data };
      }
      if (typeof part?.text === 'string' && part.text.trim() && part?.thought !== true) {
        textNotes.push(part.text.trim());
      }
    }
  }

  if (thoughtFallback) return thoughtFallback;

  const blockReason = payload?.promptFeedback?.blockReason;
  const finishReason = candidates[0]?.finishReason;
  const details = [
    blockReason ? `blocked: ${blockReason}` : '',
    finishReason && finishReason !== 'STOP' ? `finishReason: ${finishReason}` : '',
    textNotes.length ? `model text: "${textNotes[0].slice(0, 140)}"` : '',
  ]
    .filter(Boolean)
    .join(' · ');

  throw new Error(
    details
      ? `Model returned no image (${details})`
      : 'Model response did not contain image data — verify the selected model supports image output'
  );
}

function extractApiErrorMessage(payload, fallbackText = '') {
  if (typeof payload?.error?.message === 'string' && payload.error.message.trim()) {
    return payload.error.message.trim();
  }
  if (typeof payload?.error === 'string' && payload.error.trim()) {
    return payload.error.trim();
  }
  if (typeof fallbackText === 'string' && fallbackText.trim()) {
    return fallbackText.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
  }
  return '';
}

function formatHttpError(status, payload, model, fallbackText = '') {
  const apiMsg = extractApiErrorMessage(payload, fallbackText);
  if (status === 400 && /api[_ ]?key/i.test(apiMsg)) {
    return 'Invalid Gemini API key (HTTP 400)';
  }
  if (status === 401 || status === 403) {
    return apiMsg
      ? `API key or model access denied (HTTP ${status}): ${apiMsg.slice(0, 160)}`
      : `Access denied (HTTP ${status})`;
  }
  if (status === 404) {
    return `Model "${model}" unavailable for this key (HTTP 404) — verify Nano Banana 3 access in Google AI Studio`;
  }
  if (status === 429) {
    return 'Rate limit or quota exceeded (HTTP 429) — pause briefly and retry remaining maps';
  }
  if (apiMsg) {
    return `HTTP ${status}: ${apiMsg.slice(0, 180)}`;
  }
  return `Request failed with HTTP ${status}`;
}

/**
 * Call Gemini image generation for a single PBR map.
 * Uses local scripts/dev_server.py proxy when requested; otherwise calls
 * generativelanguage.googleapis.com directly from the browser via x-goog-api-key.
 */
export async function requestMapFromGemini({
  apiKey,
  model = NANO_BANANA_MODEL,
  mapName,
  imageBase64,
  mimeType,
  signal,
  useLocalProxy = false,
  timeoutMs = 120_000,
}) {
  const spec = PBR_MAP_SPECS[mapName];
  if (!spec) throw new Error(`Unknown PBR map: ${mapName}`);

  const cleanModel = String(model || NANO_BANANA_MODEL).trim();
  if (!cleanModel || !/^[A-Za-z0-9._-]+$/.test(cleanModel)) {
    throw new Error('Invalid model ID');
  }

  const reqController = new AbortController();
  let timedOut = false;
  const onParentAbort = () => reqController.abort();
  if (signal) {
    if (signal.aborted) {
      const abortErr = new DOMException('Aborted', 'AbortError');
      throw abortErr;
    }
    signal.addEventListener('abort', onParentAbort, { once: true });
  }
  const timer = setTimeout(() => {
    timedOut = true;
    reqController.abort();
  }, timeoutMs);

  let res;
  let rawText = '';
  try {
    if (useLocalProxy) {
      res = await fetch('./__api/generate-map', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-PBR-Studio': '1',
        },
        body: JSON.stringify({
          apiKey: apiKey || '',
          model: cleanModel,
          mapName,
          prompt: spec.prompt,
          imageBase64,
          mimeType,
        }),
        signal: reqController.signal,
      });
    } else {
      const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(cleanModel)}:generateContent`;
      res = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': apiKey,
        },
        body: JSON.stringify({
          contents: [
            {
              parts: [
                { text: spec.prompt },
                { inlineData: { mimeType, data: imageBase64 } },
              ],
            },
          ],
          generationConfig: {
            responseModalities: ['IMAGE'],
          },
        }),
        signal: reqController.signal,
      });
    }
    rawText = await res.text();
  } catch (err) {
    if (timedOut) {
      const tErr = new Error(`Gemini API request timed out after ${Math.round(timeoutMs / 1000)}s`);
      tErr.status = 504;
      throw tErr;
    }
    if (err?.name === 'AbortError' || signal?.aborted) throw err;
    throw new Error(
      'Network error reaching Gemini API — check internet/VPN access to generativelanguage.googleapis.com or run scripts/dev_server.py locally'
    );
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onParentAbort);
  }

  let payload = null;
  try {
    payload = rawText ? JSON.parse(rawText) : null;
  } catch {
    payload = null;
  }

  if (!res.ok) {
    const httpErr = new Error(formatHttpError(res.status, payload, cleanModel, rawText));
    httpErr.status = res.status;
    throw httpErr;
  }

  if (!payload || typeof payload !== 'object') {
    throw new Error('Gemini API returned a non-JSON response (HTTP 200)');
  }

  return extractInlineImageFromGeminiResponse(payload);
}

/**
 * Resize a generated map to exact source pixel dimensions and enforce grayscale
 * luminance (Rec. 601, matching Pillow's `convert("L")`) for scalar PBR maps.
 */
export async function postProcessGeneratedMap({
  base64,
  mimeType,
  targetWidth,
  targetHeight,
  grayscale,
  mapName = '',
}) {
  const cleanMime = String(mimeType || 'image/png').split(';', 1)[0].trim().toLowerCase();
  if (!isAllowedRasterMime(cleanMime)) {
    throw new Error(`Unsupported generated image MIME type: ${cleanMime}`);
  }
  const rawImg = await loadImageElement(`data:${cleanMime};base64,${base64}`);
  const c = document.createElement('canvas');
  c.width = targetWidth;
  c.height = targetHeight;
  const ctx = c.getContext('2d', { willReadFrequently: Boolean(grayscale) });

  // Fill map-appropriate opaque background so transparent PNG fringes never become white halos
  ctx.fillStyle = mapName === 'normal' ? '#8080ff' : '#000000';
  ctx.fillRect(0, 0, targetWidth, targetHeight);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(rawImg, 0, 0, targetWidth, targetHeight);

  if (grayscale) {
    const imgData = ctx.getImageData(0, 0, targetWidth, targetHeight);
    const d = imgData.data;
    for (let i = 0; i < d.length; i += 4) {
      const y = Math.round(0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2]);
      d[i] = y;
      d[i + 1] = y;
      d[i + 2] = y;
      d[i + 3] = 255;
    }
    ctx.putImageData(imgData, 0, 0);
  }

  let blob;
  try {
    blob = await canvasToBlob(c, 'image/png');
  } finally {
    c.width = 0;
    c.height = 0;
  }
  const objectUrl = URL.createObjectURL(blob);
  try {
    const image = await loadImageElement(objectUrl);
    return { blob, objectUrl, image };
  } catch (err) {
    URL.revokeObjectURL(objectUrl);
    throw err;
  }
}

// =============================================================================
// Minimal Zero-Dependency ZIP Builder (PKZIP STORE Method 0 + IEEE CRC32)
//   PNG/JPEG images are already compressed, so STORE produces a standard,
//   instantly extractable .zip archive with zero external dependencies.
// =============================================================================
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(bytes) {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * Build an uncompressed PKZIP Blob from `[{ name: string, bytes: Uint8Array }]`.
 */
export function buildStoreZip(entries) {
  if (!Array.isArray(entries) || entries.length > 0xffff) {
    throw new Error('ZIP archive exceeds 65,535 entry limit');
  }
  const enc = new TextEncoder();
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  const now = new Date();
  const dosTime =
    ((now.getHours() & 0x1f) << 11) |
    ((now.getMinutes() & 0x3f) << 5) |
    ((now.getSeconds() >> 1) & 0x1f);
  const dosDate =
    (((Math.max(1980, now.getFullYear()) - 1980) & 0x7f) << 9) |
    (((now.getMonth() + 1) & 0x0f) << 5) |
    (now.getDate() & 0x1f);

  for (const entry of entries) {
    const nameBytes = enc.encode(entry.name);
    if (nameBytes.length > 0xffff) {
      throw new Error(`ZIP filename too long: ${entry.name.slice(0, 40)}`);
    }
    const data = entry.bytes instanceof Uint8Array ? entry.bytes : new Uint8Array(entry.bytes);
    const checksum = crc32(data);
    const size = data.byteLength;
    if (size > 0xffffffff || offset > 0xffffffff || offset + 30 + nameBytes.length + size > 0xffffffff) {
      throw new Error('ZIP32 archive size exceeds 4 GiB limit');
    }

    // Local file header (30 bytes + filename)
    const lh = new Uint8Array(30 + nameBytes.length);
    const lhv = new DataView(lh.buffer);
    lhv.setUint32(0, 0x04034b50, true); // Local file header signature
    lhv.setUint16(4, 20, true); // Version needed (2.0)
    lhv.setUint16(6, 0x0800, true); // UTF-8 filename flag
    lhv.setUint16(8, 0, true); // Compression method: 0 (STORE)
    lhv.setUint16(10, dosTime, true);
    lhv.setUint16(12, dosDate, true);
    lhv.setUint32(14, checksum, true);
    lhv.setUint32(18, size, true);
    lhv.setUint32(22, size, true);
    lhv.setUint16(26, nameBytes.length, true);
    lhv.setUint16(28, 0, true);
    lh.set(nameBytes, 30);

    localParts.push(lh, data);

    // Central directory header (46 bytes + filename)
    const ch = new Uint8Array(46 + nameBytes.length);
    const chv = new DataView(ch.buffer);
    chv.setUint32(0, 0x02014b50, true); // Central directory signature
    chv.setUint16(4, 20, true); // Version made by
    chv.setUint16(6, 20, true); // Version needed
    chv.setUint16(8, 0x0800, true); // UTF-8 filename flag
    chv.setUint16(10, 0, true); // STORE
    chv.setUint16(12, dosTime, true);
    chv.setUint16(14, dosDate, true);
    chv.setUint32(16, checksum, true);
    chv.setUint32(20, size, true);
    chv.setUint32(24, size, true);
    chv.setUint16(28, nameBytes.length, true);
    chv.setUint16(30, 0, true);
    chv.setUint16(32, 0, true);
    chv.setUint16(34, 0, true);
    chv.setUint16(36, 0, true);
    chv.setUint32(38, 0, true);
    chv.setUint32(42, offset, true);
    ch.set(nameBytes, 46);

    centralParts.push(ch);
    offset += lh.byteLength + size;
  }

  let centralSize = 0;
  for (const part of centralParts) centralSize += part.byteLength;

  // End of central directory record (22 bytes)
  const eocd = new Uint8Array(22);
  const eocdv = new DataView(eocd.buffer);
  eocdv.setUint32(0, 0x06054b50, true);
  eocdv.setUint16(4, 0, true);
  eocdv.setUint16(6, 0, true);
  eocdv.setUint16(8, entries.length, true);
  eocdv.setUint16(10, entries.length, true);
  eocdv.setUint32(12, centralSize, true);
  eocdv.setUint32(16, offset, true);
  eocdv.setUint16(20, 0, true);

  return new Blob([...localParts, ...centralParts, eocd], { type: 'application/zip' });
}
