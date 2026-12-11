#!/usr/bin/env python3
"""
2.5D PBR Map Generator (CLI)

Generates 7 pixel-aligned PBR texture maps from a single input photo (`input.jpg`)
using the official `google-genai` SDK with Nano Banana 3 (`gemini-nano-banana-3`):
  1. albedo.png       — delighted base color (RGB)
  2. normal.png       — camera-space normal map (RGB)
  3. depth.png        — clean Z-depth map (8-bit grayscale)
  4. metallic.png     — metallic mask (8-bit grayscale)
  5. roughness.png    — roughness map (8-bit grayscale)
  6. transmission.png — optical translucency / glass tint mask (RGB)
  7. emission.png     — practical self-luminous light mask (RGB)

Each map is generated in an independent API call directly from `input.jpg`
(never chaining outputs) to prevent alignment drift, then post-processed with
Pillow to match the exact EXIF-corrected dimensions of `input.jpg` via Lanczos
resampling. Also writes `original.jpeg` alongside the maps so before/after wipe
stays synchronized.

Usage:
  python scripts/generate_maps.py
  python scripts/generate_maps.py --input photo.jpg --output public/maps
  python scripts/generate_maps.py --only normal
  python scripts/generate_maps.py --only depth roughness
"""

from __future__ import annotations

import argparse
import io
import os
import shlex
import sys
from pathlib import Path

from dotenv import load_dotenv
from google import genai
from google.genai import types
from PIL import Image, ImageOps

# =============================================================================
# Model Configuration
# =============================================================================
# Nano Banana 3 (`gemini-nano-banana-3`) is required for pixel-locked 7-map
# PBR alignment across independent API calls.
IMAGE_MODEL = "gemini-nano-banana-3"

# =============================================================================
# Strict Pixel-Alignment Prompts
# =============================================================================
ALIGNMENT_PREAMBLE = (
    "CRITICAL ALIGNMENT REQUIREMENT: Preserve the EXACT camera angle, framing, "
    "crop, aspect ratio, perspective, object positions, silhouettes, and "
    "pixel-for-pixel geometry of the input image. Do NOT zoom, crop, shift, "
    "recompose, add, remove, or alter any object or edge. Output ONLY the "
    "requested technical texture map filling the entire frame edge-to-edge "
    "with no borders, watermarks, text, or legends."
)

