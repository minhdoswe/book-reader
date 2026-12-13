// Clear UK / US pronunciation.
//
// Sources, in order of preference (depends on the "voice" setting):
//   natural   – Kokoro neural voice running in the browser (clear, consistent)
//   recording – the dictionary's human recording, if it exists and loads
//   system    – the computer's built-in voice (on Linux this is usually the
//               robotic espeak-ng, so it is only the last resort)
// Every sound is volume-normalised so quiet recordings are easy to hear.

import { settings } from './settings.js';

const VOICES = {
  'en-US': { female: 'af_heart', male: 'am_michael' },
  'en-GB': { female: 'bf_emma', male: 'bm_george' },
};

let ctx = null;
function audioCtx() {
  if (!ctx || ctx.state === 'closed') ctx = new AudioContext();
  return ctx;
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Call at the very start of a click handler, before any `await`: browsers
 * only let a page (re)start its audio during the click itself.
 */
export function unlockAudio() {
  const ac = audioCtx();
  if (ac.state !== 'running') ac.resume().catch(() => {});
  if ('speechSynthesis' in window && speechSynthesis.paused) speechSynthesis.resume();
}

// While the tab is hidden (e.g. reading Cambridge Dictionary in another tab)
// browsers may suspend the audio context, mark it "interrupted" (Safari), or
// leave it "running" but silent. Drop it and start a fresh one on the next
// click. Decoded sounds are plain AudioBuffers and work with the new one.
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'hidden' || !ctx) return;
  current = null;
  const old = ctx;
  ctx = null;
  old.close().catch(() => {});
});

/* ---------------- volume-normalised playback ---------------- */

let current = null;

// Resolves once the sound has started; rejects if the browser will not play.
async function playBuffer(buffer) {
  const ac = audioCtx();
  if (ac.state !== 'running') {
    await Promise.race([ac.resume().catch(() => {}), wait(1500)]);
    if (ac.state !== 'running') throw new Error(`audio is ${ac.state}`);
  }
  try { current?.stop(); } catch { /* already finished */ }
  // find the peak across all channels and bring it up to ~95% of full scale
  let peak = 0;
  for (let c = 0; c < buffer.numberOfChannels; c++) {
    const d = buffer.getChannelData(c);
    for (let i = 0; i < d.length; i++) { const v = Math.abs(d[i]); if (v > peak) peak = v; }
  }
  const gain = ac.createGain();
  gain.gain.value = peak > 0.001 ? Math.min(0.95 / peak, 12) : 1;
  const src = ac.createBufferSource();
  src.buffer = buffer;
  src.connect(gain).connect(ac.destination);
  src.start();
  current = src;
}

function floatToBuffer(samples, rate) {
  const buf = audioCtx().createBuffer(1, samples.length, rate);
  buf.copyToChannel(samples, 0);
  return buf;
}

/* ---------------- neural voice (Kokoro, in a worker) ---------------- */

let worker = null;
let nextId = 1;
const pending = new Map();
const generated = new Map(); // "voice|speed|text" -> Promise<AudioBuffer>
const listeners = new Set();
export const neural = { state: 'idle', loaded: 0, total: 0, error: '' }; // idle | loading | ready | error

// Once the model is loaded a word takes a second or two. Silence for longer
// than this while words are waiting means the engine died (phones kill
// background workers without telling the page): start a new one instead of
// waiting forever. Applies to every waiting word, including ones asked for
// while the model was still downloading.
const SPEAK_TIMEOUT_MS = 12000;
let watchdog = 0;
function armWatchdog() {
  clearTimeout(watchdog);
  watchdog = 0;
  if (pending.size && neural.state === 'ready') watchdog = setTimeout(() => restartWorker('no answer'), SPEAK_TIMEOUT_MS);
}

function emit() { listeners.forEach((fn) => fn({ ...neural })); }
export function onNeuralStatus(fn) { listeners.add(fn); fn({ ...neural }); return () => listeners.delete(fn); }

function getWorker() {
  if (worker) return worker;
  worker = new Worker('/tts.worker.js', { type: 'module' }); // public/tts.worker.js
  worker.onmessage = ({ data }) => {
    if (data.type === 'progress') { Object.assign(neural, { state: 'loading', loaded: data.loaded, total: data.total }); emit(); }
    else if (data.type === 'ready') { Object.assign(neural, { state: 'ready', error: '' }); emit(); }
    else if (data.type === 'pong') { clearTimeout(pingTimer); pingTimer = 0; }
    else if (data.type === 'load-error') { Object.assign(neural, { state: 'error', error: data.error }); emit(); }
    else if (data.type === 'audio' || data.type === 'error') {
      const p = pending.get(data.id);
      pending.delete(data.id);
      if (p && data.type === 'audio') p.resolve(floatToBuffer(data.audio, data.rate));
      else if (p) p.reject(new Error(data.error));
    }
    armWatchdog(); // it answered: the next waiting word gets a fresh time limit
  };
  worker.onerror = (e) => {
    Object.assign(neural, { state: 'error', error: e.message || 'voice engine failed to start' });
    emit();
    pending.forEach((p) => p.reject(new Error(neural.error)));
    pending.clear();
    armWatchdog();
    worker = null;
  };
  return worker;
}

// Back on the tab: check the engine is still alive before the next click
// needs it, so a dead one is replaced without making the reader wait.
let pingTimer = 0;
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible' || !worker || neural.state !== 'ready') return;
  armWatchdog(); // time spent frozen in the background does not count
  if (pingTimer) return;
  // a busy engine answers after its current word, so allow for that
  pingTimer = setTimeout(() => { pingTimer = 0; restartWorker('no answer after returning to the tab'); }, pending.size ? SPEAK_TIMEOUT_MS : 5000);
  worker.postMessage({ type: 'ping' });
});

