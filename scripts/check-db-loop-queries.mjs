#!/usr/bin/env node
/**
 * TypeScript AST (`ts.createSourceFile`) monotonic ratchet preventing new N+1
 * database query loops (`for`/`while`/`do` containing `await *.query(...)` or
 * `await withOrg*(...)`) across `packages/db/src`, `packages/workers/src`, and
 * `apps/api/src`.
 *
 * Usage:
 *   node scripts/check-db-loop-queries.mjs [--root <dir>] [--baseline <file>] [--print]
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_ROOT = path.resolve(__dirname, '..');
export const DEFAULT_BASELINE_PATH = path.resolve(__dirname, 'db-loop-ratchet-baseline.json');
const SCAN_DIRS = ['packages/db/src', 'packages/workers/src', 'apps/api/src'];
const CODE_RE = /\.(?:ts|tsx|mts|cts|js|mjs)$/;
const DTS_RE = /\.d\.[cm]?ts$/;
const ORG_SCOPERS = new Set([
  'withOrgTx',
  'withOrgScope',
  'withOrgRead',
  'withOrgReadQuery',
  'withOrgWriteQuery',
]);
const EXCEPTION_RE = /\/\/\s*db-loop-ok:\s*(.+?)\s*\(expires\s+(\d{4}-\d{2}-\d{2}),\s*approved-by\s+([A-Za-z0-9_.-]+)\)/;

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
      const req = createRequire(pkg);
      return req('typescript');
    } catch {
      continue;
    }
  }
  throw new Error('Could not resolve TypeScript compiler module for AST scan.');
}

function walkCodeFiles(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === '.git') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkCodeFiles(full, out);
    else if (CODE_RE.test(entry.name) && !DTS_RE.test(entry.name)) out.push(full);
  }
  return out;
}

function isChunkedBatchLoop(ts, loopNode) {
  if (!ts.isForStatement(loopNode) || !loopNode.incrementor) return false;
  const inc = loopNode.incrementor;
  return (
    ts.isBinaryExpression(inc) &&
    inc.operatorToken.kind === ts.SyntaxKind.PlusEqualsToken &&
    !(ts.isNumericLiteral(inc.right) && Number(inc.right.text) === 1)
  );
}

function getDbQueryCallLabel(ts, expr) {
  if (!ts.isCallExpression(expr)) return null;
  const callee = expr.expression;
  if (ts.isIdentifier(callee) && ORG_SCOPERS.has(callee.text)) {
    return `${callee.text}()`;
  }
  if (ts.isPropertyAccessExpression(callee) && callee.name.text === 'query') {
    return `${callee.expression.getText()}.query()`;
  }
  return null;
}

function findInlineException(lines, lineNum) {
  const candidates = [lines[lineNum - 1] ?? '', lines[lineNum - 2] ?? ''];
  for (const text of candidates) {
    const m = EXCEPTION_RE.exec(text);
    if (m) return { reason: m[1].trim(), expires: m[2], approvedBy: m[3] };
  }
  return null;
}

export function scanDbLoopQueries(root = DEFAULT_ROOT, { todayIso = new Date().toISOString().slice(0, 10) } = {}) {
  const ts = loadTypeScript(root);
  const files = [];
  for (const relDir of SCAN_DIRS) {
    walkCodeFiles(path.join(root, relDir), files);
  }
  files.sort();

  const hitsByFile = {};
  const expiredExceptions = [];
  let totalHits = 0;

  for (const absPath of files) {
    const relPath = path.relative(root, absPath).split(path.sep).join('/');
    const sourceText = readFileSync(absPath, 'utf8');
    const lines = sourceText.split('\n');
    const sf = ts.createSourceFile(absPath, sourceText, ts.ScriptTarget.Latest, true);
    const fileHits = [];

    function visit(node, rowLoopDepth) {
      const isLoop =
        ts.isForStatement(node) ||
        ts.isForOfStatement(node) ||
        ts.isForInStatement(node) ||
        ts.isWhileStatement(node) ||
        ts.isDoStatement(node);

      if (isLoop) {
        const nextDepth = isChunkedBatchLoop(ts, node) ? rowLoopDepth : rowLoopDepth + 1;
        ts.forEachChild(node, child => visit(child, nextDepth));
        return;
      }

      // Do not inherit an outer loop across a nested function declaration/expression/arrow boundary.
      const isFnBoundary =
        ts.isFunctionDeclaration(node) ||
        ts.isFunctionExpression(node) ||
        ts.isArrowFunction(node) ||
        ts.isMethodDeclaration(node);
      if (isFnBoundary) {
        ts.forEachChild(node, child => visit(child, 0));
        return;
      }

      if (rowLoopDepth > 0 && ts.isAwaitExpression(node)) {
        const label = getDbQueryCallLabel(ts, node.expression);
        if (label) {
          const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
          const lineNum = line + 1;
          const exc = findInlineException(lines, lineNum);
          if (exc) {
            if (exc.expires < todayIso) {
              expiredExceptions.push({ file: relPath, line: lineNum, label, ...exc });
            }
          } else {
            fileHits.push({ line: lineNum, label });
          }
          // Do not double-count nested await calls inside the same awaited expression's arguments.
          return;
        }
      }

      ts.forEachChild(node, child => visit(child, rowLoopDepth));
    }

    visit(sf, 0);
    if (fileHits.length > 0) {
      hitsByFile[relPath] = fileHits;
      totalHits += fileHits.length;
    }
  }

  return { hitsByFile, totalHits, expiredExceptions };
}

export function checkDbLoopRatchet(root = DEFAULT_ROOT, baselinePath = DEFAULT_BASELINE_PATH, opts = {}) {
  const { hitsByFile, totalHits, expiredExceptions } = scanDbLoopQueries(root, opts);
  const errors = [];

  for (const exc of expiredExceptions) {
    errors.push(
      `[db-loop-ratchet] Expired db-loop-ok exception at ${exc.file}:${exc.line} (${exc.label}, expired ${exc.expires}, approved-by ${exc.approvedBy}). Batch with UNNEST/ANY($1::...) or renew approval.`,
    );
  }

  if (!existsSync(baselinePath)) {
    errors.push(`[db-loop-ratchet] Missing baseline file ${path.relative(root, baselinePath)}.`);
    return { errors, hitsByFile, totalHits };
  }
  const baseline = JSON.parse(readFileSync(baselinePath, 'utf8'));
  const allowedFiles = baseline.files ?? {};

  for (const [file, hits] of Object.entries(hitsByFile)) {
    const maxAllowed = typeof allowedFiles[file] === 'number' ? allowedFiles[file] : 0;
    if (hits.length > maxAllowed) {
      const locations = hits.map(h => `${file}:${h.line} (${h.label})`).join(', ');
      errors.push(
        `[db-loop-ratchet] N+1 query loop regression in ${file}: found ${hits.length} (baseline allows ${maxAllowed}) at ${locations}. Batch with PostgreSQL UNNEST(...) / ANY($1::...) (see packages/db/src/repository.ts), or document a bounded exception: // db-loop-ok: <reason> (expires YYYY-MM-DD, approved-by <human>).`,
      );
    }
  }

  if (typeof baseline.maxTotalHits === 'number' && totalHits > baseline.maxTotalHits) {
    errors.push(
      `[db-loop-ratchet] Total DB loop queries (${totalHits}) exceeds ratchet ceiling (${baseline.maxTotalHits}).`,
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
    const res = scanDbLoopQueries(rootArg, todayArg ? { todayIso: todayArg } : {});
    console.log(JSON.stringify({ totalHits: res.totalHits, files: Object.fromEntries(Object.entries(res.hitsByFile).map(([k, v]) => [k, v.length])), details: res.hitsByFile }, null, 2));
    process.exit(0);
  }

  const { errors, hitsByFile, totalHits } = checkDbLoopRatchet(rootArg, baselineArg, todayArg ? { todayIso: todayArg } : {});
  if (errors.length > 0) {
    for (const e of errors) console.error(e);
    process.exit(1);
  }
  console.log(`PASS db-loop ratchet: ${totalHits} grandfathered loop queries across ${Object.keys(hitsByFile).length} files.`);
}
