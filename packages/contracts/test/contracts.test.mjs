import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { listEntryRequestSchema, crmConfigPackSchema, compositeRequestSchema, createQuoteRequestSchema } from '../dist/index.js';

describe('@archwayai/crm-contracts', () => {
  it('validates archway.crm.config.v1 packs and rejects cold outbound on Lane 2 mail', () => {
    const valid = crmConfigPackSchema.safeParse({
      schema: 'archway.crm.config.v1',
      schema_version: '1',
      pack_slug: 'b2b_core',
      resources: {
        objects: [
          {
            slug: 'wholesale_contract',
            singular_name: 'Wholesale Contract',
            plural_name: 'Wholesale Contracts',
            kind: 'custom',
            fields: [
              { slug: 'contract_code', label: 'Contract Code', field_type: 'text', is_indexed: true, is_unique: true },
            ],
          },
        ],
        relations: [],
        pipelines: [
          {
            slug: 'sales',
            name: 'Sales',
            is_default: true,
            stages: [
              {
                slug: 'proposal',
                name: 'Proposal',
                position: 1,
                probability_bps: 5000,
                stage_category: 'open',
                stage_gate: {
                  required_fields: ['close_date'],
                  required_link_roles: ['champion'],
                  rules: [],
                  requires_approval: false,
                },
              },
            ],
          },
        ],
        views: [],
        lists: [],
        teams: [],
        mail_transports: [
          {
            provider: 'resend',
            from_email: 'quotes@acme.example',
            credential_ref: { $secretRef: 'connect:primary/resend' },
            allow_cold_outbound: false,
          },
        ],
      },
    });
    assert.equal(valid.success, true);

    const coldInvalid = crmConfigPackSchema.safeParse({
      schema: 'archway.crm.config.v1',
      schema_version: '1',
      resources: {
        objects: [],
        relations: [],
        pipelines: [],
        views: [],
        lists: [],
        teams: [],
        mail_transports: [
          {
            provider: 'resend',
            from_email: 'blast@acme.example',
            credential_ref: { $secretRef: 'connect:primary/resend' },
            allow_cold_outbound: true,
          },
        ],
      },
    });
    assert.equal(coldInvalid.success, false);
  });

  it('validates atomic composite and versioned quote schemas', () => {
    const comp = compositeRequestSchema.safeParse({
      rollbackOnFail: true,
      operations: [
        { refId: 'co', op: 'upsert', object: 'company', uniqueField: 'domain_norm', data: { name: 'Acme', domain_norm: 'acme.com' } },
        { refId: 'p', op: 'upsert', object: 'person', uniqueField: 'primary_email_norm', data: { primary_email_norm: 'vp@acme.com', company_id: '@co.id' } },
      ],
    });
    assert.equal(comp.success, true);

    const quote = createQuoteRequestSchema.safeParse({
      title: 'Q1 Wholesale Order',
      currency: 'USD',
      line_items: [{ name: 'Starter Case', quantity: 100, unit_price_cents: 48000 }],
    });
    assert.equal(quote.success, true);
  });
});

it('allows adding a list member without replacing existing column values', () => {
  const record_id = '01944444-3000-7000-8000-000000000001';
  assert.equal(listEntryRequestSchema.parse({record_id, add_only:true}).add_only, true);
  assert.equal(listEntryRequestSchema.safeParse({record_id, values:{}}).success, false);
});

it('binds the reviewed recipient and limits an edited reply to a single subject line', async () => {
  const { decideAgentProposalRequestSchema: schema } = await import('../dist/index.js');
  const draft = {decision:'approve',expected_recipient:'buyer@example.test',edited_reply_subject:'Lunch',edited_reply_text:'Hi'};
  assert.deepEqual(schema.parse(draft),draft);
  for (const subject of ['','  ','Hello\nBcc: example','a'.repeat(301)]) {
    assert.equal(schema.safeParse({...draft, edited_reply_subject:subject}).success,false);
  }
});

it('rejects CR, LF, and NUL characters in email threading headers before any trimming', async () => {
  const { composeRecordEmailSchema, sendMailboxEmailRequestSchema } = await import('../dist/index.js');
  const baseCompose = {
    to_email: 'buyer@northstar.example',
    subject: 'Re: Proposal',
    text: 'Follow up.',
    mailbox_id: '01944444-3000-7000-8000-000000000010',
  };
  const baseMailbox = {
    to_email: 'buyer@northstar.example',
    subject: 'Re: Proposal',
    text: 'Follow up.',
  };

  for (const [label, schema, base] of [
    ['composeRecordEmailSchema', composeRecordEmailSchema, baseCompose],
    ['sendMailboxEmailRequestSchema', sendMailboxEmailRequestSchema, baseMailbox],
  ]) {
    assert.equal(
      schema.safeParse({
        ...base,
        thread_id: 'gm_thread_abc',
        in_reply_to_message_id: '<orig-1@northstar.example>',
        references: ['<root-1@northstar.example>', '<orig-1@northstar.example>'],
      }).success,
      true,
      `${label}: clean threading headers should pass`,
    );

    const poisonedValues = [
      '\r\nBcc: attacker@evil.test',
      '\nBcc: attacker@evil.test',
      '<orig-1@northstar.example>\r\nBcc: attacker@evil.test',
      '<orig-1@northstar.example>\r\n',
      '<orig-1@northstar.example>\0',
    ];
    for (const poisoned of poisonedValues) {
      assert.equal(
        schema.safeParse({ ...base, thread_id: poisoned }).success,
        false,
        `${label}: thread_id must reject ${JSON.stringify(poisoned)}`,
      );
      assert.equal(
        schema.safeParse({ ...base, in_reply_to_message_id: poisoned }).success,
        false,
        `${label}: in_reply_to_message_id must reject ${JSON.stringify(poisoned)}`,
      );
      assert.equal(
        schema.safeParse({ ...base, references: ['<safe@northstar.example>', poisoned] }).success,
        false,
        `${label}: references must reject ${JSON.stringify(poisoned)}`,
      );
    }
  }
});
