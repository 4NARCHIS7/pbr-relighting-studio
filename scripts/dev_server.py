#!/usr/bin/env python3
"""
Lightweight zero-dependency dev server that matches Vite's static routing:
  - Serves an explicit allowlist of static studio files at http://127.0.0.1:5173
    (blocks dotfiles such as .env / .git, directory listings, and traversal)
  - Maps /maps/* -> public/maps/* and /media/* -> docs/media/* (or public/media/*)
  - Sets proper ES module & shader MIME types with no-cache headers
  - Capability probe (GET /__capabilities) for local-only studio features
  - Optional local Gemini image-generation proxy (POST /__api/generate-map):
    forwards BYOK browser requests (or falls back to GEMINI_API_KEY in .env)
    strictly for same-origin loopback requests with X-PBR-Studio: 1
  - Frame-accurate video render endpoints (POST /__render/start|frame|finish|abort):
    streams raw RGBA frames to scripts/encode_mp4.swift -> renders/*.mp4
    (native macOS AVFoundation, no ffmpeg needed)

Use this whenever Node/Vite is not installed, or run `npm run dev` with Vite
(the render and local proxy endpoints exist only in this server).
"""

from __future__ import annotations

import argparse
import atexit
import http.client
import http.server
import ipaddress
import json
import mimetypes
import os
import re
import shutil
import signal
import socket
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
ASCII_KEY_RE = re.compile(r"^[\x21-\x7e]{1,512}$")

MAX_CONTROL_BODY_BYTES = 64 * 1024  # 64 KiB for JSON control routes
MAX_API_BODY_BYTES = 25 * 1024 * 1024  # 25 MiB cap for base64 photo JSON
MAX_FRAME_BODY_BYTES = 4096 * 4096 * 4  # 64 MiB cap for max 4096x4096 RGBA frame
MAX_UPSTREAM_BODY_BYTES = 32 * 1024 * 1024  # 32 MiB cap for Gemini image response
RENDER_IDLE_TIMEOUT_SEC = 60.0

CUSTOM_HEADER_NAME = "X-PBR-Studio"
CUSTOM_HEADER_VALUE = "1"

# Active render job state (protected briefly by render_lock; blocking I/O uses job["io_lock"])
render_job: dict = {}
render_job_seq = 0
render_lock = threading.Lock()
encoder_compile_lock = threading.Lock()


def is_loopback_ip(addr: str) -> bool:
    """Return True iff `addr` is a valid loopback IPv4/IPv6 address."""
    clean = (addr or "").strip()
    if clean.startswith("[") and clean.endswith("]"):
        clean = clean[1:-1]
    if "%" in clean:
        clean = clean.split("%", 1)[0]
    try:
        return ipaddress.ip_address(clean).is_loopback
    except ValueError:
        return False


def is_loopback_hostname(host: str) -> bool:
    """Return True iff `host` is localhost or a loopback IP address."""
    clean = (host or "").strip().lower()
    if clean == "localhost":
        return True
    return is_loopback_ip(clean)


def parse_dotenv_value(raw: str) -> str:
    """Parse a single .env value matching python-dotenv quote & comment rules."""
    val = raw.strip()
    if not val:
        return ""
    if val[0] in ('"', "'"):
        quote = val[0]
        end = val.find(quote, 1)
        if end != -1:
            return val[1:end].strip()
        return val[1:].strip()
    # Unquoted value: strip inline comment (` #...` or `\t#...` or leading `#`)
    for i, ch in enumerate(val):
        if ch == "#" and (i == 0 or val[i - 1].isspace()):
            val = val[:i]
            break
    return val.strip()


