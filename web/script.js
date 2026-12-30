/**
 * Voice to Text - TinyASR
 *
 * Main application script. Loads the TinyASR WebAssembly engine,
 * manages microphone recording and file transcription, and renders
 * the live transcript in the output area.
 *
 * Architecture:
 *   index.html .............. HTML structure + inline Web Worker source
 *   style.css ............... All visual styles
 *   script.js (this file) ... Application logic
 *
 * The three inline <script type="text/plain"> blocks in index.html
 * (threads-src, worker-src, helper-src) are read as text and turned
 * into Web Workers at runtime. They must stay inline because Workers
 * need the WASM threading glue assembled from multiple text blocks.
 */

// ============================================================
// Helpers
// ============================================================

const $ = id => document.getElementById(id);
const esc = s => String(s).replace(/[&<>]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]));
const status = s => $("status").innerHTML = s;

// ============================================================
// Configuration
// ============================================================

/** Path to WASM binaries (relative to index.html) */
const WASM_BASE = "../tinyasr-src/web/";

/** Path to model files (served by the Python proxy) */
const MODEL_BASE = "../models/";

/**
 * Language model definitions.
 * Each key is a .tzf filename from HuggingFace; the server downloads
 * and caches it on first request.
 */
const MODELS = {
  "en-ru-uk.tzf":           { name: "English", mb: 33.4 },
  "hi-mr-ur.tzf":           { name: "Hindi, Marathi, Urdu", mb: 31.8 },
  "gu-bn-pa-si-or-as.tzf":  { name: "Gujarati, Bengali, Punjabi, Sinhala, Odia, Assamese", mb: 36.5 },
};

// ============================================================
// Application State
// ============================================================

let worker;                     // Recognition Web Worker
let recording = null;           // Active recording session (null when idle)
let recAudio = [];              // Recorded 16 kHz chunks for the current session
let fileMode = false;           // True while transcribing a file
let ready = false;              // True once the WASM engine is initialized

let paras = [[]];               // Paragraphs of committed words
let frozen = [];                // Flattened committed words
let openW = [];                 // Current open (partial) words
let tail = [];                  // Tail (tentative) words

const loaded = {};              // Model file -> true once loaded in the worker
const loading = {};             // Model file -> { p: Promise, done: Function }

// Currently selected language
let currentLang = "en";
let currentModel = "en-ru-uk.tzf";
let currentCode = "en";

// ============================================================
// Language Selector
// ============================================================

document.querySelectorAll(".lang-btn").forEach(btn => {
  btn.addEventListener("click", () => {
    document.querySelectorAll(".lang-btn").forEach(b => b.classList.remove("active"));
    btn.classList.add("active");
    currentLang = btn.dataset.lang;
    currentModel = btn.dataset.model;
    currentCode = btn.dataset.code;
  });
});

// ============================================================
// Model Fetching
// ============================================================

/**
 * Fetch a model file, trying the .gz variant first (the server
 * proxies from HuggingFace and caches locally).
 */
async function fetchModelFile(name) {
  const r = await fetch(name + ".gz");
  if (r.ok) return r;
  const plain = await fetch(name);
  if (!plain.ok) throw new Error(`${name}: ${plain.status} ${plain.statusText}`);
  return plain;
}

/** Decompress gzip data; pass through if not gzipped. */
async function gunzip(buf) {
  const b = new Uint8Array(buf, 0, Math.min(2, buf.byteLength));
  if (b[0] !== 0x1f || b[1] !== 0x8b) return buf;
  return new Response(new Blob([buf]).stream().pipeThrough(new DecompressionStream("gzip"))).arrayBuffer();
}

// ============================================================
// WASM Engine Bootstrap
// ============================================================

/** Number of WASM threads (requires COOP/COEP headers for SharedArrayBuffer). */
const threads = self.crossOriginIsolated && typeof SharedArrayBuffer === "function"
  ? Math.min(4, navigator.hardwareConcurrency || 1)
  : 1;

