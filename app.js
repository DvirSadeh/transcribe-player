// Transcribe Player — main UI + audio graph. No build step; ES modules.
import { dbGet, dbPut, dbDel, dbAll, dbKeys, dbClear } from './db.js';
import { initYouTube } from './youtube.js';

const $ = (id) => document.getElementById(id);
export const fmt = (t, dec = 3) => {
  if (!isFinite(t) || t < 0) t = 0;
  const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = t % 60;
  let ss = s.toFixed(dec); if (parseFloat(ss) >= 60) ss = (60 - Math.pow(10, -dec)).toFixed(dec);
  if (s < 10) ss = '0' + ss;
  return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + ss;
};
export const parseTime = (str) => {
  if (str == null) return NaN;
  str = String(str).trim().replace(',', '.'); if (!str) return NaN;
  const parts = str.split(':').map(Number);
  if (parts.some(isNaN)) return NaN;
  return parts.reduce((acc, v) => acc * 60 + v, 0);
};
let toastT;
export function toast(msg, ms = 2200) {
  const el = $('toast'); el.textContent = msg; el.hidden = false;
  clearTimeout(toastT); toastT = setTimeout(() => (el.hidden = true), ms);
}
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const sliderToFreq = (v) => 20 * Math.pow(1000, v / 1000);
const freqToSlider = (f) => Math.round(1000 * Math.log(f / 20) / Math.log(1000));
const fmtHz = (f) => (f >= 1000 ? (f / 1000).toFixed(f >= 10000 ? 1 : 2) + ' kHz' : Math.round(f) + ' Hz');

// ---------------- prefs (global, localStorage) ----------------
const prefs = Object.assign({ jump: 5, follow: true, keepalive: /Android|iPhone|iPad/i.test(navigator.userAgent) }, JSON.parse(localStorage.getItem('tp-prefs') || '{}'));
const savePrefs = () => localStorage.setItem('tp-prefs', JSON.stringify(prefs));

const num = (v, d, lo, hi) => (typeof v === 'number' && isFinite(v) ? clamp(v, lo, hi) : d);
function sanitizeSettings(s) {
  const d = defaults();
  s.speed = num(s.speed, 1, 0.25, 2); s.semi = Math.round(num(s.semi, 0, -12, 12)); s.cents = Math.round(num(s.cents, 0, -100, 100));
  s.vol = num(s.vol, 1, 0, 4); s.gap = num(s.gap, 0, 0, 10);
  for (const k of ['hp', 'lp', 'focus']) { s[k] = Object.assign({}, d[k], s[k] || {}); s[k].on = !!s[k].on; s[k].f = num(s[k].f, d[k].f, 20, 20000); }
  s.focus.q = num(s.focus.q, 2, 0.3, 12);
  s.eq = Array.isArray(s.eq) && s.eq.length === 5 ? s.eq.map((g) => num(g, 0, -12, 12)) : [0, 0, 0, 0, 0];
  if (!['stereo', 'mono', 'left', 'right', 'karaoke'].includes(s.ch)) s.ch = 'stereo';
  s.a = num(s.a, 0, 0, 1e7); s.b = num(s.b, 0, 0, 1e7); s.pos = num(s.pos, 0, 0, 1e7);
  s.ladder = Object.assign({}, d.ladder, s.ladder || {});
  if (!Array.isArray(s.markers)) s.markers = [];
  return s;
}

// ---------------- per-file state ----------------
const EQ_BANDS = [{ f: 80, type: 'lowshelf', label: '80' }, { f: 250, type: 'peaking', label: '250' }, { f: 1000, type: 'peaking', label: '1k' }, { f: 3000, type: 'peaking', label: '3k' }, { f: 8000, type: 'highshelf', label: '8k' }];
const defaults = () => ({
  a: 0, b: 0, loopOn: false, gap: 0, clicks: false, ladder: { on: false, step: 0.05, target: 1 },
  speed: 1, semi: 0, cents: 0, markers: [],
  hp: { on: false, f: 80 }, lp: { on: false, f: 8000 }, focus: { on: false, f: 440, q: 2 },
  eq: [0, 0, 0, 0, 0], ch: 'stereo', vol: 1, pos: 0, view: null,
});
let S = defaults();
let fileKey = null, fileName = '', duration = 0, sr = 48000, stereo = true;
let peaks = null; // [{bs, min, max}]

// ---------------- audio graph ----------------
let ctx = null, node = null, N = {}, keepEl = null;
let last = { t: 0, ctxTime: 0, playing: false, speed: 1, gap: false };
let playing = false, seekHold = null;
let fxBypass = false;          // session-only "compare with original" (not saved)
let nanCount = 0;
let chanInfo = { stereo: true, identical: false, leftSilent: false, rightSilent: false };
const audioLog = [];
function logAudio(ev) { audioLog.push({ t: new Date().toISOString(), ev, ctx: ctx ? ctx.state : null, playing }); if (audioLog.length > 60) audioLog.shift(); }
async function resumeCtx(why) {
  if (!ctx || ctx.state === 'running' || ctx.state === 'closed') return;
  try { await ctx.resume(); logAudio('resume-ok:' + why); } catch (e) { logAudio('resume-fail:' + why + ':' + (e && e.name)); }
  updateFxBar();
}

async function ensureCtx() {
  if (ctx) return;
  ctx = new (window.AudioContext || window.webkitAudioContext)({ latencyHint: 'playback' });
  await ctx.audioWorklet.addModule('engine-worklet.js');
  node = new AudioWorkletNode(ctx, 'transcribe-engine', { numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [2] });
  node.port.onmessage = (e) => onEngine(e.data);
  N.hp = ctx.createBiquadFilter(); N.hp.type = 'highpass'; N.hp.Q.value = 0.707;
  N.lp = ctx.createBiquadFilter(); N.lp.type = 'lowpass'; N.lp.Q.value = 0.707;
  N.focus = ctx.createBiquadFilter(); N.focus.type = 'bandpass';
  N.focusGain = ctx.createGain(); // make-up gain for narrow band-pass
  N.eq = EQ_BANDS.map((b) => { const f = ctx.createBiquadFilter(); f.type = b.type; f.frequency.value = b.f; f.Q.value = 1.0; f.gain.value = 0; return f; });
  N.vol = ctx.createGain();
  N.limiter = ctx.createDynamicsCompressor();
  N.limiter.threshold.value = -2; N.limiter.knee.value = 0; N.limiter.ratio.value = 20; N.limiter.attack.value = 0.002; N.limiter.release.value = 0.15;
  // NaN guard (AudioWorklet) after the filters/EQ/limiter
  N.guard = new AudioWorkletNode(ctx, 'nan-guard', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [2] });
  N.guard.port.onmessage = (e) => { if (e.data && e.data.type === 'nan') { nanCount += e.data.count; logAudio('nan-guard:' + e.data.count); } };
  N.analyser = ctx.createAnalyser(); N.analyser.fftSize = 16384; N.analyser.smoothingTimeConstant = 0.5;
  N.analyser.connect(ctx.destination);
  ctx.onstatechange = () => { logAudio('ctx:' + ctx.state); if (playing && ctx.state !== 'running' && ctx.state !== 'closed') resumeCtx('statechange'); updateFxBar(); };
  connectChain();
}
function connectChain() {
  if (!ctx) return;
  const all = [node, N.hp, N.lp, N.focus, N.focusGain, ...N.eq, N.vol, N.limiter, N.guard];
  all.forEach((n) => { try { n.disconnect(); } catch (e) {} });
  const chain = [node];
  if (!fxBypass) {
    if (S.hp.on) chain.push(N.hp);
    if (S.lp.on) chain.push(N.lp);
    if (S.focus.on) chain.push(N.focus, N.focusGain);
  }
  if (!fxBypass) chain.push(...N.eq);
  chain.push(N.vol, N.limiter, N.guard, N.analyser);
  for (let i = 0; i < chain.length - 1; i++) chain[i].connect(chain[i + 1]);
  window.__tp && (window.__tp.chain = chain.map((n) => n === node ? 'engine' : (n.type || n.constructor.name)));
}
function applyFilters() {
  if (!ctx) return;
  const t = ctx.currentTime;
  N.hp.frequency.setTargetAtTime(S.hp.f, t, 0.02);
  N.lp.frequency.setTargetAtTime(S.lp.f, t, 0.02);
  N.focus.frequency.setTargetAtTime(S.focus.f, t, 0.02);
  N.focus.Q.setTargetAtTime(S.focus.q, t, 0.02);
  N.focusGain.gain.setTargetAtTime(clamp(Math.sqrt(S.focus.q) * 1.4, 1, 5), t, 0.02);
  N.eq.forEach((f, i) => f.gain.setTargetAtTime(S.eq[i], t, 0.02));
  N.vol.gain.setTargetAtTime(S.vol, t, 0.02);
}
const pitchFactor = () => Math.pow(2, (S.semi * 100 + S.cents) / 1200);
function sendParams() { node && node.port.postMessage({ type: 'params', speed: S.speed, pitch: pitchFactor() }); }
function sendLoop(resetCount) { node && node.port.postMessage({ type: 'loop', loop: { on: S.loopOn && loopValid(), a: S.a, b: S.b, gap: S.gap, clicks: S.clicks }, resetCount }); }
function sendLadder() { node && node.port.postMessage({ type: 'ladder', ladder: S.ladder }); }
function sendCh() { node && node.port.postMessage({ type: 'ch', mode: fxBypass ? 'stereo' : S.ch }); }
const loopValid = () => S.b > S.a + 0.005;

