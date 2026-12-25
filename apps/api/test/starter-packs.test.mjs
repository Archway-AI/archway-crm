import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createPipelineRequestSchema, upsertPlaybookRuleSchema } from '@archwayai/crm-contracts';
import { normalizeVirtualPath } from '@archwayai/crm-db';
import { computeWebLeadQualification, findStarterPack, WORKSPACE_STARTER_PACKS } from '../dist/starter-packs.js';

describe('Wave H workspace starter packs and web lead qualification', () => {
  it('defines three complete vertical starter packs passing all pipeline, VFS path, and playbook schemas', () => {
    assert.equal(WORKSPACE_STARTER_PACKS.length, 3);
    const ids = new Set(WORKSPACE_STARTER_PACKS.map((p) => p.id));
    assert.equal(ids.size, 3);
    assert.ok(findStarterPack('saas_gtm'));
    assert.ok(findStarterPack('digital_agency'));
    assert.ok(findStarterPack('b2b_wholesale'));
    assert.equal(findStarterPack('unknown_pack'), null);
    for (const pack of WORKSPACE_STARTER_PACKS) {
      const parsedPipeline = createPipelineRequestSchema.parse(pack.pipeline);
      assert.ok(parsedPipeline.stages.length >= 5);

      assert.ok(pack.knowledge_files.length >= 1);
      for (const doc of pack.knowledge_files) {
        const vpath = normalizeVirtualPath(doc.path);
        assert.equal(vpath.scope, 'workspace', `Starter pack doc ${doc.path} must use workspace scope`);
        assert.equal(vpath.normalizedPath, doc.path);
      }

      const parsedPlaybook = upsertPlaybookRuleSchema.parse(pack.playbook);
      assert.ok(parsedPlaybook.actions_json.length >= 1);

      assert.ok(pack.lead_form.slug.length > 0);
      assert.ok(pack.booking_link.slug.length > 0);
    }
  });

  it('scores high-intent enterprise work leads as Grade A with booking handoff in draft reply', () => {
    const res = computeWebLeadQualification({
      firstName: 'Elena',
      email: 'elena@velocitycloud.io',
      companyName: 'Velocity Cloud',
      title: 'VP of Revenue Operations',
      estimatedAnnualCents: 7_200_000,
      notes: 'Evaluating CRM demo for 60 seats in Q1 with SOC 2 review',
      utmSource: 'linkedin',
      utmCampaign: 'q1_revops',
      formTitle: 'Book a Live Product Demo',
      assignedOwnerId: 'alice',
      bookingUrl: 'https://portals.crm.archwayai.com/book/tok?email=elena%40velocitycloud.io',
    });
    assert.equal(res.grade, 'A');
    assert.ok(res.score >= 85);
    assert.ok(res.draftReplyText.includes('Velocity Cloud'));
    assert.ok(res.draftReplyText.includes('https://portals.crm.archwayai.com/book/tok'));
  });

  it('scores low-context freemail inquiries as Grade C without hallucinating budget', () => {
    const res = computeWebLeadQualification({
      firstName: 'Sam',
      email: 'sam123@gmail.com',
      companyName: 'Sam Inquiry',
      assignedOwnerId: 'bob',
    });
    assert.equal(res.grade, 'C');
    assert.ok(res.score < 58);
    assert.ok(res.signals.some((s) => s.includes('Personal email')));
  });
});
