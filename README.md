# Voice To Text With TinyASR

On-device speech recognition app powered by [TinyASR](https://huggingface.co/TelegramMessenger/TinyASR) WebAssembly. All audio processing happens locally in your browser - no data leaves your device.

## Supported Languages

| Language | Model | Download Size |
|----------|-------|---------------|
| English | `en-ru-uk.tzf` | ~33 MB |
| Hindi | `hi-mr-ur.tzf` | ~32 MB |
| Odia | `gu-bn-pa-si-or-as.tzf` | ~37 MB |

## Features

- Real-time speech-to-text via microphone recording
- File transcription (audio and video files)
- Click any word in the transcript to jump to that point in playback
- Save recorded audio as WAV
- Multi-threaded WebAssembly for fast on-device inference
- Models download from HuggingFace on first use and are cached locally

## Setup

**Prerequisites:** Python 3 and Git

```bash
git clone https://github.com/kahnu044/Voice-To-Text-With-TinyASR.git
cd Voice-To-Text-With-TinyASR
```

Run the setup script to download the TinyASR WASM runtime:

```bash
bash setup.sh
```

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

The app uses TinyASR's quantized INT4 Zipformer models compiled to WebAssembly. The Python server handles two things:

- Serving the app with COOP/COEP headers (required for multi-threaded WASM via SharedArrayBuffer)
- Proxying and caching model downloads from HuggingFace

All speech recognition runs entirely in the browser. The server never receives any audio data.

## Project Structure

```
index.html      # App frontend (HTML/CSS/JS + WASM workers)
server.py       # Python HTTP server with COOP/COEP headers
setup.sh        # Downloads TinyASR WASM runtime
.gitignore      # Excludes models/ and tinyasr-src/
```

## Credits

- [TinyASR](https://github.com/dkaraush/tinyasr) by Telegram Messenger
- Models from [HuggingFace](https://huggingface.co/TelegramMessenger/TinyASR)

## License

Apache License 2.0
