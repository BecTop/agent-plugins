// agent-memory engine: a self-contained long-term memory for one DSH profile.
// No external services are required for the default (lexical) mode: it persists to
// the DSH storage domain (a JSON file under the configured root) and scores matches
// with a deterministic lexical algorithm. When a Qdrant URL is configured and
// reachable, the same points are also mirrored to a Qdrant collection and searches
// are vector-ranked, with automatic fallback to lexical scoring if Qdrant is down.
// Pure module: no DSH imports, so it can be tested with plain node.
// This file is meant to be adapted: the scoring, limits, and shapes live here only.

import { createHash } from 'node:crypto';

export const KINDS = ['detail', 'experience', 'dialogue', 'code'];
export const MAX_TEXT = 8000;

// ---------------------------------------------------------------------------
// Tokenizer and lexical scoring (deterministic, model-free, network-free).
// Latin/Cyrillic/word characters are kept as words; CJK characters add unigrams.
// Score = dot(a,b) / (|a|*|b|) * min(3, 1 + overlap), where overlap counts query
// words present in the record. A rare exact word adds a small IDF-style bonus.
// ---------------------------------------------------------------------------

const CJK_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;
// Words longer than this are also emitted as overlapping slices, so a digit run
// inside a longer word (an id, a timestamp, a long token) stays findable by
// substring queries. Slices are whole-string windows: no stem claims are made.
const LONG_WORD = 16;
const SLICE = 12;

