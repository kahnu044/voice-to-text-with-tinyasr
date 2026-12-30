#!/bin/bash
# Setup script for Voice-to-Text app
# Downloads the TinyASR WASM runtime (required for the app to work)

set -e

echo "Cloning TinyASR repository (for WASM binaries)..."
if [ ! -d "tinyasr-src" ]; then
  git clone --depth 1 https://github.com/dkaraush/tinyasr.git tinyasr-src
  echo "Done."
else
  echo "tinyasr-src already exists, skipping."
fi

echo ""
echo "Setup complete. Run the app with:"
echo "  python3 server.py"
echo ""
echo "Then open http://localhost:8080 in your browser."
