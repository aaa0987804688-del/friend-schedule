// 語音辨識（offscreen document）
// 分頁聲音 → 依停頓切段 → Whisper（本機，WebGPU 或 WASM）→ 文字送回 background.js
import { pipeline, env } from './vendor/transformers.min.js';

env.allowLocalModels = false;
env.useBrowserCache = true;
env.backends.onnx.wasm.wasmPaths = chrome.runtime.getURL('vendor/');
env.backends.onnx.wasm.numThreads = 1; // 擴充功能頁面沒有 SharedArrayBuffer

const MODELS = {
  tiny:  'onnx-community/whisper-tiny',
  base:  'onnx-community/whisper-base',
  small: 'onnx-community/whisper-small',
};
const TARGET_RATE   = 16000;
const SPEECH_RMS    = 0.008; // 音量高於此值視為有聲音
const PAUSE_SEC     = 0.6;   // 停頓這麼久就切一段
const MAX_SEG_SEC   = 8;     // 一段最長秒數
const MIN_SPEECH    = 0.3;   // 有聲部分太短的段落直接丟掉
const PARTIAL_EVERY = 1.0;   // 辨識器閒置時，每多 1 秒就先出一次「暫定字幕」

// Whisper 在沒人說話時常會「幻聽」出的固定句子
const HALLUCINATIONS = [
  'thank you', 'thanks for watching', 'thank you for watching', 'please subscribe',
  'you', 'bye', '字幕由amara.org社区提供', '字幕by索兰娅', '请不吝点赞 订阅 转发 打赏支持明镜与点点栏目',
  '谢谢观看', '謝謝觀看', '感謝收看', 'ご視聴ありがとうございました', '시청해주셔서 감사합니다',
].map(s => s.replace(/[\s\p{P}]/gu, '').toLowerCase());

const send = msg => { try { chrome.runtime.sendMessage(msg).catch(() => {}); } catch {} };
const status = (state, extra = {}) => send({ type: 'asr-status', state, ...extra });

// ── Whisper ───────────────────────────────────────────────────────
let transcriber = null;
let transcriberKey = '';
let device = '';

async function loadModel(model) {
  const id = MODELS[model] || MODELS.base;
  if (transcriber && transcriberKey === id) return;
  const files = {};
  const progress_callback = p => {
    if (p.status !== 'progress' || !p.total) return;
    files[p.file] = [p.loaded, p.total];
    const all = Object.values(files);
    const pct = Math.round(100 * all.reduce((a, f) => a + f[0], 0) / all.reduce((a, f) => a + f[1], 0));
    status('loading', { progress: pct });
  };
  status('loading', { progress: 0 });
  const tryLoad = (dev) => pipeline('automatic-speech-recognition', id, {
    device: dev,
    dtype: dev === 'webgpu' ? { encoder_model: 'fp32', decoder_model_merged: 'q4' } : 'q8',
    progress_callback,
  });
  if (navigator.gpu) {
    try { transcriber = await tryLoad('webgpu'); device = 'WebGPU'; }
    catch (e) { console.warn('WebGPU 失敗，改用 WASM', e); transcriber = null; }
  }
  if (!transcriber) { transcriber = await tryLoad('wasm'); device = 'WASM'; }
  transcriberKey = id;
}

let language = null;
async function transcribe(audio) {
  if (globalThis.vstDebug?.transcribe) return globalThis.vstDebug.transcribe(audio);
  const out = await transcriber(audio, { language, task: 'transcribe' });
  return (out && out.text) || '';
}

function clean(text) {
  const t = String(text || '').replace(/\s+/g, ' ').trim();
  if (!/[\p{L}\p{N}]/u.test(t)) return '';
  if (HALLUCINATIONS.includes(t.replace(/[\s\p{P}]/gu, '').toLowerCase())) return '';
  return t;
}

// ── 音訊 → 段落 ───────────────────────────────────────────────────
let stream = null, ctx = null, rate = 48000;
let seg = [], segLen = 0, speechLen = 0, silence = 0, inSpeech = false, preroll = null;
let lastPartialLen = 0;
const queue = [];
let busy = false;
let running = false;