const get = f => fetch(f).then(r => { if (!r.ok) throw new Error(`${f}: ${r.status}`); return r.arrayBuffer(); });

/** Pick the relaxed-SIMD WASM build when the browser supports it, otherwise the standard build. */
const pick = name => get(WASM_BASE + name + "-relaxed.wasm")
  .catch(() => null)
  .then(b => b && WebAssembly.validate(b) ? b : get(WASM_BASE + name + ".wasm"));

/**
 * Create a Web Worker from an inline <script type="text/plain"> block.
 * Combines the threading infrastructure with the worker-specific code.
 */
function engineWorker(id) {
  const src = URL.createObjectURL(
    new Blob([$("threads-src").textContent, $(id).textContent], { type: "text/javascript" })
  );
  const w = new Worker(src);
  const release = () => URL.revokeObjectURL(src);
  w.addEventListener("message", release, { once: true });
  w.addEventListener("error", release, { once: true });
  return w;
}

/**
 * Boot the TinyASR engine:
 *   1. Download the WASM binary (relaxed-SIMD preferred)
 *   2. Download the Silero VAD and punctuation models
 *   3. Spin up the recognition Web Worker
 */
async function boot() {
  const [wasm, vad, para, mt] = await Promise.all([
    pick("tinyasr"),
    fetchModelFile(MODEL_BASE + "silero_vad.onnx").then(r => r.arrayBuffer()).then(gunzip),
    fetchModelFile(MODEL_BASE + "tinypar.tpar").then(r => r.arrayBuffer()).then(gunzip).catch(() => null),
    threads > 1 ? pick("tinyasr-mt").catch(() => null) : null,
  ]);
  worker = engineWorker("worker-src");
  worker.onmessage = onWorker;
  worker.postMessage(
    { type: "init", wasm, vad, para, mt, threads, helper: $("helper-src").textContent },
    [wasm, vad].concat(para ? [para] : []).concat(mt ? [mt] : [])
  );
}

// ============================================================
// Model Loading (with download progress)
// ============================================================

/**
 * Ensure a language model is downloaded and loaded in the worker.
 * Shows a progress bar during the download.
 */
function getModel(file) {
  if (loaded[file]) return Promise.resolve();
  if (loading[file]) return loading[file].p;

  let done;
  const p = new Promise(r => done = r);
  loading[file] = { p, done };

  (async () => {
    const dl = $("dl");
    dl.style.display = "block";
    const info = MODELS[file] || { name: file, mb: 30 };
    const show = (a, b) => {
      dl.innerHTML = `Downloading ${esc(info.name)} model... `
        + `<progress value="${a}" max="${b || 1}"></progress> `
        + `${(a / 1e6).toFixed(1)} / ${(b / 1e6).toFixed(1)} MB`;
    };

    try {
      const r = await fetchModelFile(MODEL_BASE + file);
      const total = +r.headers.get("content-length") || info.mb * 1e6;
      const rd = r.body.getReader();
      const parts = [];
      let got = 0;
      show(0, total);

      for (;;) {
        const { done, value } = await rd.read();
        if (done) break;
        parts.push(value);
        got += value.length;
        show(got, total);
      }

      dl.innerHTML = `Loading ${esc(info.name)} model...`;
      const buf = await gunzip(await new Blob(parts).arrayBuffer());
      worker.postMessage({ type: "model", file, buf }, [buf]);
    } catch (err) {
      dl.innerHTML = `Could not download ${esc(file)}: ${esc(err.message)}`;
    }
  })();

  return p;
}

// ============================================================
// Transcript Rendering
// ============================================================

/**
 * Render an array of word objects as HTML spans.
 * When pi (paragraph index) is given and the paragraph has an audio
 * source, words become clickable for seek-to-play.
 */
