// selftest для @local/agent-stt: поднимает mock-хаб в процессе и гоняет по нему
// реальный код плагина (raw-режим, openai-режим, 401-повтор, sniff, обрезка wav,
// лимиты, url-режим вкл/выкл). Живой хаб не нужен; проверять живьём надо отдельно
// (live-probe.mjs). 12 проверок, exit 1 при любом провале.
import { createServer } from 'node:http';
import { writeFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const calls = [];
let issued = 'tok-1';
let seenTokens = 0;
let requireLogin = true;

function wav(seconds, rate = 16000) {
  const data = Buffer.alloc(seconds * rate * 2, 0x40);
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + data.length, 4); h.write('WAVE', 8);
  h.write('fmt ', 12); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
  h.writeUInt32LE(rate, 24); h.writeUInt32LE(rate * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34);
  h.write('data', 36); h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
}

const srv = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const body = Buffer.concat(chunks);
  calls.push({ path: url.pathname + (url.search || ''), method: req.method, bytes: body.length, auth: req.headers.authorization || '', ct: req.headers['content-type'] || '' });
  const send = (code, obj, ct = 'application/json') => { res.writeHead(code, { 'Content-Type': ct }); res.end(typeof obj === 'string' ? obj : JSON.stringify(obj)); };
  if (url.pathname === '/api/auth/login') {
    const j = JSON.parse(body.toString('utf8') || '{}');
    if (j.username !== 'tester' || j.password !== 'secret') return send(401, { detail: 'wrong' });
    return send(200, { access_token: issued });
  }
  if (url.pathname === '/api/inference/audio/stt/status') {
    seenTokens++;
    if (requireLogin && req.headers.authorization !== 'Bearer ' + issued) return send(401, { detail: 'expired' });
    return send(200, { model: 'large-v3-turbo', loaded: true, keep_alive_seconds: 300 });
  }
  if (url.pathname === '/v1/models') return send(200, { data: [{ id: 'large-v3-turbo' }, { id: 'qwen3-asr-0.6b' }] });
  if (url.pathname === '/api/inference/audio/transcribe/raw') {
    if (requireLogin && req.headers.authorization !== 'Bearer ' + issued) return send(401, { detail: 'expired' });
    return send(200, { text: 'привет это проверка ушей', language: 'ru', duration: 3 });
  }
  if (url.pathname === '/v1/audio/transcriptions') {
    if (requireLogin && req.headers.authorization !== 'Bearer ' + issued) return send(401, { detail: 'expired' });
    const s = body.toString('latin1');
    if (!s.includes('name="file"') || !s.includes('name="model"')) return send(400, { error: 'multipart missing fields' });
    return send(200, { text: 'openai mode works', language: 'en', duration: 1 });
  }
  if (url.pathname === '/audio/short.wav') { const b = wav(2); res.writeHead(200, { 'Content-Type': 'audio/wav', 'Content-Length': String(b.length) }); return res.end(b); }
  if (url.pathname === '/audio/big.wav') { res.writeHead(413, { 'Content-Type': 'text/plain' }); return res.end('too big'); }
  return send(404, { detail: 'no route' });
});
await new Promise((r) => srv.listen(0, '127.0.0.1', r));
const base = 'http://127.0.0.1:' + srv.address().port;

const cfg = { sttUrl: base, sttModel: 'large-v3-turbo', sttUser: 'tester', sttPassword: 'secret', sttPath: '/api/inference/audio/transcribe/raw', timeoutSeconds: 20, maxMb: 1, allowRemote: true };
const registered = [];
const ctx = { tools: { register: (t) => registered.push(t) } };
const mod = await import('./index.js');
mod.apply(ctx, cfg);
const byName = Object.fromEntries(registered.map((t) => [t.name, t]));
const tmpFile = join(tmpdir(), 'agent-stt-self.wav');
writeFileSync(tmpFile, wav(3));

const results = [];
const T = async (label, fn) => { try { results.push([label, await fn()]); } catch (e) { results.push([label, false, String((e && e.message) || e)]); } };