function resample(chunks, total) {
  const ratio = rate / TARGET_RATE;
  const flat = new Float32Array(total);
  let o = 0;
  for (const c of chunks) { flat.set(c, o); o += c.length; }
  if (ratio === 1) return flat;
  const out = new Float32Array(Math.floor(total / ratio));
  for (let i = 0; i < out.length; i++) {
    // 取區間平均，順便做低通濾波
    const a = Math.floor(i * ratio), b = Math.min(total, Math.floor((i + 1) * ratio));
    let s = 0;
    for (let j = a; j < b; j++) s += flat[j];
    out[i] = s / Math.max(1, b - a);
  }
  return out;
}

function cut() {
  if (speechLen >= MIN_SPEECH * rate) {
    queue.push(resample(seg, segLen));
    // 跟不上即時時，丟掉太舊的段落，字幕才不會越來越慢
    while (queue.length > 2) queue.shift();
  }
  seg = []; segLen = 0; speechLen = 0; silence = 0; lastPartialLen = 0;
  pump();
}

function onPcm(chunk) {
  if (!running) return;
  let sum = 0;
  for (let i = 0; i < chunk.length; i++) sum += chunk[i] * chunk[i];
  const speaking = Math.sqrt(sum / chunk.length) > SPEECH_RMS;

  if (!inSpeech) {
    if (!speaking) { preroll = chunk; return; }
    inSpeech = true;
    if (preroll) { seg.push(preroll); segLen += preroll.length; }
  }
  seg.push(chunk); segLen += chunk.length;
  if (speaking) { speechLen += chunk.length; silence = 0; } else silence += chunk.length;

  if (silence >= PAUSE_SEC * rate) { cut(); inSpeech = false; preroll = null; }
  else if (segLen >= MAX_SEG_SEC * rate) cut();
  else pump();
}

async function pump() {
  if (busy || !running) return;
  let audio, partial = false;
  if (queue.length) audio = queue.shift();
  else if (inSpeech && speechLen >= MIN_SPEECH * rate && segLen - lastPartialLen >= PARTIAL_EVERY * rate) {
    lastPartialLen = segLen;
    audio = resample(seg, segLen);
    partial = true;
  } else return;

  busy = true;
  try {
    const text = clean(await transcribe(audio));
    if (text && running) send({ type: 'asr-text', text, partial });
  } catch (e) {
    console.error(e);
    status('error', { message: String(e && e.message || e) });
  } finally {
    busy = false;
  }
  pump();
}

// ── 開始 / 停止 ───────────────────────────────────────────────────
async function startWithStream(s, opts = {}) {
  await stop(true);
  language = opts.language || null;
  if (!globalThis.vstDebug?.transcribe) await loadModel(opts.model);
  stream = s;
  ctx = new AudioContext();
  rate = ctx.sampleRate;
  const src = ctx.createMediaStreamSource(stream);
  src.connect(ctx.destination); // 擷取分頁時原本的聲音會被靜音，這裡把聲音播回去
  await ctx.audioWorklet.addModule(chrome.runtime.getURL('pcm-worklet.js'));
  const node = new AudioWorkletNode(ctx, 'pcm-capture');
  const mute = ctx.createGain();
  mute.gain.value = 0;
  src.connect(node).connect(mute).connect(ctx.destination);
  node.port.onmessage = e => onPcm(e.data);
  stream.getAudioTracks().forEach(t => t.addEventListener('ended', () => stop()));
  running = true;
  status('listening', { device: device || 'debug' });
}

async function start({ streamId, model, language }) {
  try {
    const s = await navigator.mediaDevices.getUserMedia({
      audio: { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: streamId } },
      video: false,
    });
    await startWithStream(s, { model, language });
  } catch (e) {
    console.error(e);
    status('error', { message: String(e && e.message || e) });
    await stop(true);
  }
}

async function stop(silent) {
  running = false;
  queue.length = 0;
  seg = []; segLen = 0; speechLen = 0; silence = 0; inSpeech = false; preroll = null;
  if (stream) stream.getTracks().forEach(t => t.stop());
  if (ctx) await ctx.close().catch(() => {});
  stream = null; ctx = null;
  if (!silent) status('stopped');
}

chrome.runtime.onMessage.addListener(msg => {
  if (msg?.type === 'offscreen-start') start(msg);
  if (msg?.type === 'offscreen-stop') stop();
});

globalThis.vstDebug = { startWithStream, stop };
send({ type: 'offscreen-ready' });