function spans(ws, pi) {
  const click = pi !== undefined && paraSrc[pi];
  return ws.map((w, i) => {
    if (w.text === "\n" || w.text === "\n\n") return w.text;
    return (i && !w.join ? " " : "")
      + (click
        ? `<span class="w click" data-t="${w.start.toFixed(2)}" data-p="${pi}">${esc(w.text)}</span>`
        : esc(w.text));
  }).join("");
}

let follow = true;
$("out").addEventListener("scroll", () => {
  const o = $("out");
  follow = o.scrollTop + o.clientHeight >= o.scrollHeight - 40;
});

const frozenEl = document.createElement("span");
const openEl = document.createElement("span");
const tailEl = document.createElement("span");
tailEl.className = "tail";

/** Re-render the transcript output area. */
function show() {
  const out = $("out");
  if (!frozen.length && !openW.length && !tail.length) {
    out.innerHTML = '<div class="placeholder">Transcript appears here.<br>Press the record button or drop an audio/video file.</div>';
    return;
  }
  if (!out.contains(frozenEl)) {
    out.innerHTML = "";
    out.append(frozenEl, openEl, tailEl);
  }
  openEl.innerHTML = (frozen.length && openW.length && !openW[0].join ? " " : "") + spans(openW);
  tailEl.innerHTML = tail.length
    ? ((frozen.length || openW.length) && !tail[0].join ? " " : "") + spans(tail)
    : "";
  if (follow) out.scrollTop = out.scrollHeight;
}

/** Rebuild the frozen (committed) portion of the transcript. */
function renderFrozen() {
  frozen = paras.flat();
  frozenEl.innerHTML = paras
    .map((p, i) => p.length ? spans(p, i) : null)
    .filter(x => x !== null)
    .join("\n\n");
}

let paraSrc = [null]; // Each paragraph's audio source URL
function newPara() {
  if (paras[paras.length - 1].length) {
    paras.push([]);
    paraSrc.push(null);
  }
}

function clearText() {
  if (recording?.rec) recording.rec.cleared = true;
  paraSrc.forEach(u => u && u.startsWith("blob:") && u !== $("player").src && URL.revokeObjectURL(u));
  paras = [[]];
  paraSrc = [null];
  openW = [];
  tail = [];
  renderFrozen();
  show();
}

// ============================================================
// Worker Message Handler
// ============================================================

function onWorker(ev) {
  const m = ev.data;

  if (m.type === "ready") {
    ready = true;
    $("mic").disabled = false;
    $("file").disabled = false;
    const threadInfo = m.threads > 1 ? ` (${m.threads} threads)` : "";
    status(`Ready${threadInfo}. Select a language and start recording.`);

  } else if (m.type === "loaded") {
    loaded[m.file] = true;
    $("dl").style.display = "none";
    loading[m.file].done();

  } else if (m.type === "error") {
    status("Error: " + esc(m.text));

  } else if (m.type === "events") {
    for (const e of m.ev) {
      if (e.type === "commit") {
        paras[paras.length - 1].push(...e.words);
        renderFrozen();
        openW = [];
        tail = [];
      } else if (e.type === "replace") {
        const cur = paras[paras.length - 1];
        cur.splice(0, cur.length, ...e.words);
        renderFrozen();
        openW = [];
        tail = [];
      } else if (e.type === "partial") {
        openW = e.open;
        tail = e.tail;
      }
    }
    show();

  } else if (m.type === "progress") {
    status(`Transcribing... <progress value="${m.done}" max="1"></progress> ${(100 * m.done).toFixed(0)}%`);

  } else if (m.type === "filedone") {
    status(`Done: ${(1 / m.rtf).toFixed(1)}x faster than real time. Click a word to play from it.`);
    busy(false);
  }
}

/** Enable or disable all interactive controls. */
function busy(b) {
  $("mic").disabled = b;
  $("file").disabled = b;
  document.querySelectorAll(".lang-btn").forEach(btn => {
    btn.style.pointerEvents = b ? "none" : "auto";
  });
}