function onEngine(m) {
  if (m.type === 'pos') {
    last = { t: m.t, ctxTime: m.ctxTime, playing: m.playing, speed: m.speed, gap: m.gap };
  } else if (m.type === 'looped') {
    const el = $('loopCount'); el.hidden = false; el.textContent = '×' + m.count;
  } else if (m.type === 'speed') {
    S.speed = m.speed; updateSpeedUI(); saveSoon();
  } else if (m.type === 'nan') {
    nanCount += m.count; logAudio('engine-nan:' + m.count);
  } else if (m.type === 'ended') {
    setPlaying(false);
  }
}
function getPos() {
  if (!ctx) return S.pos;
  if (last.gap) return last.t;
  let t = last.t;
  if (playing && last.playing) {
    const lat = (ctx.outputLatency || 0) + (ctx.baseLatency || 0);
    t += Math.max(0, ctx.currentTime - last.ctxTime) * last.speed - lat * last.speed;
    if (S.loopOn && loopValid() && last.t >= S.a && last.t <= S.b + 0.05) t = clamp(t, S.a, S.b);
    if (seekHold && ctx.currentTime < seekHold.until) t = Math.max(t, seekHold.t); // don't show pre-seek latency
  }
  return clamp(t, 0, duration);
}

// keep-alive media element: lets Android show media-session (headset / lock-screen) controls
function makeSilentWav(sec = 10, rate = 8000) {
  const n = sec * rate, buf = new ArrayBuffer(44 + n), v = new DataView(buf);
  const w = (o, s) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  w(0, 'RIFF'); v.setUint32(4, 36 + n, true); w(8, 'WAVE'); w(12, 'fmt '); v.setUint32(16, 16, true);
  v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, rate, true); v.setUint32(28, rate, true);
  v.setUint16(32, 1, true); v.setUint16(34, 8, true); w(36, 'data'); v.setUint32(40, n, true);
  new Uint8Array(buf, 44).fill(128);
  return URL.createObjectURL(new Blob([buf], { type: 'audio/wav' }));
}
function keepAlive(on) {
  if (!prefs.keepalive) { keepEl && keepEl.pause(); return; }
  if (!keepEl) { keepEl = new Audio(makeSilentWav()); keepEl.loop = true; keepEl.setAttribute('playsinline', ''); }
  if (on) keepEl.play().catch(() => {}); else keepEl.pause();
}

async function play() {
  if (!duration) return;
  await ensureCtx(); await resumeCtx('play');
  if (S.loopOn && loopValid()) { const p = getPos(); if (p < S.a || p >= S.b) seek(S.a); }
  node.port.postMessage({ type: 'play' });
  last = { ...last, ctxTime: ctx.currentTime, playing: true };
  setPlaying(true); keepAlive(true);
}
function pause() {
  if (!node) return;
  S.pos = getPos();
  node.port.postMessage({ type: 'pause' });
  setPlaying(false); keepAlive(false); saveSoon();
}
const togglePlay = () => (playing ? pause() : play());
function setPlaying(p) {
  playing = p; $('playBtn').textContent = p ? '❚❚' : '▶';
  if ('mediaSession' in navigator) navigator.mediaSession.playbackState = p ? 'playing' : 'paused';
  if (!p) keepAlive(false);
}
function seek(t) {
  t = clamp(t, 0, duration);
  S.pos = t;
  if (node) {
    node.port.postMessage({ type: 'seek', t }); last = { t, ctxTime: ctx.currentTime, playing, speed: S.speed, gap: false };
    seekHold = { t, until: ctx.currentTime + (ctx.outputLatency || 0) + (ctx.baseLatency || 0) + 0.06 };
  }
  ensureVisible(t, true);
  saveSoon();
}
const jump = (d) => seek(getPos() + d);