def read_dotenv_key(key_name: str = "GEMINI_API_KEY", project_root: Path | None = None) -> str:
    """Read an optional key from environment or project .env without printing it."""
    env_val = os.getenv(key_name, "").strip()
    if env_val and env_val != "your_gemini_api_key_here":
        return env_val
    root = project_root if project_root is not None else PROJECT_ROOT
    dotenv_path = root / ".env"
    if not dotenv_path.is_file():
        return ""
    try:
        for raw_line in dotenv_path.read_text(encoding="utf-8", errors="ignore").splitlines():
            line = raw_line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            if line.startswith("export ") or line.startswith("export\t"):
                line = line[6:].lstrip()
                if "=" not in line:
                    continue
            k, v = line.split("=", 1)
            if k.strip() == key_name:
                val = parse_dotenv_value(v)
                if val and val != "your_gemini_api_key_here":
                    return val
    except OSError:
        return ""
    return ""


def resolve_static_file(root: Path, raw_path: str) -> Path | None:
    """Resolve a URL path against a strict static allowlist.

    Blocks dotfiles (.env, .env.*, .git, render logs), path traversal,
    non-allowlisted directories (scripts/, tests/), and symlink escapes.
    """
    clean = raw_path.split("?", 1)[0].split("#", 1)[0]
    clean = urllib.parse.unquote(clean)
    if "\x00" in clean or "\\" in clean:
        return None
    if clean in ("", "/"):
        rel_parts = ["index.html"]
    else:
        stripped = clean.lstrip("/")
        if not stripped or stripped.endswith("/"):
            return None
        rel_parts = stripped.split("/")

    # Reject empty segments, dot-segments, and any hidden file/directory
    for part in rel_parts:
        if not part or part in (".", "..") or part.startswith("."):
            return None

    root_resolved = root.resolve()
    candidates: list[tuple[Path, Path]] = []

    if len(rel_parts) == 1 and rel_parts[0] in ("index.html", "demo.html"):
        candidates.append((root_resolved, root_resolved / rel_parts[0]))
    elif rel_parts[0] == "src" and len(rel_parts) >= 2:
        base = (root_resolved / "src").resolve()
        candidates.append((base, base.joinpath(*rel_parts[1:])))
    elif rel_parts[0] == "maps" and len(rel_parts) >= 2:
        base = (root_resolved / "public" / "maps").resolve()
        candidates.append((base, base.joinpath(*rel_parts[1:])))
    elif rel_parts[0] == "public" and len(rel_parts) >= 2:
        base = (root_resolved / "public").resolve()
        candidates.append((base, base.joinpath(*rel_parts[1:])))
    elif rel_parts[0] == "docs" and len(rel_parts) >= 3 and rel_parts[1] == "media":
        base = (root_resolved / "docs" / "media").resolve()
        candidates.append((base, base.joinpath(*rel_parts[2:])))
    elif rel_parts[0] == "media" and len(rel_parts) >= 2:
        pub_media = (root_resolved / "public" / "media").resolve()
        docs_media = (root_resolved / "docs" / "media").resolve()
        candidates.append((pub_media, pub_media.joinpath(*rel_parts[1:])))
        candidates.append((docs_media, docs_media.joinpath(*rel_parts[1:])))
    elif rel_parts[0] == "renders" and len(rel_parts) == 2 and rel_parts[1].lower().endswith(".mp4"):
        base = (root_resolved / "renders").resolve()
        candidates.append((base, base / rel_parts[1]))
    else:
        return None

    for allowed_base, candidate in candidates:
        try:
            resolved = candidate.resolve(strict=True)
        except OSError:
            continue
        if not resolved.is_file():
            continue
        if resolved.is_relative_to(allowed_base) and resolved.is_relative_to(root_resolved):
            return resolved
    return None


def supports_mp4_export() -> bool:
    """Native AVFoundation MP4 encoder is macOS-only and needs swiftc."""
    return sys.platform == "darwin" and shutil.which("swiftc") is not None and ENCODER_SRC.is_file()


