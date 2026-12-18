// Browser glue for the recorder: mic -> worklet -> 16 kHz WAV -> IndexedDB -> zip download.
import { SENTENCES } from './sentences.js';
import {
  TARGET_RATE, MIN_SECONDS, MAX_SECONDS, SILENT_PEAK,
  floatTo16, peakAbs, encodeWav, makeZip, takeName, metadataCsv, localDate, firstUnrecorded,
} from './core.js';

const MSG = {
  blocked: "Microphone is blocked. Allow it in the browser's site settings, then reload.",
  hidden: 'Recording stopped because the screen turned off. Please redo this sentence.',
  saveFailed: "Couldn't save. Tap Save recordings, then Free up space.",
  tooShort: 'Too short. Tap Record and read the sentence.',
  silent: 'No sound picked up. Check that the microphone is allowed.',
  noStorage: "This browser can't store recordings here (private tab?). Open the page in a normal tab.",
  noAudio: "The microphone isn't sending any sound. Reload the page and try again.",
};
// Mic processing off: noise suppression and auto-gain squash whispers.
const MIC = { channelCount: 1, echoCancellation: false, noiseSuppression: false, autoGainControl: false };
const WORKLET = `registerProcessor('tap', class extends AudioWorkletProcessor {
  process(inputs) { const ch = inputs[0][0]; if (ch) this.port.postMessage(ch.slice(0)); return true; }
});`;

const el = (id) => document.getElementById(id);
const ui = Object.fromEntries(['progress', 'sentence', 'take', 'meterBar', 'elapsed', 'record', 'play', 'back',
  'next', 'status', 'save', 'saveAll', 'free'].map((id) => [id, el(id)]));
const say = (msg) => { ui.status.textContent = msg; };
const pad2 = (n) => String(n).padStart(2, '0');

let db;
let takes = new Map(); // id -> {id, text, split, wav, recordedAt, exported}
let pos = 0;
let stream;
let ctx;
let capture = null; // {source, node, chunks, startedAt, timer}
let level = 0;
let audio;

// ---------- storage ----------
function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('softvoice-recorder', 1);
    req.onupgradeneeded = () => req.result.createObjectStore('takes', { keyPath: 'id' });
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function storeTakes(list) {
  return new Promise((resolve, reject) => {
    const t = db.transaction('takes', 'readwrite');
    list.forEach((take) => t.objectStore('takes').put(take));
    t.oncomplete = () => resolve();
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error || new Error('transaction aborted'));
  });
}