// ============================================================
// Microphone Recording
// ============================================================

/**
 * Open the microphone and resample to 16 kHz via an AudioWorklet.
 * raw=true disables browser echo cancellation / noise suppression
 * (the TinyASR model was trained on raw audio).
 */
async function openMic(raw, onChunk) {
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: raw
      ? { echoCancellation: false, noiseSuppression: false, autoGainControl: false }
      : true
  });
  const ctx = new AudioContext();

  // AudioWorklet processor: resample from device rate to 16 kHz, emit 40 ms chunks
  const proc = `class P extends AudioWorkletProcessor{constructor(){super();this.r=sampleRate/16000;this.t=0;this.p=0;this.q=0;this.o=[]}
process(i){const c=i[0][0];if(!c)return true;const r=this.r,n=c.length,x=new Float32Array(n);
for(let j=0;j<n;j++){const a=j>0?c[j-1]:this.p,b=c[j],d=j+1<n?c[j+1]:c[j];x[j]=r>=2?(a+b+d)/3:b}
let t=this.t;while(t<n-1){const k=Math.floor(t),f=t-k,a=k<0?this.q:x[k];this.o.push(a+(x[k+1]-a)*f);t+=r}
this.t=t-n;this.p=c[n-1];this.q=x[n-1];
if(this.o.length>=640){const o=Float32Array.from(this.o);this.o=[];this.port.postMessage(o,[o.buffer])}return true}}
registerProcessor("p",P)`;

  await ctx.audioWorklet.addModule(URL.createObjectURL(new Blob([proc], { type: "text/javascript" })));
  const src = ctx.createMediaStreamSource(stream);
  const node = new AudioWorkletNode(ctx, "p");
  node.port.onmessage = ev => onChunk(ev.data);
  src.connect(node);
  if (ctx.state === "suspended") await ctx.resume();
  return { stream, ctx };
}

function closeMic(m) {
  m.stream.getTracks().forEach(t => t.stop());
  m.ctx.close();
}

// ============================================================
// Audio Spectrum Visualizer
// ============================================================

// ============================================================
// FL Studio-Style Audio Spectrum Visualizer
//
// Features:
//   - Mirrored bars (up + down from center line)
//   - Rainbow gradient across bars (purple > pink > orange > yellow > green > cyan)
//   - Bars react to voice frequency and amplitude
//   - Floating particles that respond to audio energy
//   - Center waveform oscilloscope line
//   - Glow / neon effects on every bar
//   - Smooth idle animation when not recording
// ============================================================

const vizCanvas = $("visualizer");
const vizCtx = vizCanvas.getContext("2d");
const vizContainer = $("vizContainer");
let vizAnalyser = null;
let vizAnimId = null;
let vizAudioCtx = null;
let vizPhase = 0;

// Particle system
const particles = [];
const MAX_PARTICLES = 80;

/** Fit canvas pixel buffer to container. */
function vizResize() {
  const dpr = window.devicePixelRatio || 1;
  const rect = vizContainer.getBoundingClientRect();
  vizCanvas.width = Math.round(rect.width * dpr);
  vizCanvas.height = Math.round(rect.height * dpr);
}

/**
 * Rainbow color based on position (0..1).
 * Maps: purple -> pink -> orange -> yellow -> green -> cyan -> purple
 * Matches the FL Studio style spectrum look.
 */
function rainbowColor(t) {
  // HSL-like rainbow: rotate hue from 280 (purple) through 0 (red), 60 (yellow), 120 (green), 180 (cyan)
  const hue = (280 + t * 360) % 360;
  const s = 100, l = 55;
  return `hsl(${hue}, ${s}%, ${l}%)`;
}