def ensure_encoder() -> Path:
    """Compile the Swift encoder on first use (or when its source changed)."""
    if not supports_mp4_export():
        raise RuntimeError("Native MP4 export requires macOS with Swift Command Line Tools (swiftc)")
    with encoder_compile_lock:
        if not ENCODER_BIN.exists() or ENCODER_BIN.stat().st_mtime < ENCODER_SRC.stat().st_mtime:
            ENCODER_BIN.parent.mkdir(parents=True, exist_ok=True)
            try:
                subprocess.run(
                    ["swiftc", "-O", str(ENCODER_SRC), "-o", str(ENCODER_BIN)],
                    check=True,
                    capture_output=True,
                    text=True,
                )
            except subprocess.CalledProcessError as exc:
                err_tail = (exc.stderr or exc.stdout or "").strip()[-1200:]
                raise RuntimeError(f"swiftc compile failed (exit {exc.returncode}): {err_tail}") from exc
    return ENCODER_BIN


def _reap_process(proc: subprocess.Popen | None, *, force_kill: bool = False) -> None:
    if not proc:
        return
    try:
        if proc.poll() is None:
            if force_kill:
                proc.kill()
            else:
                proc.terminate()
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait(timeout=5)
        else:
            proc.wait(timeout=1)
    except OSError:
        pass


def _read_log_tail(job: dict) -> str:
    log_file = job.get("log")
    if log_file and not log_file.closed:
        try:
            log_file.flush()
        except OSError:
            pass
    log_path: Path | None = job.get("log_path")
    if log_path and log_path.exists():
        try:
            return log_path.read_text(encoding="utf-8", errors="replace").strip()[-2000:]
        except OSError:
            return ""
    return ""


def _cleanup_job_resources(job: dict, *, delete_output: bool) -> None:
    """Terminate subprocesses and clean up log/partial output files for a job."""
    job["aborted"] = True
    proc = job.get("proc")
    if proc and proc.stdin:
        try:
            proc.stdin.close()
        except OSError:
            pass
    _reap_process(proc, force_kill=True)
    _reap_process(job.get("caf"), force_kill=False)

    log_file = job.get("log")
    if log_file and not log_file.closed:
        try:
            log_file.close()
        except OSError:
            pass
    log_path: Path | None = job.get("log_path")
    if log_path:
        log_path.unlink(missing_ok=True)

    out: Path | None = job.get("out")
    if out:
        for leftover in out.parent.glob(out.name + ".sb-*"):
            leftover.unlink(missing_ok=True)
        if delete_output and out.exists():
            out.unlink(missing_ok=True)


def abort_render_job(expected_job_id: int | None = None) -> bool:
    """Abort the active render job immediately without blocking on pipe/wait I/O."""
    with render_lock:
        if not render_job:
            return False
        if expected_job_id is not None and render_job.get("id") != expected_job_id:
            return False
        job = dict(render_job)
        render_job["aborted"] = True
        render_job.clear()
    _cleanup_job_resources(job, delete_output=True)
    return True


