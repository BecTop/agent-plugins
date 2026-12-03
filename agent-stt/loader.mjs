// Loader-крюк: подменяет разрешение '@deepseek-ai/dsh-tools' на shim из test-shim/,
// чтобы selftest и live-probe гонялись в scratchpad без node_modules.
// Запуск: node --loader ./loader.mjs selftest.mjs
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, resolve as resolvePath } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const shimUrl = pathToFileURL(resolvePath(here, 'test-shim', 'shim-dsh-tools.mjs')).href;

export async function resolve(specifier, context, nextResolve) {
  if (specifier === '@deepseek-ai/dsh-tools') return { url: shimUrl, shortCircuit: true };
  return nextResolve(specifier, context);
}
