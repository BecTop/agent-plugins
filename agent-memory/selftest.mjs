// Чистый прогон движка памяти (без каркаса): фейковое хранилище вместо домена.
import { MemoryUnit, QdrantMirror, tokenize, embed, MAX_TEXT } from './engine.js';

const log = [];
const ok = [];
const bad = [];
function check(name, cond, extra) { (cond ? ok : bad).push(name + (extra ? ' (' + extra + ')' : '')); }

// 1) Лексический поиск: точное слово должно быть выше похожей фразы.
const mem = { state: null };
const unit = new MemoryUnit({
  namespace: 'demo', maxRecords: 200, lexicalBonusWeight: 0.15,
  qdrant: new QdrantMirror({ url: '', collection: 'x', dim: 768 }),
  persist: async (state) => { mem.state = JSON.parse(JSON.stringify(state)); },
});
unit.load({ points: [], watermark: 0 });
const a = await unit.store({ text: 'Discord bot token rotates every deploy; the bridge listens on port 3910 with intents.', kind: 'detail', project: 'house' });
check('хранение вернуло идентификатор длиной 36 знаков', String(a.id).length === 36, 'длина ' + String(a.id).length);
check('повторное сохранение того же текста заменяет запись (тот же идентификатор)', (await unit.store({ text: 'Discord bot token rotates every deploy; the bridge listens on port 3910 with intents.', kind: 'detail', project: 'house' })).id === a.id);
await unit.store({ text: 'The renderer draws frames at sixty frames per second on the GPU.', kind: 'code', project: 'gamelab' });
await unit.store({ text: 'Утренний дозор стартует в восемь ноль ноль по Минску, режим совы.', kind: 'dialogue', project: 'house', tags: ['озор', 'режим'] });
check('сохранение пустого текста отвергается', await unit.store({ text: '   ', kind: 'detail' }).then(() => false, () => true));

const r1 = await unit.recall({ query: 'discord bot token port', limit: 3 });
check('лексический ранг ставит точное совпадение первым', String(r1.results[0]?.id) === String(a.id), 'режим ' + r1.mode + ', верх ' + String(r1.results[0]?.kind));
check('в выдаче нет записей чужих пространств', r1.results.every((x) => !x.namespace || x.namespace === 'demo'));
check('метка режима — лексическая', r1.mode === 'lexical');
const r2 = await unit.recall({ query: 'дозор режим совы', limit: 3, kind: 'dialogue' });
check('фильтр по виду работает на кириллице', r2.results.length === 1 && r2.results[0].kind === 'dialogue', 'нашлось ' + r2.results.length);
const r3 = await unit.recall({ query: 'render frames GPU sixty', limit: 2, project: 'gamelab' });
check('фильтр по проекту работает', r3.results.length === 1 && r3.results[0].project === 'gamelab');

// 2) Ёмкость: старые записи вытесняются, счётчик не растёт бесконечно.
const small = new MemoryUnit({ namespace: '', maxRecords: 50, qdrant: new QdrantMirror({ url: '', collection: 'x', dim: 768 }), persist: async () => {} });
small.load({ points: [], watermark: 0 });
for (let i = 0; i < 60; i++) await small.store({ text: 'note number ' + i + ' about widget tuning protocol ' + (i % 7), kind: 'detail' });
check('записи вытесняются по ёмкости', small.size === 50, 'размер ' + small.size);

// 3) Загруженное состояние с мусором: мусор выбрасывается, остальное читается.
const dirty = new MemoryUnit({ namespace: '', maxRecords: 100, qdrant: new QdrantMirror({ url: '', collection: 'x', dim: 768 }), persist: async () => {} });
dirty.load({ points: [null, 7, { id: 'x1', text: 'keep this memory about the gateway listener', kind: 'detail' }, { id: 'x2', text: '', kind: 'detail' }], watermark: 9 });
check('битые записи при загрузке отбрасываются', dirty.size === 1 && dirty.droppedRecords === 3, 'осталось ' + dirty.size + ', отброшено ' + dirty.droppedRecords);