// ---------------- file loading ----------------
async function loadFile(file) {
  try {
    $('openPane').querySelector('.file-label').textContent = '⏳ טוען…';
    if (playing) pause();
    await ensureCtx();
    const ab = await file.arrayBuffer();
    const buf = await ctx.decodeAudioData(ab);
    sr = buf.sampleRate; duration = buf.duration; stereo = buf.numberOfChannels > 1;
    const L = new Float32Array(buf.getChannelData(0));
    const R = stereo ? new Float32Array(buf.getChannelData(1)) : null;
    chanInfo = analyzeChannels(L, R);
    peaks = buildPeaks(L, R);
    node.port.postMessage({ type: 'load', L, R }, R ? [L.buffer, R.buffer] : [L.buffer]);
    fileName = file.name || 'audio'; fileKey = fileName + '|' + (file.size || ab.byteLength);
    const saved = await dbGet('settings', fileKey).catch(() => null);
    S = sanitizeSettings(Object.assign(defaults(), saved || {}));
    S.markers = S.markers || []; fxBypass = false;
    showPlayer();
    applyAll();
    seek(clamp(S.pos || 0, 0, duration));
    if (!S.view) fitView(); else view = S.view;
    rememberRecent(file).catch(() => {});
    setupMediaSession();
    if (!stereo) toast('קובץ מונו: אפשרויות הערוצים לא ישפיעו');
    window.__tp.loaded = true;
  } catch (e) {
    console.error(e);
    toast('לא הצלחתי לפתוח את הקובץ: ' + (e.message || e), 5000);
  } finally {
    $('openPane').querySelector('.file-label').innerHTML = '<input type="file" id="fileInput" accept="audio/*,video/*,.mp3,.wav,.m4a,.aac,.ogg,.oga,.opus,.flac,.webm,.mp4" hidden>📂 פתח קובץ אודיו';
    bindFileInput();
  }
}
function buildPeaks(L, R) {
  const n = L.length, bs0 = 16, nb = Math.ceil(n / bs0);
  const mn = new Float32Array(nb), mx = new Float32Array(nb);
  for (let b = 0; b < nb; b++) {
    let lo = 1, hi = -1; const e = Math.min(n, (b + 1) * bs0);
    for (let i = b * bs0; i < e; i++) { const v = L[i]; if (v < lo) lo = v; if (v > hi) hi = v; if (R) { const w = R[i]; if (w < lo) lo = w; if (w > hi) hi = w; } }
    mn[b] = lo; mx[b] = hi;
  }
  const levels = [{ bs: bs0, min: mn, max: mx }];
  while (levels[levels.length - 1].min.length > 64) {
    const p = levels[levels.length - 1], m = Math.ceil(p.min.length / 4);
    const a = new Float32Array(m), z = new Float32Array(m);
    for (let i = 0; i < m; i++) { let lo = 1, hi = -1; for (let j = i * 4; j < Math.min(p.min.length, i * 4 + 4); j++) { if (p.min[j] < lo) lo = p.min[j]; if (p.max[j] > hi) hi = p.max[j]; } a[i] = lo; z[i] = hi; }
    levels.push({ bs: p.bs * 4, min: a, max: z });
  }
  return levels;
}
async function rememberRecent(file) {
  if (!(file instanceof Blob) || file.size > 200e6) return;
  await dbPut('files', fileKey, { key: fileKey, name: fileName, size: file.size, type: file.type, blob: file, ts: Date.now() });
  const all = (await dbAll('files')).sort((x, y) => y.ts - x.ts);
  for (const f of all.slice(6)) await dbDel('files', f.key);
}
async function showRecent() {
  const all = (await dbAll('files').catch(() => [])).sort((x, y) => y.ts - x.ts);
  $('recentWrap').hidden = !all.length;
  const ul = $('recentList'); ul.innerHTML = '';
  for (const f of all) {
    const li = document.createElement('li');
    const b = document.createElement('button'); b.className = 'grow'; b.style.textAlign = 'start'; b.textContent = '🎵 ' + f.name;
    b.onclick = () => loadFile(new File([f.blob], f.name, { type: f.type }));
    const sz = document.createElement('span'); sz.className = 'muted small'; sz.textContent = (f.size / 1e6).toFixed(1) + 'MB';
    const del = document.createElement('button'); del.textContent = '✕'; del.setAttribute('aria-label', 'הסר');
    del.onclick = async () => { await dbDel('files', f.key); showRecent(); };
    li.append(b, sz, del); ul.append(li);
  }
}
function showPlayer() {
  $('openPane').hidden = true; $('player').hidden = false; $('transport').hidden = false;
  $('fileName').textContent = fileName; $('durTime').textContent = fmt(duration, 1);
  document.title = fileName + ' · נגן תמלול';
  requestAnimationFrame(resizeCanvases);
}
function showOpen() {
  if (playing) pause();
  $('openPane').hidden = false; $('player').hidden = true; $('transport').hidden = true; showRecent();
}

// ---------------- persistence ----------------
let saveT;
function saveSoon() {
  if (!fileKey) return;
  clearTimeout(saveT);
  saveT = setTimeout(() => { S.view = view; dbPut('settings', fileKey, JSON.parse(JSON.stringify(S))).catch(() => {}); }, 300);
}
window.addEventListener('pagehide', () => { if (fileKey) { S.pos = getPos(); S.view = view; dbPut('settings', fileKey, JSON.parse(JSON.stringify(S))); } });
document.addEventListener('visibilitychange', () => {
  if (document.hidden) { if (fileKey) { S.pos = getPos(); saveSoon(); } logAudio('hidden'); }
  else { logAudio('visible'); if (playing) resumeCtx('visible'); updateFxBar(); }
});
// any user gesture is a chance to resume a suspended/interrupted context
for (const ev of ['pointerdown', 'touchend', 'keydown']) document.addEventListener(ev, () => { if (ctx && ctx.state !== 'running') resumeCtx(ev); }, { passive: true, capture: true });
window.addEventListener('focus', () => { if (playing) resumeCtx('focus'); });

