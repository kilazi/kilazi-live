'use strict';
// Offline smoke test: a fake OpenAI on a local port, then the real server
// against it. Checks transcribe, the text filters, vocabulary, fixes,
// translation, copilot, notes and access codes.
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');

const F = require('../src/filters');
let reply = null;       // what the fake transcriber says next
let lastForm = '';      // the multipart body it received
const fake = http.createServer((req, res) => {
  const parts = []; req.on('data', (c) => parts.push(c));
  req.on('end', () => {
    const raw = Buffer.concat(parts);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (req.url.endsWith('/audio/transcriptions')) {
      lastForm = raw.toString('latin1');
      res.end(JSON.stringify({ text: reply ?? `heard ${raw.length > 100 ? 'audio' : 'nothing'}` }));
    } else {
      const sys = JSON.parse(raw.toString()).messages[0].content;
      res.end(JSON.stringify({ choices: [{ message: { content: /translate/i.test(sys) ? 'we sign on monday' : 'ask about the budget' } }] }));
    }
  });
});
const field = (name) => { const m = lastForm.match(new RegExp(`name="${name}"\\r\\n\\r\\n([^\\r]*)`)); return m ? m[1] : null; };

// filters, offline
assert.ok(F.isJunk('Thanks for watching.') && F.isJunk('Thank you for watching so far. See you next time!'));
assert.ok(F.isJunk('Thank you. Thank you. Thank you.') && F.isJunk('...') && !F.isJunk('Thank you, that works for me.'));
assert.ok(F.isPromptEcho('Acme, Kubernetes, Postgres', 'Acme, Kubernetes, Postgres, Redis'));
assert.ok(F.wrongScript('Привет как дела', 'en') && !F.wrongScript('Привет как дела', '') && !F.wrongScript('hola qué tal', 'es'));
assert.equal(F.speechText({ text: 'a b', segments: [{ text: 'hello there', no_speech_prob: 0.1, avg_logprob: -0.2 }, { text: 'bye', no_speech_prob: 0.9, avg_logprob: -1.5 }] }), 'hello there');
assert.equal(F.applyFixes('ship the jason to cooper netties', F.parseFixes('jason = JSON\ncooper netties=Kubernetes')).text, 'ship the JSON to Kubernetes');
assert.equal(F.applyFixes('jasonville', F.parseFixes('jason=JSON')).text, 'jasonville');
assert.ok(F.vocabPrompt(F.vocabList('a'.repeat(50) + ',b', Array(40).fill('word').map((w, i) => w + i).join(','))).length <= F.PROMPT_MAX);
assert.equal(F.keepTranslation('vamos', 'Let us go, and then we will sign the whole contract on Monday morning with everyone'), '');
assert.equal(F.keepTranslation('ok dale', 'ok dale'), '');
assert.equal(F.keepTranslation('firmamos el lunes', 'we sign on monday'), 'we sign on monday');

function wav(seconds) { const b = Buffer.alloc(44 + seconds * 32000); b.write('RIFF', 0); return b; }

(async () => {
  await new Promise((r) => fake.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${fake.address().port}`;
  const notesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kl-notes-'));
  const { create } = require('../src/server');
  const mk = (extra) => create({
    openaiKey: 'server-key', openaiBase: base, transcribeModel: 'm', copilotProvider: 'openai', copilotModel: 'm',
    httpUrl: '', httpToken: '', agentPath: '', keepKeyEnv: false, allowTools: false, codes: {}, codeDailyMinutes: 1,
    notesDir, hideCredit: false, vocab: 'Acme', fixes: 'jason=JSON', ...extra,
  });
  const listen = (srv) => new Promise((r) => srv.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${srv.address().port}`)));

  const open = mk(); const u = await listen(open);
  let r = await fetch(`${u}/api/transcribe`, { method: 'POST', body: wav(2) });
  assert.equal((await r.json()).text, 'heard audio');
  // vocabulary is the only prompt; earlier transcript text is never sent as one
  r = await fetch(`${u}/api/transcribe?vocab=Kubernetes&prompt=old%20line`, { method: 'POST', body: wav(1) });
  assert.equal(field('prompt'), 'Acme, Kubernetes');
  reply = 'Thanks for watching!';
  r = await fetch(`${u}/api/transcribe`, { method: 'POST', body: wav(1) });
  assert.equal((await r.json()).text, '');
  reply = 'send the jason and the yaml';
  r = await fetch(`${u}/api/transcribe?fix=${encodeURIComponent('yaml = YAML')}`, { method: 'POST', body: wav(1) });
  assert.equal((await r.json()).text, 'send the JSON and the YAML');
  reply = 'firmamos el lunes';
  r = await fetch(`${u}/api/transcribe?lang=es&to=en&ctx=hola`, { method: 'POST', body: wav(1) });
  let j = await r.json();
  assert.equal(j.text, 'firmamos el lunes'); assert.equal(j.translation, 'we sign on monday');
  assert.equal(field('language'), 'es');
  reply = null;
  r = await fetch(`${u}/api/copilot`, { method: 'POST', body: JSON.stringify({ transcript: 'hello' }) });
  assert.equal((await r.json()).text, 'ask about the budget');
  r = await fetch(`${u}/api/notes`, { method: 'POST', body: JSON.stringify({ id: '../evil', markdown: '# hi' }) });
  assert.ok((await r.json()).saved && fs.existsSync(path.join(notesDir, 'evil.md')));
  r = await fetch(`${u}/index.html`); assert.equal(r.status, 200);
  r = await fetch(`${u}/../package.json`); assert.notEqual(r.status, 200);

  const coded = mk({ codes: { good: 'openai' } }); const c = await listen(coded);
  r = await fetch(`${c}/api/transcribe`, { method: 'POST', body: wav(2) }); assert.equal(r.status, 401);
  r = await fetch(`${c}/api/transcribe`, { method: 'POST', headers: { 'X-Access-Code': 'bad' }, body: wav(2) }); assert.equal(r.status, 401);
  r = await fetch(`${c}/api/transcribe`, { method: 'POST', headers: { 'X-Access-Code': 'good' }, body: wav(2) }); assert.equal(r.status, 200);
  r = await fetch(`${c}/api/transcribe`, { method: 'POST', headers: { 'X-Access-Code': 'good' }, body: wav(70) }); assert.equal(r.status, 429);
  r = await fetch(`${c}/api/notes`, { method: 'POST', headers: { 'X-Access-Code': 'good' }, body: JSON.stringify({ id: 'x', markdown: 'y' }) });
  assert.equal((await r.json()).saved, false);
  r = await fetch(`${c}/api/config`); assert.equal((await r.json()).needsCode, true);

  console.log('smoke ok');
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