function rainbowRGB(t) {
  const hue = (280 + t * 360) % 360;
  const c = 1, x = 1 - Math.abs((hue / 60) % 2 - 1), m = 0.1;
  let r = 0, g = 0, b = 0;
  if (hue < 60)       { r = c; g = x; b = 0; }
  else if (hue < 120) { r = x; g = c; b = 0; }
  else if (hue < 180) { r = 0; g = c; b = x; }
  else if (hue < 240) { r = 0; g = x; b = c; }
  else if (hue < 300) { r = x; g = 0; b = c; }
  else                { r = c; g = 0; b = x; }
  return {
    r: Math.round((r + m) * 230),
    g: Math.round((g + m) * 230),
    b: Math.round((b + m) * 230)
  };
}

/** Spawn a particle near a bar. */
function spawnParticle(x, y, color, energy) {
  if (particles.length >= MAX_PARTICLES) return;
  particles.push({
    x, y,
    vx: (Math.random() - 0.5) * 2 * energy,
    vy: -(Math.random() * 2 + 0.5) * energy,
    life: 1,
    decay: 0.01 + Math.random() * 0.02,
    size: 1 + Math.random() * 2.5,
    color
  });
}

/** Update and draw particles. */
function drawParticles(w, h) {
  for (let i = particles.length - 1; i >= 0; i--) {
    const p = particles[i];
    p.x += p.vx;
    p.y += p.vy;
    p.vy += 0.02; // slight gravity
    p.life -= p.decay;
    if (p.life <= 0) { particles.splice(i, 1); continue; }

    const { r, g, b } = p.color;
    vizCtx.beginPath();
    vizCtx.arc(p.x, p.y, p.size * p.life, 0, Math.PI * 2);
    vizCtx.fillStyle = `rgba(${r},${g},${b},${p.life * 0.8})`;
    vizCtx.shadowBlur = 6;
    vizCtx.shadowColor = `rgba(${r},${g},${b},${p.life * 0.5})`;
    vizCtx.fill();
  }
  vizCtx.shadowBlur = 0;
}

/** Draw the center waveform oscilloscope line. */
function drawWaveform(w, h, timeData) {
  const midY = h / 2;
  vizCtx.beginPath();
  vizCtx.lineWidth = 1.5 * (window.devicePixelRatio || 1);
  vizCtx.strokeStyle = "rgba(255, 255, 255, 0.5)";
  vizCtx.shadowBlur = 6;
  vizCtx.shadowColor = "rgba(255, 255, 255, 0.3)";

  const sliceW = w / timeData.length;
  for (let i = 0; i < timeData.length; i++) {
    const v = (timeData[i] / 128.0) - 1;
    const y = midY + v * h * 0.15;
    if (i === 0) vizCtx.moveTo(0, y);
    else vizCtx.lineTo(i * sliceW, y);
  }
  vizCtx.stroke();
  vizCtx.shadowBlur = 0;
}