MAP_SPECS: dict[str, dict[str, object]] = {
    "albedo": {
        "filename": "albedo.png",
        "grayscale": False,
        "prompt": (
            f"{ALIGNMENT_PREAMBLE}\n\n"
            "Convert this photograph into a completely delighted PBR Albedo "
            "(Base Color) texture map. Remove ALL directional lighting, cast shadows, "
            "ambient occlusion darkening, bright specular highlights, bulb reflections, "
            "and lens glare. Every surface must show its pure, flat, evenly lit "
            "intrinsic diffuse color and surface pigment/grain as if photographed "
            "under perfectly uniform shadowless diffuse illumination."
        ),
    },
    "normal": {
        "filename": "normal.png",
        "grayscale": False,
        "prompt": (
            f"{ALIGNMENT_PREAMBLE}\n\n"
            "Convert this photograph into an accurate camera-space RGB PBR Normal Map "
            "(OpenGL convention, tangent/view aligned). Encode 3D surface orientation "
            "strictly by RGB color:\n"
            "- Surfaces facing directly toward the camera (+Z): soft blue-purple RGB(128, 128, 255)\n"
            "- Surfaces tilted upward (+Y): bright green RGB(128, 255, 128)\n"
            "- Surfaces tilted downward (-Y): magenta-purple RGB(128, 0, 128)\n"
            "- Surfaces tilted right (+X): red-orange/salmon RGB(255, 128, 128)\n"
            "- Surfaces tilted left (-X): cyan-turquoise RGB(0, 128, 128)\n"
            "Show smooth, physically continuous surface curvature on rounded objects, "
            "crisp planar facets on flat walls/edges, and fine geometric bump detail. "
            "Do NOT include albedo colors, photographic lighting, or cast shadows."
        ),
    },
    "depth": {
        "filename": "depth.png",
        "grayscale": True,
        "prompt": (
            f"{ALIGNMENT_PREAMBLE}\n\n"
            "Convert this photograph into a clean, high-precision grayscale Z-Depth Map "
            "suitable for 2.5D heightfield raymarched shadows.\n"
            "- Closest foreground surfaces to the camera: bright white (near 255)\n"
            "- Midground surfaces: smooth intermediate neutral grays\n"
            "- Farthest background surfaces: dark gray to near black (near 0)\n"
            "Maintain razor-sharp object silhouettes at depth boundaries and smooth, "
            "monotonically continuous depth gradients across floors, walls, and curved "
            "surfaces. Completely ignore painted surface patterns, color, reflections, "
            "and shadows — encode ONLY true 3D geometric distance from the camera."
        ),
    },
    "metallic": {
        "filename": "metallic.png",
        "grayscale": True,
        "prompt": (
            f"{ALIGNMENT_PREAMBLE}\n\n"
            "Convert this photograph into a strict grayscale PBR Metallic mask on a "
            "pure black background.\n"
            "- Bare metals, chrome, brass, gold, steel, aluminum, and silvered mirrors: "
            "bright white to light gray (200–255)\n"
            "- Semi-metallic painted/oxidized metal: medium gray (80–160)\n"
            "- ALL non-metals (wood, stone, plaster, fabric, plastic, ceramic, glass, "
            "skin, foliage, paper, walls): PURE BLACK (0)\n"
            "Do NOT mistake glossy non-metals like glass or glazed ceramic for metal. "
            "Output a clean, crisp black-and-white grayscale material mask only."
        ),
    },
    "roughness": {
        "filename": "roughness.png",
        "grayscale": True,
        "prompt": (
            f"{ALIGNMENT_PREAMBLE}\n\n"
            "Convert this photograph into a physically accurate grayscale PBR Roughness Map.\n"
            "- Glossy glass, mirrors, polished chrome, wet surfaces, high-gloss lacquer: "
            "near-black to very dark gray (10–40)\n"
            "- Brushed metal, satin ceramics, polished stone, semi-gloss paint: "
            "medium-dark gray (50–120)\n"
            "- Matte wood, raw stone, leather, terracotta, fabric, plaster, chalky walls: "
            "light gray to near-white (170–245)\n"
            "Encode ONLY microsurface roughness; remove all directional lighting, "
            "cast shadows, and specular reflections from the map."
        ),
    },
    "transmission": {
        "filename": "transmission.png",
        "grayscale": False,
        "prompt": (
            f"{ALIGNMENT_PREAMBLE}\n\n"
            "Convert this photograph into an RGB Optical Transmission / Translucency map on a "
            "strict pure solid black #000000 background:\n"
            "- ALL opaque surfaces (wood, walls, metal, stone, ceramic, opaque plastic): "
            "PURE SOLID BLACK #000000\n"
            "- Translucent fabrics / sheer curtains: warm light gray (#D0C8BC) where thin and "
            "stretched, darker gray (#7A736A) inside thicker deep folds\n"
            "- Clear glass: bright neutral light gray (#DCEAE6), slightly darker at thick rims\n"
            "- Colored glass or translucent liquid (tea, wine, colored glass): saturated optical "
            "filter color (e.g., amber #E28E24)\n"
            "No directional lighting or cast shadows; strictly clean transmission colors on #000000."
        ),
    },
    "emission": {
        "filename": "emission.png",
        "grayscale": False,
        "prompt": (
            f"{ALIGNMENT_PREAMBLE}\n\n"
            "Convert this photograph into an RGB Practical Emission mask on a strict pure solid "
            "black #000000 background:\n"
            "- Over 95% of the entire frame MUST be PURE SOLID BLACK #000000.\n"
            "- ONLY practical self-luminous light elements (lampshade dome, bulb, candle flame, "
            "neon sign, screen) should be colored in their smooth emissive light tint (e.g. warm "
            "tungsten #FFC87C).\n"
            "- Do NOT paint any light spill, glow, or reflections onto nearby tables, walls, or "
            "other objects — strictly pure black #000000 everywhere else."
        ),
    },
}


