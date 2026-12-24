import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { createRequire, registerHooks } from 'node:module';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const SRC = new URL('../src/', import.meta.url);
const SRC_DIR = fileURLToPath(SRC);
const COMPONENTS_DIR = path.join(SRC_DIR, 'components');
const CONTRACTS = '@archwayai/crm-contracts';
const contractsUrl = import.meta.resolve(CONTRACTS);

registerHooks({
  resolve: (specifier, context, next) => {
    if (specifier === CONTRACTS) return { url: contractsUrl, format: 'module', shortCircuit: true };
    if (!specifier.startsWith('@/')) return next(specifier, context);
    const url = ['.ts', '.tsx'].map((ext) => new URL(`${specifier.slice(2)}${ext}`, SRC)).find((u) => existsSync(u));
    return { url: url.href, format: 'commonjs', shortCircuit: true };
  },
  load: (url, context, next) => {
    if (!url.startsWith(SRC.href)) return next(url, context);
    const { outputText } = ts.transpileModule(readFileSync(fileURLToPath(url), 'utf8'), {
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

const require = createRequire(import.meta.url);
const { stableInitialJsonKey } = require('../src/lib/hydration-key.ts');
const { getSharedCrmStreamStats, subscribeCrmStream } = require('../src/lib/use-crm-stream.ts');

function unwrapExpr(node) {
  let cur = node;
  while (
    cur &&
    (ts.isParenthesizedExpression(cur) ||
      ts.isAsExpression(cur) ||
      ts.isTypeAssertionExpression(cur) ||
      ts.isSatisfiesExpression(cur) ||
      ts.isNonNullExpression(cur))
  ) {
    cur = cur.expression;
  }
  return cur;
}

function allocatesFreshReferencePerRender(expr) {
  const node = unwrapExpr(expr);
  if (!node) return false;
  if (ts.isObjectLiteralExpression(node) || ts.isArrayLiteralExpression(node)) return true;
  if (ts.isConditionalExpression(node)) {
    return allocatesFreshReferencePerRender(node.whenTrue) || allocatesFreshReferencePerRender(node.whenFalse);
  }
  if (
    ts.isBinaryExpression(node) &&
    (node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ||
      node.operatorToken.kind === ts.SyntaxKind.BarBarToken)
  ) {
    return allocatesFreshReferencePerRender(node.right);
  }
  if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
    const method = node.expression.name.text;
    if (method === 'map' || method === 'filter' || method === 'slice' || method === 'concat') {
      return true;
    }
  }
  return false;
}

function containsStateSetterCall(node) {
  let found = false;
  function visit(n) {
    if (found) return;
    if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && /^set[A-Z]/.test(n.expression.text)) {
      found = true;
      return;
    }
    ts.forEachChild(n, visit);
  }
  visit(node);
  return found;
}

function findUnstableHookViolations(filePath) {
  const source = readFileSync(filePath, 'utf8');
  const sf = ts.createSourceFile(filePath, source, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TSX);
  const violations = [];

  function inspectFunctionBody(body) {
    if (!body) return;
    const unstableLocals = new Set();

    for (const stmt of body.statements) {
      if (ts.isVariableStatement(stmt)) {
        for (const decl of stmt.declarationList.declarations) {
          if (ts.isIdentifier(decl.name) && decl.initializer && allocatesFreshReferencePerRender(decl.initializer)) {
            unstableLocals.add(decl.name.text);
          }
        }
      }
    }

    function walk(node) {
      if (
        (ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node)) &&
        node.body &&
        ts.isBlock(node.body)
      ) {
        if (node.parent && ts.isCallExpression(node.parent) && ts.isIdentifier(node.parent.expression)) {
          const callee = node.parent.expression.text;
          if (callee === 'useEffect') return;
        }
      }

      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
        const callee = node.expression.text;
        if (callee === 'useEffect' && node.arguments.length >= 2) {
          const effectFn = node.arguments[0];
          const depsArg = unwrapExpr(node.arguments[1]);
          if (ts.isArrayLiteralExpression(depsArg) && containsStateSetterCall(effectFn)) {
            for (const dep of depsArg.elements) {
              const unwrapped = unwrapExpr(dep);
              if (allocatesFreshReferencePerRender(unwrapped)) {
                const line = sf.getLineAndCharacterOfPosition(dep.getStart(sf)).line + 1;
                violations.push(`${path.basename(filePath)}:${line} inline unstable expression in useEffect deps`);
              } else if (ts.isIdentifier(unwrapped) && unstableLocals.has(unwrapped.text)) {
                const line = sf.getLineAndCharacterOfPosition(dep.getStart(sf)).line + 1;
                violations.push(
                  `${path.basename(filePath)}:${line} unmemoized local "${unwrapped.text}" in useEffect deps`,
                );
              }
            }
          }
        }

        if (callee === 'useCrmLoad' && node.arguments.length >= 3) {
          const opts = unwrapExpr(node.arguments[2]);
          if (ts.isObjectLiteralExpression(opts)) {
            for (const prop of opts.properties) {
              const name = prop.name && ts.isIdentifier(prop.name) ? prop.name.text : '';
              if (name !== 'initialJson') continue;
              const val = ts.isShorthandPropertyAssignment(prop)
                ? prop.name
                : ts.isPropertyAssignment(prop)
                  ? unwrapExpr(prop.initializer)
                  : null;
              if (!val) continue;
              if (allocatesFreshReferencePerRender(val)) {
                const line = sf.getLineAndCharacterOfPosition(prop.getStart(sf)).line + 1;
                violations.push(`${path.basename(filePath)}:${line} inline unstable initialJson passed to useCrmLoad`);
              } else if (ts.isIdentifier(val) && unstableLocals.has(val.text)) {
                const line = sf.getLineAndCharacterOfPosition(prop.getStart(sf)).line + 1;
                violations.push(
                  `${path.basename(filePath)}:${line} unmemoized "${val.text}" passed as initialJson to useCrmLoad`,
                );
              }
            }
          }
        }
      }

      ts.forEachChild(node, walk);
    }

    ts.forEachChild(body, walk);
  }

  function visitTop(node) {
    if (
      (ts.isFunctionDeclaration(node) || ts.isArrowFunction(node) || ts.isFunctionExpression(node)) &&
      node.body &&
      ts.isBlock(node.body)
    ) {
      inspectFunctionBody(node.body);
    }
    ts.forEachChild(node, visitTop);
  }
  visitTop(sf);

  return violations;
}

describe('React 19 hydration and render-loop guards', () => {
  it('computes deterministic hydration keys across distinct wrapper references', () => {
    assert.equal(stableInitialJsonKey('meetings/prep', null), null);
    assert.equal(stableInitialJsonKey('meetings/prep', undefined), null);
    assert.equal(
      stableInitialJsonKey('meetings/prep', { preps: [{ id: 'p1' }] }),
      stableInitialJsonKey('meetings/prep', { preps: [{ id: 'p1' }] }),
    );
    assert.notEqual(
      stableInitialJsonKey('meetings/prep', { preps: [] }),
      stableInitialJsonKey('meetings/prep?record_id=1', { preps: [] }),
    );
    const circular = {};
    circular.self = circular;
    assert.equal(stableInitialJsonKey('circular', circular), 'circular\u0000unserializable');
  });

  it('prevents unmemoized object/array locals in state-setting useEffect deps and useCrmLoad initialJson', () => {
    const files = readdirSync(COMPONENTS_DIR)
      .filter((f) => f.endsWith('.tsx'))
      .map((f) => path.join(COMPONENTS_DIR, f));
    assert.ok(files.length >= 25);

    const allViolations = files.flatMap(findUnstableHookViolations);
    assert.deepEqual(allViolations, []);
  });

  it('routes every EventSource stream through the shared use-crm-stream hub', () => {
    const files = readdirSync(COMPONENTS_DIR)
      .filter((f) => f.endsWith('.tsx') || f.endsWith('.ts'))
      .map((f) => path.join(COMPONENTS_DIR, f));
    const directEventSourceFiles = files
      .filter((f) => /new\s+EventSource\s*\(/.test(readFileSync(f, 'utf8')))
      .map((f) => path.basename(f));
    assert.deepEqual(directEventSourceFiles, []);
  });

  it('enforces polished select controls and valid design tokens across components', () => {
    const files = readdirSync(COMPONENTS_DIR)
      .filter((f) => f.endsWith('.tsx'))
      .map((f) => path.join(COMPONENTS_DIR, f));
    const violations = [];
    for (const file of files) {
      const src = readFileSync(file, 'utf8');
      const base = path.basename(file);
      const selectMatches = src.matchAll(/<select\b[^>]*>/gs);
      for (const m of selectMatches) {
        if (/\bcrm-input\b/.test(m[0])) {
          const line = src.slice(0, m.index).split('\n').length;
          violations.push(`${base}:${line} uses crm-input on <select>; use CrmSelect or crm-select`);
        }
      }
      if (/--ds-border\b/.test(src)) {
        violations.push(`${base} references undefined --ds-border token; use --ds-line`);
      }
      if (/\bcrm-btn-secondary\b/.test(src)) {
        violations.push(`${base} references crm-btn-secondary; use crm-btn`);
      }
    }
    assert.deepEqual(violations, []);
  });
});

describe('shared SSE stream hub', () => {
  it('multiplexes one EventSource across subscribers and closes cleanly when idle', () => {
    const created = [];
    class FakeEventSource {
      constructor(url) {
        this.url = url;
        this.closed = false;
        this.listeners = new Map();
        this.onopen = null;
        this.onerror = null;
        created.push(this);
      }
      addEventListener(type, fn) {
        const list = this.listeners.get(type) ?? [];
        list.push(fn);
        this.listeners.set(type, list);
      }
      emit(type, data) {
        for (const fn of this.listeners.get(type) ?? []) fn({ data });
      }
      close() {
        this.closed = true;
      }
    }

    const prevEventSource = globalThis.EventSource;
    globalThis.EventSource = FakeEventSource;
    try {
      const bellFrames = [];
      const workspaceEvents = [];
      const statuses = [];

      const unsubBell = subscribeCrmStream({
        onRawFrame: (raw) => bellFrames.push(raw),
      });
      const unsubToday = subscribeCrmStream({
        onStatus: (s) => statuses.push(s),
        onEvent: (evt) => workspaceEvents.push(evt.event_name),
      });

      assert.equal(created.length, 1);
      assert.equal(created[0].url, '/api/crm/events/stream');
      assert.deepEqual(getSharedCrmStreamStats(), {
        subscriberCount: 2,
        hasActiveSource: true,
        connected: false,
      });

      created[0].emit('ready', '{"org_id":"org_1"}');
      created[0].emit(
        'crm',
        JSON.stringify({
          event_id: 'evt_1',
          org_id: 'org_1',
          event_name: 'crm_deal_won',
          occurred_at: '2026-12-24T17:00:00Z',
          properties: {},
        }),
      );

      assert.equal(bellFrames.length, 1);
      assert.deepEqual(workspaceEvents, ['crm_deal_won']);
      assert.ok(statuses.includes(true));

      unsubToday();
      assert.equal(created[0].closed, false);
      assert.equal(created.length, 1);
      assert.deepEqual(getSharedCrmStreamStats(), {
        subscriberCount: 1,
        hasActiveSource: true,
        connected: true,
      });

      const lateStatuses = [];
      const unsubPipeline = subscribeCrmStream({
        onStatus: (s) => lateStatuses.push(s),
      });
      assert.equal(created.length, 1);
      assert.deepEqual(lateStatuses, [true]);

      unsubPipeline();
      unsubBell();
      assert.equal(created[0].closed, true);
      assert.deepEqual(getSharedCrmStreamStats(), {
        subscriberCount: 0,
        hasActiveSource: false,
        connected: false,
      });
    } finally {
      globalThis.EventSource = prevEventSource;
    }
  });
});
