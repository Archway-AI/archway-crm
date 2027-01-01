import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';

const CLI = fileURLToPath(new URL('../dist/index.js', import.meta.url));

describe('archway-crm import --dry-run and --number-format flags', () => {
  it('advertises --dry-run and --number-format in CLI help and usage and rejects invalid --number-format', async () => {
    const helpOut = JSON.parse(execFileSync(process.execPath, [CLI, 'help'], { encoding: 'utf8' }));
    const importCmd = helpOut.commands.find((c) => c.startsWith('import '));
    assert.ok(importCmd && importCmd.includes('--dry-run'), `Expected --dry-run in CLI help: ${importCmd}`);
    assert.ok(
      importCmd && importCmd.includes('--number-format auto|us|eu'),
      `Expected --number-format in CLI help: ${importCmd}`,
    );

    const usage = await new Promise((resolve) => {
      execFile(
        process.execPath,
        [CLI, 'import', '--source', 'hubspot'],
        { env: { PATH: process.env.PATH } },
        (err, _stdout, stderr) => resolve({ code: err?.code ?? 0, stderr }),
      );
    });
    assert.equal(usage.code, 2);
    assert.match(usage.stderr, /--dry-run/);
    assert.match(usage.stderr, /--number-format auto\|us\|eu/);

    const badFmt = await new Promise((resolve) => {
      execFile(
        process.execPath,
        [CLI, 'import', '--source', 'hubspot', '--database-url', 'postgresql://unused', '--number-format', 'jp'],
        { env: { PATH: process.env.PATH } },
        (err, _stdout, stderr) => resolve({ code: err?.code ?? 0, stderr }),
      );
    });
    assert.equal(badFmt.code, 2);
    assert.match(badFmt.stderr, /Invalid --number-format/);
  });
});
