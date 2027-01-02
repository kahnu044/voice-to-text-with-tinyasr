/**
 * Voice to Text - TinyASR
 * Application script with accessibility support.
 */

const $ = id => document.getElementById(id);
const esc = s => String(s).replace(/[&<>]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]));
const status = s => { $("status").innerHTML = s; };

// ============================================================
// Configuration
// ============================================================

const WASM_BASE = "public/wasm/";
const HF_BASE = "https://huggingface.co/TelegramMessenger/TinyASR/resolve/main/models/";
const MODEL_BASE = HF_BASE;

const MODELS = {
  "en-ru-uk.tzf":           { name: "English", mb: 33.4 },
  "hi-mr-ur.tzf":           { name: "Hindi, Marathi, Urdu", mb: 31.8 },
  "gu-bn-pa-si-or-as.tzf":  { name: "Gujarati, Bengali, Punjabi, Sinhala, Odia, Assamese", mb: 36.5 },
};

// ============================================================
// State
// ============================================================

let worker;
let recording = null;
let recAudio = [];
let fileMode = false;
let ready = false;
let paras = [[]];
let frozen = [];
let openW = [];
let tail = [];
const loaded = {}, loading = {};

let currentLang = "en";
let currentModel = "en-ru-uk.tzf";
let currentCode = "en";

let timerInterval = null;
let timerStart = 0;

// ============================================================
// Language Selector (keyboard accessible radio group)
// ============================================================

const langBtns = document.querySelectorAll(".lang-btn");

function selectLang(btn) {
  langBtns.forEach(b => {
    b.classList.remove("active");
    b.setAttribute("aria-checked", "false");
    b.setAttribute("tabindex", "-1");
  });
  btn.classList.add("active");
  btn.setAttribute("aria-checked", "true");
  btn.setAttribute("tabindex", "0");
  btn.focus();
  currentLang = btn.dataset.lang;
  currentModel = btn.dataset.model;
  currentCode = btn.dataset.code;
}

// Set initial tabindex state
langBtns.forEach((btn, i) => {
  btn.setAttribute("tabindex", i === 0 ? "0" : "-1");
  btn.addEventListener("click", () => selectLang(btn));
  btn.addEventListener("keydown", ev => {
    const btns = Array.from(langBtns);
    const idx = btns.indexOf(btn);
    let next = -1;
    if (ev.key === "ArrowRight" || ev.key === "ArrowDown") {
      next = (idx + 1) % btns.length;
    } else if (ev.key === "ArrowLeft" || ev.key === "ArrowUp") {
      next = (idx - 1 + btns.length) % btns.length;
    }
    if (next >= 0) {
      ev.preventDefault();
      selectLang(btns[next]);
    }
  });
});

// ============================================================
// Transcript action buttons state
// ============================================================

function updateActionButtons() {
  const hasText = frozen.length > 0 || openW.length > 0;
  $("copy").disabled = !hasText;
  $("clear").disabled = !hasText;
}

// ============================================================
// Model Fetching
// ============================================================

async function fetchModelFile(name) {
  const r = await fetch(name + ".gz", { mode: "cors" });
  if (r.ok) return r;
  const plain = await fetch(name, { mode: "cors" });
  if (!plain.ok) throw new Error(`${name}: ${plain.status} ${plain.statusText}`);
  return plain;
}

async function gunzip(buf) {
  const b = new Uint8Array(buf, 0, Math.min(2, buf.byteLength));
  if (b[0] !== 0x1f || b[1] !== 0x8b) return buf;
  return new Response(new Blob([buf]).stream().pipeThrough(new DecompressionStream("gzip"))).arrayBuffer();
}

// ============================================================
// WASM Engine
// ============================================================

const threads = self.crossOriginIsolated && typeof SharedArrayBuffer === "function"
  ? Math.min(4, navigator.hardwareConcurrency || 1) : 1;
const get = f => fetch(f).then(r => { if (!r.ok) throw new Error(`${f}: ${r.status}`); return r.arrayBuffer(); });
const pick = name => get(WASM_BASE + name + "-relaxed.wasm").catch(() => null)
  .then(b => b && WebAssembly.validate(b) ? b : get(WASM_BASE + name + ".wasm"));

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
// Model Loading
// ============================================================