def extract_generated_image(response: object, model: str) -> Image.Image:
    """Extract the first non-thought image payload from a google-genai response."""
    candidates = getattr(response, "candidates", None) or []
    text_notes: list[str] = []
    thought_fallback: Image.Image | None = None

    for candidate in candidates:
        content = getattr(candidate, "content", None)
        parts = getattr(content, "parts", None) or []
        for part in parts:
            inline_data = getattr(part, "inline_data", None)
            if inline_data and getattr(inline_data, "data", None):
                img = Image.open(io.BytesIO(inline_data.data))
                if getattr(part, "thought", False):
                    if thought_fallback is None:
                        thought_fallback = img
                    continue
                return img
            text = getattr(part, "text", None)
            if isinstance(text, str) and text.strip() and not getattr(part, "thought", False):
                text_notes.append(text.strip())

    for part in getattr(response, "parts", None) or []:
        inline_data = getattr(part, "inline_data", None)
        if inline_data and getattr(inline_data, "data", None):
            return Image.open(io.BytesIO(inline_data.data))

    if thought_fallback is not None:
        return thought_fallback

    prompt_feedback = getattr(response, "prompt_feedback", None)
    block_reason = getattr(prompt_feedback, "block_reason", None)
    finish_reason = getattr(candidates[0], "finish_reason", None) if candidates else None
    details = []
    if block_reason:
        details.append(f"block_reason={block_reason}")
    if finish_reason and str(finish_reason) not in ("STOP", "FinishReason.STOP"):
        details.append(f"finish_reason={finish_reason}")
    if text_notes:
        details.append(f"text={text_notes[0][:140]!r}")

    suffix = f" ({', '.join(details)})" if details else f" (check that {model!r} supports image output)"
    raise RuntimeError(f"Model response did not contain image data{suffix}")


def postprocess_map(
    img: Image.Image,
    target_size: tuple[int, int],
    grayscale: bool,
) -> Image.Image:
    """Resize to exact input pixel dimensions via Lanczos and enforce channel mode."""
    img = ImageOps.exif_transpose(img).convert("RGB")
    if img.size != target_size:
        print(f"    Resizing output from {img.size} -> {target_size} (Lanczos)")
        img = img.resize(target_size, Image.Resampling.LANCZOS)

    if grayscale:
        return img.convert("L")
    return img


def prepare_source_jpeg(source_image: Image.Image, max_size: int) -> tuple[bytes, tuple[int, int]]:
    """Resize if above `max_size` (0 = unchanged) and encode once as compact JPEG bytes."""
    img = source_image
    w, h = img.size
    if max_size > 0 and max(w, h) > max_size:
        scale = max_size / max(w, h)
        nw = max(16, round((w * scale) / 2) * 2)
        nh = max(16, round((h * scale) / 2) * 2)
        print(f"    Downscaling source from {w}x{h} -> {nw}x{nh} (Lanczos)")
        img = img.resize((nw, nh), Image.Resampling.LANCZOS)

    buf = io.BytesIO()
    img.save(buf, format="JPEG", quality=92, optimize=True)
    return buf.getvalue(), img.size


def generate_single_map(
    client: genai.Client,
    model: str,
    source_jpeg_bytes: bytes,
    target_size: tuple[int, int],
    map_name: str,
    output_dir: Path,
) -> Path:
    """Generate a single PBR map independently from `source_jpeg_bytes`."""
    spec = MAP_SPECS[map_name]
    out_path = output_dir / str(spec["filename"])
    print(f"[{map_name}] Requesting {model} -> {out_path} ...")

    image_part = types.Part.from_bytes(data=source_jpeg_bytes, mime_type="image/jpeg")
    response = client.models.generate_content(
        model=model,
        contents=[str(spec["prompt"]), image_part],
        config=types.GenerateContentConfig(
            response_modalities=["IMAGE"],
        ),
    )

    generated = extract_generated_image(response, model=model)
    processed = postprocess_map(
        generated,
        target_size=target_size,
        grayscale=bool(spec["grayscale"]),
    )
    processed.save(out_path, format="PNG", optimize=True)
    mode_label = "8-bit Grayscale (L)" if spec["grayscale"] else "24-bit RGB"
    print(f"[{map_name}] Saved {out_path} ({processed.size[0]}x{processed.size[1]}, {mode_label})")
    return out_path


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Generate 7 pixel-aligned PBR maps from input.jpg via google-genai (Nano Banana 3)."
    )
    parser.add_argument(
        "--input",
        type=Path,
        default=Path("input.jpg"),
        help="Path to the source photograph (default: input.jpg)",
    )
    parser.add_argument(
        "--output",
        type=Path,
        default=Path("public/maps"),
        help="Output directory for PBR PNG maps (default: public/maps)",
    )
    parser.add_argument(
        "--only",
        nargs="+",
        choices=list(MAP_SPECS.keys()),
        help="Regenerate only specific map(s), e.g. --only depth or --only normal roughness",
    )
    parser.add_argument(
        "--model",
        type=str,
        default=IMAGE_MODEL,
        help=f"Override model ID (default: {IMAGE_MODEL})",
    )
    parser.add_argument(
        "--max-size",
        type=int,
        default=2048,
        help="Cap long edge in pixels before uploading (0 = keep original resolution; default: 2048)",
    )
    return parser.parse_args()


