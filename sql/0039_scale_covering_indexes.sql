-- Archway CRM migration 0039:
-- Scale composite, partial, and covering indexes for 25k-people / 5k-deal / 500k-activity
-- workloads across activities, audit events, deals, companies, people, line items, quotes,
-- and custom field trigram lookups.

SET LOCAL lock_timeout = '5s';

-- 1. Activity timeline keyset pagination per record
CREATE INDEX IF NOT EXISTS crm_activities_org_rec_occurred_id_idx
  ON public.crm_activities (org_id, object_slug, record_id, occurred_at DESC, id DESC);

-- 2. Org-wide activity timeline keyset pagination
CREATE INDEX IF NOT EXISTS crm_activities_org_occurred_id_idx
  ON public.crm_activities (org_id, occurred_at DESC, id DESC);

-- 3. Helpdesk ticket activity lookups per record
CREATE INDEX IF NOT EXISTS crm_activities_helpdesk_rec_occurred_idx
  ON public.crm_activities (org_id, object_slug, record_id, occurred_at DESC, id DESC)
  WHERE kind = 'helpdesk_ticket';

-- 4. Covering index for org-wide email activity thread scans
CREATE INDEX IF NOT EXISTS crm_activities_email_thread_cover_idx
  ON public.crm_activities (org_id, occurred_at DESC, id DESC)
  INCLUDE (object_slug, record_id)
  WHERE kind = 'email';

-- 5. Audit event history keyset pagination per record
CREATE INDEX IF NOT EXISTS crm_audit_events_org_rec_occurred_id_idx
  ON public.crm_audit_events (org_id, object_slug, record_id, occurred_at DESC, id DESC);

-- 6. Pipeline kanban per-stage keyset pagination ordered by updated_at
CREATE INDEX IF NOT EXISTS crm_deals_pipeline_stage_updated_idx
  ON public.crm_deals (org_id, pipeline_slug, stage_slug, updated_at DESC, id DESC)
  WHERE archived_at IS NULL;

-- 7. Covering index for pipeline & forecast aggregation without heap fetches
CREATE INDEX IF NOT EXISTS crm_deals_pipeline_agg_cover_idx
  ON public.crm_deals (org_id, pipeline_slug, status, stage_slug, currency)
  INCLUDE (
    amount_cents,
    probability_bps,
    owner_id,
    team_id,
    visibility_scope,
    stage_entered_at,
    forecast_category,
    close_date,
    won_at
  )
  WHERE archived_at IS NULL;

-- 8. Org-wide deal creation and update keyset pagination
CREATE INDEX IF NOT EXISTS crm_deals_org_created_id_idx
  ON public.crm_deals (org_id, created_at DESC, id DESC)
  WHERE archived_at IS NULL;

CREATE INDEX IF NOT EXISTS crm_deals_org_updated_id_idx
  ON public.crm_deals (org_id, updated_at DESC, id ASC)
  WHERE archived_at IS NULL;

-- 9. Deal foreign-key and contract lookups (company, primary person, subscription contract)
CREATE INDEX IF NOT EXISTS crm_deals_org_company_amount_idx
  ON public.crm_deals (org_id, company_id, amount_cents DESC, id DESC)
  WHERE company_id IS NOT NULL AND archived_at IS NULL;

CREATE INDEX IF NOT EXISTS crm_deals_org_primary_person_idx
  ON public.crm_deals (org_id, primary_person_id)
  WHERE primary_person_id IS NOT NULL AND archived_at IS NULL;

CREATE INDEX IF NOT EXISTS crm_deals_org_subscription_contract_idx
  ON public.crm_deals (org_id, subscription_contract_id)
  WHERE subscription_contract_id IS NOT NULL AND archived_at IS NULL;

-- 10. Company ARR-sorted and created_at-sorted keyset pagination
CREATE INDEX IF NOT EXISTS crm_companies_org_arr_updated_idx
  ON public.crm_companies (org_id, COALESCE(arr_cents, 0::bigint) DESC, updated_at DESC, id ASC)
  WHERE archived_at IS NULL;

CREATE INDEX IF NOT EXISTS crm_companies_org_created_id_idx
  ON public.crm_companies (org_id, created_at DESC, id DESC)
  WHERE archived_at IS NULL;

-- 11. People pagination, owner filtering, and sparse JSONB scan acceleration
CREATE INDEX IF NOT EXISTS crm_people_org_created_id_idx
  ON public.crm_people (org_id, created_at DESC, id DESC)
  WHERE archived_at IS NULL;

CREATE INDEX IF NOT EXISTS crm_people_org_owner_created_idx
  ON public.crm_people (org_id, owner_id, created_at DESC, id DESC)
  WHERE archived_at IS NULL;

CREATE INDEX IF NOT EXISTS crm_people_nonempty_emails_json_idx
  ON public.crm_people (org_id)
  WHERE archived_at IS NULL AND emails_json <> '[]'::jsonb;

CREATE INDEX IF NOT EXISTS crm_people_nonempty_custom_fields_idx
  ON public.crm_people (org_id)
  WHERE archived_at IS NULL AND custom_fields <> '{}'::jsonb;

-- 12. Deal line items, quote line items, and quote version lookups
CREATE INDEX IF NOT EXISTS crm_deal_line_items_org_deal_idx
  ON public.crm_deal_line_items (org_id, deal_id);

CREATE INDEX IF NOT EXISTS crm_quote_line_items_org_quote_created_idx
  ON public.crm_quote_line_items (org_id, quote_id, created_at ASC, id ASC);

CREATE INDEX IF NOT EXISTS crm_quotes_org_deal_version_idx
  ON public.crm_quotes (org_id, deal_id, version_num DESC, id ASC);

-- 13. Trigram GIN index on indexed custom field text values for fast ILIKE/contains search
CREATE INDEX IF NOT EXISTS crm_fi_val_text_trgm_idx
  ON public.crm_field_index USING gin (val_text public.gin_trgm_ops)
  WHERE val_text IS NOT NULL;