function restartWorker(reason) {
  clearTimeout(pingTimer);
  pingTimer = 0;
  clearTimeout(watchdog);
  watchdog = 0;
  console.warn(`pronounce: restarting the voice engine (${reason})`);
  worker?.terminate();
  worker = null;
  pending.forEach((p) => p.reject(Object.assign(new Error(reason), { restarted: true })));
  pending.clear();
  generated.clear();
  Object.assign(neural, { state: 'idle', error: '' });
  warmUp(); // the model comes from the browser cache, so this is quick
}

/** Start downloading / loading the neural voice in the background. */
export function warmUp() {
  if (settings.voice === 'system') return;
  if (neural.state === 'idle' || neural.state === 'error') {
    Object.assign(neural, { state: 'loading', error: '' });
    emit();
    getWorker().postMessage({ type: 'load' });
  }
}

export function neuralBuffer(text, lang, speed) {
  const voice = VOICES[lang][settings.voiceGender] || VOICES[lang].female;
  const key = `${voice}|${speed}|${text}`;
  if (!generated.has(key)) {
    const id = nextId++;
    const p = new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
    getWorker().postMessage({ type: 'speak', id, text, voice, speed });
    if (!watchdog) armWatchdog();
    p.catch(() => generated.delete(key));
    generated.set(key, p);
  }
  return generated.get(key);
}

/** Generate in advance so the first click plays instantly. */
export function prepare(word) {
  if (settings.voice !== 'natural') return;
  warmUp();
  neuralBuffer(word, 'en-US', 1).catch(() => {});
  neuralBuffer(word, 'en-GB', 1).catch(() => {});
}

/* ---------------- dictionary recordings ---------------- */

const recordings = new Map(); // url -> Promise<AudioBuffer>

function recordingBuffer(url) {
  if (!recordings.has(url)) {
    const p = fetch(url)
      .then((r) => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.arrayBuffer(); })
      .then((b) => audioCtx().decodeAudioData(b));
    p.catch(() => recordings.delete(url));
    recordings.set(url, p);
  }
  return recordings.get(url);
}

/* ---------------- system voice (last resort) ---------------- */

function bestSystemVoice(lang) {
  const voices = speechSynthesis.getVoices().filter((v) => v.lang.replace('_', '-').toLowerCase().startsWith(lang.toLowerCase()));
  const score = (v) =>
    (/espeak|mbrola/i.test(v.name + v.voiceURI) ? -10 : 0) +
    (/natural|neural|online|premium|enhanced|google|siri|samantha|daniel|aria|jenny|guy|sonia|libby|ryan/i.test(v.name) ? 5 : 0) +
    (v.localService ? 0 : 1);
  return voices.sort((a, b) => score(b) - score(a))[0] || null;
}

function speakSystem(text, lang, speed) {
  if (!('speechSynthesis' in window)) return Promise.reject(new Error('no speech'));
  speechSynthesis.cancel();
  const u = new SpeechSynthesisUtterance(text);
  u.lang = lang;
  u.rate = speed;
  u.volume = 1;
  const v = bestSystemVoice(lang);
  if (v) u.voice = v;
  return new Promise((resolve, reject) => {
    // Chrome's speech can stall after a tab switch and never start
    const timer = setTimeout(() => { speechSynthesis.cancel(); reject(new Error('speech did not start')); }, 4000);
    u.onstart = () => { clearTimeout(timer); resolve(); };
    u.onerror = (e) => { clearTimeout(timer); reject(new Error(e.error)); };
    speechSynthesis.speak(u);
  });
}

/* ---------------- public API ---------------- */

async function slowed(buf) {
  const off = new OfflineAudioContext(buf.numberOfChannels, Math.ceil(buf.length / 0.75), buf.sampleRate);
  const s = off.createBufferSource();
  s.buffer = buf;
  s.playbackRate.value = 0.75;
  s.connect(off.destination);
  s.start();
  return off.startRendering();
}

/**
 * Pronounce `word` in `lang` ('en-US' | 'en-GB').
 * `recordingUrl` is the dictionary's audio for that accent, if any.
 * Resolves with the source used ('natural' | 'recording' | 'system') once
 * playback has started; rejects only if no source works.
 */
export async function pronounce(word, lang, { recordingUrl = '', slow = false } = {}) {
  const speed = slow ? 0.7 : 1;
  const sources = {
    natural: async () => {
      let buf;
      try { buf = await neuralBuffer(word, lang, speed); } catch (err) {
        if (!err.restarted) throw err;
        // the engine was dead and has just been restarted: give the new one a chance
        buf = await Promise.race([neuralBuffer(word, lang, speed), wait(30000).then(() => { throw err; })]);
      }
      await playBuffer(buf);
    },
    recording: async () => {
      if (!recordingUrl) throw new Error('no recording');
      const buf = await recordingBuffer(recordingUrl);
      await playBuffer(slow ? await slowed(buf) : buf);
    },
    system: () => speakSystem(word, lang, speed),
  };

  let order;
  if (settings.voice === 'system') order = ['system'];
  else if (settings.voice === 'recording') order = ['recording', 'natural', 'system'];
  // natural voice still downloading for the first time: use a recording meanwhile if there is one
  else if (neural.state !== 'ready' && recordingUrl) order = ['recording', 'natural', 'system'];
  else order = ['natural', 'recording', 'system'];

  let lastErr;
  for (const name of order) {
    try {
      await sources[name]();
      return name;
    } catch (err) {
      lastErr = err;
      console.warn(`pronounce: ${name} failed`, err);
    }
  }
  throw lastErr || new Error('No voice available');
}
