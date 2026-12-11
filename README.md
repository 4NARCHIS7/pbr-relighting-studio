# 2.5D PBR Dynamic Relighting Studio

[![CI](https://github.com/4NARCHIS7/pbr-relighting-studio/actions/workflows/ci.yml/badge.svg)](https://github.com/4NARCHIS7/pbr-relighting-studio/actions/workflows/ci.yml)
[![Live Demo](https://img.shields.io/badge/Live%20Demo-GitHub%20Pages-f3c68f)](https://4narchis7.github.io/pbr-relighting-studio/)

Real-time **WebGL2 multi-pass HDR relighting studio** that turns a single 2D photograph into an interactively relit 2.5D scene using 7 pixel-aligned PBR maps — with a built-in **BYOK Nano Banana / Gemini API map generator** so anyone can upload their own photo and relight it directly in the browser.

**Live demo:** [https://4narchis7.github.io/pbr-relighting-studio/](https://4narchis7.github.io/pbr-relighting-studio/)

Default scene created by [@notmarat](https://x.com/notmarat).

---

## What It Does

1. **Multi-Pass WebGL2 HDR Engine (`RGBA16F` with `RGBA8` fallback, zero build step)**
   - **Cook-Torrance GGX PBR** over 7 maps: `albedo`, `normal`, `depth`, `metallic`, `roughness`, `transmission`, `emission`.
   - **Screen-space heightfield raymarched shadows** with colored translucent shadow filtering and optical glass caustics (`src/shaders/relight.frag`).
   - **Auto-detected 3D practical light** extracted from `emission.png` + `depth.png` (centroid + tint).
   - **Post-FX passes:** quarter-res volumetric god-rays (`volumetric.frag`), 1-bounce diffuse color bleed, 4-level dual-Kawase HDR bloom (`bloom.frag`), ACES filmic tone mapping, and interactive split-screen breakdown wipe (`composite.frag`).
2. **Generate From Your Own Photo (BYOK · Nano Banana / Gemini API)**
   - Open **Generate from Photo** in the top of the panel, pick or drop any photograph, paste your own [Google AI Studio](https://aistudio.google.com/apikey) key (empty by default, never hardcoded or sent to any third-party server), and select a Gemini / Nano Banana image model (`gemini-2.5-flash-image`, `gemini-3.1-flash-image-preview`, `gemini-3-pro-image-preview`, or any custom model ID).
   - Each of the 7 PBR maps is requested independently from the original source photo (never chained, preventing alignment drift), resized on an offscreen canvas to exact pixel dimensions, normalized to grayscale where required (`depth`, `metallic`, `roughness`), and streamed live into WebGL2 map-by-map.
   - Click **⬇ ZIP** to save your generated maps as a standard `.zip` archive (built client-side with zero external libraries).
3. **Interactive Controls & Video Export**
   - Move cursor for light `X/Y`, scroll or hold `W`/`S` for depth `Z`, `Space` for orbit, `1`–`0` for AOV debug views, `H` to hide HUD.
   - **▶ 28.6s Cut:** scripted cinema showcase sweep + multi-map breakdown wipe.
   - **● WebM:** 60 FPS live `MediaRecorder` export right in the browser.
   - **⬇ MP4 (local macOS):** frame-accurate 1440×1080 @ 60.000 FPS H.264 export via `scripts/dev_server.py` + `scripts/encode_mp4.swift` (native `AVAssetWriter` / VideoToolbox, no `ffmpeg` required).

---

## Quick Start (Local)

No Node.js or build step is required — pure ES modules + Python 3 stdlib:

```bash
git clone https://github.com/4NARCHIS7/pbr-relighting-studio.git
cd pbr-relighting-studio
python3 scripts/dev_server.py
```

Open [http://127.0.0.1:5173](http://127.0.0.1:5173).

> If you prefer Vite: `npm install && npm run dev`. Note that frame-accurate MP4 export (`/__render/*`) and the local `.env` API proxy (`/__api/generate-map`) are served by `scripts/dev_server.py`.

### CLI Map Generation (Optional)

You can also generate all 7 maps from the terminal with `google-genai`:

```bash
python3 -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt
cp .env.example .env   # set GEMINI_API_KEY=...

python scripts/generate_maps.py --input photo.jpg --output public/maps
# Regenerate a single map without touching the rest:
python scripts/generate_maps.py --input photo.jpg --only normal depth
```

Or generate a zero-dependency procedural test scene completely offline:

```bash
python3 scripts/generate_procedural_maps.py --output public/maps
```

---

## Project Layout

```text
index.html                         Studio viewport & floating HUD
src/
  main.js                          WebGL2 multi-pass pipeline, controls, 28.6s cut, export
  pbr-generator.js                 BYOK Nano Banana / Gemini API client, post-processing, ZIP builder
  style.css                        Dark glassmorphism studio UI
  shaders/
    relight.vert                   Fullscreen triangle/quad pass-through
    relight.frag                   7-map GGX PBR, depth raymarched shadows, caustics, practical light
    volumetric.frag                Quarter-res volumetric god-rays
    bloom.frag                     4-level dual-Kawase HDR bloom
    composite.frag                 1-bounce bleed, ACES filmic tonemap, split breakdown wipe
public/maps/                       Built-in 2336×1752 7-map demo scene + original photo
scripts/
  dev_server.py                    Zero-dep HTTP server + local Gemini proxy + MP4 render bridge
  generate_maps.py                 CLI 7-map generator via google-genai
  generate_procedural_maps.py      Offline stdlib analytical PBR map generator
  encode_mp4.swift                 macOS AVFoundation 60 FPS H.264 encoder
  polish_pbr_maps.swift            macOS CoreGraphics PBR map post-processing helper
```

---

## Privacy & API Key Handling

- No API key is shipped or hardcoded anywhere in this repository.
- On GitHub Pages, your key stays in browser memory (optionally `sessionStorage` for the current tab only) and is sent directly to `https://generativelanguage.googleapis.com` via the `x-goog-api-key` header.
- Locally via `scripts/dev_server.py`, mutating/proxy endpoints enforce loopback `Host`/`Origin` checks and never log API keys.

---

## License

[MIT](LICENSE)
