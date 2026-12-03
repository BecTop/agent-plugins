# @local/agent-memory

Persistent long-term memory for a DSH agent profile, as an installable bundle.

An agent installs this directory once and gets five model tools:

| Tool | What it does |
|---|---|
| `memory_store` | Store one durable record (text, kind, optional project/tags). Idempotent: same text, same id. |
| `memory_recall` | Search by natural-language query; returns matches with id, kind, score, text. |
| `memory_forget` | Remove one record by id. |
| `memory_list` | Newest-first audit list without a query. |
| `memory_stats` | Engine readiness, counts by kind, capacity, namespace, mirror state. |

## How it stores

Records live in the profile storage domain `agent_memory` (a JSON file under
`$DSH_HOME/storages`, published atomically by the base composition's json
backend). No external service is required: ranking is a deterministic lexical
algorithm (token vectors with a rare-term bonus), and words longer than 16
characters are also indexed as overlapping 12-character slices so digit runs
and long tokens stay findable by substring.

## Optional Qdrant mirror

Set on the `agent-memory-engine` row in your profile's `cordis.patch.yml`:

```yaml
- id: agent-memory-engine
  config:
    qdrantUrl: 'http://127.0.0.1:6333'   # empty (default) = lexical only
    qdrantCollection: agent_memory        # created on first write if missing
    qdrantApiKeyEnv: ''                   # name of an env var holding api-key
    qdrantDim: 768
    namespace: 'my-agent'                 # isolates records when heads are shared
    maxRecords: 5000
    lexicalBonusWeight: 0.15
```

When configured and reachable, every store/forget mirrors to Qdrant with a
hashed bag-of-words vector (768-dim cosine) and searches rank by vector
similarity. When it is down or refused, the plugin degrades to lexical ranking
and reports the state in `memory_stats` — a memory failure never becomes a
silent one.

## Adapting it

All storage, scoring, and Qdrant logic lives in `engine.js` (pure module, no
DSH imports — run `node selftest.mjs` to exercise it directly). The host wiring
is `engine-plugin.js`; the tool surface is `index.js`. Change the kinds,
capacity behavior, or scoring there.

## Omissions

No detail image is declared (`meta.detail` is omitted; the Plugin Manager page
falls back to this README). Locales: English and Russian.
