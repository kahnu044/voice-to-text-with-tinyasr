#!/bin/bash
# ============================================================
# setup.sh - Voice-to-Text project setup
#
# Downloads the TinyASR repository which contains the pre-built
# WebAssembly binaries required by the web app.
#
# The WASM files (~900 KB each) handle all speech recognition
# on-device. Language models (~30-37 MB each) are downloaded
# separately on first use by the Python server.
#
# Usage:
#   bash scripts/setup.sh
# ============================================================

set -e

# Navigate to project root (one level up from scripts/)
cd "$(dirname "$0")/.."

echo ""
echo "  Voice-to-Text Setup"
echo ""

# Clone the TinyASR repo for its WASM binaries
if [ ! -d "tinyasr-src" ]; then
  echo "  Cloning TinyASR repository (for WASM binaries)..."
  git clone --depth 1 https://github.com/dkaraush/tinyasr.git tinyasr-src
  echo "  Done."
else
  echo "  tinyasr-src/ already exists, skipping clone."
fi

# Verify WASM files exist
if [ -f "tinyasr-src/web/tinyasr.wasm" ]; then
  echo "  WASM binaries found."
else
  echo "  WARNING: WASM binaries not found in tinyasr-src/web/"
  echo "  The app will not work without them."
  exit 1
fi

# Create models directory (models are downloaded on first use)
mkdir -p models

echo ""
echo "  Setup complete!"
echo ""
echo "  Start the app:"
echo "    python3 server.py"
echo ""
echo "  Then open http://localhost:8080 in your browser."
echo ""
