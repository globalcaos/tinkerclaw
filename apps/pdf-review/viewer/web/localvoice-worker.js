// pdf-review: the Piper voice spoken in the browser (2026-11-28, need: read-aloud stays fast when the Pi is busy; the work runs in the
// reading machine). The Pi only hands out the files (server.py /voicelib/); phonemes and the voice model run here.
// A classic worker: the phonemizer is a classic Emscripten script, ONNX Runtime an ES module (dynamic import).
// In:  {id, text, voice, speed?}   Out: {id, wav: ArrayBuffer} or {id, error}
const LIB = self.location.pathname.replace(/\/viewer\/web\/[^/]*$/, "") + "/voicelib/";
importScripts(LIB + "piper_phonemize.js"); // defines createPiperPhonemize

let phon; // the phonemizer; the 18 MB espeak data is fetched once (the browser keeps the file)
let onIds = null;
// FORK 2026-12-14 (the architect: the read-aloud voice dies after a couple of minutes, and stop, play and refresh do not
// bring it back). espeak runs its main() once per sentence in a fixed 16 MB heap and leaks into it: on the Spark the
// module aborted ("Aborted()", then "null function" / "memory access out of bounds" for every later sentence) after
// ~70 sentences of 400 characters or ~160 short ones, and the sentence after the abort got no answer at all. A fresh
// phonemizer said the same sentence at once. So a phonemizer serves at most PHON_CALLS sentences or PHON_CHARS
// characters, and one that fails anyway is rebuilt and the sentence tried once more.
const PHON_CALLS = 20;
const PHON_CHARS = 4000;
let phonCalls = 0;
let phonChars = 0;
function dropPhonemizer() {
  phon = undefined;
  phonCalls = 0;
  phonChars = 0;
}
const voices = new Map(); // name -> Promise<{session, cfg}>
let ort;
let queue = Promise.resolve(); // one sentence at a time: the phonemizer answers through a shared print()

async function phonemizer() {
  phon ??= createPiperPhonemize({
    print: (d) => onIds?.(JSON.parse(d).phoneme_ids),
    printErr: (m) => console.error("[localvoice] phonemizer:", m),
    locateFile: (u) => LIB + u,
  });
  return phon;
}

function voice(name) {
  if (!voices.has(name)) {
    voices.set(name, (async () => {
      if (!ort) {
        ort = await import(LIB + "ort.wasm.min.mjs");
        ort.env.wasm.wasmPaths = LIB;
        // Threads need a cross-origin-isolated page; the viewer over plain http is not one.
        ort.env.wasm.numThreads = self.crossOriginIsolated ? Math.min(4, navigator.hardwareConcurrency || 1) : 1;
      }
      const cfg = await (await fetch(LIB + name + ".onnx.json")).json();
      const model = await (await fetch(LIB + name + ".onnx")).arrayBuffer();
      const session = await ort.InferenceSession.create(model, { executionProviders: ["wasm"] });
      return { session, cfg };
    })());
    voices.get(name).catch(() => voices.delete(name));
  }
  return voices.get(name);
}

/** The phoneme ids of one sentence. print() answers inside callMain, so no answer there = no answer ever. */
async function phonemeIds(text, cfg) {
  if (phonCalls >= PHON_CALLS || phonChars >= PHON_CHARS) dropPhonemizer();
  const m = await phonemizer();
  phonCalls++;
  phonChars += text.length;
  let ids = null;
  onIds = (got) => (ids = got);
  try {
    m.callMain(["-l", cfg.espeak.voice, "--input", JSON.stringify([{ text: text.trim() }]), "--espeak_data", "/espeak-ng-data"]);
  } finally {
    onIds = null;
  }
  if (!ids) throw new Error("the phonemizer gave no phonemes");
  return ids;
}

async function speak(text, name, speed = 1) {
  const { session, cfg } = await voice(name);
  let ids;
  try {
    ids = await phonemeIds(text, cfg);
  } catch (err) {
    console.error("[localvoice] phonemizer failed, a new one tries again:", err);
    dropPhonemizer();
    ids = await phonemeIds(text, cfg);
  }
  const inf = cfg.inference;
  const feeds = {
    input: new ort.Tensor("int64", BigInt64Array.from(ids, BigInt), [1, ids.length]),
    input_lengths: new ort.Tensor("int64", BigInt64Array.from([BigInt(ids.length)]), [1]),
    scales: new ort.Tensor("float32", Float32Array.from([inf.noise_scale, inf.length_scale / speed, inf.noise_w]), [3]),
  };
  if (Object.keys(cfg.speaker_id_map || {}).length) feeds.sid = new ort.Tensor("int64", BigInt64Array.from([0n]), [1]);
  const { output } = await session.run(feeds);
  return wav(output.data, cfg.audio.sample_rate);
}

function wav(pcm, rate) {
  const v = new DataView(new ArrayBuffer(44 + pcm.length * 2));
  const s = (o, t) => [...t].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  s(0, "RIFF"); v.setUint32(4, 36 + pcm.length * 2, true); s(8, "WAVEfmt ");
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  s(36, "data"); v.setUint32(40, pcm.length * 2, true);
  for (let i = 0; i < pcm.length; i++) v.setInt16(44 + i * 2, Math.max(-1, Math.min(1, pcm[i])) * 32767, true);
  return v.buffer;
}

self.onmessage = ({ data: { id, text, voice: name, speed } }) => {
  queue = queue.then(() => speak(text, name, speed || 1)).then(
    (buf) => self.postMessage({ id, wav: buf }, [buf]),
    (err) => self.postMessage({ id, error: String(err?.message || err) }),
  );
};