// ---------------- apply state to UI + engine ----------------
function applyAll() {
  updateSpeedUI(); updatePitchUI(); updateLoopUI(); updateFilterUI(); updateMarkers(); updateJumpUI();
  $('loopCount').hidden = true;
  sendParams(); sendLoop(true); sendLadder(); sendCh(); connectChain(); applyFilters();
}
function setSpeed(v) {
  S.speed = Math.round(clamp(v, 0.25, 2) * 100) / 100;
  updateSpeedUI(); sendParams(); saveSoon();
}
function updateSpeedUI() {
  const p = Math.round(S.speed * 100);
  $('speedVal').textContent = p + '%'; $('speedSum').textContent = p + '%'; $('speedRange').value = p;
  document.querySelectorAll('#speedPresets .chip').forEach((c) => c.classList.toggle('on', +c.dataset.v === p));
}
function setPitch(semi, cents) {
  S.semi = clamp(Math.round(semi), -12, 12); S.cents = clamp(Math.round(cents), -100, 100);
  updatePitchUI(); sendParams(); saveSoon();
}
function updatePitchUI() {
  const s = (S.semi > 0 ? '+' : '') + S.semi;
  $('semiVal').textContent = s; $('semiRange').value = S.semi; $('centsRange').value = S.cents;
  $('centsVal').textContent = (S.cents > 0 ? '+' : '') + S.cents + '¢';
  $('pitchSum').textContent = s + (S.cents ? ' ' + (S.cents > 0 ? '+' : '') + S.cents + '¢' : '');
}
function setPoint(which, t, opts = {}) {
  t = Math.round(clamp(t, 0, duration) * 1000) / 1000;
  if (which === 'a') {
    S.a = t;
    if (S.b <= S.a && !opts.drag) { const len = 4; S.b = Math.min(duration, S.a + len); }
    if (opts.drag && S.b > 0 && S.a > S.b - 0.01) S.a = Math.max(0, S.b - 0.01);
  } else {
    S.b = t;
    if (S.b <= S.a && !opts.drag) { const old = S.a; S.a = S.b; S.b = old > S.b ? old : Math.min(duration, S.b + 4); }
    if (opts.drag && S.b < S.a + 0.01) S.b = Math.min(duration, S.a + 0.01);
  }
  updateLoopUI(); sendLoop(false); saveSoon();
}
function setLoopOn(on) {
  if (on && !loopValid()) { toast('קבע קודם נקודות A ו-B'); on = false; }
  S.loopOn = on; updateLoopUI(); sendLoop(true); $('loopCount').hidden = true; saveSoon();
  if (on) { const p = getPos(); if (p < S.a || p >= S.b) seek(S.a); }
}
function updateLoopUI() {
  $('aVal').value = fmt(S.a); $('bVal').value = loopValid() ? fmt(S.b) : '—';
  const on = S.loopOn && loopValid();
  $('loopToggle').setAttribute('aria-pressed', on); $('loopToggle').textContent = on ? 'לופ פעיל' : 'לופ כבוי';
  $('loopQuick').classList.toggle('on', on);
  $('gapSel').value = String(S.gap); $('clicks').checked = S.clicks;
  $('ladderOn').checked = S.ladder.on; $('ladderStep').value = String(S.ladder.step); $('ladderTarget').value = String(S.ladder.target);
}
function updateFilterUI() {
  $('hpOn').checked = S.hp.on; $('hpFreq').value = freqToSlider(S.hp.f); $('hpVal').textContent = fmtHz(S.hp.f);
  $('lpOn').checked = S.lp.on; $('lpFreq').value = freqToSlider(S.lp.f); $('lpVal').textContent = fmtHz(S.lp.f);
  $('focusOn').checked = S.focus.on; $('focusFreq').value = freqToSlider(S.focus.f); $('focusVal').textContent = fmtHz(S.focus.f) + ' · ' + noteName(S.focus.f);
  $('focusQ').value = S.focus.q; $('qVal').textContent = (+S.focus.q).toFixed(1);
  EQ_BANDS.forEach((b, i) => { $('eq' + i).value = S.eq[i]; $('eqv' + i).textContent = (S.eq[i] > 0 ? '+' : '') + S.eq[i]; });
  document.querySelectorAll('#chSeg button').forEach((b) => b.classList.toggle('on', b.dataset.v === S.ch));
  $('vol').value = Math.round(S.vol * 100); $('volVal').textContent = Math.round(S.vol * 100) + '%';
  const act = activeFx();
  $('eqSum').textContent = act.map((a) => a.label).join(' · ');
  updateFxBar();
}
// ---- "filters active" badge -------------------------------------------------
const CH_NAMES = { mono: 'מונו', left: 'ערוץ שמאל בלבד', right: 'ערוץ ימין בלבד', karaoke: 'ביטול מרכז' };
function analyzeChannels(L, R) {
  const info = { stereo: !!R, identical: false, leftSilent: false, rightSilent: false };
  if (!R) { info.identical = true; return info; }
  const n = L.length, step = Math.max(1, Math.floor(n / 200000));
  let el = 0, er = 0, ed = 0;
  for (let i = 0; i < n; i += step) { el += L[i] * L[i]; er += R[i] * R[i]; const d = L[i] - R[i]; ed += d * d; }
  info.identical = ed < 1e-6 * Math.max(el, er, 1e-12);
  info.leftSilent = el < 1e-6 * er; info.rightSilent = er < 1e-6 * el;
  return info;
}
function activeFx() {
  const a = [];
  if (S.hp.on) a.push({ k: 'hp', label: 'High-pass ' + fmtHz(S.hp.f) });
  if (S.lp.on) a.push({ k: 'lp', label: 'Low-pass ' + fmtHz(S.lp.f) });
  if (S.focus.on) a.push({ k: 'focus', label: 'פוקוס ' + fmtHz(S.focus.f) });
  const eqOn = S.eq.map((g, i) => g ? `${EQ_BANDS[i].label}Hz ${g > 0 ? '+' : ''}${g}dB` : null).filter(Boolean);
  if (eqOn.length) a.push({ k: 'eq', label: 'EQ ' + eqOn.join(', ') });
  if (S.ch !== 'stereo') a.push({ k: 'ch', label: CH_NAMES[S.ch] || S.ch });
  if (Math.abs(S.vol - 1) > 1e-3) a.push({ k: 'vol', label: 'עוצמה ' + Math.round(S.vol * 100) + '%' });
  return a;
}
function silenceWarnings() {
  const w = [];
  if (!fxBypass) {
    if (S.hp.on && S.lp.on && S.hp.f >= S.lp.f * 0.9) w.push('High-pass ו-Low-pass חופפים – כמעט לא עובר צליל');
    if (S.vol === 0) w.push('העוצמה על 0%');
    if (chanInfo.identical && S.ch === 'karaoke') w.push('ביטול מרכז על הקלטה שהערוצים בה זהים = שקט');
    if (chanInfo.rightSilent && S.ch === 'right') w.push('ערוץ ימין ריק בקובץ הזה');
    if (chanInfo.leftSilent && S.ch === 'left') w.push('ערוץ שמאל ריק בקובץ הזה');
  }
  if (ctx && ctx.state !== 'running' && playing) w.push(ctx.state === 'interrupted' ? 'השמע הופסק ע"י המערכת – גע במסך' : 'מנוע השמע מושהה – גע במסך');
  return w;
}
function updateFxBar() {
  const bar = $('fxBar'); if (!bar) return;
  const act = activeFx();
  const warn = silenceWarnings();
  bar.hidden = !act.length && !warn.length;
  bar.classList.toggle('bypassed', fxBypass && act.length > 0);
  let txt = '';
  if (act.length) txt = (fxBypass ? 'מסננים בעקיפה (שומע מקור): ' : 'מסננים פעילים: ') + act.map((a) => a.label).join(' · ');
  if (warn.length) txt += (txt ? ' — ' : '') + '⚠️ ' + warn.join(' · ');
  $('fxText').textContent = txt;
  $('fxBypass').hidden = !act.length; $('fxReset').hidden = !act.length;
  $('fxBypass').setAttribute('aria-pressed', fxBypass);
  $('fxBypass').textContent = fxBypass ? 'חזור למסננים' : 'השווה למקור';
}
function setFxBypass(on) {
  fxBypass = !!on; connectChain(); sendCh(); updateFxBar();
  toast(fxBypass ? 'שומע את המקור (המסננים נשמרו)' : 'המסננים פעילים שוב', 1500);
}
function resetFilters() {
  S.eq = [0, 0, 0, 0, 0]; S.hp.on = S.lp.on = S.focus.on = false; S.vol = 1; S.ch = 'stereo'; fxBypass = false;
  sendCh(); connectChain(); applyFilters(); updateFilterUI(); saveSoon();
  toast('המסננים והאקולייזר אופסו', 1500);
}
function updateJumpUI() {
  const j = prefs.jump;
  document.querySelectorAll('#jumpChips .chip').forEach((c) => c.classList.toggle('on', +c.dataset.v === j));
  const lbl = (j < 1 ? j : +j.toFixed(2)) + 's';
  $('backLbl').textContent = lbl; $('fwdLbl').textContent = lbl; $('jumpSum').textContent = lbl;
  document.querySelectorAll('.jl').forEach((e) => (e.textContent = lbl));
}
function updateMarkers() {
  S.markers.sort((x, y) => x.t - y.t);
  const ul = $('markList'); ul.innerHTML = '';
  $('markSum').textContent = S.markers.length ? S.markers.length : '';
  S.markers.forEach((mk, i) => {
    const li = document.createElement('li');
    const go = document.createElement('button'); go.className = 'grow'; go.style.textAlign = 'start';
    go.innerHTML = `<b>${i + 1}.</b> `; go.append(document.createTextNode(mk.name));
    go.onclick = () => seek(mk.t);
    const tm = document.createElement('span'); tm.className = 'muted small'; tm.dir = 'ltr'; tm.textContent = fmt(mk.t, 2);
    const la = document.createElement('button'); la.textContent = 'A'; la.title = 'קבע A כאן'; la.onclick = () => setPoint('a', mk.t);
    const lb = document.createElement('button'); lb.textContent = 'B'; lb.title = 'קבע B כאן'; lb.onclick = () => setPoint('b', mk.t);
    const ren = document.createElement('button'); ren.textContent = '✎'; ren.setAttribute('aria-label', 'שנה שם');
    ren.onclick = () => { const n = prompt('שם הסימניה', mk.name); if (n != null && n.trim()) { mk.name = n.trim(); updateMarkers(); saveSoon(); } };
    const del = document.createElement('button'); del.textContent = '✕'; del.setAttribute('aria-label', 'מחק');
    del.onclick = () => { S.markers.splice(i, 1); updateMarkers(); saveSoon(); };
    li.append(go, tm, la, lb, ren, del); ul.append(li);
  });
}
function addMarker(t = getPos()) {
  S.markers.push({ t: Math.round(t * 1000) / 1000, name: 'סימניה ' + (S.markers.length + 1) });
  updateMarkers(); saveSoon(); toast('נוספה סימניה ב-' + fmt(t, 2));
}

