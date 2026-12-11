"""Offline security, routing, framing, and config tests for scripts/dev_server.py."""

from __future__ import annotations

import email.message
import io
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path

PROJECT_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(PROJECT_ROOT / "scripts"))

import dev_server  # noqa: E402


class FakeServer:
    def __init__(self, port: int = 5173, loopback_only: bool = True):
        self.server_address = ("127.0.0.1", port)
        self.loopback_only = loopback_only


def make_handler(
    *,
    method: str = "GET",
    path: str = "/",
    headers: dict[str, str] | None = None,
    body: bytes = b"",
    client_ip: str = "127.0.0.1",
    port: int = 5173,
    directory: Path | None = None,
    loopback_only: bool = True,
):
    """Instantiate ViteCompatHandler without real sockets (runs cleanly offline)."""
    h = object.__new__(dev_server.ViteCompatHandler)
    h.command = method
    h.path = path
    h.request_version = "HTTP/1.1"
    h.requestline = f"{method} {path} HTTP/1.1"
    h.close_connection = False
    h.client_address = (client_ip, 54321)
    h.server = FakeServer(port=port, loopback_only=loopback_only)
    h.directory = str(directory or PROJECT_ROOT)
    msg = email.message.Message()
    for k, v in (headers or {}).items():
        msg[k] = v
    h.headers = msg
    h.rfile = io.BytesIO(body)
    h.wfile = io.BytesIO()
    h.log_message = lambda *_a, **_kw: None
    return h


def parse_http_response(raw: bytes) -> tuple[int, dict[str, str], bytes]:
    head, _, body = raw.partition(b"\r\n\r\n")
    lines = head.decode("iso-8859-1").split("\r\n")
    status = int(lines[0].split(" ", 2)[1])
    hdrs: dict[str, str] = {}
    for line in lines[1:]:
        if ":" in line:
            k, v = line.split(":", 1)
            hdrs[k.strip().lower()] = v.strip()
    return status, hdrs, body


class StaticAllowlistAndTraversalTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.base = Path(self.tmp.name)
        self.repo = self.base / "studio"
        self.sibling = self.base / "studio-secret"
        (self.repo / "src").mkdir(parents=True)
        (self.repo / "public" / "maps").mkdir(parents=True)
        (self.repo / "docs" / "media").mkdir(parents=True)
        (self.repo / "scripts").mkdir(parents=True)
        (self.repo / "renders").mkdir(parents=True)
        (self.repo / ".git").mkdir(parents=True)
        self.sibling.mkdir(parents=True)

        (self.repo / "index.html").write_text("<html>ok</html>", encoding="utf-8")
        (self.repo / "demo.html").write_text("<html>demo</html>", encoding="utf-8")
        (self.repo / "src" / "main.js").write_text("console.log(1);", encoding="utf-8")
        (self.repo / "public" / "maps" / "my map.png").write_bytes(b"PNG")
        (self.repo / "docs" / "media" / "notmarat-poster.jpg").write_bytes(b"JPG")
        (self.repo / "renders" / "clip.mp4").write_bytes(b"MP4")
        (self.repo / "renders" / ".clip.log").write_text("secret log", encoding="utf-8")
        (self.repo / ".env").write_text("GEMINI_API_KEY=AIzaSecret12345\n", encoding="utf-8")
        (self.repo / ".git" / "config").write_text("[core]\n", encoding="utf-8")
        (self.repo / "scripts" / "dev_server.py").write_text("secret", encoding="utf-8")
        (self.sibling / "leak.txt").write_text("TOP SECRET", encoding="utf-8")

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_blocks_dotenv_git_scripts_and_render_logs(self) -> None:
        for secret_path in (
            "/.env",
            "/%2eenv",
            "/.git/config",
            "/scripts/dev_server.py",
            "/renders/.clip.log",
            "/src/",
            "/maps/",
        ):
            self.assertIsNone(dev_server.resolve_static_file(self.repo, secret_path), secret_path)

            h = make_handler(path=secret_path, headers={"Host": "127.0.0.1:5173"}, directory=self.repo)
            h.do_GET()
            status, _, _ = parse_http_response(h.wfile.getvalue())
            self.assertEqual(status, 404, f"Expected 404 for {secret_path}, got {status}")

    def test_blocks_sibling_prefix_traversal_and_nul_bytes(self) -> None:
        for bad_path in (
            "/../studio-secret/leak.txt",
            "/%2e%2e/studio-secret/leak.txt",
            "/public/../../studio-secret/leak.txt",
            "/maps/../../.env",
            "/index.html%00.png",
        ):
            self.assertIsNone(dev_server.resolve_static_file(self.repo, bad_path), bad_path)

    def test_blocks_symlink_escape(self) -> None:
        link = self.repo / "src" / "escape.js"
        link.symlink_to(self.sibling / "leak.txt")
        self.assertIsNone(dev_server.resolve_static_file(self.repo, "/src/escape.js"))

    def test_serves_allowlisted_files_and_percent_decoded_names(self) -> None:
        self.assertEqual(dev_server.resolve_static_file(self.repo, "/"), (self.repo / "index.html").resolve())
        self.assertEqual(
            dev_server.resolve_static_file(self.repo, "/maps/my%20map.png"),
            (self.repo / "public" / "maps" / "my map.png").resolve(),
        )
        self.assertEqual(
            dev_server.resolve_static_file(self.repo, "/media/notmarat-poster.jpg"),
            (self.repo / "docs" / "media" / "notmarat-poster.jpg").resolve(),
        )
        self.assertEqual(
            dev_server.resolve_static_file(self.repo, "/renders/clip.mp4"),
            (self.repo / "renders" / "clip.mp4").resolve(),
        )


