import { readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const CANONICAL_ALLOWED_ROOTS = [
  realpathSync(path.resolve(fileURLToPath(new URL('..', import.meta.url)))),
  realpathSync(path.resolve(fileURLToPath(new URL('../../../extensions/chrome-clipper', import.meta.url)))),
];

function isInsideRoot(targetPath, rootDir) {
  const rel = path.relative(rootDir, targetPath);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * Executes a real MV3 browser extension script inside a `node:vm` context for
 * behavioral DOM/chrome-API testing.
 *
 * Strictly restricts loading to canonical `.js` files inside canonical
 * `apps/extension/` or `extensions/chrome-clipper/`, returns void, and never
 * exposes raw source text.
 */
export function runExtensionScriptInContext(scriptUrl, context, options = {}) {
  if (!(scriptUrl instanceof URL) || scriptUrl.protocol !== 'file:') {
    throw new TypeError('runExtensionScriptInContext requires a file: URL');
  }
  const lexicalPath = path.resolve(fileURLToPath(scriptUrl));
  let canonicalPath;
  try {
    canonicalPath = realpathSync(lexicalPath);
  } catch (err) {
    throw new Error(`Refused unreadable extension script: ${lexicalPath}`, { cause: err });
  }
  if (!canonicalPath.endsWith('.js')) {
    throw new Error(`Refused non-JS extension script: ${canonicalPath}`);
  }
  if (!CANONICAL_ALLOWED_ROOTS.some((root) => isInsideRoot(canonicalPath, root))) {
    throw new Error(`Refused script outside allowed extension directories: ${canonicalPath}`);
  }
  if (!statSync(canonicalPath).isFile()) {
    throw new Error(`Refused non-file extension script: ${canonicalPath}`);
  }
  let code = readFileSync(canonicalPath, 'utf8');
  if (options.stripImports) {
    code = code.replace(/^import [^;]+;$/gm, '');
  }
  vm.runInNewContext(code, context, { filename: canonicalPath });
}
