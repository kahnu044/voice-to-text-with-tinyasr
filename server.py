#!/usr/bin/env python3
"""
Voice-to-Text Development Server

Serves the web app from the ./web directory and proxies TinyASR model
downloads from HuggingFace with local caching.

Key responsibilities:
  1. Serve static files (HTML, CSS, JS, WASM) from ./web and ./tinyasr-src
  2. Add COOP/COEP headers on every response (required for SharedArrayBuffer,
     which enables multi-threaded WebAssembly)
  3. Proxy model file requests (/models/*) to HuggingFace and cache them
     locally in ./models so they only download once

Usage:
  python3 server.py          # Starts on port 8080
  python3 server.py 3000     # Starts on port 3000
"""

import http.server
import os
import sys
import urllib.request
import urllib.error
from pathlib import Path

PORT = int(sys.argv[1]) if len(sys.argv) > 1 else int(os.environ.get("PORT", 8080))
BASE_DIR = Path(__file__).parent
WEB_DIR = BASE_DIR / "docs"
MODELS_DIR = BASE_DIR / "models"
MODELS_DIR.mkdir(exist_ok=True)

# HuggingFace CDN base URL for TinyASR model files
HF_BASE = "https://huggingface.co/TelegramMessenger/TinyASR/resolve/main/models/"

# MIME types for files the default handler may not recognize
EXTRA_MIME = {
    ".wasm": "application/wasm",
}


class Handler(http.server.SimpleHTTPRequestHandler):
    """
    HTTP request handler with:
    - COOP/COEP/CORP headers for cross-origin isolation
    - Model proxy with local caching
    - Proper MIME types for WASM files
    """

    def __init__(self, *args, **kwargs):
        # Serve static files from the web/ directory
        super().__init__(*args, directory=str(WEB_DIR), **kwargs)

    def end_headers(self):
        """Inject cross-origin isolation headers on every response."""
        self.send_header("Cross-Origin-Opener-Policy", "same-origin")
        self.send_header("Cross-Origin-Embedder-Policy", "require-corp")
        self.send_header("Cross-Origin-Resource-Policy", "cross-origin")
        super().end_headers()

    def do_GET(self):
        """Route model requests to the proxy; everything else to static files."""
        if self.path.startswith("/models/"):
            self._serve_model()
        elif self.path.startswith("/tinyasr-src/"):
            self._serve_tinyasr_file()
        else:
            super().do_GET()

    def _serve_model(self):
        """
        Serve a model file from the local cache. If it does not exist yet,
        download it from HuggingFace and store it for future requests.
        """
        filename = self.path.split("/models/")[-1].split("?")[0]
        if not filename or ".." in filename or "/" in filename:
            self.send_error(400, "Bad request")
            return

        local_path = MODELS_DIR / filename

        # Download from HuggingFace if not cached
        if not local_path.exists():
            url = HF_BASE + filename
            print(f"  Downloading {filename} from HuggingFace...")
            try:
                req = urllib.request.Request(url)
                with urllib.request.urlopen(req, timeout=300) as resp:
                    data = resp.read()
                local_path.write_bytes(data)
                print(f"  Cached {filename} ({len(data) / 1e6:.1f} MB)")
            except urllib.error.URLError as e:
                print(f"  Failed to download {filename}: {e}")
                self.send_error(502, f"Failed to download model: {e}")
                return

        self._send_file(local_path)

    def _serve_tinyasr_file(self):
        """
        Serve files from the tinyasr-src directory (WASM binaries).
        Path traversal is prevented by resolving and checking the prefix.
        """
        rel_path = self.path.lstrip("/")
        file_path = (BASE_DIR / rel_path).resolve()

        # Ensure the resolved path is within tinyasr-src
        tinyasr_dir = (BASE_DIR / "tinyasr-src").resolve()
        if not str(file_path).startswith(str(tinyasr_dir)) or not file_path.is_file():
            self.send_error(404, "Not found")
            return

        self._send_file(file_path)

    def _send_file(self, path):
        """Send a file with appropriate Content-Type and caching headers."""
        data = path.read_bytes()
        self.send_response(200)

        # Determine content type
        suffix = path.suffix.lower()
        content_type = EXTRA_MIME.get(suffix)
        if not content_type:
            content_type, _ = self.guess_type(str(path)), None
            content_type = content_type or "application/octet-stream"

        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "public, max-age=86400")
        self.end_headers()
        self.wfile.write(data)

    def guess_type(self, path):
        """Extend MIME type detection for WASM files."""
        for ext, mime in EXTRA_MIME.items():
            if path.endswith(ext):
                return mime
        return super().guess_type(path)


def main():
    http.server.HTTPServer.allow_reuse_address = True
    server = http.server.HTTPServer(("0.0.0.0", PORT), Handler)

    print(f"\n  Voice-to-Text App (TinyASR)")
    print(f"  Open http://localhost:{PORT} in your browser\n")
    print(f"  Models download from HuggingFace on first use")
    print(f"  and are cached in ./models/\n")

    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nShutting down.")
        server.shutdown()


if __name__ == "__main__":
    main()