/** Main render loop. */
function vizDraw() {
  vizAnimId = requestAnimationFrame(vizDraw);

  const w = vizCanvas.width;
  const h = vizCanvas.height;
  if (w === 0 || h === 0) { vizResize(); return; }

  const dpr = window.devicePixelRatio || 1;
  vizCtx.clearRect(0, 0, w, h);

  const midY = h / 2;
  const barCount = 80;
  const barW = w / barCount;
  const gap = 1.5 * dpr;

  if (vizAnalyser) {
    // === LIVE RECORDING MODE ===
    const bufLen = vizAnalyser.frequencyBinCount;
    const freqData = new Uint8Array(bufLen);
    const timeData = new Uint8Array(vizAnalyser.fftSize);
    vizAnalyser.getByteFrequencyData(freqData);
    vizAnalyser.getByteTimeDomainData(timeData);

    // Compute overall energy for particle spawning
    let totalEnergy = 0;
    for (let i = 0; i < bufLen; i++) totalEnergy += freqData[i];
    totalEnergy /= (bufLen * 255);

    for (let i = 0; i < barCount; i++) {
      // Map bar index to frequency bin (logarithmic-ish for better low-freq detail)
      const fi = Math.floor(Math.pow(i / barCount, 1.5) * bufLen);
      const val = freqData[Math.min(fi, bufLen - 1)] / 255;
      const t = i / barCount;

      // Bar height from center (mirrored up and down)
      const maxH = midY * 0.9;
      const barH = val * maxH;

      const x = i * barW + gap / 2;
      const bw = barW - gap;
      const col = rainbowRGB(t);

      // Glow
      vizCtx.shadowBlur = (4 + val * 18) * dpr;
      vizCtx.shadowColor = `rgba(${col.r},${col.g},${col.b},${0.3 + val * 0.5})`;

      // Upper bar (goes up from center)
      vizCtx.fillStyle = `rgba(${col.r},${col.g},${col.b},${0.5 + val * 0.5})`;
      vizCtx.fillRect(x, midY - barH, bw, barH);

      // Lower bar (mirrored down from center)
      vizCtx.fillRect(x, midY, bw, barH);

      // Bright caps at the tips
      vizCtx.shadowBlur = 0;
      const capH = Math.max(2, 2 * dpr);
      vizCtx.fillStyle = `rgba(${Math.min(255, col.r + 60)},${Math.min(255, col.g + 60)},${Math.min(255, col.b + 60)},${0.7 + val * 0.3})`;
      vizCtx.fillRect(x, midY - barH - capH, bw, capH);
      vizCtx.fillRect(x, midY + barH, bw, capH);

      // Spawn particles on high energy bars
      if (val > 0.5 && Math.random() < val * 0.3) {
        spawnParticle(x + bw / 2, midY - barH, col, val);
        if (Math.random() < 0.3) spawnParticle(x + bw / 2, midY + barH, col, val);
      }
    }

    // Draw floating particles
    drawParticles(w, h);

    // Draw center waveform line
    drawWaveform(w, h, timeData);

    // Faint center line
    vizCtx.strokeStyle = `rgba(255,255,255,0.06)`;
    vizCtx.lineWidth = 1;
    vizCtx.beginPath();
    vizCtx.moveTo(0, midY);
    vizCtx.lineTo(w, midY);
    vizCtx.stroke();

  } else {
    // === IDLE MODE: animated breathing spectrum ===
    vizPhase += 0.018;

    for (let i = 0; i < barCount; i++) {
      const t = i / barCount;

      // Multiple layered sine waves for organic breathing motion
      const wave1 = Math.sin(vizPhase * 1.0 + i * 0.1) * 0.5 + 0.5;
      const wave2 = Math.sin(vizPhase * 0.6 + i * 0.07 + 2.0) * 0.5 + 0.5;
      const wave3 = Math.sin(vizPhase * 1.4 + i * 0.18 + 4.0) * 0.5 + 0.5;
      const wave4 = Math.sin(vizPhase * 0.3 + i * 0.04) * 0.5 + 0.5;
      const wave = wave1 * 0.35 + wave2 * 0.25 + wave3 * 0.2 + wave4 * 0.2;

      // Center-biased: bars taller in the middle, tapering at edges
      const center = 1 - Math.pow(Math.abs(t - 0.5) * 2, 0.8);
      const centerBias = 0.15 + center * 0.85;
      const barH = wave * midY * 0.7 * centerBias + 2;

      const x = i * barW + gap / 2;
      const bw = barW - gap;
      const col = rainbowRGB(t);
      const alpha = (0.2 + wave * 0.35) * centerBias;

      // Subtle glow on idle bars
      vizCtx.shadowBlur = 4 * dpr;
      vizCtx.shadowColor = `rgba(${col.r},${col.g},${col.b},${alpha * 0.4})`;

      // Upper bar
      vizCtx.fillStyle = `rgba(${col.r},${col.g},${col.b},${alpha})`;
      vizCtx.fillRect(x, midY - barH, bw, barH);

      // Lower bar (mirror)
      vizCtx.fillRect(x, midY, bw, barH);
    }

    vizCtx.shadowBlur = 0;

    // Faint center line
    vizCtx.strokeStyle = `rgba(255,255,255,0.06)`;
    vizCtx.lineWidth = 1;
    vizCtx.beginPath();
    vizCtx.moveTo(0, midY);
    vizCtx.lineTo(w, midY);
    vizCtx.stroke();
  }
}