function getModel(file) {
  if (loaded[file]) return Promise.resolve();
  if (loading[file]) return loading[file].p;
  let done;
  const p = new Promise(r => done = r);
  loading[file] = { p, done };
  (async () => {
    const dl = $("dl"); dl.style.display = "block";
    const info = MODELS[file] || { name: file, mb: 30 };
    const show = (a, b) => {
      dl.innerHTML = `Downloading ${esc(info.name)} model... <progress value="${a}" max="${b || 1}"></progress> ${(a / 1e6).toFixed(1)} / ${(b / 1e6).toFixed(1)} MB`;
    };
    try {
      const r = await fetchModelFile(MODEL_BASE + file);
      const total = +r.headers.get("content-length") || info.mb * 1e6;
      const rd = r.body.getReader(), parts = [];
      let got = 0; show(0, total);
      for (;;) { const { done, value } = await rd.read(); if (done) break; parts.push(value); got += value.length; show(got, total); }
      dl.innerHTML = `Loading ${esc(info.name)} model...`;
      const buf = await gunzip(await new Blob(parts).arrayBuffer());
      worker.postMessage({ type: "model", file, buf }, [buf]);
    } catch (err) { dl.innerHTML = `Could not download ${esc(file)}: ${esc(err.message)}`; }
  })();
  return p;
}

// ============================================================
// Transcript Rendering
// ============================================================

function spans(ws, pi) {
  const click = pi !== undefined && paraSrc[pi];
  return ws.map((w, i) => {
    if (w.text === "\n" || w.text === "\n\n") return w.text;
    return (i && !w.join ? " " : "")
      + (click ? `<span class="w click" data-t="${w.start.toFixed(2)}" data-p="${pi}">${esc(w.text)}</span>` : esc(w.text));
  }).join("");
}

let follow = true;
$("out").addEventListener("scroll", () => {
  const o = $("out"); follow = o.scrollTop + o.clientHeight >= o.scrollHeight - 40;
});
const frozenEl = document.createElement("span");
const openEl = document.createElement("span");
const tailEl = document.createElement("span");
tailEl.className = "tail";

function show() {
  const out = $("out");
  if (!frozen.length && !openW.length && !tail.length) {
    out.innerHTML = '<div class="placeholder" id="placeholder"><svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path d="M12 1a3 3 0 00-3 3v8a3 3 0 006 0V4a3 3 0 00-3-3z"/><path d="M19 10v2a7 7 0 01-14 0v-2M12 19v4M8 23h8"/></svg><span>Press the microphone button to start recording, or upload an audio file.</span></div>';
    updateActionButtons();
    return;
  }
  if (!out.contains(frozenEl)) { out.innerHTML = ""; out.append(frozenEl, openEl, tailEl); }
  openEl.innerHTML = (frozen.length && openW.length && !openW[0].join ? " " : "") + spans(openW);
  tailEl.innerHTML = tail.length ? ((frozen.length || openW.length) && !tail[0].join ? " " : "") + spans(tail) : "";
  if (follow) out.scrollTop = out.scrollHeight;
  updateActionButtons();
}

function renderFrozen() {
  frozen = paras.flat();
  frozenEl.innerHTML = paras.map((p, i) => p.length ? spans(p, i) : null).filter(x => x !== null).join("\n\n");
}

let paraSrc = [null];
function newPara() { if (paras[paras.length - 1].length) { paras.push([]); paraSrc.push(null); } }
function clearText() {
  if (recording?.rec) recording.rec.cleared = true;
  paraSrc.forEach(u => u && u.startsWith("blob:") && u !== $("player").src && URL.revokeObjectURL(u));
  paras = [[]]; paraSrc = [null]; openW = []; tail = []; renderFrozen(); show();
}

// ============================================================
// Worker Messages
// ============================================================

