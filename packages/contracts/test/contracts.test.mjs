import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { crmConfigPackSchema, compositeRequestSchema, createQuoteRequestSchema } from '../dist/index.js';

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