/**
 * Start the live audio spectrum visualizer.
 * Creates an AnalyserNode from the microphone stream for
 * both frequency and time-domain (waveform) data.
 */
function startVisualizer(stream) {
  stopVisualizer();
  vizContainer.classList.add("active");

  vizAudioCtx = new AudioContext();
  vizAnalyser = vizAudioCtx.createAnalyser();
  vizAnalyser.fftSize = 512;
  vizAnalyser.smoothingTimeConstant = 0.78;
  vizAnalyser.minDecibels = -85;
  vizAnalyser.maxDecibels = -10;

  const source = vizAudioCtx.createMediaStreamSource(stream);
  source.connect(vizAnalyser);
  particles.length = 0;
}

/** Stop the live visualizer and return to idle animation. */
function stopVisualizer() {
  vizContainer.classList.remove("active");
  if (vizAudioCtx) {
    vizAudioCtx.close();
    vizAudioCtx = null;
    vizAnalyser = null;
  }
  particles.length = 0;
}

// Initialize: size the canvas and start the render loop
vizResize();
vizDraw();
window.addEventListener("resize", vizResize);

// ============================================================
// WAV Encoding
// ============================================================

/** Encode recorded 16 kHz Float32 chunks into a 16-bit PCM WAV blob. */
function wav(chunks) {
  const n = chunks.reduce((a, c) => a + c.length, 0);
  const b = new DataView(new ArrayBuffer(44 + 2 * n));
  const s = (o, t) => [...t].forEach((ch, i) => b.setUint8(o + i, ch.charCodeAt(0)));
  s(0, "RIFF"); b.setUint32(4, 36 + 2 * n, true); s(8, "WAVEfmt "); b.setUint32(16, 16, true);
  b.setUint16(20, 1, true); b.setUint16(22, 1, true); b.setUint32(24, 16000, true); b.setUint32(28, 32000, true);
  b.setUint16(32, 2, true); b.setUint16(34, 16, true); s(36, "data"); b.setUint32(40, 2 * n, true);
  let o = 44;
  for (const c of chunks) {
    for (const v of c) {
      b.setInt16(o, Math.max(-1, Math.min(1, v)) * 32767, true);
      o += 2;
    }
  }
  return new Blob([b], { type: "audio/wav" });
}

// ============================================================
// Recording Controls
// ============================================================

const langNames = { en: "English", hi: "Hindi", or: "Odia" };

$("mic").onclick = async () => {
  if (recording) { stopMic(); return; }

  fileMode = false;
  $("player").style.display = "none";
  $("save").style.display = "none";
  busy(true);

  try {
    if (!loaded[currentModel]) status("Downloading the model...");
    await getModel(currentModel);
    recAudio = [];
    newPara();

    const rec = { lang: currentLang, file: currentModel, para: paras[paras.length - 1] };
    const onChunk = x => {
      recAudio.push(x.slice());
      worker.postMessage({ type: "audio", x }, [x.buffer]);
    };

    const { stream, ctx } = await openMic(true, onChunk);
    worker.postMessage({ type: "start", file: currentModel, lang: currentCode });
    recording = { stream, ctx, rec };
    startVisualizer(stream);

    $("mic").disabled = false;
    $("mic").classList.add("recording");
    $("mic").title = "Stop";
    status(`Listening in ${langNames[currentLang] || currentLang}...`);
  } catch (err) {
    busy(false);
    status("Microphone: " + esc(err.message));
  }
};

