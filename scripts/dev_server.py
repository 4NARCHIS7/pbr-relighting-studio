#!/usr/bin/env python3
"""
Lightweight zero-dependency dev server that matches Vite's static routing:
  - Serves project root at http://127.0.0.1:5173
  - Maps /maps/* (and any file under public/) directly from public/
  - Sets proper ES module & shader MIME types with no-cache headers
  - Capability probe (GET /__capabilities) for local-only studio features
  - Optional local Gemini image-generation proxy (POST /__api/generate-map):
    forwards BYOK browser requests (or falls back to GEMINI_API_KEY in .env)
    without ever logging API keys
  - Frame-accurate video render endpoints (POST /__render/start|frame|finish):
    the studio streams raw RGBA frames here and scripts/encode_mp4.swift turns
    them into an H.264 MP4 in renders/ (native AVFoundation, no ffmpeg needed)

Use this whenever Node/Vite is not installed, or run `npm run dev` with Vite
(the render and local proxy endpoints exist only in this server).
"""

from __future__ import annotations

import argparse
import http.server
import json
import mimetypes
import os
import re
import shutil
import socketserver
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

PROJECT_ROOT = Path(__file__).resolve().parent.parent
ENCODER_SRC = PROJECT_ROOT / "scripts" / "encode_mp4.swift"
ENCODER_BIN = PROJECT_ROOT / "scripts" / ".bin" / "encode_mp4"
RENDER_DIR = PROJECT_ROOT / "renders"

MODEL_ID_RE = re.compile(r"^[A-Za-z0-9._-]{2,128}$")
MAX_API_BODY_BYTES = 25 * 1024 * 1024  # 25 MB safety cap for base64 photo JSON
LOOPBACK_HOSTS = {"127.0.0.1", "localhost", "[::1]", "::1"}

# One render job at a time (the studio renders frames sequentially)
render_job: dict = {}
render_lock = threading.Lock()


def read_dotenv_key(key_name: str = "GEMINI_API_KEY") -> str:
    """Read an optional key from environment or project .env without printing it."""
    env_val = os.getenv(key_name, "").strip()
    if env_val and env_val != "your_gemini_api_key_here":
        return env_val
    dotenv_path = PROJECT_ROOT / ".env"
    if not dotenv_path.is_file():
        return ""
    try:
        for raw_line in dotenv_path.read_text(encoding="utf-8", errors="ignore").splitlines():
            line = raw_line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            k, v = line.split("=", 1)
            if k.strip() == key_name:
                val = v.strip().strip('"').strip("'")
                if val and val != "your_gemini_api_key_here":
                    return val
    except OSError:
        return ""
    return ""


def supports_mp4_export() -> bool:
    """Native AVFoundation MP4 encoder is macOS-only and needs swiftc."""
    return sys.platform == "darwin" and shutil.which("swiftc") is not None and ENCODER_SRC.is_file()


def ensure_encoder() -> Path:
    """Compile the Swift encoder on first use (or when its source changed)."""
    if not supports_mp4_export():
        raise RuntimeError("Native MP4 export requires macOS with Swift Command Line Tools (swiftc)")
    if not ENCODER_BIN.exists() or ENCODER_BIN.stat().st_mtime < ENCODER_SRC.stat().st_mtime:
        ENCODER_BIN.parent.mkdir(parents=True, exist_ok=True)
        subprocess.run(
            ["swiftc", "-O", str(ENCODER_SRC), "-o", str(ENCODER_BIN)],
            check=True,
            capture_output=True,
        )
    return ENCODER_BIN


def abort_render_job() -> None:
    caf = render_job.get("caf")
    if caf and caf.poll() is None:
        caf.terminate()
    proc = render_job.get("proc")
    if proc and proc.poll() is None:
        proc.kill()
        proc.wait()
    log = render_job.get("log")
    if log and not log.closed:
        log.close()
    out: Path | None = render_job.get("out")
    if out:
        for leftover in out.parent.glob(out.name + ".sb-*"):
            leftover.unlink(missing_ok=True)
        if out.exists() and out.stat().st_size == 0:
            out.unlink(missing_ok=True)
    render_job.clear()


mimetypes.add_type("application/javascript", ".js")
mimetypes.add_type("application/javascript", ".mjs")
mimetypes.add_type("text/plain; charset=utf-8", ".vert")
mimetypes.add_type("text/plain; charset=utf-8", ".frag")
mimetypes.add_type("text/plain; charset=utf-8", ".glsl")


