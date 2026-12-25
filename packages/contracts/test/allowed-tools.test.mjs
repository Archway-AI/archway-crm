import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import * as contracts from '../dist/index.js';

const { createAgentPrincipalSchema, updateAgentPrincipalSchema } = contracts;

const agent = { slug: 'sdr', display_name: 'SDR' };
const REJECTED = ['*', 'crm_*', '*_record', 'crm_?', '', ' ', 'crm_get record', 'crm_get_record\n', '1crm', 'a'.repeat(129)];

describe('agent allowed_tools is an exact-name allowlist', () => {
  it('grants no tools when the list is omitted or empty', () => {
    assert.deepEqual(createAgentPrincipalSchema.parse(agent).allowed_tools, []);
    assert.deepEqual(createAgentPrincipalSchema.parse({ ...agent, allowed_tools: [] }).allowed_tools, []);
    assert.deepEqual(contracts.validateAllowedTools(undefined), []);
    assert.deepEqual(contracts.validateAllowedTools([]), []);
  });

  it('rejects the whole list when any entry is a wildcard, blank, spaced or too long', () => {
    for (const bad of REJECTED) {
      const input = { allowed_tools: ['crm_get_record', bad] };
      assert.equal(createAgentPrincipalSchema.safeParse({ ...agent, ...input }).success, false, JSON.stringify(bad));
      assert.equal(updateAgentPrincipalSchema.safeParse(input).success, false, JSON.stringify(bad));
      assert.throws(() => contracts.validateAllowedTools(input.allowed_tools), JSON.stringify(bad));
    }
  });

  it('rejects anything that is not an array of strings', () => {
    for (const bad of [null, '*', 'crm_get_record', {}, 5, [5], [null], [['crm_get_record']]]) {
      assert.equal(contracts.allowedToolsSchema.safeParse(bad).success, false, JSON.stringify(bad));
    }
  });

  it('accepts exact names up to 128 entries of up to 128 characters', () => {
    const names = Array.from({ length: 128 }, (_, i) => `crm_tool_${i}`);
    assert.deepEqual(contracts.validateAllowedTools(names), names);
    assert.equal(contracts.allowedToolsSchema.safeParse([...names, 'one_more']).success, false);
    assert.deepEqual(contracts.validateAllowedTools(['A', 'a'.repeat(128), 'mcp.server:tool-1']).length, 3);
  });

  it('keeps the stored list when an update omits it, and clears it on an explicit empty list', () => {
    assert.equal('allowed_tools' in updateAgentPrincipalSchema.parse({ status: 'paused' }), false);
    assert.deepEqual(updateAgentPrincipalSchema.parse({ allowed_tools: [] }).allowed_tools, []);
  });
});
