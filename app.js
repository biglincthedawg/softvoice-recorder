// Browser glue for the recorder: mic -> worklet -> 16 kHz WAV -> IndexedDB -> zip download.
import { SENTENCES } from './sentences.js';
import {
  TARGET_RATE, MIN_SECONDS, MAX_SECONDS, SILENT_PEAK,
  floatTo16, peakAbs, encodeWav, makeZip, takeName, metadataCsv, localDate, firstUnrecorded, nextUnrecorded,
} from './core.js';

const MSG = {
  blocked: "Microphone is blocked. Allow it in the browser's site settings, then reload.",
  hidden: 'Recording stopped because the screen turned off or the page was hidden. Please redo this sentence.',
  saved: "Saved ✓ Here's the next one.",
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
const ui = Object.fromEntries(['progress', 'sentence', 'take', 'meterBar', 'elapsed', 'mic', 'record', 'recordLabel',
  'play', 'back', 'next', 'status', 'save', 'saveAll', 'free', 'listCount', 'list'].map((id) => [id, el(id)]));
const say = (msg) => { ui.status.textContent = msg; };
const pad2 = (n) => String(n).padStart(2, '0');

let db;
let takes = new Map(); // id -> {id, text, split, wav, recordedAt, exported}
let pos = 0;
let stream;
let ctx;
let capture = null; // {source, node, chunks, startedAt, timer}
let starting = false; // between pressing Record and the mic delivering audio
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
  const busy = capture !== null || starting;
  ui.play.disabled = busy || !take?.wav;
  ui.back.disabled = busy || pos === 0;
  ui.next.disabled = busy || done;
  ui.record.disabled = !db || done || starting;
  renderList();
}

// ---------- sentence list ----------
const items = SENTENCES.map((s, i) => {
  const li = document.createElement('li');
  const b = Object.assign(document.createElement('button'), { type: 'button' });
  const mark = Object.assign(document.createElement('span'), { className: 'mark' });
  b.append(Object.assign(document.createElement('span'), { className: 'n', textContent: s.id }), mark,
    Object.assign(document.createElement('span'), { textContent: s.text }));
  b.onclick = () => {
    if (capture || starting) return; // a take belongs to the sentence it started on
    pos = i;
    say('');
    render();
  };
  li.append(b);
  return { li, b, mark };
});
ui.list.append(...items.map((x) => x.li));
let listPos = -1;

function renderList() {
  ui.listCount.textContent = `Done: ${takes.size} of ${SENTENCES.length}`;
  items.forEach(({ li, b, mark }, i) => {
    const done = takes.has(SENTENCES[i].id);
    li.classList.toggle('done', done);
    mark.textContent = done ? '✓' : '';
    if (i === pos) b.setAttribute('aria-current', 'true');
    else b.removeAttribute('aria-current');
  });
  const cur = items[pos]?.li;
  if (!cur || pos === listPos) return;
  listPos = pos;
  // Scroll only the list (scrollIntoView would also jump the whole page on a phone, where the list is at the bottom).
  const box = ui.list;
  if (cur.offsetTop < box.scrollTop || cur.offsetTop + cur.offsetHeight > box.scrollTop + box.clientHeight) {
    box.scrollTop = cur.offsetTop - box.clientHeight / 3;
  }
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
  // Chrome records from the system default mic; naming it shows at once if that's the webcam and not the headset.
  ui.mic.textContent = `Microphone: ${stream.getAudioTracks()[0]?.label || 'unnamed'}`;
  ctx = new AudioContext();
  await ctx.audioWorklet.addModule(URL.createObjectURL(new Blob([WORKLET], { type: 'text/javascript' })));
  navigator.storage?.persist?.(); // ask the browser not to evict recordings under storage pressure
}

// While the mic starts, nothing may redraw the page into a state that allows a second start.
async function start() {
  starting = true;
  try {
    await begin();
  } finally {
    starting = false;
    render();
  }
}

async function begin() {
  ui.record.disabled = true;
  ui.recordLabel.textContent = 'Starting…';
  say('');
  try {
    await openMic();
    await ctx.resume();
  } catch (err) {
    ui.recordLabel.textContent = 'Record';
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
    ui.recordLabel.textContent = 'Record';
    render();
    say(MSG.noAudio);
    return;
  }
  capture = { source, node, chunks, startedAt: performance.now(), timer: setTimeout(() => stop(), MAX_SECONDS * 1000) };
  ui.recordLabel.textContent = 'Stop';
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
  ui.recordLabel.textContent = 'Record';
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
    const at = pos;
    const sentence = SENTENCES[at];
    const wav = encodeWav(floatTo16(await resample(samples, rate)), TARGET_RATE);
    const take = { id: sentence.id, text: sentence.text, split: sentence.split, wav, recordedAt: new Date().toISOString(), exported: false };
    if (await commit([take])) {
      pos = nextUnrecorded(SENTENCES, new Set(takes.keys()), at);
      say(MSG.saved);
    }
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

// Keys for a PC: Space = Record/Stop, arrows = Back/Next, P = Play. Each acts only when its button is enabled.
const press = (button) => { if (!button.disabled) button.click(); };
document.addEventListener('keydown', (e) => {
  if (e.ctrlKey || e.altKey || e.metaKey) return;
  if (e.code === 'Space') {
    e.preventDefault(); // Space always means Record, never "press the focused button"
    if (!e.repeat) press(ui.record); // holding the key down must not stop the take it started
  } else if (e.code === 'ArrowRight') {
    e.preventDefault();
    press(ui.next);
  } else if (e.code === 'ArrowLeft') {
    e.preventDefault();
    press(ui.back);
  } else if (e.code === 'KeyP') {
    press(ui.play);
  }
});
// A focused button is pressed on Space keyup, so cancel that too.
document.addEventListener('keyup', (e) => { if (e.code === 'Space') e.preventDefault(); });

try {
  db = await openDb();
  takes = new Map((await loadTakes()).map((t) => [t.id, t]));
} catch {
  say(MSG.noStorage);
}
pos = firstUnrecorded(SENTENCES, new Set(takes.keys()));
render();