class ViteCompatHandler(http.server.SimpleHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, format: str, *args) -> None:
        # Suppress 1716-line spam on /__render/frame while keeping real errors & requests visible
        if args and "/__render/frame" in str(args[0]) and len(args) > 1 and str(args[1]) == "200":
            return
        super().log_message(format, *args)

    def translate_path(self, path: str) -> str:
        clean = path.split("?", 1)[0].split("#", 1)[0]
        if clean == "/":
            clean = "/index.html"
        root = Path(self.directory).resolve()
        direct = (root / clean.lstrip("/")).resolve()
        if direct.is_file() and str(direct).startswith(str(root)):
            return str(direct)
        public_path = (root / "public" / clean.lstrip("/")).resolve()
        if public_path.is_file() and str(public_path).startswith(str(root)):
            return str(public_path)
        return super().translate_path(path)

    def end_headers(self) -> None:
        self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def _is_loopback_request(self) -> bool:
        """Guard mutating/proxy endpoints against cross-site and DNS-rebinding calls."""
        host_header = (self.headers.get("Host") or "").strip().lower()
        hostname = host_header.rsplit(":", 1)[0] if ":" in host_header and not host_header.startswith("[") else host_header
        if hostname.startswith("["):
            hostname = hostname.split("]", 1)[0] + "]"
        if hostname and hostname not in LOOPBACK_HOSTS:
            return False

        origin = (self.headers.get("Origin") or "").strip()
        if origin:
            parsed = urllib.parse.urlparse(origin)
            origin_host = (parsed.hostname or "").lower()
            if origin_host not in {"127.0.0.1", "localhost", "::1"}:
                return False
        return True

    def _send_json(self, status: int, payload: dict) -> None:
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self) -> None:  # noqa: N802 (http.server naming)
        path = self.path.split("?", 1)[0]
        if path == "/__capabilities":
            self._send_json(
                200,
                {
                    "ok": True,
                    "mp4Export": supports_mp4_export(),
                    "generateProxy": True,
                    "hasEnvKey": bool(read_dotenv_key("GEMINI_API_KEY")),
                },
            )
            return
        super().do_GET()

    # ------------------------------------------------------------------
    # Local Gemini proxy + frame-accurate render endpoints
    # ------------------------------------------------------------------
    def do_POST(self) -> None:  # noqa: N802 (http.server naming)
        path = self.path.split("?", 1)[0]
        if not self._is_loopback_request():
            self._send_json(403, {"ok": False, "error": "Forbidden: loopback requests only"})
            return

        length = int(self.headers.get("Content-Length") or 0)
        if path == "/__api/generate-map":
            if length <= 0 or length > MAX_API_BODY_BYTES:
                self._send_json(400, {"ok": False, "error": "Invalid request body size"})
                return
            body = self.rfile.read(length)
            self._proxy_generate_map(body)
            return

        body = self.rfile.read(length) if length else b""
        try:
            with render_lock:
                if path == "/__render/start":
                    self._render_start(body)
                elif path == "/__render/frame":
                    self._render_frame(body)
                elif path == "/__render/finish":
                    self._render_finish()
                elif path == "/__render/abort":
                    abort_render_job()
                    self._send_json(200, {"ok": True})
                else:
                    self.send_error(404)
        except Exception as exc:  # surface encoder/compile errors to the studio UI
            with render_lock:
                abort_render_job()
            self._send_json(500, {"ok": False, "error": str(exc)})

    def _proxy_generate_map(self, body: bytes) -> None:
        try:
            req_data = json.loads(body.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            self._send_json(400, {"ok": False, "error": "Malformed JSON payload"})
            return

        api_key = str(req_data.get("apiKey") or "").strip() or read_dotenv_key("GEMINI_API_KEY")
        if not api_key:
            self._send_json(
                400,
                {"ok": False, "error": "Missing Gemini API key (paste one in the UI or set GEMINI_API_KEY in .env)"},
            )
            return

        model = str(req_data.get("model") or "gemini-nano-banana-3").strip()
        if not MODEL_ID_RE.match(model):
            self._send_json(400, {"ok": False, "error": "Invalid model ID"})
            return

        prompt = str(req_data.get("prompt") or "").strip()
        image_b64 = str(req_data.get("imageBase64") or "").strip()
        mime_type = str(req_data.get("mimeType") or "image/jpeg").strip()
        if not prompt or not image_b64:
            self._send_json(400, {"ok": False, "error": "Missing prompt or imageBase64"})
            return

        upstream_url = (
            f"https://generativelanguage.googleapis.com/v1beta/models/"
            f"{urllib.parse.quote(model, safe='')}:generateContent"
        )
        upstream_payload = json.dumps(
            {
                "contents": [
                    {
                        "parts": [
                            {"text": prompt},
                            {"inlineData": {"mimeType": mime_type, "data": image_b64}},
                        ]
                    }
                ],
                "generationConfig": {"responseModalities": ["IMAGE"]},
            }
        ).encode("utf-8")

        upstream_req = urllib.request.Request(
            upstream_url,
            data=upstream_payload,
            method="POST",
            headers={
                "Content-Type": "application/json",
                "x-goog-api-key": api_key,
            },
        )
        try:
            with urllib.request.urlopen(upstream_req, timeout=180) as resp:
                raw = resp.read()
                self.send_response(resp.status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)
        except urllib.error.HTTPError as err:
            raw = err.read()
            self.send_response(err.code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)
        except urllib.error.URLError as err:
            self._send_json(502, {"ok": False, "error": f"Failed to reach Gemini API: {err.reason}"})
        except TimeoutError:
            self._send_json(504, {"ok": False, "error": "Gemini API request timed out"})

    def _render_start(self, body: bytes) -> None:
        abort_render_job()
        opts = json.loads(body or b"{}")
        width = int(opts.get("width", 1440))
        height = int(opts.get("height", 1080))
        fps = int(opts.get("fps", 60))
        bitrate = int(opts.get("bitrate", 24_000_000))
        total_frames = int(opts.get("total", 0))
        if width % 2 or height % 2 or not (16 <= width <= 4096) or not (16 <= height <= 4096):
            raise ValueError(f"bad size {width}x{height} (must be even, 16..4096)")
        name = re.sub(r"[^A-Za-z0-9._-]+", "-", str(opts.get("name") or "render")).strip("-.") or "render"
        stamp = time.strftime("%Y%m%d-%H%M%S")
        RENDER_DIR.mkdir(exist_ok=True)
        out = RENDER_DIR / f"{name}-{stamp}.mp4"
        log = open(RENDER_DIR / f".{name}-{stamp}.log", "wb")
        proc = subprocess.Popen(
            [str(ensure_encoder()), str(out), str(width), str(height), str(fps), str(bitrate)],
            stdin=subprocess.PIPE,
            stdout=log,
            stderr=log,
        )
        # Prevent macOS display/idle sleep for the exact lifetime of the encoder process
        caf = None
        try:
            caf = subprocess.Popen(
                ["caffeinate", "-di", "-w", str(proc.pid)],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
        except OSError:
            pass
        render_job.update(
            proc=proc,
            caf=caf,
            out=out,
            log=log,
            frame_bytes=width * height * 4,
            frames=0,
            total=total_frames,
            started=time.time(),
        )
        print(f"[render] START {out.name} ({width}x{height} @ {fps}fps, {total_frames or '?'} frames)", flush=True)
        self._send_json(200, {"ok": True, "path": str(out.relative_to(PROJECT_ROOT))})

    def _render_frame(self, body: bytes) -> None:
        proc = render_job.get("proc")
        if not proc or proc.poll() is not None:
            raise RuntimeError("no active render job (encoder not running)")
        if len(body) != render_job["frame_bytes"]:
            raise ValueError(f"frame is {len(body)} bytes, expected {render_job['frame_bytes']}")
        proc.stdin.write(body)
        proc.stdin.flush()
        render_job["frames"] += 1
        f = render_job["frames"]
        if f == 1 or f % 100 == 0 or (render_job["total"] and f == render_job["total"]):
            dt = max(time.time() - render_job["started"], 0.001)
            tot = render_job["total"]
            pct = f" ({100.0 * f / tot:.1f}%)" if tot else ""
            print(f"[render] frame {f}/{tot or '?'}{pct} · {f / dt:.1f} fps · {dt:.1f}s", flush=True)
        self._send_json(200, {"ok": True, "frames": f})

    def _render_finish(self) -> None:
        proc = render_job.get("proc")
        if not proc:
            raise RuntimeError("no active render job")
        proc.stdin.close()
        code = proc.wait(timeout=300)
        caf = render_job.get("caf")
        if caf and caf.poll() is None:
            caf.terminate()
        render_job["log"].close()
        log_path = Path(render_job["log"].name)
        log_text = log_path.read_text(errors="replace").strip()
        out: Path = render_job["out"]
        # AVAssetWriter's fast-start rewrite can leave its pre-rewrite copy behind (<name>.mp4.sb-*)
        for leftover in out.parent.glob(out.name + ".sb-*"):
            leftover.unlink(missing_ok=True)
        result = {
            "ok": code == 0 and out.exists(),
            "path": str(out.relative_to(PROJECT_ROOT)),
            "frames": render_job["frames"],
            "bytes": out.stat().st_size if out.exists() else 0,
            "seconds": round(time.time() - render_job["started"], 1),
            "log": log_text[-2000:],
        }
        print(
            f"[render] FINISH ok={result['ok']} frames={result['frames']} "
            f"bytes={result['bytes']} ({result['bytes'] / 1048576:.1f} MB) in {result['seconds']}s",
            flush=True,
        )
        if result["ok"]:
            log_path.unlink(missing_ok=True)
        render_job.clear()
        self._send_json(200 if result["ok"] else 500, result)


class ReuseTCPServer(socketserver.ThreadingTCPServer):
    allow_reuse_address = True
    daemon_threads = True


def main() -> None:
    parser = argparse.ArgumentParser(description="Serve 2.5D PBR Relighting Studio.")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=5173)
    args = parser.parse_args()

    project_root = Path(__file__).resolve().parent.parent
    os.chdir(project_root)

    handler = lambda *a, **kw: ViteCompatHandler(*a, directory=str(project_root), **kw)
    with ReuseTCPServer((args.host, args.port), handler) as httpd:
        print(f"PBR Relighting Studio running at http://{args.host}:{args.port}")
        httpd.serve_forever()


if __name__ == "__main__":
    main()
