-- Archway CRM Wave 6 (v0.3.0): Agent Reply-Intent Proposals & Hybrid Full-Text / Trigram Search Indexes
-- Every table enforces fail-closed FORCE ROW LEVEL SECURITY scoped to current_setting('app.org_id', true).

CREATE EXTENSION IF NOT EXISTS pg_trgm;

CREATE TABLE IF NOT EXISTS public.crm_agent_proposals (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  org_id text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  kind text NOT NULL CHECK (
    kind IN (
      'reply_response',
      'quote_revision',
      'stage_move',
      'buying_committee_add',
      'opt_out_compliance',
      'portal_link_send'
    )
  ),
  intent text NOT NULL,
  confidence_bps smallint NOT NULL DEFAULT 8000 CHECK (confidence_bps BETWEEN 0 AND 10000),
  risk text NOT NULL CHECK (risk IN ('low', 'standard', 'high')),
  status text NOT NULL DEFAULT 'pending' CHECK (
    status IN ('pending', 'approved', 'declined', 'executed', 'expired')
  ),
  object_slug text NOT NULL,
  record_id uuid NOT NULL,
  deal_id uuid,
  person_id uuid,
  headline text NOT NULL,
  rationale text NOT NULL,
  draft_reply_subject text,
  draft_reply_text text,
  payload_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  ledger_action_id text,
  ledger_receipt_id text,
  decline_reason text,
  created_by text NOT NULL DEFAULT 'archway-reply-agent',
  decided_by text,
  decided_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS crm_agent_proposals_pending_idx
  ON public.crm_agent_proposals (org_id, status, created_at DESC);

CREATE INDEX IF NOT EXISTS crm_agent_proposals_record_idx
  ON public.crm_agent_proposals (org_id, object_slug, record_id, created_at DESC);

-- Hybrid Search GIN indexes (PostgreSQL 18 native tsvector FTS + pg_trgm fuzzy trigram matching)
CREATE INDEX IF NOT EXISTS crm_companies_name_trgm_idx
  ON public.crm_companies USING gin (name gin_trgm_ops);

CREATE INDEX IF NOT EXISTS crm_deals_title_trgm_idx
  ON public.crm_deals USING gin (title gin_trgm_ops);

CREATE INDEX IF NOT EXISTS crm_people_name_trgm_idx
  ON public.crm_people USING gin ((coalesce(first_name, '') || ' ' || coalesce(last_name, '') || ' ' || coalesce(primary_email_norm, '')) gin_trgm_ops);

CREATE INDEX IF NOT EXISTS crm_activities_fts_idx
  ON public.crm_activities USING gin (
    to_tsvector('english', coalesce(summary, '') || ' ' || coalesce(body_text, ''))
  );

CREATE INDEX IF NOT EXISTS crm_quotes_fts_idx
  ON public.crm_quotes USING gin (
    to_tsvector('english', coalesce(title, ''))
  );

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_policies
    WHERE schemaname = 'public' AND tablename = 'crm_agent_proposals' AND policyname <> 'tenant_isolation'
  ) THEN
    RAISE EXCEPTION 'unexpected RLS policy on crm_agent_proposals; refusing unsafe bootstrap';
  END IF;
  ALTER TABLE public.crm_agent_proposals ENABLE ROW LEVEL SECURITY;
  ALTER TABLE public.crm_agent_proposals FORCE ROW LEVEL SECURITY;
  DROP POLICY IF EXISTS tenant_isolation ON public.crm_agent_proposals;
  CREATE POLICY tenant_isolation ON public.crm_agent_proposals
    USING (org_id = NULLIF(btrim(current_setting('app.org_id', true)), ''))
    WITH CHECK (org_id = NULLIF(btrim(current_setting('app.org_id', true)), ''));

  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'crm_app') THEN
    REVOKE ALL ON TABLE public.crm_agent_proposals FROM PUBLIC;
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.crm_agent_proposals TO crm_app;
  END IF;
END $$;
