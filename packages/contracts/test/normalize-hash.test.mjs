import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { describe, it } from 'node:test';
import * as mainExports from '../dist/index.js';
import { normalizeDomain, normalizeEmail, slugify } from '../dist/index.js';
import { sha256Hex } from '../dist/server.js';

// Reference implementations preserved from pre-consolidation callers for differential checks
function refDbNormalizeEmail(raw) {
  if (typeof raw !== 'string') return null;
  const s = raw.trim().toLowerCase();
  const at = s.indexOf('@');
  if (at <= 0 || !s.slice(at + 1).includes('.')) return null;
  return s;
}

function refDbNormalizeDomain(raw) {
  if (typeof raw !== 'string') return null;
  let s = raw.trim().toLowerCase();
  s = s.replace(/^https?:\/\//, '');
  s = s.split(/[/?#]/)[0] ?? '';
  s = s.split(':')[0] ?? '';
  s = s.replace(/^www\./, '').replace(/^\.+|\.+$/g, '');
  return s.length >= 3 && s.includes('.') ? s : null;
}

function refImporterSlugify(raw) {
  const s = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  if (!s) return 'imported_list';
  return (/^[a-z]/.test(s) ? s : `l_${s}`).slice(0, 62);
}

function refPanelSlugify(prefix) {
  return (input) => {
    const s = input
      .toLowerCase()
      .trim()
      .replace(/[^a-z0-9_]+/g, '_')
      .replace(/^_+/, '')
      .replace(/_+$/, '');
    if (!s) return '';
    return /^[a-z]/.test(s) ? s.slice(0, 62) : `${prefix}_${s}`.slice(0, 62);
  };
}

function refSequenceSlugify(name) {
  const cleaned = name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+/, '');
  const prefixed = cleaned && !/^[a-z]/.test(cleaned) ? `s_${cleaned}` : cleaned;
  return prefixed.slice(0, 63).replace(/_+$/, '');
}

describe('canonical normalizers (browser/edge-safe @archwayai/crm-contracts)', () => {
  it('loads and executes normalize.js and main entrypoint without any Node builtin imports and keeps sha256Hex off the main entrypoint', () => {
    const normalizeUrl = new URL('../dist/normalize.js', import.meta.url).href;
    const indexUrl = new URL('../dist/index.js', import.meta.url).href;
    const probeScript = [
      "import { isBuiltin, registerHooks } from 'node:module';",
      'registerHooks({',
      '  resolve(specifier, context, next) {',
      "    if (specifier.startsWith('node:') || isBuiltin(specifier)) {",
      '      throw new Error(`Disallowed Node builtin import in browser/edge module: ${specifier}`);',
      '    }',
      '    return next(specifier, context);',
      '  },',
      '});',
      `const normMod = await import(${JSON.stringify(normalizeUrl)});`,
      `const mainMod = await import(${JSON.stringify(indexUrl)});`,
      'const summary = {',
      "  email: normMod.normalizeEmail('  Alice@Acme.COM '),",
      "  domain: normMod.normalizeDomain('https://WWW.Acme.com:8080/a?b=1#c'),",
      "  slug: normMod.slugify('3-Step B2B', { prefix: 's', maxLength: 63, collapseUnderscores: true }),",
      "  hasSha256OnMain: 'sha256Hex' in mainMod,",
      '};',
      'process.stdout.write(JSON.stringify(summary));',
    ].join('\n');

    const raw = execFileSync(process.execPath, ['--input-type=module', '-e', probeScript], {
      encoding: 'utf8',
    });
    assert.deepEqual(JSON.parse(raw), {
      email: 'alice@acme.com',
      domain: 'acme.com',
      slug: 's_3_step_b2b',
      hasSha256OnMain: false,
    });
    assert.equal('sha256Hex' in mainExports, false);
  });

  it('normalizeEmail matches exact DB semantics differentially across edge cases', () => {
    const inputs = [
      'Alice@Acme.COM',
      '  bob+tag@sub.example.co.uk  ',
      'user@localhost',
      '@example.com',
      'no-at-sign.com',
      'dot.before@nodotafter',
      'a@b.c',
      'a@.',
      '   ',
      '',
      null,
      undefined,
      42,
      {},
      ['a@b.com'],
    ];
    for (const raw of inputs) {
      assert.equal(normalizeEmail(raw), refDbNormalizeEmail(raw), `input=${JSON.stringify(raw)}`);
    }
    assert.equal(normalizeEmail('  Alice@Acme.COM '), 'alice@acme.com');
    assert.equal(normalizeEmail('user@localhost'), null);
    assert.equal(normalizeEmail('@acme.com'), null);
    assert.equal(normalizeEmail(null), null);
  });

  it('normalizeDomain matches exact DB semantics differentially across edge cases', () => {
    const inputs = [
      'https://WWW.NorthstarRoasters.com/pricing?utm=1#hero',
      'http://acme.io:8443/path',
      'www.Example.org',
      '  ..sub.domain.co.uk..  ',
      'a.b',
      'a.',
      '.a.',
      'localhost',
      'https://www.a.b:80/',
      'https://',
      'www.',
      'foo:bar/baz.com',
      '..www.acme.com..',
      '',
      null,
      undefined,
      123,
      {},
    ];
    for (const raw of inputs) {
      assert.equal(normalizeDomain(raw), refDbNormalizeDomain(raw), `input=${JSON.stringify(raw)}`);
    }
    assert.equal(normalizeDomain('https://WWW.Acme.com:8080/a?b=1#c'), 'acme.com');
    assert.equal(normalizeDomain('a.b'), 'a.b');
    assert.equal(normalizeDomain('ab'), null);
    assert.equal(normalizeDomain(null), null);
  });

  it('slugify matches all 7 caller option profiles differentially across edge cases', () => {
    const samples = [
      '',
      '   ',
      '!!!',
      '___',
      '__hello__world__',
      'a_!_b',
      '  Enterprise: Q1 Follow-Up! ',
      '3-Step B2B',
      '123',
      '0_leading_digit',
      '9'.repeat(80),
      'x'.repeat(100),
      `${'a'.repeat(62)} b`,
      `${'a'.repeat(61)} b`,
      `3${'a'.repeat(61)}!`,
      `1${'_'.repeat(70)}`,
      'VIP Buyers / West Coast (2026)',
      'already_valid_slug_123',
      'Mixed-Case__With___Underscores',
      'café crème',
    ];

    // 1. Importers profile
    for (const input of samples) {
      assert.equal(
        slugify(input, { prefix: 'l', maxLength: 62, fallback: 'imported_list', collapseUnderscores: true }),
        refImporterSlugify(input),
        `importers input=${JSON.stringify(input)}`,
      );
    }

    // 2-6. UI panel profiles (r, x, w, t, v)
    for (const prefix of ['r', 'x', 'w', 't', 'v']) {
      const ref = refPanelSlugify(prefix);
      for (const input of samples) {
        assert.equal(
          slugify(input, { prefix, maxLength: 62 }),
          ref(input),
          `panel(${prefix}) input=${JSON.stringify(input)}`,
        );
      }
    }

    // 7. Sequence templates profile
    for (const input of samples) {
      assert.equal(
        slugify(input, { prefix: 's', maxLength: 63, collapseUnderscores: true, trimTrailingAfterSlice: true }),
        refSequenceSlugify(input),
        `sequence input=${JSON.stringify(input)}`,
      );
    }
  });
});

describe('canonical sha256Hex (@archwayai/crm-contracts/server)', () => {
  it('hashes strings and Uint8Arrays identically to node:crypto sha256 hex', () => {
    assert.equal(
      sha256Hex(''),
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    );
    assert.equal(
      sha256Hex('abc'),
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
    const utf8 = 'Archway CRM — café 🚀';
    const expectedUtf8 = createHash('sha256').update(utf8, 'utf8').digest('hex');
    assert.equal(sha256Hex(utf8), expectedUtf8);

    const bytes = new TextEncoder().encode(utf8);
    assert.equal(sha256Hex(bytes), expectedUtf8);

    const rawBytes = new Uint8Array([0, 1, 2, 254, 255]);
    assert.equal(sha256Hex(rawBytes), createHash('sha256').update(rawBytes).digest('hex'));
  });
});