// ---------------- waveform view ----------------
let view = { start: 0, pps: 50 };
const wave = $('wave'), ov = $('overview');
let W = 0, H = 0, dpr = 1, lastUserPan = 0;
function resizeCanvases() {
  dpr = window.devicePixelRatio || 1;
  for (const c of [wave, ov, $('spec')]) { const r = c.getBoundingClientRect(); c.width = Math.max(1, Math.round(r.width * dpr)); c.height = Math.max(1, Math.round(r.height * dpr)); }
  W = wave.getBoundingClientRect().width; H = wave.getBoundingClientRect().height;
  clampView();
}
window.addEventListener('resize', resizeCanvases);
const minPps = () => (W && duration ? W / duration : 1);
const maxPps = () => Math.max(minPps(), 3000);
function clampView() {
  if (!duration || !W) return;
  view.pps = clamp(view.pps, minPps(), maxPps());
  view.start = clamp(view.start, 0, Math.max(0, duration - W / view.pps));
}
function fitView() { view.pps = minPps(); view.start = 0; clampView(); saveSoon(); }
function zoomAt(factor, cx = W / 2) {
  const tc = view.start + cx / view.pps;
  view.pps *= factor; clampView(); view.start = tc - cx / view.pps; clampView(); lastUserPan = performance.now(); saveSoon();
}
function zoomToLoop() {
  if (!loopValid()) return toast('אין לופ');
  const len = S.b - S.a; view.pps = W / (len * 1.2); clampView(); view.start = S.a - len * 0.1; clampView(); saveSoon();
}
function ensureVisible(t, force) {
  if (!W) return;
  const vd = W / view.pps;
  if (t < view.start || t > view.start + vd * 0.92) {
    if (!force && (!prefs.follow || performance.now() - lastUserPan < 2500)) return;
    view.start = t - vd * 0.08; clampView();
  }
}
const timeAtX = (x) => view.start + x / view.pps;
const xAtTime = (t) => (t - view.start) * view.pps;

function drawWave() {
  const g = wave.getContext('2d'); const w = wave.width, h = wave.height;
  g.setTransform(1, 0, 0, 1, 0, 0); g.fillStyle = '#0a0d12'; g.fillRect(0, 0, w, h);
  if (!peaks) return;
  g.scale(dpr, dpr);
  const ruler = 16, mid = ruler + (H - ruler) / 2, amp = (H - ruler) / 2 - 2;
  // loop region
  if (loopValid()) {
    const xa = xAtTime(S.a), xb = xAtTime(S.b);
    g.fillStyle = S.loopOn ? 'rgba(79,195,247,.18)' : 'rgba(150,160,180,.10)'; g.fillRect(xa, 0, xb - xa, H);
  }
  // ruler
  g.fillStyle = '#121822'; g.fillRect(0, 0, W, ruler);
  const vd = W / view.pps; const steps = [0.01, 0.02, 0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600];
  const step = steps.find((s) => s * view.pps >= 70) || 600;
  g.fillStyle = '#7f8ba0'; g.font = '10px system-ui'; g.textBaseline = 'top'; g.strokeStyle = '#2a3343'; g.lineWidth = 1;
  for (let t = Math.ceil(view.start / step) * step; t < view.start + vd; t += step) {
    const x = Math.round(xAtTime(t)) + 0.5; g.beginPath(); g.moveTo(x, ruler - 5); g.lineTo(x, H); g.stroke();
    g.fillText(fmt(t, step < 0.1 ? 2 : step < 1 ? 1 : 0).replace(/^0:/, step < 60 ? '0:' : '0:'), x + 2, 2);
  }
  // peaks
  const spp = sr / view.pps;
  let lv = peaks[0]; for (const l of peaks) if (l.bs <= spp) lv = l;
  const loopOn = loopValid();
  for (let x = 0; x < W; x++) {
    const t0 = view.start + x / view.pps; if (t0 > duration) break;
    const b0 = Math.floor((t0 * sr) / lv.bs), b1 = Math.max(b0 + 1, Math.floor(((t0 + 1 / view.pps) * sr) / lv.bs));
    let lo = 1, hi = -1;
    for (let b = b0; b < b1 && b < lv.min.length; b++) { if (lv.min[b] < lo) lo = lv.min[b]; if (lv.max[b] > hi) hi = lv.max[b]; }
    if (hi < lo) continue;
    const inLoop = loopOn && t0 >= S.a && t0 <= S.b;
    g.fillStyle = inLoop ? '#7fd3fb' : '#4a7fa8';
    const y0 = mid - hi * amp, y1 = mid - lo * amp;
    g.fillRect(x, y0, 1, Math.max(1, y1 - y0));
  }
  // markers
  g.font = '11px system-ui';
  S.markers.forEach((mk, i) => {
    const x = xAtTime(mk.t); if (x < -40 || x > W + 4) return;
    g.strokeStyle = '#ffb74d'; g.setLineDash([3, 3]); g.beginPath(); g.moveTo(x + 0.5, ruler); g.lineTo(x + 0.5, H); g.stroke(); g.setLineDash([]);
    g.fillStyle = '#ffb74d'; g.fillText(mk.name.slice(0, 16), x + 3, H - 34);
  });
  // A/B handles
  const handle = (t, col, label, right) => {
    const x = xAtTime(t); if (x < -30 || x > W + 30) return;
    g.fillStyle = col; g.fillRect(x - 1, ruler, 2, H - ruler);
    const fw = 22, fy = ruler + 2, fx = right ? x - fw : x;
    g.beginPath(); g.roundRect ? g.roundRect(fx, fy, fw, 22, 4) : g.rect(fx, fy, fw, 22); g.fill();
    g.fillStyle = '#000'; g.font = 'bold 13px system-ui'; g.fillText(label, fx + 6, fy + 5);
    g.fillStyle = col; g.beginPath(); g.roundRect ? g.roundRect(fx, H - 26, fw, 22, 4) : g.rect(fx, H - 26, fw, 22); g.fill();
    g.fillStyle = 'rgba(0,0,0,.55)'; for (let k = 0; k < 3; k++) g.fillRect(fx + 6 + k * 4, H - 21, 2, 12);
  };
  if (loopValid() || S.a > 0) handle(S.a, '#66bb6a', 'A', true);
  if (loopValid()) handle(S.b, '#ef5350', 'B', false);
  // playhead
  const px = xAtTime(getPos());
  if (px >= -2 && px <= W + 2) { g.fillStyle = '#fff'; g.fillRect(px - 1, 0, 2, H); g.beginPath(); g.moveTo(px - 6, 0); g.lineTo(px + 6, 0); g.lineTo(px, 8); g.fill(); }
}
function drawOverview() {
  const g = ov.getContext('2d'); const w = ov.width, h = ov.height;
  g.setTransform(1, 0, 0, 1, 0, 0); g.fillStyle = '#0d1118'; g.fillRect(0, 0, w, h);
  if (!peaks || !duration) return;
  g.scale(dpr, dpr); const OW = w / dpr, OH = h / dpr, pps = OW / duration, spp = sr / pps;
  let lv = peaks[0]; for (const l of peaks) if (l.bs <= spp) lv = l;
  g.fillStyle = '#3a5f80';
  for (let x = 0; x < OW; x++) {
    const b0 = Math.floor((x / pps) * sr / lv.bs), b1 = Math.max(b0 + 1, Math.floor(((x + 1) / pps) * sr / lv.bs));
    let hi = 0; for (let b = b0; b < b1 && b < lv.max.length; b++) hi = Math.max(hi, lv.max[b], -lv.min[b]);
    g.fillRect(x, OH / 2 - hi * OH / 2, 1, Math.max(1, hi * OH));
  }
  if (loopValid()) { g.fillStyle = 'rgba(79,195,247,.35)'; g.fillRect(S.a * pps, 0, Math.max(2, (S.b - S.a) * pps), OH); }
  g.strokeStyle = '#ffffffaa'; g.lineWidth = 1.5; g.strokeRect(view.start * pps + 0.75, 0.75, Math.max(3, (W / view.pps) * pps) - 1.5, OH - 1.5);
  g.fillStyle = '#ffb74d'; S.markers.forEach((m) => g.fillRect(m.t * pps, 0, 1.5, OH));
  g.fillStyle = '#fff'; g.fillRect(getPos() * pps - 1, 0, 2, OH);
}

