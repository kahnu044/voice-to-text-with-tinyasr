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
- Click any word in the transcript to jump to that point in playback
- Save recorded audio as WAV
- Multi-threaded WebAssembly for fast on-device inference
- Models download from HuggingFace on first use and are cached locally

## Project Structure

```
voice-to-text/
  server.py ................. Python HTTP server (COOP/COEP headers + model proxy)
  web/
    index.html .............. App HTML (includes inline Web Worker source)
    style.css ............... All visual styles
    script.js ............... Application logic (recording, transcription, UI)
  scripts/
    setup.sh ................ Downloads TinyASR WASM runtime
  models/ ................... Auto-populated model cache (gitignored)
  tinyasr-src/ .............. Cloned TinyASR repo for WASM binaries (gitignored)
```

## Setup

**Prerequisites:** Python 3 and Git

```bash
git clone https://github.com/kahnu044/Voice-To-Text-With-TinyASR.git
cd Voice-To-Text-With-TinyASR
bash scripts/setup.sh
```

The setup script clones the [TinyASR](https://github.com/dkaraush/tinyasr) repository to get the pre-built WebAssembly binaries (~900 KB each).

## Usage

Start the server:

```bash
python3 server.py
```

Open **http://localhost:8080** in your browser.

1. Select a language (English, Hindi, or Odia)
2. Click the record button to start speaking
3. The transcript appears in real time
4. Or drag and drop an audio/video file to transcribe it

You can also specify a custom port:

```bash
python3 server.py 3000
```

## How It Works

The app uses TinyASR's quantized INT4 Zipformer models compiled to WebAssembly.

**Frontend** (`web/`): The browser captures microphone audio via the Web Audio API, resamples it to 16 kHz using an AudioWorklet, and streams 40 ms chunks to a Web Worker running the TinyASR WASM engine. The engine returns word-level transcript events that are rendered in real time. For file transcription, the entire audio is decoded and fed through the engine in batches.

**Server** (`server.py`): A lightweight Python HTTP server that handles two things:
- Serving the web app with COOP/COEP headers (required for `SharedArrayBuffer`, which enables multi-threaded WASM)
- Proxying and caching model downloads from HuggingFace (models are ~30-37 MB each and only need to download once)

All speech recognition runs entirely in the browser. The server never receives or processes any audio data.

## Credits

- [TinyASR](https://github.com/dkaraush/tinyasr) by Telegram Messenger
- Models from [HuggingFace](https://huggingface.co/TelegramMessenger/TinyASR)

## License

Apache License 2.0
