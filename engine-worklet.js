// AudioWorklet playback engine: source reading, A-B loop with gap/count-in, slow-down ladder,
// time-stretch + pitch shift (SoundTouch WSOLA), channel modes. Runs on the audio thread.
import { SoundTouch } from './vendor/soundtouch.js';

const CHUNK = 1024; // input frames fed to SoundTouch per step

class TranscribeEngine extends AudioWorkletProcessor {
  constructor() {
    super();
    this.L = null; this.R = null; this.len = 0;
    this.st = new SoundTouch();
    this.st.stretch.setParameters(sampleRate, 0, 0, 8);
    this.playing = false;
    this.pos = 0;            // next source frame to read
    this.speed = 1; this.pitch = 1; this.bypass = true;
    this.loop = { on: false, a: 0, b: 0, gap: 0, clicks: false };
    this.ladder = { on: false, step: 0.05, target: 1 };
    this.ch = 'stereo';
    this.inBuf = new Float32Array(2 * CHUNK);
    this.outBuf = new Float32Array(2 * 128);
    this.resetCounters();
    this.loops = 0; this.blk = 0;
    this.port.onmessage = (e) => this.onMsg(e.data);
  }
  resetCounters() {
    this.st.clear();
    this.map = [];   // {in, src, len, gap}
    this.fin = 0;    // input frames produced so far
    this.C = 0;      // input-equivalent frames consumed by output so far
    this.gapLeft = 0; this.gapTotal = 0;
    this.endIn = -1; // input index where source ended
  }
  onMsg(m) {
    switch (m.type) {
      case 'load':
        this.L = m.L; this.R = m.R || m.L; this.len = this.L.length;
        this.pos = 0; this.playing = false; this.resetCounters(); this.loops = 0;
        break;
      case 'seek':
        this.pos = Math.max(0, Math.min(this.len, Math.round(m.t * sampleRate)));
        this.resetCounters(); this.report(true);
        break;
      case 'play': this.playing = true; if (this.pos >= this.len) { this.pos = 0; this.resetCounters(); } break;
      case 'pause': this.playing = false; this.report(true); break;
      case 'params': {
        const sp = Number.isFinite(m.speed) ? Math.max(0.1, Math.min(4, m.speed)) : 1;
        const pi = Number.isFinite(m.pitch) ? Math.max(0.25, Math.min(4, m.pitch)) : 1;
        this.setParams(sp, pi); break;
      }
      case 'loop': {
        Object.assign(this.loop, m.loop);
        const lp = this.loop;
        lp.a = Number.isFinite(lp.a) ? Math.max(0, Math.round(lp.a * sampleRate)) : 0;
        lp.b = Number.isFinite(lp.b) ? Math.max(0, Math.round(lp.b * sampleRate)) : 0;
        if (!Number.isFinite(lp.gap) || lp.gap < 0) lp.gap = 0;
        if (m.resetCount) this.loops = 0;
        // The read head runs ahead of what is audible (stretch latency). If B was just set/moved
        // behind the read head while the audible position is still inside the loop, wrap now.
        if (lp.on && lp.b > lp.a && this.pos >= lp.b && this.playing) {
          const cur = this.currentSrc();
          if (cur.t >= lp.a && cur.t <= lp.b + 0.25 * sampleRate) this.pos = lp.a;
        }
        break;
      }
      case 'ladder': Object.assign(this.ladder, m.ladder); break;
      case 'ch': this.ch = m.mode; break;
    }
  }
  currentSrc() {
    const C = Math.min(this.C, this.fin);
    for (let i = this.map.length - 1; i >= 0; i--) {
      const e = this.map[i];
      if (C >= e.in) {
        if (e.gap) return { t: e.src, gap: true };
        return { t: e.src + Math.min(C - e.in, e.len), gap: false };
      }
    }
    return { t: this.pos, gap: false };
  }
  setParams(speed, pitch) {
    const wasBypass = this.bypass;
    const cur = this.currentSrc();
    this.speed = speed; this.pitch = pitch;
    this.bypass = Math.abs(speed - 1) < 1e-6 && Math.abs(pitch - 1) < 1e-6;
    if (wasBypass !== this.bypass) { // restart pipeline from what is audible now
      this.pos = Math.round(cur.t); this.resetCounters();
    }
    this.st.tempo = speed; this.st.pitch = pitch;
  }
  pull(n) {
    const buf = this.inBuf; let i = 0;
    while (i < n) {
      if (this.gapLeft > 0) {
        const k = Math.min(n - i, this.gapLeft);
        const clickEvery = Math.max(1, Math.round(0.5 * sampleRate * this.speed));
        for (let j = 0; j < k; j++) {
          let v = 0;
          if (this.loop.clicks) {
            const g = this.gapTotal - this.gapLeft + j; const ph = g % clickEvery;
            const cl = Math.round(0.03 * sampleRate * this.speed);
            if (ph < cl) v = 0.35 * Math.sin(2 * Math.PI * 1500 * ph / (sampleRate * this.speed) / this.pitch) * (1 - ph / cl);
          }
          buf[2 * (i + j)] = v; buf[2 * (i + j) + 1] = v;
        }
        this.pushMap(this.fin + i, this.loop.a, k, true);
        this.gapLeft -= k; i += k; continue;
      }
      if (this.pos >= this.len) {
        for (let j = i; j < n; j++) { buf[2 * j] = 0; buf[2 * j + 1] = 0; }
        if (this.endIn < 0) this.endIn = this.fin + i;
        this.pushMap(this.fin + i, this.len, n - i, true);
        i = n; break;
      }
      const lp = this.loop;
      const loopActive = lp.on && lp.b > lp.a && this.pos < lp.b;
      const end = loopActive ? Math.min(this.len, lp.b) : this.len;
      const k = Math.min(n - i, end - this.pos);
      const L = this.L, R = this.R, p = this.pos;
      for (let j = 0; j < k; j++) { buf[2 * (i + j)] = L[p + j]; buf[2 * (i + j) + 1] = R[p + j]; }
      this.pushMap(this.fin + i, p, k, false);
      this.pos += k; i += k;
      if (loopActive && this.pos >= lp.b) {
        this.pos = lp.a; this.loops++;
        if (lp.gap > 0) { this.gapTotal = this.gapLeft = Math.round(lp.gap * sampleRate * this.speed); }
        if (this.ladder.on && this.speed < this.ladder.target - 1e-6) {
          const ns = Math.min(this.ladder.target, Math.round((this.speed + this.ladder.step) * 1000) / 1000);
          this.speed = ns; this.st.tempo = ns; this.bypass = false; // stay in stretch path during ladder
          this.port.postMessage({ type: 'speed', speed: ns });
        }
        this.port.postMessage({ type: 'looped', count: this.loops });
      }
    }
    this.fin += n;
  }
  pushMap(inIdx, src, len, gap) {
    const last = this.map[this.map.length - 1];
    if (last && !gap && !last.gap && last.in + last.len === inIdx && last.src + last.len === src) { last.len += len; return; }
    if (last && gap && last.gap && last.src === src && last.in + last.len === inIdx) { last.len += len; return; }
    this.map.push({ in: inIdx, src, len, gap });
    if (this.map.length > 64) this.map.splice(0, this.map.length - 64);
  }
  report(force) {
    const c = this.currentSrc();
    this.port.postMessage({ type: 'pos', t: c.t / sampleRate, gap: c.gap, ctxTime: currentTime, playing: this.playing, speed: this.speed, force: !!force });
  }
  process(inputs, outputs) {
    const out = outputs[0]; const oL = out[0]; const oR = out[1] || out[0]; const n = oL.length;
    if (!this.playing || !this.L) { oL.fill(0); if (oR !== oL) oR.fill(0); return true; }
    let s = this.outBuf;
    if (this.bypass) {
      this.pull(n); s = this.inBuf; this.C += n;
    } else {
      let guard = 0;
      while (this.st.outputBuffer.frameCount < n && guard++ < 64) {
        this.pull(CHUNK); this.st.inputBuffer.putSamples(this.inBuf, 0, CHUNK); this.st.process();
      }
      this.st.outputBuffer.receiveSamples(s, n);
      this.C += n * this.speed;
    }
    const m = this.ch;
    let bad = 0;
    for (let j = 0; j < n; j++) {
      let l = s[2 * j], r = s[2 * j + 1];
      if (!Number.isFinite(l)) { l = 0; bad++; } if (!Number.isFinite(r)) { r = 0; bad++; }
      if (m === 'stereo') { oL[j] = l; oR[j] = r; }
      else if (m === 'mono') { const v = 0.5 * (l + r); oL[j] = v; oR[j] = v; }
      else if (m === 'left') { oL[j] = l; oR[j] = l; }
      else if (m === 'right') { oL[j] = r; oR[j] = r; }
      else if (m === 'karaoke') { const v = l - r; oL[j] = v; oR[j] = v; }
      else if (m === 'side') { const v = 0.5 * (l - r); oL[j] = v; oR[j] = -v; }
    }
    if (bad) { this.st.clear(); this.port.postMessage({ type: 'nan', count: bad }); }
    if (++this.blk % 4 === 0) this.report(false);
    if (this.endIn >= 0 && this.C >= this.endIn) {
      this.playing = false; this.pos = this.len; this.resetCounters();
      this.port.postMessage({ type: 'ended' }); this.report(true);
    }
    return true;
  }
}
registerProcessor('transcribe-engine', TranscribeEngine);

// Pass-through NaN guard placed after the filters/EQ/limiter: a poisoned (NaN) biquad state
// would otherwise silence everything downstream. Reports NaN counts to the main thread.
class NanGuard extends AudioWorkletProcessor {
  constructor() { super(); this.bad = 0; this.blocks = 0; }
  process(inputs, outputs) {
    const inp = inputs[0], out = outputs[0];
    for (let c = 0; c < out.length; c++) {
      const o = out[c]; const i = inp[Math.min(c, inp.length - 1)];
      if (!i) { o.fill(0); continue; }
      for (let k = 0; k < o.length; k++) { const v = i[k]; if (Number.isFinite(v)) o[k] = v; else { o[k] = 0; this.bad++; } }
    }
    if (++this.blocks % 32 === 0 && this.bad) { this.port.postMessage({ type: 'nan', count: this.bad }); this.bad = 0; }
    return true;
  }
}
registerProcessor('nan-guard', NanGuard);
