import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
const CFG = JSON.parse(readFileSync('C:/Users/gizga/Assistant/.discord/config.json', 'utf8'));
const st = JSON.parse(readFileSync('C:/Users/gizga/Assistant/.discord/gw-state.json', 'utf8'));
const child = spawn(process.execPath, ['C:/Users/gizga/Assistant/agent-plugins/agent-discord/gateway-helper.mjs'], { stdio: ['pipe', 'pipe', 'pipe'] });
const events = [];
let buffer = '';
child.stdout.on('data', (buf) => {
  buffer += String(buf);
  let idx;
  while ((idx = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    if (!line) continue;
    try { events.push(JSON.parse(line)); } catch { console.log('помехой строкой: ' + line.slice(0, 80)); }
  }
});
let errBuf = '';
child.stderr.on('data', (buf) => { errBuf += String(buf); });
child.stdin.write(JSON.stringify({ token: CFG.token, selfId: '1543692270748831844', catchupLimit: 6, state: st, channels: '1543695951041011884' }) + '\n');
setTimeout(() => {
  child.stdin.write('{"denyChannels":"1577460274804559872"}\n');
}, 8000);
setTimeout(() => {
  child.stdin.end();
  setTimeout(() => {
    const counts = {};
    for (const e of events) { const k = e.event || '?'; counts[k] = (counts[k] || 0) + 1; }
    console.log('получено событий: ' + events.length + ' | по видам: ' + JSON.stringify(counts));
    const hello = events.find((e) => e.event === 'hello');
    const ready = events.find((e) => e.event === 'ready' || e.event === 'resumed');
    console.log('приветствие: узел Node ' + (hello && hello.nodeVersion) + ' | намёки ' + (hello && hello.intents) + ' | фильтров каналов ' + (hello && hello.filtered && hello.filtered.channels) + ' | боты пропускаются: ' + (hello && !hello.allowBots));
    console.log('готовность: ' + (ready ? ready.event + ' | сессия длиной ' + String(ready.sessionId || '').length + ' знаков' : 'НЕ ДОЖДАЛИСЬ'));
    for (const e of events.filter((x) => x.event === 'message').slice(0, 3)) {
      console.log('сообщение: канал длиной ' + String(e.channelId).length + ' знаков | автор «' + String(e.author).slice(0, 12) + '» | бот: ' + e.bot + ' | знак ' + String(e.content).length + ' | источник ' + e.source + ' | упоминание меня: ' + e.mentionsMe + (e.security ? ' | флаги ' + e.security.join('/') : ''));
    }
    const warns = events.filter((e) => e.event === 'warn');
    console.log('предупреждений: ' + warns.length + (warns.length ? ' | первое: ' + String(warns[0].text).slice(0, 90) : ''));
    const closed = events.filter((e) => e.event === 'closed');
    console.log('строк stderr: ' + errBuf.trim().split('\n').filter(Boolean).length + ' | событий закрытия: ' + closed.length);
    process.exitCode = hello && ready ? 0 : 1;
  }, 1500);
}, 20000);