// --- waveform gestures (touch events + mouse; no pointer events so touch is never cancelled) ---
let gest = null;
function hitHandle(x) {
  const c = [];
  if (S.a > 0 || loopValid()) c.push(['a', Math.abs(xAtTime(S.a) - x)]);
  if (loopValid()) c.push(['b', Math.abs(xAtTime(S.b) - x)]);
  c.sort((p, q) => p[1] - q[1]);
  if (!c.length || c[0][1] > 26) return null;
  if (c.length === 2 && Math.abs(c[0][1] - c[1][1]) < 2) { // overlapping: pick by side of the line
    return x < xAtTime(S.a) ? 'a' : 'b';
  }
  return c[0][0];
}
const localX = (clientX) => clientX - wave.getBoundingClientRect().left;
function gStart(x, y) {
  const h = hitHandle(x);
  gest = h ? { mode: 'handle', which: h, x0: x } : { mode: 'pending', x0: x, start0: view.start };
}
function gMove(x) {
  if (!gest) return;
  if (gest.mode === 'handle') {
    if (x < 12) { view.start = Math.max(0, view.start - 6 / view.pps); clampView(); }
    if (x > W - 12) { view.start += 6 / view.pps; clampView(); }
    setPoint(gest.which, timeAtX(x), { drag: true });
    return;
  }
  if (gest.mode === 'pending' && Math.abs(x - gest.x0) > 8) gest.mode = 'pan';
  if (gest.mode === 'pan') { view.start = gest.start0 - (x - gest.x0) / view.pps; clampView(); lastUserPan = performance.now(); }
}
function gEnd(x) {
  if (!gest) return;
  if (gest.mode === 'pending') seek(timeAtX(gest.x0));
  if (gest.mode === 'handle') { sendLoop(false); saveSoon(); }
  if (gest.mode === 'pan') saveSoon();
  gest = null;
}
wave.addEventListener('touchstart', (e) => {
  e.preventDefault();
  if (e.touches.length === 2) {
    const [p, q] = e.touches; const cx = localX((p.clientX + q.clientX) / 2);
    gest = { mode: 'pinch', d0: Math.abs(p.clientX - q.clientX) || 1, pps0: view.pps, tc: timeAtX(cx) };
    return;
  }
  if (e.touches.length === 1) gStart(localX(e.touches[0].clientX), 0);
}, { passive: false });
wave.addEventListener('touchmove', (e) => {
  e.preventDefault(); if (!gest) return;
  if (gest.mode === 'pinch' && e.touches.length >= 2) {
    const [p, q] = e.touches; const d = Math.abs(p.clientX - q.clientX) || 1; const cx = localX((p.clientX + q.clientX) / 2);
    view.pps = gest.pps0 * d / gest.d0; clampView(); view.start = gest.tc - cx / view.pps; clampView(); lastUserPan = performance.now();
    return;
  }
  if (e.touches.length === 1) gMove(localX(e.touches[0].clientX));
}, { passive: false });
wave.addEventListener('touchend', (e) => {
  e.preventDefault();
  if (gest && gest.mode === 'pinch') { if (e.touches.length === 0) { gest = null; saveSoon(); } return; }
  const t = e.changedTouches[0]; gEnd(localX(t.clientX));
}, { passive: false });
wave.addEventListener('touchcancel', () => { if (gest && gest.mode === 'handle') sendLoop(false); gest = null; });
wave.addEventListener('mousedown', (e) => {
  if (e.button !== 0) return; gStart(localX(e.clientX), 0);
  const mv = (ev) => gMove(localX(ev.clientX));
  const up = (ev) => { gEnd(localX(ev.clientX)); window.removeEventListener('mousemove', mv); window.removeEventListener('mouseup', up); };
  window.addEventListener('mousemove', mv); window.addEventListener('mouseup', up);
});
wave.addEventListener('mousemove', (e) => { if (!gest) wave.style.cursor = hitHandle(localX(e.clientX)) ? 'ew-resize' : 'pointer'; });
wave.addEventListener('wheel', (e) => {
  e.preventDefault();
  if (Math.abs(e.deltaX) > Math.abs(e.deltaY) || e.shiftKey) { view.start += (e.deltaX || e.deltaY) / view.pps; clampView(); lastUserPan = performance.now(); }
  else zoomAt(Math.pow(1.0015, -e.deltaY), localX(e.clientX));
}, { passive: false });
// overview: tap/drag = scrub & center
function ovSeek(clientX) {
  const r = ov.getBoundingClientRect(); const t = clamp((clientX - r.left) / r.width, 0, 1) * duration;
  seek(t); view.start = t - W / view.pps / 2; clampView();
}
ov.addEventListener('touchstart', (e) => { e.preventDefault(); ovSeek(e.touches[0].clientX); }, { passive: false });
ov.addEventListener('touchmove', (e) => { e.preventDefault(); ovSeek(e.touches[0].clientX); }, { passive: false });
ov.addEventListener('mousedown', (e) => {
  ovSeek(e.clientX); const mv = (ev) => ovSeek(ev.clientX);
  const up = () => { window.removeEventListener('mousemove', mv); window.removeEventListener('mouseup', up); };
  window.addEventListener('mousemove', mv); window.addEventListener('mouseup', up);
});

// ---------------- spectrum + note detection ----------------
const NOTE = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
function noteName(f, withCents) {
  if (!(f > 0)) return '';
  const m = 69 + 12 * Math.log2(f / 440), r = Math.round(m), c = Math.round((m - r) * 100);
  return NOTE[((r % 12) + 12) % 12] + (Math.floor(r / 12) - 1) + (withCents && Math.abs(c) >= 5 ? (c > 0 ? ' +' : ' ') + c + '¢' : '');
}
let specData = null;
function drawSpectrum() {
  if (!$('specPanel').open || !ctx || !N.analyser) return;
  const c = $('spec'), g = c.getContext('2d'), w = c.width, h = c.height;
  const an = N.analyser; if (!specData) specData = new Float32Array(an.frequencyBinCount);
  an.getFloatFrequencyData(specData);
  g.setTransform(1, 0, 0, 1, 0, 0); g.fillStyle = '#0a0d12'; g.fillRect(0, 0, w, h);
  const fmin = 30, fmax = 6000, binHz = ctx.sampleRate / an.fftSize;
  const xOf = (f) => (Math.log(f / fmin) / Math.log(fmax / fmin)) * w;
  // octave grid (C notes)
  g.font = `${10 * dpr}px system-ui`; g.fillStyle = '#55627a';
  for (let o = 1; o <= 8; o++) { const f = 440 * Math.pow(2, (12 * (o + 1) - 69) / 12); if (f < fmin || f > fmax) continue; const x = xOf(f); g.fillRect(x, 0, 1, h); g.fillText('C' + o, x + 2, 10 * dpr); }
  g.beginPath(); g.strokeStyle = '#4fc3f7'; g.lineWidth = 1.5 * dpr;
  const dbMin = -110, dbMax = -20;
  for (let x = 0; x < w; x += 2) {
    const f = fmin * Math.pow(fmax / fmin, x / w); const b = Math.round(f / binHz);
    const db = specData[b] ?? dbMin; const y = h - ((clamp(db, dbMin, dbMax) - dbMin) / (dbMax - dbMin)) * h;
    x ? g.lineTo(x, y) : g.moveTo(x, y);
  }
  g.stroke();
  // peaks
  if (!playing) return;
  const b0 = Math.floor(40 / binHz), b1 = Math.floor(4200 / binHz); const pk = [];
  let mx = -200; for (let b = b0; b < b1; b++) mx = Math.max(mx, specData[b]);
  for (let b = b0 + 1; b < b1; b++) {
    const v = specData[b];
    if (v > mx - 24 && v > -85 && v > specData[b - 1] && v >= specData[b + 1] && v > specData[b - 2] && v >= specData[b + 2]) {
      const a = specData[b - 1], z = specData[b + 1]; const p = 0.5 * (a - z) / (a - 2 * v + z || 1);
      pk.push({ f: (b + p) * binHz, v });
    }
  }
  pk.sort((p, q) => q.v - p.v);
  const seen = new Set(), top = [];
  for (const p of pk) { const n = noteName(p.f); if (seen.has(n)) continue; seen.add(n); top.push(p); if (top.length >= 4) break; }
  g.fillStyle = '#ffb74d';
  top.forEach((p) => { const x = xOf(p.f); g.fillRect(x - 1, 0, 2, h); g.fillText(noteName(p.f), x + 3, h - 4 * dpr); });
  const low = top.length ? top.reduce((p, q) => (q.f < p.f ? q : p)) : null;
  $('notesOut').textContent = top.length ? top.map((p) => noteName(p.f, true)).join(' · ') + (low ? `   (נמוך: ${noteName(low.f)})` : '') : '—';
  window.__tp.notes = top.map((p) => ({ f: p.f, n: noteName(p.f) }));
}