function onWorker(ev) {
  const m = ev.data;
  if (m.type === "ready") {
    ready = true;
    $("mic").disabled = false;
    $("file").disabled = false;
    $("mic").setAttribute("aria-label", "Start recording");
    status("Ready. Select a language and press the microphone to start.");
  } else if (m.type === "loaded") {
    loaded[m.file] = true; $("dl").style.display = "none"; loading[m.file].done();
  } else if (m.type === "error") {
    status("Error: " + esc(m.text));
  } else if (m.type === "events") {
    for (const e of m.ev) {
      if (e.type === "commit") { paras[paras.length - 1].push(...e.words); renderFrozen(); openW = []; tail = []; }
      else if (e.type === "replace") { const cur = paras[paras.length - 1]; cur.splice(0, cur.length, ...e.words); renderFrozen(); openW = []; tail = []; }
      else if (e.type === "partial") { openW = e.open; tail = e.tail; }
    }
    show();
  } else if (m.type === "progress") {
    status(`Transcribing... <progress value="${m.done}" max="1"></progress> ${(100 * m.done).toFixed(0)}%`);
  } else if (m.type === "filedone") {
    status(`Done. ${(1 / m.rtf).toFixed(1)}x faster than real time. Click a word to play from that point.`);
    busy(false);
  }
}

function busy(b) {
  $("mic").disabled = b;
  $("file").disabled = b;
  langBtns.forEach(btn => btn.style.pointerEvents = b ? "none" : "auto");
}

// ============================================================
// Microphone
// ============================================================

async function openMic(raw, onChunk) {
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: raw ? { echoCancellation: false, noiseSuppression: false, autoGainControl: false } : true
  });
  const ctx = new AudioContext();
  const proc = `class P extends AudioWorkletProcessor{constructor(){super();this.r=sampleRate/16000;this.t=0;this.p=0;this.q=0;this.o=[]}
process(i){const c=i[0][0];if(!c)return true;const r=this.r,n=c.length,x=new Float32Array(n);
for(let j=0;j<n;j++){const a=j>0?c[j-1]:this.p,b=c[j],d=j+1<n?c[j+1]:c[j];x[j]=r>=2?(a+b+d)/3:b}
let t=this.t;while(t<n-1){const k=Math.floor(t),f=t-k,a=k<0?this.q:x[k];this.o.push(a+(x[k+1]-a)*f);t+=r}
this.t=t-n;this.p=c[n-1];this.q=x[n-1];
if(this.o.length>=640){const o=Float32Array.from(this.o);this.o=[];this.port.postMessage(o,[o.buffer])}return true}}
registerProcessor("p",P)`;
  await ctx.audioWorklet.addModule(URL.createObjectURL(new Blob([proc], { type: "text/javascript" })));
  const src = ctx.createMediaStreamSource(stream), node = new AudioWorkletNode(ctx, "p");
  node.port.onmessage = ev => onChunk(ev.data);
  src.connect(node);
  if (ctx.state === "suspended") await ctx.resume();
  return { stream, ctx };
}

function closeMic(m) { m.stream.getTracks().forEach(t => t.stop()); m.ctx.close(); }

// ============================================================
// Waveform Visualizer
// ============================================================

const vizCanvas = $("visualizer");
const vizCtx = vizCanvas.getContext("2d");
const vizContainer = $("vizContainer");
let vizAnalyser = null;
let vizAnimId = null;
let vizAudioCtx = null;

function vizResize() {
  const dpr = window.devicePixelRatio || 1;
  const rect = vizContainer.getBoundingClientRect();
  vizCanvas.width = Math.round(rect.width * dpr);
  vizCanvas.height = Math.round(rect.height * dpr);
}

function waveColor(val) {
  const r = Math.round(30 + val * 50);
  const g = Math.round(100 + val * 120);
  const b = Math.round(200 + val * 55);
  return { r, g, b };
}