await T('tools registered exactly three', () => registered.length === 3 && !!byName.stt_health && !!byName.stt_transcribe && !!byName.stt_transcribe_url);
await T('health reports readiness + models', async () => { const v = await byName.stt_health.execute({}); return v.ok === true && /loaded/.test(v.data.hubStatus) && /requested model present: yes/.test(v.data.models); });
await T('transcribe returns text+language+source', async () => { const v = await byName.stt_transcribe.execute({ path: tmpFile, language: 'ru' }); return v.ok === true && /проверка ушей/.test(v.data.text) && v.data.language === 'ru' && /audio\/wav/.test(v.data.source); });
await T('raw endpoint got raw bytes (no multipart)', () => calls.some((c) => c.path.startsWith('/api/inference/audio/transcribe/raw?model=large-v3-turbo') && c.ct === 'audio/wav' && c.bytes > 44));
await T('language auto omits param', async () => { const before = calls.length; await byName.stt_transcribe.execute({ path: tmpFile }); const c = calls.slice(before).find((x) => x.path.startsWith('/api/inference/audio/transcribe/raw')); return !!c && !/language=/.test(c.path); });
await T('minutes cap clips a long wav and says so', async () => { const long = join(tmpdir(), 'agent-stt-long.wav'); writeFileSync(long, wav(90)); const before = calls.length; const v = await byName.stt_transcribe.execute({ path: long, minutes: 1 }); const c = calls.slice(before).find((x) => x.path.startsWith('/api/inference/audio/transcribe/raw')); unlinkSync(long); return v.ok === true && /first 1 minutes of 2813 KB/.test(v.data.source) && !!c && c.bytes > 44 && c.bytes < 1048576; });
await T('sniff ignores lying extension', async () => { const bad = join(tmpdir(), 'agent-stt-lied.mp3'); writeFileSync(bad, wav(1)); const v = await byName.stt_transcribe.execute({ path: bad }); unlinkSync(bad); return v.ok === true && /audio\/wav/.test(v.data.source); });
await T('oversized file rejected with advice', async () => { const big = join(tmpdir(), 'agent-stt-big.bin'); writeFileSync(big, Buffer.alloc(1.2 * 1024 * 1024, 7)); const v = await byName.stt_transcribe.execute({ path: big }); unlinkSync(big); return v.ok === false && /over the agent-stt limit/.test(v.error) && /maxMb/.test(v.error); });
await T('url mode downloads and transcribes', async () => { const v = await byName.stt_transcribe_url.execute({ url: base + '/audio/short.wav', name: 'voice.wav' }); return v.ok === true && /проверка ушей/.test(v.data.text) && /short\.wav/.test(v.data.source); });
await T('url mode refuses non-http scheme', async () => { const v = await byName.stt_transcribe_url.execute({ url: 'ftp://example.com/a.wav' }); return v.ok === false && /only http\(s\)/.test(v.error); });
await T('401 triggers re-login and succeeds', async () => { issued = 'tok-2'; const before = calls.length; const v = await byName.stt_transcribe.execute({ path: tmpFile }); const hit = calls.slice(before).some((c) => c.path === '/api/auth/login'); return v.ok === true && hit; });
await T('openai mode posts multipart and works', async () => { const r2 = []; const ctx2 = { tools: { register: (t) => r2.push(t) } }; mod.apply(ctx2, Object.assign({}, cfg, { openaiMode: true })); const t2 = r2.find((x) => x.name === 'stt_transcribe'); const v = await t2.execute({ path: tmpFile }); return v.ok === true && /openai mode works/.test(v.data.text); });

let fail = 0;
for (const r of results) { const ok = r[1] === true; if (!ok) fail++; console.log((ok ? 'PASS ' : 'FAIL ') + r[0] + (ok ? '' : ' — ' + (r[2] || 'returned ' + JSON.stringify(r[1])))); }
try { unlinkSync(tmpFile); } catch { /* temp file already gone */ }
srv.close();
console.log('итог: ' + (results.length - fail) + '/' + results.length + (fail === 0 ? ' — самопроверка чистая' : ' — есть провалы'));
process.exit(fail === 0 ? 0 : 1);
