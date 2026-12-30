#!/usr/bin/env python3
"""
Voice-to-Text server using TinyASR WebAssembly.
Serves the app with COOP/COEP headers for SharedArrayBuffer support (multi-threaded WASM).
Proxies model downloads from HuggingFace with caching.
"""

import http.server
import os
import sys
import urllib.request
import urllib.error
from pathlib import Path

PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 8080
BASE_DIR = Path(__file__).parent
MODELS_DIR = BASE_DIR / "models"
MODELS_DIR.mkdir(exist_ok=True)

HF_BASE = "https://huggingface.co/TelegramMessenger/TinyASR/resolve/main/models/"


class Handler(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(BASE_DIR), **kwargs)

    def end_headers(self):
        self.send_header("Cross-Origin-Opener-Policy", "same-origin")
        self.send_header("Cross-Origin-Embedder-Policy", "require-corp")
        self.send_header("Cross-Origin-Resource-Policy", "cross-origin")
        super().end_headers()

    def do_GET(self):
        if self.path.startswith("/models/"):
            self.serve_model()
        else:
            super().do_GET()

    def serve_model(self):
        filename = self.path.split("/models/")[-1].split("?")[0]
        if not filename or ".." in filename or "/" in filename:
            self.send_error(400, "Bad request")
            return

        local_path = MODELS_DIR / filename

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

        data = local_path.read_bytes()
        self.send_response(200)

        if filename.endswith(".wasm"):
            self.send_header("Content-Type", "application/wasm")
        else:
            self.send_header("Content-Type", "application/octet-stream")

        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "public, max-age=86400")
        self.end_headers()
        self.wfile.write(data)

    def guess_type(self, path):
        if path.endswith(".wasm"):
            return "application/wasm"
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