function vizDraw() {
  if (!vizAnalyser) return;
  vizAnimId = requestAnimationFrame(vizDraw);

  const w = vizCanvas.width, h = vizCanvas.height;
  if (w === 0 || h === 0) { vizResize(); return; }
  const dpr = window.devicePixelRatio || 1;
  vizCtx.clearRect(0, 0, w, h);

  const midY = h / 2;
  const bufLen = vizAnalyser.frequencyBinCount;
  const freqData = new Uint8Array(bufLen);
  const timeData = new Uint8Array(vizAnalyser.fftSize);
  vizAnalyser.getByteFrequencyData(freqData);
  vizAnalyser.getByteTimeDomainData(timeData);

  const barCount = 80;
  const barW = w / barCount;
  const gap = 1.5 * dpr;

  for (let i = 0; i < barCount; i++) {
    const fi = Math.floor(Math.pow(i / barCount, 1.4) * bufLen);
    const val = freqData[Math.min(fi, bufLen - 1)] / 255;
    const maxH = midY * 0.88;
    const barH = val * maxH + 1;
    const x = i * barW + gap / 2;
    const bw = barW - gap;
    const col = waveColor(val);

    vizCtx.shadowBlur = (3 + val * 14) * dpr;
    vizCtx.shadowColor = `rgba(${col.r},${col.g},${col.b},${0.25 + val * 0.45})`;

    vizCtx.fillStyle = `rgba(${col.r},${col.g},${col.b},${0.45 + val * 0.55})`;
    vizCtx.fillRect(x, midY - barH, bw, barH);
    vizCtx.fillRect(x, midY + 1, bw, barH);

    vizCtx.shadowBlur = 0;
    const capH = Math.max(1.5, 1.5 * dpr);
    vizCtx.fillStyle = `rgba(${Math.min(255, col.r + 80)},${Math.min(255, col.g + 60)},${Math.min(255, col.b + 30)},${0.6 + val * 0.4})`;
    vizCtx.fillRect(x, midY - barH - capH, bw, capH);
    vizCtx.fillRect(x, midY + barH + 1, bw, capH);
  }

  vizCtx.shadowBlur = 0;
  vizCtx.fillStyle = "rgba(74, 144, 255, 0.08)";
  vizCtx.fillRect(0, midY - 0.5, w, 1);
}

function startVisualizer(stream) {
  stopVisualizer();
  vizContainer.classList.add("active");
  setTimeout(vizResize, 50);

  vizAudioCtx = new AudioContext();
  vizAnalyser = vizAudioCtx.createAnalyser();
  vizAnalyser.fftSize = 512;
  vizAnalyser.smoothingTimeConstant = 0.78;
  vizAnalyser.minDecibels = -85;
  vizAnalyser.maxDecibels = -10;
  const source = vizAudioCtx.createMediaStreamSource(stream);
  source.connect(vizAnalyser);
  $("recIndicator").classList.add("visible");

  setTimeout(() => { vizResize(); vizDraw(); }, 100);
}

function stopVisualizer() {
  vizContainer.classList.remove("active");
  $("recIndicator").classList.remove("visible");
  if (vizAnimId) { cancelAnimationFrame(vizAnimId); vizAnimId = null; }
  if (vizAudioCtx) { vizAudioCtx.close(); vizAudioCtx = null; vizAnalyser = null; }
}

window.addEventListener("resize", () => { if (vizAnalyser) vizResize(); });

// ============================================================
// WAV Encoding
// ============================================================

function wav(chunks) {
  const n = chunks.reduce((a, c) => a + c.length, 0);
  const b = new DataView(new ArrayBuffer(44 + 2 * n));
  const s = (o, t) => [...t].forEach((ch, i) => b.setUint8(o + i, ch.charCodeAt(0)));
  s(0, "RIFF"); b.setUint32(4, 36 + 2 * n, true); s(8, "WAVEfmt "); b.setUint32(16, 16, true);
  b.setUint16(20, 1, true); b.setUint16(22, 1, true); b.setUint32(24, 16000, true); b.setUint32(28, 32000, true);
  b.setUint16(32, 2, true); b.setUint16(34, 16, true); s(36, "data"); b.setUint32(40, 2 * n, true);
  let o = 44;
  for (const c of chunks) for (const v of c) { b.setInt16(o, Math.max(-1, Math.min(1, v)) * 32767, true); o += 2; }
  return new Blob([b], { type: "audio/wav" });
}

// ============================================================
// Timer
// ============================================================

function startTimer() {
  timerStart = Date.now();
  updateTimer();
  timerInterval = setInterval(updateTimer, 500);
}

function stopTimer() {
  clearInterval(timerInterval);
  timerInterval = null;
  $("timer").textContent = "";
}