// 4) Обрезка слишком длинного текста и детерминированный вектор.
const trunc = new MemoryUnit({ namespace: '', maxRecords: 100, qdrant: new QdrantMirror({ url: '', collection: 'x', dim: 768 }), persist: async () => {} });
trunc.load({ points: [], watermark: 0 });
const tr = await trunc.store({ text: 'a'.repeat(9000), kind: 'detail' });
check('длинный текст обрезается по лимиту', trunc.size === 1 && trunc.state.points[0].text.length === MAX_TEXT, 'длина ' + (trunc.state.points[0] ?? {}).text?.length);
const trFound = await trunc.recall({ query: 'a'.repeat(12), limit: 1 });
check('обрезанная запись всё равно находится по куску слова', trFound.results.length === 1 && trFound.results[0].id === tr.id, 'нашлось ' + trFound.results.length);
const v1 = embed('discord gateway heartbeat interval', 768);
const v2 = embed('discord gateway heartbeat interval', 768);
check('вектор детерминирован', JSON.stringify(v1) === JSON.stringify(v2) && v1.length === 768);
let norm = 0; for (const x of v1) norm += x * x;
check('вектор нормирован к длине 1', Math.abs(Math.sqrt(norm) - 1) < 0.01, 'длина ' + Math.sqrt(norm).toFixed(4));
check('токенизатор держит кириллицу и латиницу', tokenize('Discord дозор мост').length === 3 && tokenize('Discord дозор мост')[1] === 'дозор', 'слов ' + tokenize('Discord дозор мост').length);
const digits = new MemoryUnit({ namespace: '', maxRecords: 100, qdrant: new QdrantMirror({ url: '', collection: 'x', dim: 768 }), persist: async () => {} });
digits.load({ points: [], watermark: 0 });
const dg = await digits.store({ text: 'lease reference ' + '9'.repeat(12) + '31415926' + '7'.repeat(12) + ' is filed under archive', kind: 'detail' });
const dgFound = await digits.recall({ query: '9'.repeat(6) + '314159', limit: 1 });
check('длинные цифровые куски находятся по подстроке', dgFound.results.length === 1 && dgFound.results[0].id === dg.id, 'нашлось ' + dgFound.results.length);

// 5) forgetting: удаление своей записи и отказ на чужом идентификаторе.
const f1 = await unit.forget({ id: a.id });
check('запись удаляется', f1.deleted === true && unit.size === 2);
const f2 = await unit.forget({ id: 'no-such-id' });
check('несуществующий идентификатор: удаления нет', f2.deleted === false);

// 6) Проба недоступного зеркала не должна ломать выдачу.
const dead = new MemoryUnit({ namespace: '', qdrant: new QdrantMirror({ url: 'http://127.0.0.1:1', collection: 'x', dim: 768, timeoutMs: 1500 }), persist: async () => {} });
dead.load({ points: [], watermark: 0 });
const d1 = await dead.store({ text: 'qdrant is unreachable but memory still works fine', kind: 'detail' });
check('сохранение при недоступном зеркале всё равно успешно', d1.vector === 'failed' && dead.size === 1, 'зеркало ' + d1.vector);
const d2 = await dead.recall({ query: 'unreachable memory works', limit: 3 });
check('поиск при недоступном зеркале падает на лексику', d2.mode === 'lexical' && d2.results.length === 1);
const d3 = await dead.forget({ id: d1.id });
check('удаление при недоступном зеркале работает', d3.deleted === true);

const st = unit.stats();
check('сводка без полей-пустышек', !('mirrorError' in st) && st.total === 2, 'видов ' + Object.keys(st).length);
log.push('годные проверки: ' + ok.length, 'провальные проверки: ' + bad.length);
for (const b of bad) log.push('ПРОВАЛ: ' + b);
console.log(log.join('\n'));
process.exitCode = bad.length ? 1 : 0;