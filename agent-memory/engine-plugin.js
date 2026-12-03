// agent-memory engine row: opens the storage domain, owns the MemoryUnit, and
// publishes it as the service `agentMemoryEngine` for other plugins (including
// the tool row of this same bundle). Self-contained: imports only this
// package's own engine module, so an agent installs one directory and gets a
// working memory without any extra services.
//
// The domain is opened through `ctx.storageDomain` (mounted by the base
// composition: hub + json backend rooted at `$DSH_HOME/storages` + domain
// form). The spec is built with the layer's own shapes, and record validation
// uses the shim validators from engine.js — see the comment there for why the
// plugin does not depend on a schema library.
import { MemoryUnit, QdrantMirror, validator, vRecord, vString, vNumber, vArray, KINDS } from './engine.js';

export const name = 'agent-memory-engine';
export const inject = ['storageDomain'];

const recordCheck = validator(vRecord({
  id: { value: vString },
  text: { value: vString },
  kind: { value: (v) => KINDS.includes(v) },
  ts: { value: vString },
  namespace: { value: vString, optional: true },
  project: { value: vString, optional: true },
  tags: { value: vArray(vString), optional: true },
  seq: { value: vNumber, optional: true },
}));

const stateCheck = validator(vRecord({
  points: { value: vArray((v) => !!v && typeof v === 'object' && typeof v.id === 'string') },
  watermark: { value: vNumber },
}));

export const memorySpec = {
  name: 'agent_memory',
  version: 1,
  global: { schema: stateCheck, initial: { points: [], watermark: 0 } },
  tables: { records: { valueSchema: recordCheck } },
};

// Tunable fields arrive as this row's `config` from the patch (see
// cordis.patch.yml) and are normalized here so a stray value degrades to the
// default instead of failing the activation. If you convert this row into a
// class-exported plugin, the host instantiates it with the same config object;
// the instance-side `Config.merge` hook below is kept for that path.
const ENGINE_FIELDS = {
  qdrantUrl: { type: 'string', default: '' },
  qdrantCollection: { type: 'string', default: 'agent_memory' },
  qdrantApiKeyEnv: { type: 'string', default: '' },
  qdrantDim: { type: 'number', default: 768 },
  namespace: { type: 'string', default: '' },
  maxRecords: { type: 'number', default: 5000 },
  lexicalBonusWeight: { type: 'number', default: 0.15 },
};

function withDefaults(raw) {
  const out = {};
  for (const [key, field] of Object.entries(ENGINE_FIELDS)) {
    const value = raw && raw[key];
    out[key] = value === undefined || value === null ? field.default : value;
  }
  out.qdrantUrl = String(out.qdrantUrl || '').replace(/\/+$/, '');
  out.qdrantCollection = String(out.qdrantCollection || 'agent_memory');
  out.qdrantDim = Math.max(16, Math.min(4096, Math.trunc(Number(out.qdrantDim) || 768)));
  out.maxRecords = Math.max(50, Math.min(100000, Math.trunc(Number(out.maxRecords) || 5000)));
  out.lexicalBonusWeight = Number.isFinite(Number(out.lexicalBonusWeight)) ? Math.max(0, Math.min(1, Number(out.lexicalBonusWeight))) : 0.15;
  out.namespace = String(out.namespace || '');
  out.qdrantApiKeyEnv = String(out.qdrantApiKeyEnv || '');
  return out;
}

export class AgentMemoryEngine {
  Config = {
    merge: (...configs) => withDefaults(Object.assign({}, ...configs)),
  };

  constructor(ctx, config) {
    this.ctx = ctx;
    this.config = config;
    this.ready = false;
    this.degraded = null;
    this.unit = null;
    this.domain = null;
  }

  async start() {
    const cfg = this.config;
    // The domain name is process-unique: a second copy fails loudly with
    // `already-open`, which is the right answer (one shared store, not two).
    const domain = await this.ctx.storageDomain.open(memorySpec);
    this.domain = domain;
    const mirror = new QdrantMirror({
      url: cfg.qdrantUrl,
      collection: cfg.qdrantCollection,
      dim: cfg.qdrantDim,
      apiKey: cfg.qdrantApiKeyEnv ? process.env[cfg.qdrantApiKeyEnv] || '' : '',
    });
    this.unit = new MemoryUnit({
      namespace: cfg.namespace,
      maxRecords: cfg.maxRecords,
      lexicalBonusWeight: cfg.lexicalBonusWeight,
      qdrant: mirror,
      persist: async (state) => { await domain.global.set(state); },
    });
    this.unit.load(domain.global.get());
    this.ready = true;
    if (mirror.enabled) {
      // A failed probe only downgrades ranking to lexical; the memory keeps working.
      const p = await mirror.probe();
      if (!p.reachable) this.degraded = 'qdrant unreachable (' + p.error + '), lexical ranking is used instead';
    }
  }

  async stop() {
    this.ready = false;
    if (this.domain) {
      const domain = this.domain;
      this.domain = null;
      await domain.close();
    }
  }

  _requireUnit() {
    if (!this.unit || !this.domain) {
      throw new Error('agent memory is not active (the engine row was stopped or failed to open its storage domain)');
    }
    return this.unit;
  }

  async store(args) { return this._requireUnit().store(args); }
  async recall(args) { return this._requireUnit().recall(args); }
  async forget(args) { return this._requireUnit().forget(args); }
  list(args) { return this._requireUnit().list(args); }
  stats() {
    if (!this.unit) return { engine: 'not active', total: 0, visible: 0, namespace: '', byKind: {}, capacity: 0, droppedAtLoad: 0, vector: 'off' };
    const s = this.unit.stats();
    s.engine = this.ready && this.domain ? 'ready' : 'stopping';
    if (this.degraded) s.degraded = this.degraded;
    return s;
  }
}

export function apply(ctx, config) {
  const engine = new AgentMemoryEngine(ctx, withDefaults(config));
  ctx.provide('agentMemoryEngine', engine);
  ctx.effect(async () => {
    await engine.start();
    return () => engine.stop();
  });
}
