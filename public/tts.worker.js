// Runs the Kokoro neural text-to-speech model off the main thread.
// The model (~90 MB) is downloaded from Hugging Face on first use and then
// cached by the browser, so later loads work offline.
// kokoro-js's self-contained browser build, copied to public/vendor by
// scripts/copy-vendor.mjs (served as a plain file, not bundled)
import { KokoroTTS } from './vendor/kokoro.web.js';

const MODEL = 'onnx-community/Kokoro-82M-v1.0-ONNX';
let ttsPromise = null;

function load() {
  if (!ttsPromise) {
    const files = new Map(); // file -> { loaded, total }
    ttsPromise = KokoroTTS.from_pretrained(MODEL, {
      dtype: 'q8',
      device: 'wasm',
      progress_callback: (p) => {
        // only count the big model file(s), so the percentage doesn't jump around
        if (p.status !== 'progress' || !p.total || p.total < 1e6) return;
        files.set(p.file, { loaded: p.loaded, total: p.total });
        let loaded = 0, total = 0;
        for (const f of files.values()) { loaded += f.loaded; total += f.total; }
        self.postMessage({ type: 'progress', loaded, total });
      },
    }).then((tts) => {
      self.postMessage({ type: 'ready' });
      return tts;
    }).catch((err) => {
      ttsPromise = null; // allow a retry later (e.g. when back online)
      throw err;
    });
  }
  return ttsPromise;
}

self.onmessage = async ({ data }) => {
  if (data.type === 'ping') { self.postMessage({ type: 'pong' }); return; }
  if (data.type === 'load') {
    load().catch((err) => self.postMessage({ type: 'load-error', error: String(err?.message || err) }));
    return;
  }
  if (data.type === 'speak') {
    const { id, text, voice, speed } = data;
    try {
      const tts = await load();
      const out = await tts.generate(text, { voice, speed });
      const audio = out.audio instanceof Float32Array ? out.audio : new Float32Array(out.audio);
      self.postMessage({ type: 'audio', id, audio, rate: out.sampling_rate }, [audio.buffer]);
    } catch (err) {
      self.postMessage({ type: 'error', id, error: String(err?.message || err) });
    }
  }
};
