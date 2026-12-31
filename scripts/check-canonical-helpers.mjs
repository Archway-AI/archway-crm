#!/usr/bin/env node
/**
 * TypeScript AST monotonic ratchet preventing new local re-implementations of
 * canonical `@archwayai/crm-contracts` normalizers (`normalizeEmail`,
 * `normalizeDomain`, `slugify*`) and `@archwayai/crm-contracts/server`
 * `sha256Hex`.
 *
 * Thin wrappers that import and delegate to the canonical symbol from
 * `@archwayai/crm-contracts` (or `@archwayai/crm-contracts/server`) are allowed.
 *
 * Usage:
 *   node scripts/check-canonical-helpers.mjs [--root <dir>] [--baseline <file>] [--print]
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_ROOT = path.resolve(__dirname, '..');
export const DEFAULT_BASELINE_PATH = path.resolve(__dirname, 'canonical-helpers-baseline.json');
const SCAN_ROOTS = ['packages', 'apps'];
const CODE_RE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs)$/;
const DTS_RE = /\.d\.[cm]?ts$/;
const DUPLICATE_FN_RE = /^(?:normalizeEmail|normalizeDomain|slugify(?:[A-Z]\w*)?|sha256Hex)$/;
const CANONICAL_MODULES = new Set(['@archwayai/crm-contracts', '@archwayai/crm-contracts/server']);
const CANONICAL_EXPORTS = new Set(['normalizeEmail', 'normalizeDomain', 'slugify', 'sha256Hex']);
const EXCEPTION_RE = /\/\/\s*canonical-helper-ok:\s*(.+?)\s*\(expires\s+(\d{4}-\d{2}-\d{2}),\s*approved-by\s+([A-Za-z0-9_.-]+)\)/;

function loadTypeScript(root = DEFAULT_ROOT) {
  const candidates = [
    path.join(root, 'packages/db/package.json'),
    path.join(root, 'package.json'),
    path.join(DEFAULT_ROOT, 'packages/db/package.json'),
    path.join(DEFAULT_ROOT, 'package.json'),
  ];
  for (const pkg of candidates) {
    if (!existsSync(pkg)) continue;
    try {
      return createRequire(pkg)('typescript');
    } catch {
      continue;
    }
  }
  throw new Error('Could not resolve TypeScript compiler module for canonical-helpers scan.');
}

function collectSrcFiles(root) {
  const out = [];
  for (const top of SCAN_ROOTS) {
    const topDir = path.join(root, top);
    if (!existsSync(topDir)) continue;
    for (const pkg of readdirSync(topDir, { withFileTypes: true })) {
      if (!pkg.isDirectory()) continue;
      // packages/contracts IS the canonical owner of normalizeEmail/normalizeDomain/slugify/sha256Hex.
      if (top === 'packages' && pkg.name === 'contracts') continue;
      const srcDir = path.join(topDir, pkg.name, 'src');
      if (!existsSync(srcDir)) continue;
      const stack = [srcDir];
      while (stack.length > 0) {
        const dir = stack.pop();
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === '.next') continue;
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) stack.push(full);
          else if (CODE_RE.test(entry.name) && !DTS_RE.test(entry.name)) out.push(full);
        }
      }
    }
  }
  return out.sort();
}

function collectCanonicalImports(ts, sf) {
  const importedLocals = new Set();
  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
    if (!CANONICAL_MODULES.has(stmt.moduleSpecifier.text)) continue;
    const bindings = stmt.importClause?.namedBindings;
    if (!bindings || !ts.isNamedImports(bindings)) continue;
    for (const el of bindings.elements) {
      const exportedName = (el.propertyName ?? el.name).text;
      if (CANONICAL_EXPORTS.has(exportedName)) {
        importedLocals.add(el.name.text);
      }
    }
  }
  return importedLocals;
}

function delegatesToCanonicalImport(ts, fnBody, importedLocals) {
  if (!fnBody || importedLocals.size === 0) return false;
  let found = false;
  function walk(node) {
    if (found) return;
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && importedLocals.has(node.expression.text)) {
      found = true;
      return;
    }
    ts.forEachChild(node, walk);
  }
  walk(fnBody);
  return found;
}

function findInlineException(lines, lineNum) {
  for (const text of [lines[lineNum - 1] ?? '', lines[lineNum - 2] ?? '']) {
    const m = EXCEPTION_RE.exec(text);
    if (m) return { reason: m[1].trim(), expires: m[2], approvedBy: m[3] };
  }
  return null;
}

export function scanCanonicalHelpers(root = DEFAULT_ROOT, { todayIso = new Date().toISOString().slice(0, 10) } = {}) {
  const ts = loadTypeScript(root);
  const files = collectSrcFiles(root);
  const hitsByFile = {};
  const expiredExceptions = [];
  let totalHits = 0;

  for (const absPath of files) {
    const relPath = path.relative(root, absPath).split(path.sep).join('/');
    const sourceText = readFileSync(absPath, 'utf8');
    const lines = sourceText.split('\n');
    const sf = ts.createSourceFile(absPath, sourceText, ts.ScriptTarget.Latest, true);
    const canonicalImports = collectCanonicalImports(ts, sf);
    const fileHits = [];

    function record(node, kind) {
      const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
      const lineNum = line + 1;
      const exc = findInlineException(lines, lineNum);
      if (exc) {
        if (exc.expires < todayIso) {
          expiredExceptions.push({ file: relPath, line: lineNum, kind, ...exc });
        }
        return;
      }
      fileHits.push({ line: lineNum, kind });
    }

    function visit(node) {
      if (ts.isFunctionDeclaration(node) && node.name && DUPLICATE_FN_RE.test(node.name.text)) {
        if (!delegatesToCanonicalImport(ts, node.body, canonicalImports)) {
          record(node, `function ${node.name.text}`);
        }
      } else if (
        ts.isVariableDeclaration(node) &&
        ts.isIdentifier(node.name) &&
        DUPLICATE_FN_RE.test(node.name.text) &&
        node.initializer &&
        (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))
      ) {
        if (!delegatesToCanonicalImport(ts, node.initializer.body, canonicalImports)) {
          record(node, `const ${node.name.text}`);
        }
      }
      ts.forEachChild(node, visit);
    }

    visit(sf);
    if (fileHits.length > 0) {
      hitsByFile[relPath] = fileHits;
      totalHits += fileHits.length;
    }
  }

  return { hitsByFile, totalHits, expiredExceptions };
}

export function checkCanonicalHelpersRatchet(root = DEFAULT_ROOT, baselinePath = DEFAULT_BASELINE_PATH, opts = {}) {
  const { hitsByFile, totalHits, expiredExceptions } = scanCanonicalHelpers(root, opts);
  const errors = [];

  for (const exc of expiredExceptions) {
    errors.push(
      `[canonical-helpers] Expired canonical-helper-ok exception at ${exc.file}:${exc.line} (${exc.kind}, expired ${exc.expires}, approved-by ${exc.approvedBy}). Import from '@archwayai/crm-contracts' or '@archwayai/crm-contracts/server' instead.`,
    );
  }

  if (!existsSync(baselinePath)) {
    errors.push(`[canonical-helpers] Missing baseline file ${path.relative(root, baselinePath)}.`);
    return { errors, hitsByFile, totalHits };
  }
  const baseline = JSON.parse(readFileSync(baselinePath, 'utf8'));
  const allowedFiles = baseline.files ?? {};

  for (const [file, hits] of Object.entries(hitsByFile)) {
    const maxAllowed = typeof allowedFiles[file] === 'number' ? allowedFiles[file] : 0;
    if (hits.length > maxAllowed) {
      const locs = hits.map(h => `${file}:${h.line} (${h.kind})`).join(', ');
      errors.push(
        `[canonical-helpers] Duplicate normalizer/hash helper in ${file}: found ${hits.length} (baseline allows ${maxAllowed}) at ${locs}. Import normalizeEmail, normalizeDomain, or slugify from '@archwayai/crm-contracts', or sha256Hex from '@archwayai/crm-contracts/server' instead.`,
      );
    }
  }

  if (typeof baseline.maxTotalHits === 'number' && totalHits > baseline.maxTotalHits) {
    errors.push(
      `[canonical-helpers] Total duplicate normalizer/hash helpers (${totalHits}) exceeds ratchet ceiling (${baseline.maxTotalHits}).`,
    );
  }

  return { errors, hitsByFile, totalHits };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const argVal = (flag) => {
    const idx = args.indexOf(flag);
    return idx >= 0 && idx + 1 < args.length ? path.resolve(args[idx + 1]) : undefined;
  };
  const rootArg = argVal('--root') ?? DEFAULT_ROOT;
  const baselineArg = argVal('--baseline') ?? DEFAULT_BASELINE_PATH;
  const todayArg = args.includes('--today') ? args[args.indexOf('--today') + 1] : undefined;

  if (args.includes('--print')) {
    const res = scanCanonicalHelpers(rootArg, todayArg ? { todayIso: todayArg } : {});
    console.log(JSON.stringify({ totalHits: res.totalHits, files: Object.fromEntries(Object.entries(res.hitsByFile).map(([k, v]) => [k, v.length])), details: res.hitsByFile }, null, 2));
    process.exit(0);
  }

  const { errors, hitsByFile, totalHits } = checkCanonicalHelpersRatchet(rootArg, baselineArg, todayArg ? { todayIso: todayArg } : {});
  if (errors.length > 0) {
    for (const e of errors) console.error(e);
    process.exit(1);
  }
  console.log(`PASS canonical-helpers ratchet: ${totalHits} grandfathered helpers across ${Object.keys(hitsByFile).length} files.`);
}
