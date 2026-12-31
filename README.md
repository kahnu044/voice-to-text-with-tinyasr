# Voice To Text With TinyASR

On-device speech recognition app powered by [TinyASR](https://huggingface.co/TelegramMessenger/TinyASR) WebAssembly. All audio processing happens locally in your browser - no data leaves your device.

## Supported Languages

| Language | Model File | Download Size |
|----------|-----------|---------------|
| English | `en-ru-uk.tzf` | ~33 MB |
| Hindi | `hi-mr-ur.tzf` | ~32 MB |
| Odia | `gu-bn-pa-si-or-as.tzf` | ~37 MB |

## Features

- Real-time speech-to-text via microphone recording
- File transcription (audio and video files supported)
- Live audio waveform visualizer during recording
- Click any word in the transcript to jump to that point in playback
- Copy transcript to clipboard
- Save recorded audio as WAV
- Multi-threaded WebAssembly for fast on-device inference
- Models download from HuggingFace on first use and are cached locally
- Works on both desktop and mobile browsers

## Prerequisites

- [Python 3](https://www.python.org/downloads/) (any version 3.7+)
- [Git](https://git-scm.com/downloads)
- A modern browser (Chrome, Edge, Firefox, Safari)

## Quick Start

### 1. Clone the repository

```bash
git clone https://github.com/kahnu044/voice-to-text-with-tinyasr.git
cd voice-to-text-with-tinyasr
```

### 2. Run the setup script

This downloads the TinyASR WebAssembly runtime (~900 KB) needed for on-device speech recognition.

```bash
bash scripts/setup.sh
```

### 3. Start the server

```bash
python3 server.py
```

You should see:

```
  Voice-to-Text App (TinyASR)
  Open http://localhost:8080 in your browser

  Models download from HuggingFace on first use
  and are cached in ./models/
```

### 4. Open in your browser

Go to **http://localhost:8080**

1. Select a language (English, Hindi, or Odia)
2. Click the mic button and start speaking
3. The transcript appears in real time
4. Or drag and drop an audio/video file to transcribe it

To use a custom port:

```bash
python3 server.py 3000
```

## Project Structure

```
voice-to-text-with-tinyasr/
  index.html .............. App HTML (entry point)
  server.py ............... Python HTTP server (for local development)
  public/
    style.css ............. All visual styles
    script.js ............. Application logic (recording, transcription, UI)
    sw.js ................. Service worker (COOP/COEP headers for static hosts)
    wasm/ ................. TinyASR WebAssembly binaries
  scripts/
    setup.sh .............. Setup script (for local development)
  models/ ................. Auto-populated model cache (gitignored)
  tinyasr-src/ ............ Cloned TinyASR repo (gitignored)
```

## How It Works

The app uses TinyASR's quantized INT4 Zipformer models compiled to WebAssembly.

**Frontend** (`web/`): The browser captures microphone audio via the Web Audio API, resamples it to 16 kHz using an AudioWorklet, and streams 40 ms chunks to a Web Worker running the TinyASR WASM engine. The engine returns word-level transcript events that are rendered in real time. For file transcription, the entire audio is decoded and fed through the engine in batches.

**Server** (`server.py`): A lightweight Python HTTP server that handles two things:
- Serving the web app with COOP/COEP headers (required for `SharedArrayBuffer`, which enables multi-threaded WASM)
- Proxying and caching model downloads from HuggingFace (models are ~30-37 MB each and only need to download once)

All speech recognition runs entirely in the browser. The server never receives or processes any audio data.

## Troubleshooting

**No transcription showing?**
- Make sure your microphone is working and the browser has permission to access it
- Try speaking louder or closer to the mic
- If using English, delete `models/en-ru-uk.tzf.gz` and restart - the model will re-download

**Models not downloading?**
- Check your internet connection
- The server proxies downloads from HuggingFace - check the terminal for error messages

**Multi-threading not working?**
- The server must send COOP/COEP headers for SharedArrayBuffer support
- Make sure you are accessing via `http://localhost:8080`, not by opening the HTML file directly

## Author

**Kahnu Charan Swain** - [GitHub](https://github.com/kahnu044)

## Credits

- [TinyASR](https://github.com/dkaraush/tinyasr) by Telegram Messenger
- Models from [HuggingFace](https://huggingface.co/TelegramMessenger/TinyASR)

## License

Apache License 2.0