function loadTakes() {
  return new Promise((resolve, reject) => {
    const req = db.transaction('takes', 'readonly').objectStore('takes').getAll();
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

// Write first, then update memory, so the page never shows something the database doesn't hold.
async function commit(list) {
  try {
    await storeTakes(list);
  } catch {
    say(MSG.saveFailed);
    return false;
  }
  list.forEach((t) => takes.set(t.id, t));
  render();
  return true;
}

// ---------- screen ----------
function render() {
  const done = pos >= SENTENCES.length;
  const current = SENTENCES[pos];
  const take = current && takes.get(current.id);
  ui.progress.textContent = done ? `All ${SENTENCES.length} sentences recorded` : `Sentence ${pos + 1} of ${SENTENCES.length}`;
  ui.sentence.textContent = done ? 'Thank you! Tap Save recordings.' : current.text;
  ui.take.textContent = take ? (take.wav ? 'Recorded ✓' : 'Recorded ✓ (already saved and cleared)') : '';
  const all = [...takes.values()];
  const fresh = all.filter((t) => t.wav && !t.exported).length;
  ui.save.textContent = `Save recordings (${fresh} new)`;
  ui.save.disabled = fresh === 0;
  ui.saveAll.disabled = !all.some((t) => t.wav);
  ui.free.disabled = !all.some((t) => t.wav && t.exported);
  const busy = capture !== null;
  ui.play.disabled = busy || !take?.wav;
  ui.back.disabled = busy || pos === 0;
  ui.next.disabled = busy || done;
  ui.record.disabled = !db || done;
}

function drawMeter() {
  if (!capture) {
    ui.meterBar.style.width = '0%';
    return;
  }
  const dbfs = 20 * Math.log10(level + 1e-9); // -60 dBFS .. 0 dBFS -> 0 .. 100 %
  ui.meterBar.style.width = `${Math.max(0, Math.min(100, ((dbfs + 60) / 60) * 100))}%`;
  ui.elapsed.textContent = `${((performance.now() - capture.startedAt) / 1000).toFixed(1)} s`;
  requestAnimationFrame(drawMeter);
}

// ---------- recording ----------
async function openMic() {
  if (stream) return;
  stream = await navigator.mediaDevices.getUserMedia({ audio: MIC });
  ctx = new AudioContext();
  await ctx.audioWorklet.addModule(URL.createObjectURL(new Blob([WORKLET], { type: 'text/javascript' })));
  navigator.storage?.persist?.(); // ask the browser not to evict recordings under storage pressure
}

async function start() {
  ui.record.disabled = true;
  ui.record.textContent = 'Starting…';
  say('');
  try {
    await openMic();
    await ctx.resume();
  } catch (err) {
    ui.record.textContent = 'Record';
    render();
    say(err?.name === 'NotAllowedError' ? MSG.blocked : `Microphone error: ${err?.message ?? err}`);
    return;
  }
  const source = ctx.createMediaStreamSource(stream);
  const node = new AudioWorkletNode(ctx, 'tap');
  const chunks = [];
  let audioArrived;
  const firstAudio = new Promise((resolve) => { audioArrived = resolve; });
  node.port.onmessage = (e) => {
    chunks.push(e.data);
    let sum = 0;
    for (let i = 0; i < e.data.length; i++) sum += e.data[i] * e.data[i];
    level = Math.sqrt(sum / e.data.length);
    audioArrived(true);
  };
  source.connect(node);
  node.connect(ctx.destination); // the tap outputs silence; connecting keeps it scheduled
  // Chrome can take ~1 s after the mic opens before samples arrive. Only show "Stop" (talk now) once
  // they do, or his first words are lost and the WAV no longer matches its sentence.
  const flowing = await Promise.race([firstAudio, new Promise((r) => setTimeout(() => r(false), 5000))]);
  if (!flowing) {
    node.port.onmessage = null;
    source.disconnect();
    node.disconnect();
    ui.record.textContent = 'Record';
    render();
    say(MSG.noAudio);
    return;
  }
  capture = { source, node, chunks, startedAt: performance.now(), timer: setTimeout(() => stop(), MAX_SECONDS * 1000) };
  ui.record.textContent = 'Stop';
  render();
  requestAnimationFrame(drawMeter);
}

async function stop(discardMessage) {
  if (!capture) return;
  const { source, node, chunks, timer } = capture;
  clearTimeout(timer);
  node.port.onmessage = null;
  source.disconnect();
  node.disconnect();
  capture = null;
  ui.record.textContent = 'Record';
  ui.record.disabled = true; // until the take is processed
  try {
    if (discardMessage) {
      say(discardMessage);
      return;
    }
    const rate = ctx.sampleRate;
    const samples = concat(chunks).subarray(0, MAX_SECONDS * rate);    if (samples.length < MIN_SECONDS * rate) {
      say(MSG.tooShort);
      return;
    }
    if (peakAbs(samples) < SILENT_PEAK) {
      say(MSG.silent);
      return;
    }
    const sentence = SENTENCES[pos];
    const wav = encodeWav(floatTo16(await resample(samples, rate)), TARGET_RATE);
    const take = { id: sentence.id, text: sentence.text, split: sentence.split, wav, recordedAt: new Date().toISOString(), exported: false };
    if (await commit([take])) say('Saved ✓ Tap Next when you are ready.');
  } finally {
    render();
  }
}

function concat(chunks) {
  const out = new Float32Array(chunks.reduce((n, c) => n + c.length, 0));
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

async function resample(samples, fromRate) {
  if (fromRate === TARGET_RATE) return samples;
  const off = new OfflineAudioContext(1, Math.round((samples.length * TARGET_RATE) / fromRate), TARGET_RATE);
  const buffer = off.createBuffer(1, samples.length, fromRate);
  buffer.copyToChannel(samples, 0);
  const src = off.createBufferSource();
  src.buffer = buffer;
  src.connect(off.destination);
  src.start();
  return (await off.startRendering()).getChannelData(0);
}

// ---------- export ----------
function download(bytes, name) {
  const url = URL.createObjectURL(new Blob([bytes], { type: 'application/zip' }));
  const a = Object.assign(document.createElement('a'), { href: url, download: name });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

async function exportTakes(onlyNew) {
  const chosen = [...takes.values()].filter((t) => t.wav && (!onlyNew || !t.exported)).sort((a, b) => a.id - b.id);
  if (chosen.length === 0) {
    say('Nothing to save.');
    return;
  }
  const rows = chosen.map((t) => ({ file: takeName(t.id), text: t.text, split: t.split, session_date: localDate(new Date(t.recordedAt)) }));
  const zip = makeZip([
    { name: 'metadata.csv', data: new TextEncoder().encode(metadataCsv(rows)) },
    ...chosen.map((t) => ({ name: takeName(t.id), data: t.wav })),
  ]);
  const now = new Date();
  download(zip, `softvoice-recordings-${localDate(now)}-${pad2(now.getHours())}${pad2(now.getMinutes())}.zip`);
  if (await commit(chosen.map((t) => ({ ...t, exported: true })))) {
    say(`Saved ${chosen.length} recordings to Downloads.`);
  }
}

async function freeSpace() {
  const saved = [...takes.values()].filter((t) => t.wav && t.exported);
  if (saved.length === 0) return;
  const ok = confirm(`Remove ${saved.length} recordings that were already saved to Downloads? Check the zip files are there first.`);
  if (!ok) return;
  if (await commit(saved.map((t) => ({ ...t, wav: null })))) say(`Freed space from ${saved.length} recordings.`);
}

function play() {
  const take = takes.get(SENTENCES[pos]?.id);
  if (!take?.wav) return;
  audio?.pause();
  const url = URL.createObjectURL(new Blob([take.wav], { type: 'audio/wav' }));
  audio = new Audio(url);
  audio.onended = () => URL.revokeObjectURL(url);
  audio.play();
}

// ---------- wiring ----------
ui.record.onclick = () => (capture ? stop() : start());
ui.play.onclick = play;
ui.back.onclick = () => { pos = Math.max(0, pos - 1); say(''); render(); };
ui.next.onclick = () => { pos = Math.min(SENTENCES.length, pos + 1); say(''); render(); };
ui.save.onclick = () => exportTakes(true);
ui.saveAll.onclick = () => exportTakes(false);
ui.free.onclick = freeSpace;
document.addEventListener('visibilitychange', () => {
  if (document.hidden && capture) stop(MSG.hidden);
});

try {
  db = await openDb();
  takes = new Map((await loadTakes()).map((t) => [t.id, t]));
} catch {
  say(MSG.noStorage);
}
pos = firstUnrecorded(SENTENCES, new Set(takes.keys()));
render();