function stopMic() {
  const r = recording;
  recording = null;
  closeMic(r);
  stopVisualizer();
  worker.postMessage({ type: "stop" });

  $("mic").classList.remove("recording");
  $("mic").title = "Record";
  busy(false);
  status("Stopped.");

  $("save").style.display = recAudio.length ? "inline-block" : "none";

  // Make the recording playable (click a word to seek)
  const pi = r.rec ? paras.indexOf(r.rec.para) : -1;
  if (recAudio.length && pi >= 0) {
    paraSrc[pi] = URL.createObjectURL(wav(recAudio));
    const pl = $("player");
    pl.src = paraSrc[pi];
    pl.dataset.p = String(pi);
    pl.style.display = "block";
    pl.style.height = "54px";
    pl.style.background = "transparent";
    renderFrozen();
    show();
  }
}

// ============================================================
// Save Audio
// ============================================================

$("save").onclick = () => {
  const a = document.createElement("a");
  const d = new Date();
  a.href = URL.createObjectURL(wav(recAudio));
  a.download = `voice-to-text-${d.toISOString().slice(0, 19).replace(/[T:]/g, "-")}.wav`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
};

// ============================================================
// File Transcription
// ============================================================

async function transcribeFile(f) {
  if (!ready) return;
  if (recording) stopMic();

  fileMode = true;
  clearText();
  $("save").style.display = "none";

  const pl = $("player");
  pl.src = URL.createObjectURL(f);
  pl.style.display = "block";
  pl.dataset.p = "0";
  paraSrc[0] = pl.src;

  const video = f.type.startsWith("video");
  pl.style.height = video ? "" : "54px";
  pl.style.background = video ? "#000" : "transparent";

  busy(true);

  try {
    status(`Decoding ${esc(f.name)}...`);
    await getModel(currentModel);

    // Decode and resample to 16 kHz mono
    const tmp = new AudioContext();
    const dec = await tmp.decodeAudioData(await f.arrayBuffer());
    tmp.close();

    const off = new OfflineAudioContext(1, Math.ceil(dec.duration * 16000), 16000);
    const s = off.createBufferSource();
    s.buffer = dec;
    s.connect(off.destination);
    s.start();
    const x = (await off.startRendering()).getChannelData(0).slice();

    status("Transcribing...");
    worker.postMessage({ type: "file", file: currentModel, x, lang: currentCode }, [x.buffer]);
  } catch (err) {
    busy(false);
    status("Could not decode the file: " + esc(err.message));
  }
}

$("file").onchange = () => $("file").files[0] && transcribeFile($("file").files[0]);

// ============================================================
// Drag and Drop
// ============================================================

document.addEventListener("dragover", ev => ev.preventDefault());
document.addEventListener("drop", ev => {
  ev.preventDefault();
  if (ev.dataTransfer.files[0]) transcribeFile(ev.dataTransfer.files[0]);
});

// ============================================================
// Clear Button
// ============================================================

$("clear").onclick = clearText;

// ============================================================
// Click-to-Play (seek to a word in the audio)
// ============================================================

$("out").addEventListener("click", ev => {
  const w = ev.target.closest(".w.click");
  if (!w) return;
  const pl = $("player");
  const t = +w.dataset.t;

  if (pl.dataset.p !== w.dataset.p) {
    pl.src = paraSrc[+w.dataset.p];
    pl.dataset.p = w.dataset.p;
    pl.style.display = "block";
    pl.addEventListener("loadedmetadata", () => { pl.currentTime = t; pl.play(); }, { once: true });
  } else {
    pl.currentTime = t;
    pl.play();
  }
});

// Highlight the current word during playback
$("player").addEventListener("timeupdate", () => {
  const pl = $("player");
  const t = pl.currentTime;
  let cur = null;
  document.querySelectorAll(".w.click").forEach(w => {
    w.classList.remove("now");
    if (w.dataset.p === pl.dataset.p && +w.dataset.t <= t) cur = w;
  });
  if (cur) cur.classList.add("now");
});

// ============================================================
// Start
// ============================================================

boot().catch(err => status("Failed to start: " + esc(err.message)));
