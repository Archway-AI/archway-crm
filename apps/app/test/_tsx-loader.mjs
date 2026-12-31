import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';

const SRC_URL = new URL('../src/', import.meta.url);
const CANONICAL_SRC_ROOT = realpathSync(path.resolve(fileURLToPath(SRC_URL)));
const CONTRACTS = '@archwayai/crm-contracts';
const contractsUrl = import.meta.resolve(CONTRACTS);
const frameUrl = import.meta.resolve('@archwayai/ui/frame');
const uiUrl = import.meta.resolve('@archwayai/ui/ui');
const decisionUrl = import.meta.resolve('@archwayai/ui/decision');

let registered = false;

function isInsideCanonicalSrc(targetPath) {
  const rel = path.relative(CANONICAL_SRC_ROOT, targetPath);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function pathExistsOrSymlink(targetPath) {
  try {
    lstatSync(targetPath);
    return true;
  } catch {
    return false;
  }
}

function resolveCanonicalTsTarget(candidatePath, label) {
  let canonicalPath;
  try {
    canonicalPath = realpathSync(candidatePath);
  } catch (err) {
    throw new Error(`Refused unreadable module under apps/app/src (${label}): ${candidatePath}`, {
      cause: err,
    });
  }
  if (!isInsideCanonicalSrc(canonicalPath)) {
    throw new Error(`Refused module escaping apps/app/src (${label}): ${canonicalPath}`);
  }
  if (!canonicalPath.endsWith('.ts') && !canonicalPath.endsWith('.tsx')) {
    throw new Error(`Refused non-TypeScript module under apps/app/src (${label}): ${canonicalPath}`);
  }
  if (!statSync(canonicalPath).isFile()) {
    throw new Error(`Refused non-file module under apps/app/src (${label}): ${canonicalPath}`);
  }
  return canonicalPath;
}

/**
 * Registers a Node module loader hook that transpiles canonical `.ts`/`.tsx`
 * modules under canonical `apps/app/src/` on the fly for behavioral React and
 * helper execution tests.
 *
 * Returns void and never exposes raw source text to callers.
 */
export function registerAppTsxLoader() {
  if (registered) return;
  registered = true;
  registerHooks({
    resolve: (specifier, context, next) => {
      // The contracts package only exports an `import` condition, which require() does not use.
      if (specifier === '@archwayai/ui/frame') return { url: frameUrl, format: 'module', shortCircuit: true };
      if (specifier === '@archwayai/ui/ui') return { url: uiUrl, format: 'module', shortCircuit: true };
      if (specifier === '@archwayai/ui/decision') return { url: decisionUrl, format: 'module', shortCircuit: true };
      if (specifier === CONTRACTS) {
        return { url: contractsUrl, format: 'module', shortCircuit: true };
      }

      if (specifier.startsWith('@/')) {
        const subpath = specifier.slice(2);
        const baseLexical = path.resolve(CANONICAL_SRC_ROOT, subpath);
        if (!isInsideCanonicalSrc(baseLexical)) {
          throw new Error(`Refused escaping @/ alias outside apps/app/src: ${specifier}`);
        }

        for (const ext of ['.ts', '.tsx']) {
          const candidate = path.resolve(CANONICAL_SRC_ROOT, `${subpath}${ext}`);
          if (!isInsideCanonicalSrc(candidate)) {
            throw new Error(`Refused escaping @/ alias outside apps/app/src: ${specifier}`);
          }
          if (pathExistsOrSymlink(candidate)) {
            const canonicalPath = resolveCanonicalTsTarget(candidate, specifier);
            return { url: pathToFileURL(canonicalPath).href, format: 'commonjs', shortCircuit: true };
          }
        }

        if (pathExistsOrSymlink(baseLexical)) {
          const canonicalPath = resolveCanonicalTsTarget(baseLexical, specifier);
          return { url: pathToFileURL(canonicalPath).href, format: 'commonjs', shortCircuit: true };
        }

        return next(specifier, context);
      }

      if (
        specifier.startsWith('file:') ||
        ((specifier.startsWith('./') || specifier.startsWith('../')) &&
          context.parentURL?.startsWith('file:'))
      ) {
        const candidateUrl = specifier.startsWith('file:')
          ? new URL(specifier)
          : new URL(specifier, context.parentURL);
        if (candidateUrl.protocol === 'file:') {
          const lexicalPath = path.resolve(fileURLToPath(candidateUrl));
          if (isInsideCanonicalSrc(lexicalPath) && !path.extname(lexicalPath)) {
            for (const ext of ['.ts', '.tsx']) {
              if (!pathExistsOrSymlink(lexicalPath + ext)) continue;
              const target = resolveCanonicalTsTarget(lexicalPath + ext, specifier);
              return { url: pathToFileURL(target).href, format: 'commonjs', shortCircuit: true };
            }
          }
          if (isInsideCanonicalSrc(lexicalPath) && pathExistsOrSymlink(lexicalPath)) {
            resolveCanonicalTsTarget(lexicalPath, specifier);
          }
        }
      }

      return next(specifier, context);
    },
    load: (url, context, next) => {
      if (!url.startsWith('file:')) return next(url, context);
      const lexicalPath = path.resolve(fileURLToPath(url));
      if (!url.startsWith(SRC_URL.href) && !isInsideCanonicalSrc(lexicalPath)) {
        return next(url, context);
      }
      const canonicalPath = resolveCanonicalTsTarget(lexicalPath, url);
      const { outputText } = ts.transpileModule(readFileSync(canonicalPath, 'utf8'), {
        compilerOptions: {
          module: ts.ModuleKind.CommonJS,
          target: ts.ScriptTarget.ES2022,
          jsx: ts.JsxEmit.ReactJSX,
          esModuleInterop: true,
        },
      });
      return { format: 'commonjs', source: outputText, shortCircuit: true };
    },
  });
}