def _render_watchdog_loop(stop_event: threading.Event) -> None:
    """Abort abandoned render jobs whose browser tab closed mid-stream."""
    while not stop_event.wait(10.0):
        stale_id: int | None = None
        with render_lock:
            if render_job and not render_job.get("finishing"):
                idle = time.monotonic() - float(render_job.get("last_activity", 0.0))
                if idle > RENDER_IDLE_TIMEOUT_SEC:
                    stale_id = int(render_job["id"])
        if stale_id is not None:
            if abort_render_job(expected_job_id=stale_id):
                print(f"[render] ABORTED stale job #{stale_id} (idle > {int(RENDER_IDLE_TIMEOUT_SEC)}s)", flush=True)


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

    def end_headers(self) -> None:
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        super().end_headers()

    def list_directory(self, path: str):
        self.send_error(404, "Directory listing disabled")
        return None

    def _server_port(self) -> int:
        addr = getattr(self.server, "server_address", ("127.0.0.1", 5173))
        return int(addr[1]) if len(addr) >= 2 else 5173

    def _is_valid_host(self, *, require_loopback: bool) -> bool:
        host_header = (self.headers.get("Host") or "").strip()
        if not host_header or any(ch.isspace() for ch in host_header):
            return False
        try:
            parsed = urllib.parse.urlsplit(f"http://{host_header}")
            port = parsed.port
        except ValueError:
            return False
        if parsed.username is not None or parsed.password is not None:
            return False
        if parsed.path or parsed.query or parsed.fragment:
            return False
        hostname = (parsed.hostname or "").lower()
        if not hostname:
            return False
        expected_port = self._server_port()
        actual_port = port if port is not None else 80
        if actual_port != expected_port:
            return False
        canonical_host = f"[{hostname}]" if ":" in hostname else hostname
        expected_netloc = canonical_host if port is None else f"{canonical_host}:{port}"
        if host_header.lower() != expected_netloc:
            return False
        if require_loopback and not is_loopback_hostname(hostname):
            return False
        return True

    def _is_loopback_request(self, *, require_custom_header: bool = False) -> bool:
        """Strictly validate peer IP, Host, Origin, Sec-Fetch-Site, and custom header."""
        peer_ip = self.client_address[0] if self.client_address else ""
        if not is_loopback_ip(peer_ip):
            return False
        if not self._is_valid_host(require_loopback=True):
            return False

        if require_custom_header:
            if (self.headers.get(CUSTOM_HEADER_NAME) or "").strip() != CUSTOM_HEADER_VALUE:
                return False

        sec_fetch_site = (self.headers.get("Sec-Fetch-Site") or "").strip().lower()
        if sec_fetch_site and sec_fetch_site not in ("same-origin", "none"):
            return False

        origin = (self.headers.get("Origin") or "").strip()
        if origin:
            try:
                parsed = urllib.parse.urlsplit(origin)
                origin_port = parsed.port
            except ValueError:
                return False
            if parsed.scheme != "http" or parsed.path or parsed.query or parsed.fragment:
                return False
            origin_host = (parsed.hostname or "").lower()
            if not is_loopback_hostname(origin_host):
                return False
            actual_origin_port = origin_port if origin_port is not None else 80
            if actual_origin_port != self._server_port():
                return False
            canonical_origin = f"[{origin_host}]" if ":" in origin_host else origin_host
            expected_origin = f"http://{canonical_origin}" if origin_port is None else f"http://{canonical_origin}:{origin_port}"
            if origin.lower() != expected_origin:
                return False
        return True

    def _send_json(self, status: int, payload: dict, *, close: bool = False) -> None:
        if close:
            self.close_connection = True
        body = json.dumps(payload).encode("utf-8")
        try:
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError, OSError):
            self.close_connection = True

    def _send_static_file(self, *, head_only: bool) -> None:
        loopback_only = bool(getattr(self.server, "loopback_only", True))
        if not self._is_valid_host(require_loopback=loopback_only):
            self.close_connection = True
            self.send_error(403, "Forbidden host")
            return
        if loopback_only and not is_loopback_ip(self.client_address[0] if self.client_address else ""):
            self.close_connection = True
            self.send_error(403, "Loopback access only")
            return

        target = resolve_static_file(Path(self.directory), self.path)
        if target is None:
            self.send_error(404, "File not found")
            return

        ctype = self.guess_type(str(target))
        try:
            with target.open("rb") as fh:
                fs = os.fstat(fh.fileno())
                self.send_response(200)
                self.send_header("Content-Type", ctype)
                self.send_header("Content-Length", str(fs.st_size))
                self.end_headers()
                if not head_only:
                    shutil.copyfileobj(fh, self.wfile)
        except (BrokenPipeError, ConnectionResetError):
            self.close_connection = True
        except OSError:
            self.send_error(404, "File not found")

    def do_HEAD(self) -> None:  # noqa: N802 (http.server naming)
        path = self.path.split("?", 1)[0]
        if path == "/__capabilities":
            if not self._is_loopback_request(require_custom_header=False):
                self.close_connection = True
                self.send_error(403, "Forbidden")
                return
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        self._send_static_file(head_only=True)

    def do_GET(self) -> None:  # noqa: N802 (http.server naming)
        path = self.path.split("?", 1)[0]
        if path == "/__capabilities":
            if not self._is_loopback_request(require_custom_header=False):
                self._send_json(403, {"ok": False, "error": "Forbidden: loopback requests only"}, close=True)
                return
            self._send_json(
                200,
                {
                    "ok": True,
                    "mp4Export": supports_mp4_export(),
                    "generateProxy": True,
                    "hasEnvKey": bool(read_dotenv_key("GEMINI_API_KEY", project_root=Path(self.directory))),
                },
            )
            return
        self._send_static_file(head_only=False)

    def _read_bounded_body(self, max_bytes: int, *, require_non_empty: bool = False) -> bytes | None:
        """Parse and validate Content-Length, rejecting chunked/negative/oversized/truncated bodies."""
        if self.headers.get("Transfer-Encoding"):
            self._send_json(411, {"ok": False, "error": "Transfer-Encoding is not supported; send Content-Length"}, close=True)
            return None

        raw_len = self.headers.get("Content-Length")
        if raw_len is None or raw_len == "":
            length = 0
        else:
            try:
                length = int(raw_len.strip())
            except ValueError:
                self._send_json(400, {"ok": False, "error": "Invalid Content-Length header"}, close=True)
                return None

        if length < 0:
            self._send_json(400, {"ok": False, "error": "Negative Content-Length"}, close=True)
            return None
        if require_non_empty and length == 0:
            self._send_json(400, {"ok": False, "error": "Empty request body"}, close=True)
            return None
        if length > max_bytes:
            self._send_json(413, {"ok": False, "error": f"Request body too large (max {max_bytes} bytes)"}, close=True)
            return None
        if length == 0:
            return b""

        chunks = []
        remaining = length
        while remaining > 0:
            try:
                chunk = self.rfile.read(remaining)
            except OSError:
                self.close_connection = True
                return None
            if not chunk:
                self._send_json(400, {"ok": False, "error": "Truncated request body"}, close=True)
                return None
            chunks.append(chunk)
            remaining -= len(chunk)
        return b"".join(chunks)

    # ------------------------------------------------------------------
    # Local Gemini proxy + frame-accurate render endpoints
    # ------------------------------------------------------------------
    def do_POST(self) -> None:  # noqa: N802 (http.server naming)
        path = self.path.split("?", 1)[0]
        if path not in (
            "/__api/generate-map",
            "/__render/start",
            "/__render/frame",
            "/__render/finish",
            "/__render/abort",
        ):
            self._send_json(404, {"ok": False, "error": "Not found"}, close=True)
            return

        if not self._is_loopback_request(require_custom_header=True):
            self._send_json(
                403,
                {"ok": False, "error": "Forbidden: same-origin loopback requests with X-PBR-Studio header only"},
                close=True,
            )
            return

        if path == "/__api/generate-map":
            body = self._read_bounded_body(MAX_API_BODY_BYTES, require_non_empty=True)
            if body is None:
                return
            self._proxy_generate_map(body)
            return

        if path == "/__render/abort":
            body = self._read_bounded_body(MAX_CONTROL_BODY_BYTES)
            if body is None:
                return
            abort_render_job()
            self._send_json(200, {"ok": True})
            return

        if path == "/__render/start":
            body = self._read_bounded_body(MAX_CONTROL_BODY_BYTES)
            if body is None:
                return
            self._render_start(body)
            return

        if path == "/__render/frame":
            with render_lock:
                expected_bytes = int(render_job.get("frame_bytes", 0)) if render_job else 0
            cap = min(expected_bytes, MAX_FRAME_BODY_BYTES) if expected_bytes > 0 else MAX_FRAME_BODY_BYTES
            body = self._read_bounded_body(cap, require_non_empty=True)
            if body is None:
                return
            self._render_frame(body)
            return

        if path == "/__render/finish":
            body = self._read_bounded_body(MAX_CONTROL_BODY_BYTES)
            if body is None:
                return
            self._render_finish()
            return

    def _proxy_generate_map(self, body: bytes) -> None:
        try:
            req_data = json.loads(body.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            self._send_json(400, {"ok": False, "error": "Malformed JSON payload"})
            return
        if not isinstance(req_data, dict):
            self._send_json(400, {"ok": False, "error": "JSON payload must be an object"})
            return

        api_key = str(req_data.get("apiKey") or "").strip() or read_dotenv_key(
            "GEMINI_API_KEY", project_root=Path(self.directory)
        )
        if not api_key:
            self._send_json(
                400,
                {"ok": False, "error": "Missing Gemini API key (paste one in the UI or set GEMINI_API_KEY in .env)"},
            )
            return
        if not ASCII_KEY_RE.match(api_key):
            self._send_json(400, {"ok": False, "error": "Invalid characters in Gemini API key"})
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
                raw = resp.read(MAX_UPSTREAM_BODY_BYTES + 1)
                if len(raw) > MAX_UPSTREAM_BODY_BYTES:
                    self._send_json(502, {"ok": False, "error": "Upstream Gemini response exceeded size cap"})
                    return
                try:
                    json.loads(raw.decode("utf-8"))
                except (UnicodeDecodeError, json.JSONDecodeError):
                    self._send_json(502, {"ok": False, "error": "Upstream Gemini API returned non-JSON response"})
                    return
                self.send_response(resp.status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)
        except urllib.error.HTTPError as err:
            with err:
                raw = err.read(MAX_UPSTREAM_BODY_BYTES)
            try:
                json.loads(raw.decode("utf-8"))
                self.send_response(err.code)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)
            except (UnicodeDecodeError, json.JSONDecodeError):
                snippet = raw.decode("utf-8", errors="replace").strip()[:300]
                self._send_json(err.code, {"ok": False, "error": snippet or f"Upstream HTTP {err.code}"})
        except (TimeoutError, socket.timeout):
            self._send_json(504, {"ok": False, "error": "Gemini API request timed out"})
        except urllib.error.URLError as err:
            if isinstance(err.reason, (TimeoutError, socket.timeout)):
                self._send_json(504, {"ok": False, "error": "Gemini API connection timed out"})
            else:
                self._send_json(502, {"ok": False, "error": f"Failed to reach Gemini API: {err.reason}"})
        except (http.client.HTTPException, OSError) as err:
            self._send_json(502, {"ok": False, "error": f"Upstream transport error: {err}"})

    def _render_start(self, body: bytes) -> None:
        global render_job_seq
        try:
            opts = json.loads(body.decode("utf-8")) if body else {}
        except (UnicodeDecodeError, json.JSONDecodeError):
            self._send_json(400, {"ok": False, "error": "Malformed JSON payload"})
            return
        if not isinstance(opts, dict):
            self._send_json(400, {"ok": False, "error": "JSON payload must be an object"})
            return

        try:
            width = int(opts.get("width", 1440))
            height = int(opts.get("height", 1080))
            fps = int(opts.get("fps", 60))
            bitrate = int(opts.get("bitrate", 24_000_000))
            total_frames = int(opts.get("total", 0))
        except (TypeError, ValueError):
            self._send_json(400, {"ok": False, "error": "Render numeric parameters must be integers"})
            return

        if width % 2 or height % 2 or not (16 <= width <= 4096) or not (16 <= height <= 4096):
            self._send_json(400, {"ok": False, "error": f"bad size {width}x{height} (must be even, 16..4096)"})
            return
        if not (1 <= fps <= 240):
            self._send_json(400, {"ok": False, "error": f"bad fps {fps} (must be 1..240)"})
            return
        if not (100_000 <= bitrate <= 200_000_000):
            self._send_json(400, {"ok": False, "error": f"bad bitrate {bitrate}"})
            return
        if not (0 <= total_frames <= 100_000):
            self._send_json(400, {"ok": False, "error": f"bad total frame count {total_frames}"})
            return

        try:
            encoder_bin = ensure_encoder()
        except Exception as exc:
            self._send_json(500, {"ok": False, "error": str(exc)})
            return

        raw_name = str(opts.get("name") or "render")
        name = re.sub(r"[^A-Za-z0-9._-]+", "-", raw_name).strip("-.")[:80] or "render"
        stamp = time.strftime("%Y%m%d-%H%M%S")
        RENDER_DIR.mkdir(exist_ok=True)
        out = RENDER_DIR / f"{name}-{stamp}.mp4"
        log_path = RENDER_DIR / f".{name}-{stamp}.log"

        # Abort any previous job only after all inputs validated and encoder compiled
        abort_render_job()

        log_file = None
        proc = None
        caf = None
        try:
            log_file = open(log_path, "wb")
            proc = subprocess.Popen(
                [str(encoder_bin), str(out), str(width), str(height), str(fps), str(bitrate)],
                stdin=subprocess.PIPE,
                stdout=log_file,
                stderr=log_file,
            )
            try:
                caf = subprocess.Popen(
                    ["caffeinate", "-di", "-w", str(proc.pid)],
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                )
            except OSError:
                caf = None
        except Exception as exc:
            _reap_process(proc, force_kill=True)
            _reap_process(caf, force_kill=False)
            if log_file and not log_file.closed:
                log_file.close()
            log_path.unlink(missing_ok=True)
            self._send_json(500, {"ok": False, "error": f"Failed to launch encoder: {exc}"})
            return

        now = time.monotonic()
        with render_lock:
            render_job_seq += 1
            render_job.clear()
            render_job.update(
                id=render_job_seq,
                io_lock=threading.Lock(),
                proc=proc,
                caf=caf,
                out=out,
                log=log_file,
                log_path=log_path,
                frame_bytes=width * height * 4,
                frames=0,
                total=total_frames,
                started=time.time(),
                last_activity=now,
                finishing=False,
                aborted=False,
            )
        print(f"[render] START {out.name} ({width}x{height} @ {fps}fps, {total_frames or '?'} frames)", flush=True)
        self._send_json(200, {"ok": True, "path": str(out.relative_to(PROJECT_ROOT))})

    def _render_frame(self, body: bytes) -> None:
        with render_lock:
            if not render_job or render_job.get("aborted") or render_job.get("finishing"):
                self._send_json(409, {"ok": False, "error": "no active render job"})
                return
            job = render_job
            job_id = job["id"]
            io_lock: threading.Lock = job["io_lock"]

        with io_lock:
            if job.get("aborted"):
                self._send_json(409, {"ok": False, "error": "render job was aborted"})
                return
            proc: subprocess.Popen = job["proc"]
            if proc.poll() is not None:
                detail = _read_log_tail(job) or f"exit code {proc.returncode}"
                abort_render_job(expected_job_id=job_id)
                self._send_json(500, {"ok": False, "error": f"encoder exited early: {detail}"})
                return
            if len(body) != job["frame_bytes"]:
                abort_render_job(expected_job_id=job_id)
                self._send_json(
                    400,
                    {"ok": False, "error": f"frame is {len(body)} bytes, expected {job['frame_bytes']}"},
                )
                return
            try:
                assert proc.stdin is not None
                proc.stdin.write(body)
                proc.stdin.flush()
            except (BrokenPipeError, OSError) as exc:
                detail = _read_log_tail(job) or str(exc)
                abort_render_job(expected_job_id=job_id)
                self._send_json(500, {"ok": False, "error": f"encoder write failed: {detail}"})
                return

            job["frames"] += 1
            job["last_activity"] = time.monotonic()
            f = job["frames"]
            if f == 1 or f % 100 == 0 or (job["total"] and f == job["total"]):
                dt = max(time.time() - job["started"], 0.001)
                tot = job["total"]
                pct = f" ({100.0 * f / tot:.1f}%)" if tot else ""
                print(f"[render] frame {f}/{tot or '?'}{pct} · {f / dt:.1f} fps · {dt:.1f}s", flush=True)

        self._send_json(200, {"ok": True, "frames": f})

    def _render_finish(self) -> None:
        with render_lock:
            if not render_job or render_job.get("aborted"):
                self._send_json(409, {"ok": False, "error": "no active render job"})
                return
            job = render_job
            job_id = job["id"]
            job["finishing"] = True
            io_lock: threading.Lock = job["io_lock"]

        with io_lock:
            proc: subprocess.Popen = job["proc"]
            try:
                if proc.stdin:
                    proc.stdin.close()
                code = proc.wait(timeout=300)
            except (OSError, subprocess.TimeoutExpired) as exc:
                detail = _read_log_tail(job) or str(exc)
                abort_render_job(expected_job_id=job_id)
                self._send_json(500, {"ok": False, "error": f"encoder finish failed: {detail}"})
                return

            _reap_process(job.get("caf"), force_kill=False)
            log_file = job.get("log")
            if log_file and not log_file.closed:
                log_file.close()
            log_path: Path = job["log_path"]
            log_text = log_path.read_text(encoding="utf-8", errors="replace").strip() if log_path.exists() else ""
            out: Path = job["out"]
            for leftover in out.parent.glob(out.name + ".sb-*"):
                leftover.unlink(missing_ok=True)

            aborted = bool(job.get("aborted"))
            ok = (not aborted) and code == 0 and out.exists() and out.stat().st_size > 0
            result = {
                "ok": ok,
                "path": str(out.relative_to(PROJECT_ROOT)),
                "frames": job["frames"],
                "bytes": out.stat().st_size if out.exists() else 0,
                "seconds": round(time.time() - job["started"], 1),
                "log": log_text[-2000:],
            }
            print(
                f"[render] FINISH ok={result['ok']} frames={result['frames']} "
                f"bytes={result['bytes']} ({result['bytes'] / 1048576:.1f} MB) in {result['seconds']}s",
                flush=True,
            )
            log_path.unlink(missing_ok=True)
            if not ok and out.exists():
                out.unlink(missing_ok=True)
            with render_lock:
                if render_job.get("id") == job_id:
                    render_job.clear()

        self._send_json(200 if result["ok"] else 500, result)