function updateTimer() {
  const sec = Math.floor((Date.now() - timerStart) / 1000);
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  $("timer").textContent = `${m}:${s.toString().padStart(2, "0")}`;
}

// ============================================================
// Recording Controls
// ============================================================

const langNames = { en: "English", hi: "Hindi", or: "Odia" };

$("mic").onclick = async () => {
  if (recording) { stopMic(); return; }
  fileMode = false;
  $("player").style.display = "none";
  $("save").classList.remove("visible");
  busy(true);

  try {
    if (!loaded[currentModel]) status("Downloading model...");
    await getModel(currentModel);
    recAudio = [];
    newPara();
    const rec = { lang: currentLang, file: currentModel, para: paras[paras.length - 1] };

    const onChunk = x => {
      recAudio.push(x.slice());
      worker.postMessage({ type: "audio", x }, [x.buffer]);
    };

    const { stream, ctx } = await openMic(false, onChunk);
    worker.postMessage({ type: "start", file: currentModel, lang: currentCode });
    recording = { stream, ctx, rec };

    startVisualizer(stream);
    startTimer();

    $("mic").disabled = false;
    $("mic").classList.add("recording");
    $("mic").setAttribute("aria-label", "Stop recording");
    $("mic").title = "Stop recording";
    status(`Listening in ${langNames[currentLang] || currentLang}...`);
  } catch (err) {
    busy(false);
    if (err.name === "NotAllowedError" || err.name === "PermissionDeniedError") {
      status("Microphone access was denied. Please allow microphone access in your browser settings and try again.");
    } else if (err.name === "NotFoundError") {
      status("No microphone found. Please connect a microphone and try again.");
    } else {
      status("Microphone error: " + esc(err.message));
    }
  }
};

function stopMic() {
  const r = recording; recording = null;
  closeMic(r);
  stopVisualizer();
  stopTimer();
  worker.postMessage({ type: "stop" });

  $("mic").classList.remove("recording");
  $("mic").setAttribute("aria-label", "Start recording");
  $("mic").title = "Start recording";
  busy(false);
  status("Recording stopped.");
  $("save").classList.toggle("visible", recAudio.length > 0);

  const pi = r.rec ? paras.indexOf(r.rec.para) : -1;
  if (recAudio.length && pi >= 0) {
    paraSrc[pi] = URL.createObjectURL(wav(recAudio));
    const pl = $("player"); pl.src = paraSrc[pi]; pl.dataset.p = String(pi);
    pl.style.display = "block"; pl.style.height = "54px"; pl.style.background = "transparent";
    renderFrozen(); show();
  }
}

// ============================================================
// File Upload
// ============================================================

// Wire the visible button to trigger the hidden file input
$("filebtn").addEventListener("click", () => {
  if (!$("file").disabled) $("file").click();
});

async function transcribeFile(f) {
  if (!ready) return;
  if (recording) stopMic();

  // Validate file type
  if (!f.type.startsWith("audio/") && !f.type.startsWith("video/")) {
    status("Unsupported file type. Please upload an audio or video file.");
    return;
  }

  // Warn on large files (over 100 MB)
  if (f.size > 100 * 1024 * 1024) {
    status("File is very large. This may take a while to process.");
  }

  fileMode = true; clearText(); $("save").classList.remove("visible");
  const pl = $("player"); pl.src = URL.createObjectURL(f); pl.style.display = "block"; pl.dataset.p = "0";
  paraSrc[0] = pl.src;
  const video = f.type.startsWith("video");
  pl.style.height = video ? "" : "54px"; pl.style.background = video ? "#000" : "transparent";
  busy(true);
  try {
    status(`Decoding ${esc(f.name)}...`);
    await getModel(currentModel);
    const tmp = new AudioContext(), dec = await tmp.decodeAudioData(await f.arrayBuffer()); tmp.close();
    const off = new OfflineAudioContext(1, Math.ceil(dec.duration * 16000), 16000);
    const s = off.createBufferSource(); s.buffer = dec; s.connect(off.destination); s.start();
    const x = (await off.startRendering()).getChannelData(0).slice();
    status("Transcribing...");
    worker.postMessage({ type: "file", file: currentModel, x, lang: currentCode }, [x.buffer]);
  } catch (err) { busy(false); status("Could not decode file: " + esc(err.message)); }
}