class SecurityAndFramingTests(unittest.TestCase):
    def test_get_rejects_dns_rebinding_host(self) -> None:
        h = make_handler(path="/", headers={"Host": "evil.example:5173"})
        h.do_GET()
        status, _, _ = parse_http_response(h.wfile.getvalue())
        self.assertEqual(status, 403)
        self.assertTrue(h.close_connection)

    def test_get_rejects_empty_and_malformed_ipv6_hosts(self) -> None:
        for bad_host in ("", "[::1]evil.com:5173", "127.0.0.1:9999", "localhost"):
            h = make_handler(path="/__capabilities", headers={"Host": bad_host} if bad_host else {})
            h.do_GET()
            status, _, _ = parse_http_response(h.wfile.getvalue())
            self.assertEqual(status, 403, f"Host {bad_host!r} should be rejected")

    def test_post_requires_custom_header_and_same_port_origin(self) -> None:
        # Missing X-PBR-Studio header (blocks simple-request CSRF from localhost:3000)
        h1 = make_handler(
            method="POST",
            path="/__api/generate-map",
            headers={"Host": "127.0.0.1:5173", "Origin": "http://127.0.0.1:5173", "Content-Length": "2"},
            body=b"{}",
        )
        h1.do_POST()
        status1, _, _ = parse_http_response(h1.wfile.getvalue())
        self.assertEqual(status1, 403)
        self.assertTrue(h1.close_connection)

        # Wrong Origin port
        h2 = make_handler(
            method="POST",
            path="/__api/generate-map",
            headers={
                "Host": "127.0.0.1:5173",
                "Origin": "http://127.0.0.1:3000",
                "X-PBR-Studio": "1",
                "Content-Length": "2",
            },
            body=b"{}",
        )
        h2.do_POST()
        status2, _, _ = parse_http_response(h2.wfile.getvalue())
        self.assertEqual(status2, 403)

        # Non-loopback peer IP spoofing Host: localhost
        h3 = make_handler(
            method="POST",
            path="/__api/generate-map",
            headers={"Host": "localhost:5173", "X-PBR-Studio": "1", "Content-Length": "2"},
            body=b"{}",
            client_ip="192.168.1.50",
        )
        h3.do_POST()
        status3, _, _ = parse_http_response(h3.wfile.getvalue())
        self.assertEqual(status3, 403)

    def test_content_length_validation_and_truncation(self) -> None:
        base_headers = {"Host": "127.0.0.1:5173", "X-PBR-Studio": "1"}

        # Non-numeric Content-Length
        h1 = make_handler(method="POST", path="/__api/generate-map", headers={**base_headers, "Content-Length": "abc"})
        h1.do_POST()
        self.assertEqual(parse_http_response(h1.wfile.getvalue())[0], 400)
        self.assertTrue(h1.close_connection)

        # Negative Content-Length
        h2 = make_handler(method="POST", path="/__api/generate-map", headers={**base_headers, "Content-Length": "-1"})
        h2.do_POST()
        self.assertEqual(parse_http_response(h2.wfile.getvalue())[0], 400)
        self.assertTrue(h2.close_connection)

        # Transfer-Encoding: chunked rejected
        h3 = make_handler(
            method="POST",
            path="/__api/generate-map",
            headers={**base_headers, "Transfer-Encoding": "chunked"},
        )
        h3.do_POST()
        self.assertEqual(parse_http_response(h3.wfile.getvalue())[0], 411)
        self.assertTrue(h3.close_connection)

        # Truncated body rejected
        h4 = make_handler(
            method="POST",
            path="/__api/generate-map",
            headers={**base_headers, "Content-Length": "100"},
            body=b"{}",
        )
        h4.do_POST()
        self.assertEqual(parse_http_response(h4.wfile.getvalue())[0], 400)
        self.assertTrue(h4.close_connection)

        # Oversized body rejected before reading
        h5 = make_handler(
            method="POST",
            path="/__render/start",
            headers={**base_headers, "Content-Length": str(dev_server.MAX_CONTROL_BODY_BYTES + 1)},
        )
        h5.do_POST()
        self.assertEqual(parse_http_response(h5.wfile.getvalue())[0], 413)
        self.assertTrue(h5.close_connection)

    def test_proxy_validates_json_object_and_key_characters(self) -> None:
        base_headers = {"Host": "127.0.0.1:5173", "X-PBR-Studio": "1"}

        # Non-object JSON ([])
        h1 = make_handler(
            method="POST",
            path="/__api/generate-map",
            headers={**base_headers, "Content-Length": "2"},
            body=b"[]",
        )
        h1.do_POST()
        self.assertEqual(parse_http_response(h1.wfile.getvalue())[0], 400)

        # CR/LF in apiKey rejected
        payload = json.dumps({"apiKey": "abc\r\nX-Inject: 1", "model": "gemini-nano-banana-3", "prompt": "p", "imageBase64": "AA=="}).encode()
        h2 = make_handler(
            method="POST",
            path="/__api/generate-map",
            headers={**base_headers, "Content-Length": str(len(payload))},
            body=payload,
        )
        h2.do_POST()
        self.assertEqual(parse_http_response(h2.wfile.getvalue())[0], 400)


class DotenvParsingTests(unittest.TestCase):
    def test_handles_export_quotes_and_inline_comments(self) -> None:
        prev = os.environ.pop("GEMINI_API_KEY", None)
        try:
            with tempfile.TemporaryDirectory() as td:
                root = Path(td)
                (root / ".env").write_text(
                    "# comment\nexport GEMINI_API_KEY=\"AIza-test-123\" # inline comment\n",
                    encoding="utf-8",
                )
                self.assertEqual(dev_server.read_dotenv_key("GEMINI_API_KEY", project_root=root), "AIza-test-123")

                (root / ".env").write_text("GEMINI_API_KEY=AIzaUnquoted # trailing note\n", encoding="utf-8")
                self.assertEqual(dev_server.read_dotenv_key("GEMINI_API_KEY", project_root=root), "AIzaUnquoted")

                (root / ".env").write_text("GEMINI_API_KEY=your_gemini_api_key_here\n", encoding="utf-8")
                self.assertEqual(dev_server.read_dotenv_key("GEMINI_API_KEY", project_root=root), "")
        finally:
            if prev is not None:
                os.environ["GEMINI_API_KEY"] = prev


if __name__ == "__main__":
    unittest.main()