class ReuseTCPServer(socketserver.ThreadingTCPServer):
    allow_reuse_address = True
    daemon_threads = True
    loopback_only = True


def create_server(host: str, port: int, project_root: Path) -> ReuseTCPServer:
    """Create an IPv4 or IPv6 threaded HTTP server depending on `host`."""
    family = socket.AF_INET6 if ":" in host else socket.AF_INET
    loopback_only = is_loopback_hostname(host)

    class BoundServer(ReuseTCPServer):
        address_family = family

    BoundServer.loopback_only = loopback_only
    handler = lambda *a, **kw: ViteCompatHandler(*a, directory=str(project_root), **kw)
    return BoundServer((host, port), handler)


def main() -> None:
    parser = argparse.ArgumentParser(description="Serve 2.5D PBR Relighting Studio.")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=5173)
    args = parser.parse_args()

    project_root = Path(__file__).resolve().parent.parent
    os.chdir(project_root)

    atexit.register(abort_render_job)
    stop_watchdog = threading.Event()
    watchdog = threading.Thread(target=_render_watchdog_loop, args=(stop_watchdog,), daemon=True)
    watchdog.start()

    def _handle_signal(_signum, _frame) -> None:
        abort_render_job()
        raise KeyboardInterrupt

    signal.signal(signal.SIGTERM, _handle_signal)

    display_host = f"[{args.host}]" if ":" in args.host and not args.host.startswith("[") else args.host
    try:
        with create_server(args.host, args.port, project_root) as httpd:
            print(f"PBR Relighting Studio running at http://{display_host}:{args.port}", flush=True)
            httpd.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        stop_watchdog.set()
        abort_render_job()


if __name__ == "__main__":
    main()
