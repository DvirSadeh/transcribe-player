// YouTube mode — uses ONLY the official YouTube IFrame Player API (no downloading/extraction).
export function parseYouTube(input) {
  if (!input) return null;
  input = String(input).trim();
  const m0 = input.match(/https?:\/\/\S+/); if (m0) input = m0[0];
  if (/^[\w-]{11}$/.test(input)) return { id: input, start: 0 };
  let u; try { u = new URL(input); } catch (e) { return null; }
  const host = u.hostname.replace(/^www\.|^m\.|^music\./, '');
  let id = null;
  if (host === 'youtu.be') id = u.pathname.slice(1, 12);
  else if (/(^|\.)youtube(-nocookie)?\.com$/.test(host)) {
    if (u.searchParams.get('v')) id = u.searchParams.get('v');
    else { const m = u.pathname.match(/\/(?:embed|shorts|live|v)\/([\w-]{11})/); if (m) id = m[1]; }
  }
  if (!id || !/^[\w-]{11}$/.test(id)) return null;
  const t = u.searchParams.get('t') || u.searchParams.get('start') || '';
  let start = 0;
  const mt = String(t).match(/^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s?)?$/);
  if (mt) start = (+mt[1] || 0) * 3600 + (+mt[2] || 0) * 60 + (+mt[3] || 0);
  return { id, start };
}