// ---------------- render loop ----------------
let lastPosState = 0;
function frame() {
  if (!$('player').hidden && peaks) {
    const p = getPos();
    if (playing) ensureVisible(p, false);
    $('curTime').textContent = fmt(p);
    drawWave(); drawOverview(); drawSpectrum();
    if (playing && 'mediaSession' in navigator && performance.now() - lastPosState > 1000) {
      lastPosState = performance.now();
      try { navigator.mediaSession.setPositionState({ duration, playbackRate: S.speed, position: clamp(p, 0, duration) }); } catch (e) {}
    }
  }
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);

// ---------------- media session ----------------
function setupMediaSession() {
  if (!('mediaSession' in navigator)) return;
  const ms = navigator.mediaSession;
  ms.metadata = new MediaMetadata({ title: fileName, artist: 'נגן תמלול', artwork: [{ src: 'icons/icon-512.png', sizes: '512x512', type: 'image/png' }] });
  const h = {
    play: () => play(), pause: () => pause(), stop: () => pause(),
    seekbackward: (d) => jump(-(d.seekOffset || prefs.jump)), seekforward: (d) => jump(d.seekOffset || prefs.jump),
    previoustrack: () => seek(S.loopOn && loopValid() ? S.a : Math.max(0, getPos() - prefs.jump)),
    nexttrack: () => jump(prefs.jump),
    seekto: (d) => seek(d.seekTime),
  };
  for (const [k, fn] of Object.entries(h)) { try { ms.setActionHandler(k, fn); } catch (e) {} }
}

// ---------------- UI bindings ----------------
function bindFileInput() { $('fileInput').onchange = (e) => { const f = e.target.files[0]; if (f) loadFile(f); }; }
bindFileInput();
$('changeFile').onclick = showOpen;
$('playBtn').onclick = togglePlay;
$('back').onclick = () => jump(-prefs.jump);
$('fwd').onclick = () => jump(prefs.jump);
$('toA').onclick = () => seek(loopValid() ? S.a : 0);
$('loopQuick').onclick = () => setLoopOn(!S.loopOn);
$('loopToggle').onclick = () => setLoopOn(!S.loopOn);
$('setA').onclick = () => setPoint('a', getPos());
$('setB').onclick = () => { setPoint('b', getPos()); if (loopValid() && !S.loopOn) { setLoopOn(true); toast('לופ A-B פעיל'); } };
$('clearLoop').onclick = () => { S.a = 0; S.b = 0; S.loopOn = false; updateLoopUI(); sendLoop(true); saveSoon(); };
$('loopFromView').onclick = () => { S.a = Math.round(view.start * 1000) / 1000; S.b = Math.min(duration, Math.round((view.start + W / view.pps) * 1000) / 1000); updateLoopUI(); sendLoop(false); saveSoon(); };
document.querySelectorAll('.nb[data-pt]').forEach((b) => (b.onclick = () => { const w = b.dataset.pt; setPoint(w, S[w] + +b.dataset.d, { drag: true }); }));
for (const w of ['a', 'b']) $(w + 'Val').onchange = (e) => { const t = parseTime(e.target.value); if (isFinite(t)) setPoint(w, t); else updateLoopUI(); };
$('gapSel').onchange = (e) => { S.gap = +e.target.value; sendLoop(false); saveSoon(); };
$('clicks').onchange = (e) => { S.clicks = e.target.checked; sendLoop(false); saveSoon(); };
$('ladderOn').onchange = (e) => { S.ladder.on = e.target.checked; sendLadder(); saveSoon(); if (S.ladder.on && S.speed >= S.ladder.target) toast('הורד קודם את המהירות (למשל 60%) — הסולם יעלה בכל חזרה'); };
$('ladderStep').onchange = (e) => { S.ladder.step = +e.target.value; sendLadder(); saveSoon(); };
$('ladderTarget').onchange = (e) => { S.ladder.target = +e.target.value; sendLadder(); saveSoon(); };
$('speedDown').onclick = () => setSpeed(Math.round(S.speed * 20 - 1) / 20);
$('speedUp').onclick = () => setSpeed(Math.round(S.speed * 20 + 1) / 20);
$('speedRange').oninput = (e) => setSpeed(+e.target.value / 100);
document.querySelectorAll('#speedPresets .chip').forEach((c) => (c.onclick = () => setSpeed(+c.dataset.v / 100)));
$('semiDown').onclick = () => setPitch(S.semi - 1, S.cents);
$('semiUp').onclick = () => setPitch(S.semi + 1, S.cents);
$('semiRange').oninput = (e) => setPitch(+e.target.value, S.cents);
$('centsRange').oninput = (e) => setPitch(S.semi, +e.target.value);
$('pitchReset').onclick = () => setPitch(0, 0);
document.querySelectorAll('#jumpChips .chip').forEach((c) => (c.onclick = () => { prefs.jump = +c.dataset.v; savePrefs(); updateJumpUI(); $('jumpCustom').value = ''; }));
$('jumpCustom').onchange = (e) => { const v = parseTime(e.target.value); if (v > 0) { prefs.jump = v; savePrefs(); updateJumpUI(); } };
$('gotoForm').onsubmit = (e) => { e.preventDefault(); const t = parseTime($('gotoInput').value); if (isFinite(t)) { seek(t); $('gotoInput').blur(); } else toast('פורמט: 1:23.456 או 83.4'); };
$('zoomIn').onclick = () => zoomAt(2); $('zoomOut').onclick = () => zoomAt(0.5);
$('zoomFit').onclick = fitView; $('zoomLoop').onclick = zoomToLoop;
$('follow').checked = prefs.follow; $('follow').onchange = (e) => { prefs.follow = e.target.checked; savePrefs(); };
$('addMark').onclick = () => addMarker();
// filters
const filt = (fn) => (e) => { fn(e); updateFilterUI(); applyFilters(); saveSoon(); };
$('hpOn').onchange = filt((e) => { S.hp.on = e.target.checked; connectChain(); });
$('lpOn').onchange = filt((e) => { S.lp.on = e.target.checked; connectChain(); });
$('focusOn').onchange = filt((e) => { S.focus.on = e.target.checked; connectChain(); });
$('hpFreq').oninput = filt((e) => { S.hp.f = Math.round(sliderToFreq(+e.target.value)); if (!S.hp.on) { S.hp.on = true; connectChain(); } });
$('lpFreq').oninput = filt((e) => { S.lp.f = Math.round(sliderToFreq(+e.target.value)); if (!S.lp.on) { S.lp.on = true; connectChain(); } });
$('focusFreq').oninput = filt((e) => { S.focus.f = Math.round(sliderToFreq(+e.target.value)); if (!S.focus.on) { S.focus.on = true; connectChain(); } });
$('focusQ').oninput = filt((e) => { S.focus.q = +e.target.value; });
document.querySelectorAll('#focusPresets .chip').forEach((c) => (c.onclick = filt(() => { S.focus = { on: true, f: +c.dataset.f, q: +c.dataset.q }; connectChain(); })));
const eqWrap = $('eqBands');
EQ_BANDS.forEach((b, i) => {
  const d = document.createElement('div'); d.className = 'eqband';
  d.innerHTML = `<output id="eqv${i}">0</output><input type="range" id="eq${i}" min="-12" max="12" step="1" value="0" aria-label="EQ ${b.label}Hz"><span>${b.label}</span>`;
  eqWrap.append(d);
});
EQ_BANDS.forEach((b, i) => ($('eq' + i).oninput = filt((e) => { S.eq[i] = +e.target.value; })));
$('eqReset').onclick = () => resetFilters();
$('fxReset').onclick = () => resetFilters();
$('fxBypass').onclick = () => setFxBypass(!fxBypass);
$('fxInfo').onclick = () => { const e = $('eqPanel'); e.open = true; e.scrollIntoView({ behavior: 'smooth', block: 'start' }); };
document.querySelectorAll('#chSeg button').forEach((b) => (b.onclick = filt(() => { S.ch = b.dataset.v; sendCh(); })));
$('vol').oninput = filt((e) => { S.vol = +e.target.value / 100; });
// settings
$('mediaRoute').checked = prefs.keepalive;
$('mediaRoute').onchange = (e) => { prefs.keepalive = e.target.checked; savePrefs(); keepAlive(playing); };
$('resetFile').onclick = () => { if (!confirm('לאפס לופ, סימניות, מהירות ומסננים לקובץ הזה?')) return; const pos = getPos(); S = defaults(); S.pos = pos; applyAll(); saveSoon(); };
$('clearRecent').onclick = async () => { await dbClear('files'); toast('נמחקו'); };
$('helpBtn').onclick = () => $('helpDlg').showModal();
// tabs
document.querySelectorAll('.tab').forEach((t) => (t.onclick = () => {
  document.querySelectorAll('.tab').forEach((x) => x.classList.toggle('active', x === t));
  const yt = t.dataset.mode === 'yt';
  if (yt && playing) pause();
  $('fileMode').hidden = yt; $('ytMode').hidden = !yt;
  if (yt) yt_.activate(); else { yt_.deactivate(); requestAnimationFrame(resizeCanvases); }
}));
$('specPanel').addEventListener('toggle', () => requestAnimationFrame(resizeCanvases));
// drag & drop
document.addEventListener('dragover', (e) => { e.preventDefault(); document.body.classList.add('dragover'); });
document.addEventListener('dragleave', () => document.body.classList.remove('dragover'));
document.addEventListener('drop', (e) => { e.preventDefault(); document.body.classList.remove('dragover'); const f = e.dataTransfer.files[0]; if (f) loadFile(f); });

