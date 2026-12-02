'use strict';
// Kilazi Live, browser side: capture you and the call tab separately, cut on silence, upload, show.
(() => {
  const $ = (id) => document.getElementById(id);
  const store = {
    get: (k, d = '') => { try { return localStorage.getItem('kl.' + k) ?? d; } catch { return d; } },
    set: (k, v) => { try { localStorage.setItem('kl.' + k, v); } catch { /* private mode */ } },
  };
  const RATE = 16000;
  let cfg = { providers: [] };
  let state = null; // the running call
  const lines = []; // { seq, at, text }

  // ---------- server config + settings ----------
  function headers(extra = {}) {
    const h = { ...extra };
    const code = store.get('code'), key = store.get('key'), provider = store.get('provider');
    if (code) h['X-Access-Code'] = code;
    else if (key) h['X-OpenAI-Key'] = key;
    if (provider) h['X-Provider'] = provider;
    return h;
  }

  async function loadConfig() {
    cfg = await fetch('/api/config').then((r) => r.json()).catch(() => cfg);
    $('codeRow').hidden = !cfg.needsCode;
    $('credit').hidden = !!cfg.hideCredit;
    $('tools').hidden = !cfg.allowTools;
    const sel = $('provider');
    sel.innerHTML = '';
    const names = { openai: 'OpenAI', claude: 'Claude Code (this machine)', codex: 'Codex (this machine)', http: 'Token endpoint' };
    const list = cfg.providers.length ? cfg.providers : ['openai'];
    for (const p of list) sel.add(new Option(names[p] || p, p));
    sel.value = list.includes(store.get('provider')) ? store.get('provider') : (list.includes(cfg.provider) ? cfg.provider : list[0]);
    $('code').value = store.get('code');
    $('key').value = store.get('key');
    $('lang').value = store.get('lang');
    $('to').value = store.get('to');
    $('vocab').value = store.get('vocab');
    $('fix').value = store.get('fix');
    $('settingsNote').textContent = cfg.needsCode
      ? 'This server hands out access codes. Enter yours, or use your own OpenAI key instead.'
      : cfg.serverKey ? 'This server has its own key. Your key is optional.' : 'Paste your OpenAI key to start.';
    tagProvider();
    if (!cfg.serverKey && !store.get('code') && !store.get('key')) $('settings').showModal();
  }
  function tagProvider() {
    const code = store.get('code');
    $('providerTag').textContent = code ? 'via access code' : ($('provider').value || 'openai');
  }
  $('openSettings').onclick = () => $('settings').showModal();
  $('settings').addEventListener('close', () => {
    store.set('code', $('code').value.trim());
    store.set('key', $('key').value.trim());
    store.set('provider', $('provider').value);
    store.set('lang', $('lang').value);
    store.set('to', $('to').value);
    store.set('vocab', $('vocab').value.trim());
    store.set('fix', $('fix').value.trim());
    tagProvider();
  });
  if (!store.get('consent')) $('consent').hidden = false;
  $('consentOk').onclick = () => { store.set('consent', '1'); $('consent').hidden = true; };

  function banner(text) { $('banner').textContent = text; $('banner').hidden = !text; }
  function status(text) { $('status').textContent = text; }

  // ---------- capture ----------
  // Two independent chains when a call tab is shared: the microphone is you,
  // the tab is everyone else. Each chain cuts its own audio on silence, so the
  // two sides never blur into one line and every line knows who said it.
  const PREROLL_MS = 350;  // audio kept before speech starts, so first words are not clipped
  const HANGOVER_MS = 480; // silence that ends a chunk
  const OPEN_DB = 9;       // dB above the noise floor that starts speech
  const CLOSE_DB = 5;      // dB above the floor below which silence is counted
  const MIN_SEG_MS = 600;
  const MIN_VOICE_MS = 400; // less real speech than this is a noise blip
  const MIN_SNR_DB = 13;    // a chunk whose peak stays this close to the floor is room tone
  const MAX_SEG_MS = 5500;  // long speech is cut so it streams in
  const WIN_MS = 30;        // analysis window

  const WORKLET = `class Tap extends AudioWorkletProcessor {
    process(inputs) { const ch = inputs[0] && inputs[0][0]; if (ch && ch.length) this.port.postMessage(new Float32Array(ch)); return true; }
  } registerProcessor('tap', Tap);`;

  function rms(a) { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * a[i]; return Math.sqrt(s / a.length); }
  function paintMeter(el, level) { el.style.backgroundSize = Math.min(100, level * 600) + '% 100%'; }

  function makeChain(ctx, stream, who, isTab) {
    const sr = ctx.sampleRate;
    const src = ctx.createMediaStreamSource(stream);
    // Explicit mono downmix: tab audio is stereo, and reading one channel
    // would lose a voice panned to the other side.
    const mono = ctx.createGain();
    mono.channelCount = 1; mono.channelCountMode = 'explicit'; mono.channelInterpretation = 'speakers';
    const tap = new AudioWorkletNode(ctx, 'tap');
    src.connect(mono); mono.connect(tap); tap.connect(state.mute);
    const C = {
      who, isTab, level: 0, floorDb: -50, inSpeech: false,
      seg: [], segDb: [], segLen: 0, voicedMs: 0, silentMs: 0, startAt: 0,
      pre: [], preLen: 0, win: [], winLen: 0,
      nodes: [src, mono, tap],
    };
    tap.port.onmessage = (ev) => {
      if (!state) return;
      C.win.push(ev.data); C.winLen += ev.data.length;
      const need = Math.round(sr * WIN_MS / 1000);
      while (C.winLen >= need) {
        const w = new Float32Array(need);
        let o = 0;
        while (o < need) {
          const b = C.win[0], take = Math.min(b.length, need - o);
          w.set(take === b.length ? b : b.subarray(0, take), o); o += take;
          if (take === b.length) C.win.shift(); else C.win[0] = b.subarray(take);
        }
        C.winLen -= need;
        onWindow(C, w, sr);
      }
    };
    C.flush = () => { if (C.inSpeech) cut(C, true, sr); };
    C.close = () => { for (const n of C.nodes) { try { n.disconnect(); } catch { /* gone */ } } tap.port.onmessage = null; };
    return C;
  }

  function onWindow(C, w, sr) {
    const n = w.length, dtMs = (n / sr) * 1000;
    const level = rms(w);
    const db = 20 * Math.log10(level + 1e-9);
    C.level = C.level * 0.6 + level * 0.4;
    // Noise floor that drops fast and climbs slowly: speech never drags it up,
    // a changing room still moves it. In dB, so a quiet mic and a loud tab
    // behave the same.
    C.floorDb += (db - C.floorDb) * (db < C.floorDb ? 0.35 : 0.0008);
    C.floorDb = Math.min(Math.max(C.floorDb, -85), -20);
    // Digital silence on a tab pulls the floor very low; an absolute floor
    // keeps codec noise from opening a chunk.
    const openT = Math.max(C.floorDb + OPEN_DB, C.isTab ? -55 : -Infinity);
    const closeT = Math.max(C.floorDb + CLOSE_DB, C.isTab ? -60 : -Infinity);
    if (!C.inSpeech) {
      C.pre.push(w); C.preLen += n;
      while (C.preLen > sr * PREROLL_MS / 1000 && C.pre.length > 1) { C.preLen -= C.pre[0].length; C.pre.shift(); }
      if (db > openT) {
        C.inSpeech = true;
        C.seg = C.pre.slice(); C.segDb = C.pre.map(() => C.floorDb); C.segLen = C.preLen;
        C.pre = []; C.preLen = 0;
        C.startAt = Date.now() - (C.segLen / sr) * 1000;
        C.voicedMs = dtMs; C.silentMs = 0;
        C.seg.push(w); C.segDb.push(db); C.segLen += n;
      }
      return;
    }
    C.seg.push(w); C.segDb.push(db); C.segLen += n;
    if (db > closeT) { C.silentMs = 0; C.voicedMs += dtMs; } else C.silentMs += dtMs;
    const segMs = (C.segLen / sr) * 1000;
    if (C.silentMs >= HANGOVER_MS && segMs >= MIN_SEG_MS) cut(C, true, sr);
    else if (segMs >= MAX_SEG_MS) cut(C, false, sr);
  }

  function cut(C, closed, sr) {
    let chunks = C.seg, dbs = C.segDb, carry = [], carryDb = [];
    const startAt = C.startAt, voiced = C.voicedMs;
    if (!closed && dbs.length > 8) {
      // Cut while still talking: split at the quietest window of the last
      // 1.5 s, so the cut falls between words, and carry the rest over.
      const look = Math.min(dbs.length - 1, Math.round(1500 / WIN_MS));
      let bi = dbs.length - 1, bv = Infinity;
      for (let k = dbs.length - look; k < dbs.length; k++) if (dbs[k] < bv) { bv = dbs[k]; bi = k; }
      carry = chunks.slice(bi + 1); carryDb = dbs.slice(bi + 1);
      chunks = chunks.slice(0, bi + 1); dbs = dbs.slice(0, bi + 1);
    }
    C.silentMs = 0;
    if (closed) {
      C.inSpeech = false; C.seg = []; C.segDb = []; C.segLen = 0; C.voicedMs = 0;
    } else {
      C.seg = carry; C.segDb = carryDb;
      C.segLen = carry.reduce((t, c) => t + c.length, 0);
      C.startAt = Date.now() - (C.segLen / sr) * 1000;
      C.voicedMs = carry.length * WIN_MS;
    }
    const total = chunks.reduce((t, c) => t + c.length, 0);
    if (voiced < MIN_VOICE_MS || total < sr * 0.4) return;
    const peakDb = dbs.reduce((m, d) => Math.max(m, d), -120);
    if (peakDb - C.floorDb < MIN_SNR_DB) return; // room tone: the model would invent words for it
    // Trim trailing silence to about 250 ms.
    const keep = closed ? Math.max(Math.floor(sr * 0.5), total - Math.floor(sr * (HANGOVER_MS - 250) / 1000)) : total;
    const flat = new Float32Array(keep);
    let o = 0;
    for (const c of chunks) {
      if (o >= keep) break;
      const take = Math.min(c.length, keep - o);
      flat.set(take === c.length ? c : c.subarray(0, take), o); o += take;
    }
    const pcm = resample(flat, sr, RATE);
    // Level a quiet microphone up (at most 12x, so hiss is not turned into speech).
    if (!C.isTab) {
      let peak = 0; for (let k = 0; k < pcm.length; k++) peak = Math.max(peak, Math.abs(pcm[k]));
      if (peak > 1e-4 && peak < 0.7) { const g = Math.min(0.7 / peak, 12); for (let k = 0; k < pcm.length; k++) pcm[k] *= g; }
    }
    upload(toWav(pcm), ++state.seq, startAt, state.labels ? C.who : '');
  }

  function resample(f32, from, to) {
    if (from === to) return f32;
    const ratio = from / to, n = Math.floor(f32.length / ratio), out = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const a = Math.floor(i * ratio), b = Math.min(f32.length - 1, Math.floor((i + 1) * ratio));
      let sum = 0, c = 0; for (let k = a; k <= b; k++) { sum += f32[k]; c++; }
      out[i] = sum / c;
    }
    return out;
  }

  function toWav(pcm) {
    const n = pcm.length, buf = new ArrayBuffer(44 + n * 2), dv = new DataView(buf);
    const w = (p, str) => { for (let i = 0; i < str.length; i++) dv.setUint8(p + i, str.charCodeAt(i)); };
    w(0, 'RIFF'); dv.setUint32(4, 36 + n * 2, true); w(8, 'WAVE'); w(12, 'fmt ');
    dv.setUint32(16, 16, true); dv.setUint16(20, 1, true); dv.setUint16(22, 1, true);
    dv.setUint32(24, RATE, true); dv.setUint32(28, RATE * 2, true); dv.setUint16(32, 2, true); dv.setUint16(34, 16, true);
    w(36, 'data'); dv.setUint32(40, n * 2, true);
    for (let i = 0; i < n; i++) { const x = Math.max(-1, Math.min(1, pcm[i])); dv.setInt16(44 + i * 2, x < 0 ? x * 0x8000 : x * 0x7fff, true); }
    return new Blob([buf], { type: 'audio/wav' });
  }

  async function start(withTab) {
    if (state) return;
    banner('');
    let mic, tab;
    try {
      // Echo cancellation stays on so the call playing from your speakers is not
      // heard twice. Gain control and noise suppression are off: they clip the
      // first words and swallow quiet speech; chunks are levelled here instead.
      mic = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: false, autoGainControl: false, channelCount: 1 } });
    } catch (e) { return banner('No microphone: allow mic access for this page and try again.'); }
    if (withTab) {
      try {
        tab = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true, systemAudio: 'include' });
      } catch (e) { mic.getTracks().forEach((t) => t.stop()); return banner('Share was cancelled. Press Start again and pick your call tab.'); }
      if (!tab.getAudioTracks().length) banner("Only your mic is coming in. Share again and tick 'Also share tab audio' in Chrome's dialog.");
    }
    const ctx = new AudioContext();
    if (ctx.state === 'suspended') await ctx.resume();
    await ctx.audioWorklet.addModule(URL.createObjectURL(new Blob([WORKLET], { type: 'text/javascript' })));
    const mute = ctx.createGain(); mute.gain.value = 0; mute.connect(ctx.destination);
    const hasTabAudio = !!(tab && tab.getAudioTracks().length);
    state = {
      ctx, mic, tab, mute, t0: Date.now(), seq: 0, labels: hasTabAudio,
      id: new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-'),
      tabSilentMs: 0, warnedTab: false, copilotCount: 0, lastCopilotLen: 0,
    };
    state.micChain = makeChain(ctx, mic, 'you', false);
    if (hasTabAudio) state.tabChain = makeChain(ctx, new MediaStream(tab.getAudioTracks()), 'them', true);
    if (tab) tab.getVideoTracks().forEach((t) => t.addEventListener('ended', stop));
    state.timer = setInterval(tick, 250);
    state.copilotTimer = setInterval(() => { if ($('auto').checked) runCopilot(); }, 60000);
    state.saveTimer = setInterval(() => save(true), 30000);
    $('dot').classList.add('on');
    $('stop').hidden = false; $('startCall').hidden = true; $('startMic').hidden = true;
    status(hasTabAudio ? 'you + them' : 'mic');
    if (!lines.length) $('lines').innerHTML = '';
  }

  function tick() {
    if (!state) return;
    const s = Math.floor((Date.now() - state.t0) / 1000);
    $('clock').textContent = String(Math.floor(s / 60)).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0');
    const m = state.micChain.level, t = state.tabChain ? state.tabChain.level : 0;
    paintMeter($('micMeter'), m); paintMeter($('tabMeter'), t);
    if (state.tabChain && !state.warnedTab) {
      state.tabSilentMs = t < 0.002 && m > 0.01 ? state.tabSilentMs + 250 : (t >= 0.002 ? 0 : state.tabSilentMs);
      if (state.tabSilentMs > 20000) { state.warnedTab = true; banner("The call tab is silent while you talk. If the others can't be heard here, share again and tick 'Also share tab audio'."); }
    }
  }

  function settingsQuery(prevText) {
    const q = { lang: store.get('lang'), vocab: store.get('vocab'), fix: store.get('fix'), to: store.get('to') };
    if (q.to) q.ctx = prevText;
    for (const k of Object.keys(q)) if (!q[k]) delete q[k];
    return new URLSearchParams(q);
  }

  async function upload(wav, seq, at, who) {
    const line = { seq, at, who, text: '', translation: '', pending: true };
    lines.push(line); lines.sort((a, b) => a.at - b.at); render();
    // Earlier lines go along only as context for the translator, never as a
    // prompt for the speech model.
    const prev = lines.filter((l) => l.text && l !== line).slice(-3).map((l) => l.text).join('\n');
    const url = '/api/transcribe?' + settingsQuery(prev);
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const r = await fetch(url, { method: 'POST', headers: headers({ 'Content-Type': 'audio/wav' }), body: wav });
        const j = await r.json();
        if (!r.ok) { banner(j.error || 'Transcription failed.'); if (r.status === 401) $('settings').showModal(); }
        line.text = (j.text || '').trim();
        line.translation = (j.translation || '').trim();
        break;
      } catch {
        if (attempt === 0) { await new Promise((ok) => setTimeout(ok, 800)); continue; }
        banner('Lost the connection to the server; still listening.');
      }
    }
    line.pending = false;
    const i = lines.indexOf(line); if (!line.text && i >= 0) lines.splice(i, 1);
    render();
  }

  const WHO = { you: 'You', them: 'Them' };
  function render() {
    const box = $('lines');
    const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 40;
    box.innerHTML = '';
    for (const l of lines) {
      const p = document.createElement('p');
      if (l.pending) p.className = 'pending';
      const t = document.createElement('time');
      t.textContent = new Date(l.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
      p.append(t);
      if (l.who) { const b = document.createElement('b'); b.className = 'who ' + l.who; b.textContent = WHO[l.who]; p.append(b); }
      p.append(document.createTextNode(l.pending ? '...' : l.text));
      if (l.translation) { const tr = document.createElement('span'); tr.className = 'tr'; tr.textContent = l.translation; p.append(tr); }
      box.append(p);
    }
    if (atBottom) box.scrollTop = box.scrollHeight;
  }

  function transcriptText() {
    return lines.filter((l) => l.text).map((l) => `[${new Date(l.at).toLocaleTimeString()}] ${l.who ? WHO[l.who] + ': ' : ''}${l.text}${l.translation ? ` (${l.translation})` : ''}`).join('\n');
  }

  function stop() {
    const s = state; if (!s) return;
    s.micChain.flush(); if (s.tabChain) s.tabChain.flush();
    state = null;
    clearInterval(s.timer); clearInterval(s.copilotTimer); clearInterval(s.saveTimer);
    s.micChain.close(); if (s.tabChain) s.tabChain.close();
    s.mic.getTracks().forEach((t) => t.stop());
    if (s.tab) s.tab.getTracks().forEach((t) => t.stop());
    s.ctx.close();
    $('dot').classList.remove('on');
    $('stop').hidden = true; $('startCall').hidden = false; $('startMic').hidden = false;
    status('stopped');
    setTimeout(() => save(false), 3000);
  }

  // ---------- copilot ----------
  async function runCopilot(question = '') {
    const text = transcriptText();
    const s = state || {};
    if (!question) {
      if (!text || text.length === s.lastCopilotLen) return;
      if ((s.copilotCount || 0) >= 40) { $('auto').checked = false; return; }
      s.copilotCount = (s.copilotCount || 0) + 1; s.lastCopilotLen = text.length;
    }
    const out = $('copilot');
    out.classList.add('busy');
    try {
      const r = await fetch('/api/copilot', {
        method: 'POST', headers: headers({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ transcript: text, notes: $('notes').value, question }),
      });
      const j = await r.json();
      out.textContent = r.ok ? j.text : ('Copilot: ' + (j.error || r.status));
      if (r.ok) copilotLog.push({ at: Date.now(), question, text: j.text });
    } catch { out.textContent = 'Copilot: no connection to the server.'; }
    out.classList.remove('busy');
  }
  const copilotLog = [];
  $('askForm').onsubmit = (e) => { e.preventDefault(); const q = $('ask').value.trim(); if (q) { $('ask').value = ''; runCopilot(q); } };

  // ---------- notes ----------
  function markdown() {
    const when = new Date().toLocaleString();
    let md = `# Call notes\n\n${when}\n\n## My notes\n\n${$('notes').value || '(none)'}\n\n## Transcript\n\n${transcriptText() || '(empty)'}\n`;
    if (copilotLog.length) md += `\n## Copilot\n\n` + copilotLog.map((c) => `- ${c.question ? 'Q: ' + c.question + ' / ' : ''}${c.text.replace(/\n/g, ' ')}`).join('\n') + '\n';
    return md;
  }
  const noteId = () => (state && state.id) || store.get('lastId') || new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
  async function save(quiet) {
    const id = noteId(); store.set('lastId', id);
    try { store.set('draft', markdown()); } catch { /* full */ }
    try {
      const r = await fetch('/api/notes', { method: 'POST', headers: headers({ 'Content-Type': 'application/json' }), body: JSON.stringify({ id, markdown: markdown() }) });
      const j = await r.json();
      $('saved').textContent = j.saved ? `saved to ${j.file}` : (quiet ? '' : 'kept in this browser; use Download .md to keep a copy');
    } catch { if (!quiet) $('saved').textContent = 'server unreachable; use Download .md'; }
  }
  $('save').onclick = () => save(false);
  $('download').onclick = () => {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([markdown()], { type: 'text/markdown' }));
    a.download = `call-${noteId()}.md`; a.click();
  };

  $('startCall').onclick = () => start(true);
  $('startMic').onclick = () => start(false);
  $('stop').onclick = stop;
  if (!navigator.mediaDevices || !window.AudioWorkletNode) banner('This browser cannot capture audio here. Use Chrome on http://localhost or https.');
  loadConfig();
  window.kilaziLive = { start, stop, lines, runCopilot };
})();