$("file").onchange = () => $("file").files[0] && transcribeFile($("file").files[0]);

// ============================================================
// Drag and Drop with visual feedback
// ============================================================

let dragCounter = 0;

document.addEventListener("dragenter", ev => {
  ev.preventDefault();
  dragCounter++;
  $("dropOverlay").classList.add("visible");
});

document.addEventListener("dragleave", ev => {
  ev.preventDefault();
  dragCounter--;
  if (dragCounter <= 0) {
    dragCounter = 0;
    $("dropOverlay").classList.remove("visible");
  }
});

document.addEventListener("dragover", ev => ev.preventDefault());

document.addEventListener("drop", ev => {
  ev.preventDefault();
  dragCounter = 0;
  $("dropOverlay").classList.remove("visible");
  if (ev.dataTransfer.files[0]) transcribeFile(ev.dataTransfer.files[0]);
});

// ============================================================
// Clear and Copy
// ============================================================

$("clear").onclick = () => {
  const hasText = frozen.length > 0 || openW.length > 0;
  if (!hasText) return;
  clearText();
  status("Transcript cleared.");
};

$("copy").onclick = () => {
  const text = paras.map(p => p.map(w => w.text).join(" ")).filter(s => s.trim()).join("\n\n");
  if (!text) return;
  navigator.clipboard.writeText(text).then(() => {
    const btn = $("copy");
    btn.classList.add("copied");
    btn.querySelector(".btn-label").textContent = "Copied";
    btn.querySelector("svg").innerHTML = '<path d="M20 6L9 17l-5-5" fill="none" stroke="currentColor" stroke-width="2"/>';
    status("Transcript copied to clipboard.");
    setTimeout(() => {
      btn.classList.remove("copied");
      btn.querySelector(".btn-label").textContent = "Copy";
      btn.querySelector("svg").innerHTML = '<rect x="9" y="9" width="13" height="13" rx="2" fill="none" stroke="currentColor" stroke-width="2"/><path d="M5 15H4a2 2 0 01-2-2V4a2 2 0 012-2h9a2 2 0 012 2v1" fill="none" stroke="currentColor" stroke-width="2"/>';
    }, 2000);
  });
};

// ============================================================
// Save
// ============================================================

$("save").onclick = () => {
  const a = document.createElement("a"), d = new Date();
  a.href = URL.createObjectURL(wav(recAudio));
  a.download = `voice-to-text-${d.toISOString().slice(0, 19).replace(/[T:]/g, "-")}.wav`;
  a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 1000);
};

// ============================================================
// Playback word click
// ============================================================

$("out").addEventListener("click", ev => {
  const w = ev.target.closest(".w.click"); if (!w) return;
  const pl = $("player"), t = +w.dataset.t;
  if (pl.dataset.p !== w.dataset.p) {
    pl.src = paraSrc[+w.dataset.p]; pl.dataset.p = w.dataset.p; pl.style.display = "block";
    pl.addEventListener("loadedmetadata", () => { pl.currentTime = t; pl.play(); }, { once: true });
  } else { pl.currentTime = t; pl.play(); }
});

$("player").addEventListener("timeupdate", () => {
  const pl = $("player"), t = pl.currentTime; let cur = null;
  document.querySelectorAll(".w.click").forEach(w => { w.classList.remove("now"); if (w.dataset.p === pl.dataset.p && +w.dataset.t <= t) cur = w; });
  if (cur) cur.classList.add("now");
});

// ============================================================
// Boot
// ============================================================

if (!self.crossOriginIsolated && window.isSecureContext && "serviceWorker" in navigator) {
  navigator.serviceWorker.register("public/sw.js").then(() => navigator.serviceWorker.ready).then(() => {
    let tried = false;
    try { tried = sessionStorage.getItem("vtt.coi") === "1"; sessionStorage.setItem("vtt.coi", "1"); } catch {}
    if (!tried) location.reload();
  }).catch(err => console.warn("sw.js:", err));
}

boot().catch(err => status("Failed to start: " + esc(err.message)));