export function tokenize(text) {
  const lower = String(text ?? '').toLowerCase();
  const words = [];
  for (const m of lower.matchAll(/[\p{L}\p{N}][\p{L}\p{N}'’-]*/gu)) {
    words.push(m[0]);
    if (m[0].length > LONG_WORD) {
      for (let j = 0; j + SLICE <= m[0].length; j += 6) words.push(m[0].slice(j, j + SLICE));
    }
  }
  for (const ch of lower) if (CJK_RE.test(ch)) words.push(ch);
  return words;
}

export function termVector(text) {
  const map = new Map();
  for (const w of tokenize(text).slice(0, 2000)) map.set(w, (map.get(w) ?? 0) + 1);
  let norm = 0;
  for (const v of map.values()) norm += v * v;
  norm = Math.sqrt(norm) || 1;
  for (const [k, v] of map) map.set(k, v / norm);
  return { map, norm };
}

export function lexicalScore(queryVec, pointVec, idf, bonusWeight) {
  let dot = 0;
  let overlap = 0;
  for (const [t, w] of queryVec.map) {
    const pw = pointVec.map.get(t);
    if (pw === undefined) continue;
    dot += w * pw;
    overlap += 1;
    const rare = idf.get(t);
    if (rare !== undefined) dot += w * rare * bonusWeight;
  }
  const capped = Math.min(3, 1 + overlap);
  return { score: dot * capped, overlap };
}

// ---------------------------------------------------------------------------
// Deterministic hashed bag-of-words embedder for the optional Qdrant mirror
// (ported from the harness-local memory engine). Same vector function on both
// sides, so the mirror and the fallback ranking agree on tokens.
// ---------------------------------------------------------------------------

function fnv1a(str, seed) {
  let h = seed >>> 0;
  for (let i = 0; i < str.length;) {
    const cp = str.codePointAt(i);
    i += cp > 0xffff ? 2 : 1;
    h ^= cp;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

export function embed(text, dim) {
  const vec = new Float64Array(dim);
  const words = tokenize(text).slice(0, 2000);
  const add = (token, weight) => {
    const d = fnv1a(token, 0x811c9dc5) % dim;
    const sign = fnv1a(token, 0x9747b28c) & 0x80000000 ? -1 : 1;
    vec[d] += weight * sign;
  };
  for (let i = 0; i < words.length; i++) {
    add(words[i], 1);
    if (i > 0) add('b:' + words[i - 1] + ' ' + words[i], 0.7);
  }
  for (const w of words) {
    if (w.length >= 4 && w.length <= 24) {
      for (let j = 0; j + 3 <= w.length; j++) add('t:' + w.slice(j, j + 3), 0.4);
    }
  }
  let norm = 0;
  for (let i = 0; i < dim; i++) norm += vec[i] * vec[i];
  norm = Math.sqrt(norm) || 1;
  const out = new Array(dim);
  for (let i = 0; i < dim; i++) out[i] = Number((vec[i] / norm).toPrecision(6));
  return out;
}

// ---------------------------------------------------------------------------
// Validator shim for the host storage-domain layer.
// The domain layer uses only two schema methods — `parse` (throw on failure)
// and `safeParse` (report), which zod satisfies — so the plugin ships its
// own tiny validators instead of depending on a schema library: the unit is a
// JSON file that this same module already reads and rewrites defensively, so
// a hard validation failure at open would only blind the whole memory.
// ---------------------------------------------------------------------------

export function vString(v) { return typeof v === 'string' && v.length > 0; }

export function vNumber(v) { return Number.isFinite(v); }

export function vArray(itemCheck) {
  return (v) => Array.isArray(v) && v.every(itemCheck);
}

export function vRecord(fields) {
  return (v) => {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
    for (const [key, check] of Object.entries(fields)) {
      if (check.optional) {
        if (v[key] !== undefined && !check.value(v[key])) return false;
        continue;
      }
      if (!check.value(v[key])) return false;
    }
    return true;
  };
}

export function validator(checkFn) {
  return {
    parse(value) {
      if (checkFn(value)) return value;
      const err = new Error('invalid-record: value failed the domain record schema');
      err.name = 'DomainSchemaRefusal';
      throw err;
    },
    safeParse(value) {
      if (checkFn(value)) return { success: true, data: value };
      return { success: false, error: new Error('value failed the domain record schema') };
    },
  };
}

// ---------------------------------------------------------------------------
// Record shape helpers.
// ---------------------------------------------------------------------------

export function idFor(text, kind, project) {
  const h = createHash('sha1').update(`${kind}|${project || ''}|${text}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

export function makeRecord({ text, kind, project, tags, namespace }) {
  const clean = String(text ?? '').trim();
  if (!clean) throw new Error('store: `text` must be a non-empty string');
  const rec = {
    id: idFor(clean, kind, project || ''),
    text: clean.length > MAX_TEXT ? clean.slice(0, MAX_TEXT) : clean,
    kind,
    ts: new Date().toISOString(),
  };
  if (namespace) rec.namespace = namespace;
  if (project) rec.project = String(project);
  if (Array.isArray(tags) && tags.length > 0) rec.tags = tags.map(String).slice(0, 16);
  return rec;
}

// The domain validates stored records on open, so normalization happens here
// instead: anything unreadable is dropped (with a count) rather than rejected,
// so one bad line never blinds the whole memory.
export function sanitizeState(state) {
  const points = Array.isArray(state?.points) ? state.points : [];
  const kept = [];
  let dropped = 0;
  for (const p of points) {
    if (!p || typeof p !== 'object' || typeof p.id !== 'string' || typeof p.text !== 'string' || !p.text.trim()) { dropped += 1; continue; }
    const rec = { id: p.id, text: p.text, kind: KINDS.includes(p.kind) ? p.kind : 'detail', ts: typeof p.ts === 'string' ? p.ts : new Date().toISOString() };
    if (typeof p.namespace === 'string' && p.namespace) rec.namespace = p.namespace;
    if (typeof p.project === 'string' && p.project) rec.project = p.project;
    if (Array.isArray(p.tags)) rec.tags = p.tags.map(String).slice(0, 16);
    if (typeof p.seq === 'number') rec.seq = p.seq;
    kept.push(rec);
  }
  return {
    points: kept,
    watermark: Number.isFinite(state?.watermark) ? state.watermark : 0,
    dropped,
  };
}

// ---------------------------------------------------------------------------
// Optional Qdrant REST mirror. Every call is guarded: a failure only disables
// vector ranking for that call, the lexical path keeps working.
// ---------------------------------------------------------------------------

export class QdrantMirror {
  constructor({ url, collection, dim, apiKey, timeoutMs = 5000 }) {
    this.url = String(url || '').replace(/\/+$/, '');
    this.collection = collection;
    this.dim = dim;
    this.apiKey = apiKey;
    this.timeoutMs = timeoutMs;
    this.lastError = null;
  }

  get enabled() { return this.url !== ''; }

  headers() {
    const h = { 'content-type': 'application/json' };
    if (this.apiKey) h['api-key'] = this.apiKey;
    return h;
  }

  async call(path, opts = {}) {
    const res = await fetch(this.url + path, {
      method: opts.method || 'GET',
      headers: this.headers(),
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!res.ok) {
      const detail = (await res.text().catch(() => '')).slice(0, 200);
      throw new Error(`qdrant ${opts.method || 'GET'} ${path} -> HTTP ${res.status}: ${detail}`);
    }
    return res.json();
  }

  async probe() {
    try { await this.call('/collections/' + this.collection); return { reachable: true, exists: true }; } catch {}
    try {
      const res = await fetch(this.url + '/collections', { headers: this.headers(), signal: AbortSignal.timeout(this.timeoutMs) });
      if (res.ok) { this.lastError = null; return { reachable: true, exists: false }; }
      throw new Error(`HTTP ${res.status}`);
    } catch (e) {
      this.lastError = String(e?.message || e);
      return { reachable: false, exists: false, error: this.lastError };
    }
  }

  async ensureCollection() {
    try {
      await this.call(`/collections/${this.collection}`, { method: 'PUT', body: { vectors: { size: this.dim, distance: 'Cosine' } } });
      this.lastError = null;
      return true;
    } catch (e) { this.lastError = String(e?.message || e); return false; }
  }

  async upsert(rec) {
    await this.call(`/collections/${this.collection}/points`, {
      method: 'PUT',
      body: { points: [{ id: rec.id, vector: embed(rec.text, this.dim), payload: rec }] },
    });
    this.lastError = null;
  }

  async delete(id) {
    await this.call(`/collections/${this.collection}/points/delete`, { method: 'POST', body: { points: [String(id)] } });
    this.lastError = null;
  }

  async search(vector, limit, must) {
    const body = { vector, limit: Math.max(1, Math.min(50, Number(limit) || 10)), with_payload: false };
    if (must && must.length) body.filter = { must };
    const r = await this.call(`/collections/${this.collection}/points/search`, { method: 'POST', body });
    this.lastError = null;
    return (r.result || []).map((p) => ({ id: p.id, score: Number((p.score ?? 0).toFixed(4)) }));
  }
}

// ---------------------------------------------------------------------------
// The memory unit: owns the point list, ranks recalls, mirrors to Qdrant.
// Persistence is delegated to the host (`persist`), which writes the whole
// state through the storage domain; this class never touches files itself.
// ---------------------------------------------------------------------------

export class MemoryUnit {
  constructor(opts) {
    this.namespace = opts.namespace || '';
    this.maxRecords = Math.max(50, Number(opts.maxRecords) || 5000);
    this.bonusWeight = Number.isFinite(opts.lexicalBonusWeight) ? opts.lexicalBonusWeight : 0.15;
    this.qdrant = opts.qdrant instanceof QdrantMirror ? opts.qdrant : new QdrantMirror({ url: '', collection: 'x', dim: 768 });
    this.persist = opts.persist;
    this.state = { points: [], watermark: 0 };
    this.droppedRecords = 0;
    this._vecs = new Map();
    this._idf = null;
  }

  load(rawState) {
    const clean = sanitizeState(rawState);
    this.state = { points: clean.points, watermark: Number.isFinite(clean.watermark) ? clean.watermark : 0 };
    this.droppedRecords = clean.dropped;
    this._vecs = new Map();
    this._idf = null;
    return this;
  }

  get size() { return this.state.points.length; }

  _vecFor(rec) {
    let v = this._vecs.get(rec.id);
    if (!v) { v = termVector(rec.text); this._vecs.set(rec.id, v); }
    return v;
  }

  _idfMap() {
    if (this._idf) return this._idf;
    const df = new Map();
    for (const p of this.state.points) {
      for (const t of termVector(p.text).map.keys()) df.set(t, (df.get(t) ?? 0) + 1);
    }
    const total = Math.max(1, this.state.points.length);
    const idf = new Map();
    for (const [t, n] of df) idf.set(t, Math.log(1 + total / (1 + n)) / 4);
    this._idf = idf;
    return idf;
  }

  _mustFilter() {
    const must = [];
    if (this.namespace) must.push({ key: 'namespace', match: { value: this.namespace } });
    return must;
  }

  _scoped(rec) {
    return !this.namespace || rec.namespace === undefined || rec.namespace === this.namespace;
  }

  // Cross-namespace search is possible only in lexical mode (vectors for other
  // namespaces live in the same file, so ranking stays local and honest).
  candidates(kind, project) {
    return this.state.points.filter((p) => this._scoped(p)
      && (!kind || p.kind === kind)
      && (!project || p.project === project));
  }

  lexicalRank(query, limit, kind, project) {
    const qv = termVector(query);
    const idf = this._idfMap();
    const scored = [];
    for (const p of this.candidates(kind, project)) {
      const { score, overlap } = lexicalScore(qv, this._vecFor(p), idf, this.bonusWeight);
      if (score > 0.0001) scored.push({ rec: p, score, overlap });
    }
    scored.sort((a, b) => b.score - a.score || (a.rec.ts < b.rec.ts ? -1 : 1));
    return scored.slice(0, limit).map(({ rec, score }) => ({ ...rec, score: Number(score.toFixed(4)) }));
  }

  async store({ text, kind = 'detail', project, tags }) {
    const rec = makeRecord({ text, kind: KINDS.includes(kind) ? kind : 'detail', project, tags, namespace: this.namespace });
    const existing = this.state.points.findIndex((p) => p.id === rec.id);
    if (existing >= 0) this.state.points[existing] = rec;
    else this.state.points.push(rec);
    this.state.watermark = (this.state.watermark || 0) + 1;
    rec.seq = this.state.watermark;
    if (this.state.points.length > this.maxRecords) {
      // Drop the oldest by timestamp to stay under the configured capacity.
      this.state.points.sort((a, b) => (a.ts < b.ts ? -1 : 1));
      const removed = this.state.points.splice(0, this.state.points.length - this.maxRecords);
      for (const r of removed) this._vecs.delete(r.id);
      this._idf = null;
      if (this.qdrant.enabled) {
        for (const r of removed) { try { await this.qdrant.delete(r.id); } catch {} }
      }
    }
    this._vecs.delete(rec.id);
    this._idf = null;
    await this.persist(this.state);
    let vector = 'off';
    if (this.qdrant.enabled) {
      try {
        await this.qdrant.ensureCollection();
        await this.qdrant.upsert(rec);
        vector = 'ok';
      } catch (e) { vector = 'failed'; this.qdrant.lastError = String(e?.message || e); }
    }
    const res = { id: rec.id, total: this.state.points.length, vector };
    if (vector === 'failed') res.mirrorError = this.qdrant.lastError;
    return res;
  }

  async recall({ query, limit = 5, kind, project }) {
    if (!query || !String(query).trim()) throw new Error('recall: `query` must be a non-empty string');
    const n = Math.max(1, Math.min(20, Number(limit) || 5));
    let results = null;
    let mode = 'lexical';
    if (this.qdrant.enabled) {
      try {
        const hits = await this.qdrant.search(embed(String(query), this.qdrant.dim), n, this._mustFilter());
        const byId = new Map(this.state.points.map((p) => [p.id, p]));
        const picked = [];
        for (const h of hits) {
          const rec = byId.get(h.id);
          if (rec && this._scoped(rec) && (!kind || rec.kind === kind) && (!project || rec.project === project)) picked.push({ ...rec, score: h.score });
        }
        if (picked.length) { results = picked; mode = 'qdrant'; }
        else if (this.state.points.length === 0) { results = []; mode = 'qdrant'; }
      } catch (e) { this.qdrant.lastError = String(e?.message || e); }
    }
    if (!results) results = this.lexicalRank(String(query), n, kind, project);
    return { results, mode };
  }

  async forget({ id }) {
    if (!id) throw new Error('forget: `id` is required');
    const key = String(id);
    const idx = this.state.points.findIndex((p) => p.id === key);
    if (idx < 0) return { deleted: false, id: key };
    this.state.points.splice(idx, 1);
    this._vecs.delete(key);
    this._idf = null;
    await this.persist(this.state);
    let vector = 'off';
    if (this.qdrant.enabled) {
      try { await this.qdrant.delete(key); vector = 'ok'; } catch (e) { vector = 'failed'; this.qdrant.lastError = String(e?.message || e); }
    }
    return { deleted: true, id: key, total: this.state.points.length, vector };
  }

  list({ kind, project, limit = 50 } = {}) {
    const n = Math.max(1, Math.min(500, Number(limit) || 50));
    const rows = this.candidates(kind, project)
      .slice()
      .sort((a, b) => ((b.seq ?? 0) - (a.seq ?? 0)) || (a.ts < b.ts ? -1 : 1))
      .slice(0, n)
      .map((p) => ({ id: p.id, kind: p.kind, ts: p.ts, project: p.project, tags: p.tags, length: p.text.length, head: p.text.slice(0, 200) }));
    return { records: rows, total: this.state.points.length };
  }

  stats() {
    const byKind = {};
    let own = 0;
    for (const p of this.state.points) {
      byKind[p.kind] = (byKind[p.kind] || 0) + 1;
      if (this._scoped(p)) own += 1;
    }
    const st = {
      total: this.state.points.length,
      visible: own,
      namespace: this.namespace,
      byKind,
      capacity: this.maxRecords,
      droppedAtLoad: this.droppedRecords,
      vector: this.qdrant.enabled ? 'configured' : 'off',
    };
    if (this.qdrant.enabled && this.qdrant.lastError) st.mirrorError = this.qdrant.lastError;
    return st;
  }
}