def main() -> int:
    load_dotenv()
    args = parse_args()

    model = (args.model or "").strip()
    if not model:
        print("Error: --model must be a non-empty Gemini model ID.", file=sys.stderr)
        return 1

    if args.max_size < 0:
        print("Error: --max-size must be >= 0.", file=sys.stderr)
        return 1

    api_key = (os.getenv("GEMINI_API_KEY") or "").strip()
    if not api_key or api_key == "your_gemini_api_key_here":
        print(
            "Error: GEMINI_API_KEY is not set (or still uses the example placeholder).\n"
            "Add your real key to .env or your environment.\n"
            "Note: You can still run the Relighting Studio without an API key by\n"
            "using procedural maps (scripts/generate_procedural_maps.py), pasting\n"
            "your own key in the browser UI, or dragging & dropping 7 PBR maps.",
            file=sys.stderr,
        )
        return 1

    if not args.input.is_file():
        print(f"Error: Input image not found: {args.input}", file=sys.stderr)
        return 1

    try:
        with Image.open(args.input) as raw_img:
            # Apply EXIF Orientation so smartphone portrait photos stay upright
            source_image = ImageOps.exif_transpose(raw_img).convert("RGB")
    except Exception as exc:
        print(f"Error: Failed to open input image {args.input}: {exc}", file=sys.stderr)
        return 1

    print(f"Loaded {args.input} ({source_image.size[0]}x{source_image.size[1]})")
    source_jpeg_bytes, target_size = prepare_source_jpeg(source_image, args.max_size)

    args.output.mkdir(parents=True, exist_ok=True)
    selected_maps = list(dict.fromkeys(args.only)) if args.only else list(MAP_SPECS.keys())

    # Sync original.jpeg so Breakdown Wipe matches the generated maps (no stale demo photo)
    original_out = args.output / "original.jpeg"
    if not args.only or not original_out.exists():
        for ext in ("png", "jpg", "webp"):
            (args.output / f"original.{ext}").unlink(missing_ok=True)
        original_out.write_bytes(source_jpeg_bytes)
        print(f"[original] Saved {original_out} ({target_size[0]}x{target_size[1]})")

    client = genai.Client(api_key=api_key)

    failures: list[str] = []
    for map_name in selected_maps:
        try:
            generate_single_map(
                client=client,
                model=model,
                source_jpeg_bytes=source_jpeg_bytes,
                target_size=target_size,
                map_name=map_name,
                output_dir=args.output,
            )
        except Exception as exc:
            print(f"[{map_name}] FAILED: {exc}", file=sys.stderr)
            failures.append(map_name)

    if failures:
        retry_parts = [
            "python",
            "scripts/generate_maps.py",
            "--input",
            shlex.quote(str(args.input)),
            "--output",
            shlex.quote(str(args.output)),
        ]
        if model != IMAGE_MODEL:
            retry_parts.extend(["--model", shlex.quote(model)])
        if args.max_size != 2048:
            retry_parts.extend(["--max-size", str(args.max_size)])
        retry_parts.extend(["--only", *failures])
        print(
            f"\nCompleted with errors on: {', '.join(failures)}.\n"
            f"Re-run only failed maps with: {' '.join(retry_parts)}",
            file=sys.stderr,
        )
        return 1

    print(f"\nDone! Generated {len(selected_maps)} map(s) in {args.output}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
