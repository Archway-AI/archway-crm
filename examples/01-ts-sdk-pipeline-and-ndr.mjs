#!/usr/bin/env node
/**
 * Example 01: TypeScript/ESM SDK (@archwayai/crm-sdk) pipeline pagination,
 * canonical subscription creation, and cohort NDR analytics.
 */
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCrmClient } from '../packages/sdk/dist/index.js';

export async function runPipelineAndNdrExample({
  baseUrl = process.env.ARCHWAY_CRM_API_URL ?? 'http://127.0.0.1:4201',
  token = process.env.ARCHWAY_CRM_TOKEN ?? 'dev_bearer_token',
  orgId = process.env.ARCHWAY_CRM_ORG_ID ?? 'org_demo',
  companyId = process.env.ARCHWAY_CRM_COMPANY_ID ?? '11111111-1111-4111-8111-111111111111',
} = {}) {
  const client = createCrmClient({ baseUrl, token, orgId });

  const dealsPage = await client.queryRecords('deal', {
    sort: { field: 'amount_cents', dir: 'desc' },
    compact: true,
    limit: 10,
  });

  const stagePage = await client.getPipelineStageDeals('sales', 'proposal', {
    limit: 25,
    sort: 'amount_desc',
  });

  const created = await client.createSubscription({
    company_id: companyId,
    plan_name: 'Enterprise Annual',
    currency: 'USD',
    billing_interval: 'annual',
    current_arr_cents: 4800000,
    current_mrr_cents: 400000,
    started_on: '2026-01-01',
    current_term_start: '2026-01-01',
    current_term_end: '2026-12-31',
  });

  const saas = await client.getSaasMetrics({
    start_date: '2026-01-01',
    end_date: '2026-12-31',
    cohort_grain: 'quarter',
    currency: 'USD',
  });

  return {
    queried_deals: dealsPage.rows.length,
    stage_deals: stagePage.deals.length,
    subscription_id: created.subscription.id,
    ndr_bps: saas.metrics?.consolidated?.ndr_bps ?? saas.metrics?.by_currency?.[0]?.ndr_bps ?? null,
  };
}

const isEntry =
  typeof process.argv[1] === 'string' &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isEntry) {
  runPipelineAndNdrExample()
    .then((summary) => {
      console.log(JSON.stringify({ ok: true, example: '01-ts-sdk-pipeline-and-ndr', ...summary }, null, 2));
    })
    .catch((err) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    });
}