export function initYouTube({ fmt, parseTime, toast, prefs, savePrefs, updateJumpUI }) {
  const $ = (id) => document.getElementById(id);
  let player = null, apiP = null, vid = null, poll = null, gapT = null, loops = 0;
  let st = { a: 0, b: 0, loopOn: false, rate: 1, markers: [], gap: 0 };
  const key = () => 'tp-yt:' + vid;
  const save = () => vid && localStorage.setItem(key(), JSON.stringify(st));
  const valid = () => st.b > st.a + 0.05;
  const cur = () => (player && player.getCurrentTime ? player.getCurrentTime() : 0);
  const dur = () => (player && player.getDuration ? player.getDuration() : 0);

  function loadApi() {
    if (apiP) return apiP;
    apiP = new Promise((res, rej) => {
      if (window.YT && window.YT.Player) return res();
      const prev = window.onYouTubeIframeAPIReady;
      window.onYouTubeIframeAPIReady = () => { prev && prev(); res(); };
      const s = document.createElement('script'); s.src = 'https://www.youtube.com/iframe_api';
      s.onerror = () => { apiP = null; rej(new Error('אין חיבור ל-YouTube')); };
      document.head.append(s);
    });
    return apiP;
  }
  function err(msg) { const e = $('ytErr'); e.hidden = !msg; e.textContent = msg || ''; }

  async function load(url) {
    const p = parseYouTube(url);
    if (!p) return err('לא זיהיתי קישור YouTube תקין');
    err('');
    $('ytUrl').value = 'https://youtu.be/' + p.id;
    vid = p.id; localStorage.setItem('tp-yt-last', vid);
    st = Object.assign({ a: 0, b: 0, loopOn: false, rate: 1, markers: [], gap: 0 }, JSON.parse(localStorage.getItem(key()) || '{}'));
    try { await loadApi(); } catch (e) { return err(e.message); }
    const start = p.start || st.pos || 0;
    if (player && player.loadVideoById) { player.loadVideoById({ videoId: vid, startSeconds: start }); onReadyish(); }
    else {
      player = new YT.Player('ytPlayer', {
        videoId: vid, host: 'https://www.youtube.com',
        playerVars: { playsinline: 1, rel: 0, modestbranding: 1, start: Math.floor(start), origin: location.origin },
        events: {
          onReady: () => { onReadyish(); },
          onStateChange: (e) => { $('ytPlay').textContent = e.data === 1 ? '❚❚' : '▶'; },
          onPlaybackRateChange: (e) => { st.rate = e.data; renderRates(); save(); },
          onError: (e) => err('YouTube החזיר שגיאה ' + e.data + (e.data === 101 || e.data === 150 ? ' (בעל הסרטון חסם הטמעה)' : '')),
        },
      });
    }
    $('ytControls').hidden = false; renderAll();
    if (!poll) poll = setInterval(tick, 50);
  }
  function onReadyish() {
    setTimeout(() => { try { player.setPlaybackRate(st.rate || 1); } catch (e) {} renderRates(); }, 300);
  }
  function renderRates() {
    const box = $('ytRates'); box.innerHTML = '';
    let rates = [];
    try { rates = player.getAvailablePlaybackRates() || []; } catch (e) {}
    if (!rates.length) rates = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2];
    const r = (player && player.getPlaybackRate && player.getPlaybackRate()) || st.rate || 1;
    for (const v of rates) {
      const b = document.createElement('button'); b.className = 'chip' + (Math.abs(v - r) < 1e-3 ? ' on' : ''); b.textContent = Math.round(v * 100) + '%';
      b.onclick = () => { player.setPlaybackRate(v); st.rate = v; save(); setTimeout(renderRates, 200); };
      box.append(b);
    }
    $('ytSpeedSum').textContent = Math.round(r * 100) + '%';
  }
  function tick() {
    if (!player || !player.getCurrentTime || $('ytMode').hidden) return;
    const t = cur();
    $('ytCur').textContent = fmt(t, 1); $('ytDur').textContent = fmt(dur(), 0);
    if (st.loopOn && valid() && t >= st.b && !gapT && player.getPlayerState() === 1) {
      loops++; $('ytLoopCount').hidden = false; $('ytLoopCount').textContent = '×' + loops;
      if (st.gap > 0) { player.pauseVideo(); player.seekTo(st.a, true); gapT = setTimeout(() => { gapT = null; player.playVideo(); }, st.gap * 1000); }
      else player.seekTo(st.a, true);
    }
    drawBar(t);
    if (Math.random() < 0.02) { st.pos = t; save(); }
  }
  function drawBar(t) {
    const c = $('ytBar'), d = dur(); const dpr = devicePixelRatio || 1; const r = c.getBoundingClientRect();
    if (c.width !== Math.round(r.width * dpr)) { c.width = Math.round(r.width * dpr); c.height = Math.round(r.height * dpr); }
    const g = c.getContext('2d'), w = c.width, h = c.height; g.fillStyle = '#0a0d12'; g.fillRect(0, 0, w, h);
    if (!d) return; const x = (s) => (s / d) * w;
    g.fillStyle = '#263445'; g.fillRect(0, h * 0.35, w, h * 0.3);
    g.fillStyle = '#4a7fa8'; g.fillRect(0, h * 0.35, x(t), h * 0.3);
    if (valid()) { g.fillStyle = st.loopOn ? 'rgba(79,195,247,.45)' : 'rgba(150,160,180,.25)'; g.fillRect(x(st.a), 0, Math.max(2, x(st.b) - x(st.a)), h); g.fillStyle = '#66bb6a'; g.fillRect(x(st.a) - dpr, 0, 3 * dpr, h); g.fillStyle = '#ef5350'; g.fillRect(x(st.b) - dpr, 0, 3 * dpr, h); }
    g.fillStyle = '#ffb74d'; st.markers.forEach((m) => g.fillRect(x(m.t), 0, 2 * dpr, h));
    g.fillStyle = '#fff'; g.fillRect(x(t) - dpr, 0, 2 * dpr, h);
  }
  function seek(t) { if (!player) return; player.seekTo(Math.max(0, Math.min(dur() || 1e9, t)), true); }
  function setPt(w, t) {
    t = Math.round(Math.max(0, t) * 1000) / 1000; st[w] = t;
    if (st.b <= st.a) { if (w === 'a') st.b = st.a + 4; else { const o = st.a; st.a = st.b; st.b = o > st.b ? o : st.b + 4; } }
    renderAll(); save();
  }
  function setLoop(on) {
    if (on && !valid()) { toast('קבע קודם A ו-B'); on = false; }
    st.loopOn = on; loops = 0; $('ytLoopCount').hidden = true;
    if (on) { const t = cur(); if (t < st.a || t >= st.b) seek(st.a); }
    renderAll(); save();
  }
  function renderAll() {
    $('ytA').value = fmt(st.a); $('ytB').value = valid() ? fmt(st.b) : '—';
    const on = st.loopOn && valid(); const lt = $('ytLoopToggle'); lt.setAttribute('aria-pressed', on); lt.textContent = on ? 'לופ פעיל' : 'לופ כבוי';
    $('ytGap').value = String(st.gap || 0);
    document.querySelectorAll('#ytJumpChips .chip').forEach((c) => c.classList.toggle('on', +c.dataset.v === prefs.jump));
    const ul = $('ytMarkList'); ul.innerHTML = '';
    st.markers.sort((p, q) => p.t - q.t).forEach((mk, i) => {
      const li = document.createElement('li');
      const go = document.createElement('button'); go.className = 'grow'; go.style.textAlign = 'start'; go.textContent = `${i + 1}. ${mk.name}`; go.onclick = () => seek(mk.t);
      const tm = document.createElement('span'); tm.className = 'muted small'; tm.dir = 'ltr'; tm.textContent = fmt(mk.t, 1);
      const ren = document.createElement('button'); ren.textContent = '✎'; ren.onclick = () => { const n = prompt('שם', mk.name); if (n) { mk.name = n; renderAll(); save(); } };
      const del = document.createElement('button'); del.textContent = '✕'; del.onclick = () => { st.markers.splice(i, 1); renderAll(); save(); };
      li.append(go, tm, ren, del); ul.append(li);
    });
  }
  const toggle = () => { if (!player) return; player.getPlayerState() === 1 ? player.pauseVideo() : player.playVideo(); };
  const jump = (d) => seek(cur() + d);
  $('ytForm').onsubmit = (e) => { e.preventDefault(); load($('ytUrl').value); };
  $('ytPlay').onclick = toggle;
  $('ytBack').onclick = () => jump(-prefs.jump); $('ytFwd').onclick = () => jump(prefs.jump);
  $('ytToA').onclick = () => seek(valid() ? st.a : 0);
  $('ytSetA').onclick = () => setPt('a', cur());
  $('ytSetB').onclick = () => { setPt('b', cur()); if (valid() && !st.loopOn) setLoop(true); };
  $('ytLoopToggle').onclick = () => setLoop(!st.loopOn);
  $('ytGap').onchange = (e) => { st.gap = +e.target.value; save(); };
  document.querySelectorAll('.nb[data-yt]').forEach((b) => (b.onclick = () => { const w = b.dataset.yt; st[w] = Math.max(0, st[w] + +b.dataset.d); if (st.b <= st.a) st[w === 'a' ? 'a' : 'b'] -= +b.dataset.d; renderAll(); save(); }));
  for (const w of ['a', 'b']) $('yt' + w.toUpperCase()).onchange = (e) => { const t = parseTime(e.target.value); if (isFinite(t)) setPt(w, t); else renderAll(); };
  $('ytGotoForm').onsubmit = (e) => { e.preventDefault(); const t = parseTime($('ytGoto').value); if (isFinite(t)) seek(t); };
  document.querySelectorAll('#ytJumpChips .chip').forEach((c) => (c.onclick = () => { prefs.jump = +c.dataset.v; savePrefs(); updateJumpUI(); renderAll(); }));
  $('ytAddMark').onclick = () => { st.markers.push({ t: Math.round(cur() * 10) / 10, name: 'סימניה ' + (st.markers.length + 1) }); renderAll(); save(); };
  const bar = $('ytBar');
  const barSeek = (cx) => { const r = bar.getBoundingClientRect(); seek(((cx - r.left) / r.width) * dur()); };
  bar.addEventListener('touchstart', (e) => { e.preventDefault(); barSeek(e.touches[0].clientX); }, { passive: false });
  bar.addEventListener('touchmove', (e) => { e.preventDefault(); barSeek(e.touches[0].clientX); }, { passive: false });
  bar.addEventListener('mousedown', (e) => barSeek(e.clientX));

  return {
    load, get player() { return player; }, get st() { return st; }, setPt, setLoop, get loops() { return loops; },
    activate() { const lastId = localStorage.getItem('tp-yt-last'); if (!vid && lastId && !$('ytUrl').value) $('ytUrl').value = 'https://youtu.be/' + lastId; },
    deactivate() { try { player && player.pauseVideo && player.pauseVideo(); } catch (e) {} },
    key(e) {
      const k = e.code; let done = true;
      if (k === 'Space') toggle(); else if (k === 'ArrowLeft') jump(-prefs.jump); else if (k === 'ArrowRight') jump(prefs.jump);
      else if (k === 'KeyA') $('ytSetA').click(); else if (k === 'KeyB') $('ytSetB').click(); else if (k === 'KeyL') setLoop(!st.loopOn);
      else done = false;
      if (done) e.preventDefault();
    },
  };
}