// keyboard shortcuts (desktop)
document.addEventListener('keydown', (e) => {
  if (e.target.matches('input:not([type=range]):not([type=checkbox]), select, textarea') || e.ctrlKey || e.metaKey || e.altKey) return;
  if (!$('ytMode').hidden) return yt_.key(e);
  if (!duration) return;
  const k = e.code; let done = true;
  if (k === 'Space') togglePlay();
  else if (k === 'ArrowLeft') jump(e.shiftKey ? -0.1 : -prefs.jump);
  else if (k === 'ArrowRight') jump(e.shiftKey ? 0.1 : prefs.jump);
  else if (k === 'ArrowUp' || k === 'Equal' || k === 'NumpadAdd') setSpeed(Math.round(S.speed * 20 + 1) / 20);
  else if (k === 'ArrowDown' || k === 'Minus' || k === 'NumpadSubtract') setSpeed(Math.round(S.speed * 20 - 1) / 20);
  else if (k === 'Digit0' && !e.shiftKey) setSpeed(1);
  else if (k === 'KeyA') setPoint('a', getPos());
  else if (k === 'KeyB') $('setB').click();
  else if (k === 'KeyL') setLoopOn(!S.loopOn);
  else if (k === 'Comma') setPoint(e.shiftKey ? 'b' : 'a', S[e.shiftKey ? 'b' : 'a'] - 0.01, { drag: true });
  else if (k === 'Period') setPoint(e.shiftKey ? 'b' : 'a', S[e.shiftKey ? 'b' : 'a'] + 0.01, { drag: true });
  else if (k === 'BracketLeft') setPitch(S.semi - 1, S.cents);
  else if (k === 'BracketRight') setPitch(S.semi + 1, S.cents);
  else if (k === 'Home') seek(loopValid() ? S.a : 0);
  else if (k === 'KeyM') addMarker();
  else if (k === 'KeyZ') zoomAt(0.5);
  else if (k === 'KeyX') zoomAt(2);
  else if (/^Digit[1-9]$/.test(k)) { const m = S.markers[+k.slice(5) - 1]; if (m) seek(m.t); }
  else done = false;
  if (done) e.preventDefault();
});

// ---------------- YouTube ----------------
const yt_ = initYouTube({ fmt, parseTime, toast, prefs, savePrefs, updateJumpUI });

// ---------------- launch: share target / file handler / SW ----------------
async function checkLaunch() {
  const u = new URL(location.href);
  if (u.searchParams.has('shared')) {
    const rec = await dbGet('kv', 'shared').catch(() => null);
    history.replaceState(null, '', location.pathname);
    if (rec && rec.blob) { await dbDel('kv', 'shared'); loadFile(new File([rec.blob], rec.name || 'shared-audio', { type: rec.type })); return; }
    if (rec && rec.url) { document.querySelector('.tab[data-mode=yt]').click(); yt_.load(rec.url); await dbDel('kv', 'shared'); return; }
  }
  if ('launchQueue' in window) {
    window.launchQueue.setConsumer(async (p) => { if (p.files && p.files.length) { const f = await p.files[0].getFile(); loadFile(f); } });
  }
  showRecent();
}
checkLaunch();
if ('serviceWorker' in navigator) {
  const hadController = !!navigator.serviceWorker.controller;
  navigator.serviceWorker.register('sw.js').then((reg) => {
    const check = () => reg.update().catch(() => {});
    document.addEventListener('visibilitychange', () => { if (!document.hidden) check(); });
    setInterval(check, 30 * 60 * 1000);
  }).catch((e) => console.warn('SW', e));
  let refreshing = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadController || refreshing) return; // first install: nothing to refresh
    $('updateBar').hidden = false;
  });
  $('updateBtn').onclick = () => { refreshing = true; if (fileKey) { S.pos = getPos(); dbPut('settings', fileKey, JSON.parse(JSON.stringify(S))); } location.reload(); };
}
updateJumpUI();

// test / debug hook
window.__tp = {
  get S() { return S; }, get duration() { return duration; }, get playing() { return playing; }, get view() { return view; },
  getPos, seek, play, pause, setSpeed, setPitch, setPoint, setLoopOn, loadFile, fitView, zoomAt, xAtTime, timeAtX,
  get ctx() { return ctx; }, get fxBypass() { return fxBypass; }, get nanCount() { return nanCount; }, get audioLog() { return audioLog; }, get chanInfo() { return chanInfo; }, resetFilters, setFxBypass, get yt() { return yt_; }, get N() { return N; }, get peaks() { return peaks; }, loaded: false,
};
