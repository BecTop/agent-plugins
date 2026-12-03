// Shim @deepseek-ai/dsh-tools для прогонов вне каркаса (selftest/live-probe):
// defineTool здесь — просто идентичность, потому что каркас добавляет свои
// schema-обёртки, а нам важно проверить собственный код плагина.
export function defineTool(def) { return def; }
