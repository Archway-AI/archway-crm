-- Archway CRM migration 0041:
-- Hardened SECURITY DEFINER GIN candidate-ID helper for hybrid search under FORCE ROW LEVEL SECURITY.
--
-- Why this exists:
--   In PostgreSQL 18, to_tsvector(regconfig, text), ts_match_vq (@@), word_similarity_op (<%),
--   word_similarity_commutator_op (%>), and textcat (||) all have pg_proc.proleakproof = false.
--   On FORCE ROW LEVEL SECURITY tables, PostgreSQL refuses to push any non-leakproof user qual
--   ahead of the tenant_isolation security barrier into a GIN index scan, forcing full-table
--   sequential scans even when enable_seqscan = off.
--
-- Security model:
--   1. Runs as SECURITY DEFINER with SET search_path = pg_catalog, pg_temp.
--   2. Fails closed whenever public.archway_org_id() is NULL or blank (returns 0 rows).
--   3. Enforces org_id = v_org_id, archived_at IS NULL, and within-tenant visibility rules before
--      LIMIT in every scope branch so out-of-scope or private records cannot starve LIMIT.
--   4. Returns ONLY (object_slug, record_id) UUID pairs -- zero record text or PII crosses the
--      SECURITY DEFINER boundary. Callers join these IDs back through public.crm_* as crm_app
--      under FORCE ROW LEVEL SECURITY.

SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION public.crm_hybrid_search_candidate_ids(
  p_scopes text[],
  p_query text,
  p_expanded_tsquery text DEFAULT NULL,
  p_is_admin boolean DEFAULT false,
  p_actor_id text DEFAULT '',
  p_team_ids uuid[] DEFAULT ARRAY[]::uuid[]
)
RETURNS TABLE (object_slug text, record_id uuid)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_org_id text;
  v_query text;
  v_tsq_rank pg_catalog.tsquery;
  v_tsq_exp pg_catalog.tsquery;
  v_scopes text[];
  v_is_admin boolean := COALESCE(p_is_admin, false);
  v_actor_id text := COALESCE(p_actor_id, '');
  v_team_ids uuid[] := COALESCE(p_team_ids, ARRAY[]::uuid[]);
BEGIN
  v_org_id := public.archway_org_id();
  IF v_org_id IS NULL OR v_org_id = '' THEN
    RETURN;
  END IF;

  v_query := pg_catalog.left(pg_catalog.btrim(COALESCE(p_query, '')), 1024);
  IF v_query = '' THEN
    RETURN;
  END IF;

  v_scopes := COALESCE(
    p_scopes,
    ARRAY['deal', 'company', 'person', 'activity', 'quote', 'memory']::text[]
  );
  IF pg_catalog.array_length(v_scopes, 1) IS NULL THEN
    RETURN;
  END IF;

  BEGIN
    v_tsq_rank := pg_catalog.websearch_to_tsquery('english', v_query);
    IF pg_catalog.numnode(v_tsq_rank) > 256 THEN
      v_tsq_rank := pg_catalog.plainto_tsquery('english', pg_catalog.left(v_query, 256));
    END IF;
  EXCEPTION WHEN syntax_error OR invalid_parameter_value OR program_limit_exceeded OR statement_too_complex THEN
    v_tsq_rank := pg_catalog.plainto_tsquery('english', pg_catalog.left(v_query, 256));
  END;

  IF NULLIF(pg_catalog.btrim(COALESCE(p_expanded_tsquery, '')), '') IS NOT NULL THEN
    BEGIN
      v_tsq_exp := pg_catalog.to_tsquery('english', pg_catalog.btrim(p_expanded_tsquery));
      IF pg_catalog.numnode(v_tsq_exp) > 128 THEN
        v_tsq_exp := v_tsq_rank;
      END IF;
    EXCEPTION WHEN syntax_error OR invalid_parameter_value OR program_limit_exceeded OR statement_too_complex THEN
      v_tsq_exp := v_tsq_rank;
    END;
  ELSE
    v_tsq_exp := v_tsq_rank;
  END IF;

  IF 'deal' = ANY(v_scopes) THEN
    RETURN QUERY
    WITH matched AS (
      SELECT d.id
      FROM public.crm_deals d
      WHERE d.org_id = v_org_id
        AND d.archived_at IS NULL
        AND (
          v_is_admin
          OR d.visibility_scope = 'org'
          OR d.owner_id = v_actor_id
          OR (d.visibility_scope = 'team' AND d.team_id = ANY(v_team_ids))
        )
        AND (
          pg_catalog.to_tsvector('english', COALESCE(d.title, '') || ' ' || COALESCE(d.stage_slug, '')) @@ v_tsq_exp
          OR v_query OPERATOR(public.<%) d.title
        )
      UNION
      SELECT d.id
      FROM public.crm_companies c
      JOIN public.crm_deals d
        ON d.org_id = c.org_id
       AND d.company_id = c.id
      WHERE c.org_id = v_org_id
        AND c.archived_at IS NULL
        AND d.org_id = v_org_id
        AND d.archived_at IS NULL
        AND d.company_id IS NOT NULL
        AND (
          v_is_admin
          OR d.visibility_scope = 'org'
          OR d.owner_id = v_actor_id
          OR (d.visibility_scope = 'team' AND d.team_id = ANY(v_team_ids))
        )
        AND (
          pg_catalog.to_tsvector(
            'english',
            COALESCE(c.name, '') || ' ' || COALESCE(c.industry, '') || ' ' || COALESCE(c.domain_norm, '')
          ) @@ v_tsq_exp
          OR v_query OPERATOR(public.<%) c.name
        )
    )
    SELECT 'deal'::text, d.id
    FROM matched m
    JOIN public.crm_deals d
      ON d.id = m.id
     AND d.org_id = v_org_id
    LEFT JOIN public.crm_companies c
      ON c.org_id = d.org_id
     AND c.id = d.company_id
    ORDER BY
      pg_catalog.ts_rank_cd(
        pg_catalog.to_tsvector('english', COALESCE(d.title, '') || ' ' || COALESCE(d.stage_slug, '')),
        v_tsq_rank
      ) DESC,
      GREATEST(
        public.word_similarity(v_query, d.title),
        public.word_similarity(v_query, COALESCE(c.name, ''))
      ) DESC,
      d.updated_at DESC
    LIMIT 40;
  END IF;

  IF 'company' = ANY(v_scopes) THEN
    RETURN QUERY
    SELECT 'company'::text, c.id
    FROM public.crm_companies c
    WHERE c.org_id = v_org_id
      AND c.archived_at IS NULL
      AND (
        v_is_admin
        OR c.visibility_scope = 'org'
        OR c.owner_id = v_actor_id
        OR (c.visibility_scope = 'team' AND c.team_id = ANY(v_team_ids))
      )
      AND (
        pg_catalog.to_tsvector(
          'english',
          COALESCE(c.name, '') || ' ' || COALESCE(c.industry, '') || ' ' || COALESCE(c.domain_norm, '')
        ) @@ v_tsq_exp
        OR v_query OPERATOR(public.<%) (COALESCE(c.name, '') || ' ' || COALESCE(c.domain_norm, ''))
      )
    ORDER BY
      pg_catalog.ts_rank_cd(
        pg_catalog.to_tsvector(
          'english',
          COALESCE(c.name, '') || ' ' || COALESCE(c.industry, '') || ' ' || COALESCE(c.domain_norm, '')
        ),
        v_tsq_rank
      ) DESC,
      GREATEST(
        public.word_similarity(v_query, c.name),
        public.word_similarity(v_query, COALESCE(c.domain_norm, ''))
      ) DESC,
      c.updated_at DESC
    LIMIT 40;
  END IF;

  IF 'person' = ANY(v_scopes) THEN
    RETURN QUERY
    SELECT 'person'::text, p.id
    FROM public.crm_people p
    WHERE p.org_id = v_org_id
      AND p.archived_at IS NULL
      AND (
        v_is_admin
        OR p.visibility_scope = 'org'
        OR p.owner_id = v_actor_id
        OR (p.visibility_scope = 'team' AND p.team_id = ANY(v_team_ids))
      )
      AND (
        pg_catalog.to_tsvector(
          'english',
          COALESCE(p.first_name, '') || ' ' || COALESCE(p.last_name, '') || ' ' || COALESCE(p.title, '') || ' ' || COALESCE(p.primary_email_norm, '')
        ) @@ v_tsq_exp
        OR v_query OPERATOR(public.<%) (
          COALESCE(p.first_name, '') || ' ' || COALESCE(p.last_name, '') || ' ' || COALESCE(p.primary_email_norm, '')
        )
      )
    ORDER BY
      pg_catalog.ts_rank_cd(
        pg_catalog.to_tsvector(
          'english',
          COALESCE(p.first_name, '') || ' ' || COALESCE(p.last_name, '') || ' ' || COALESCE(p.title, '') || ' ' || COALESCE(p.primary_email_norm, '')
        ),
        v_tsq_rank
      ) DESC,
      public.word_similarity(
        v_query,
        COALESCE(p.first_name, '') || ' ' || COALESCE(p.last_name, '') || ' ' || COALESCE(p.primary_email_norm, '')
      ) DESC,
      p.updated_at DESC
    LIMIT 40;
  END IF;

  IF 'activity' = ANY(v_scopes) THEN
    RETURN QUERY
    SELECT 'activity'::text, a.id
    FROM public.crm_activities a
    WHERE a.org_id = v_org_id
      AND (
        v_is_admin
        OR a.visibility_level <> 'private'
        OR a.actor_id = v_actor_id
      )
      AND (
        pg_catalog.to_tsvector('english', COALESCE(a.summary, '') || ' ' || COALESCE(a.body_text, '')) @@ v_tsq_exp
        OR v_query OPERATOR(public.<%) a.summary
      )
    ORDER BY
      pg_catalog.ts_rank_cd(
        pg_catalog.to_tsvector('english', COALESCE(a.summary, '') || ' ' || COALESCE(a.body_text, '')),
        v_tsq_rank
      ) DESC,
      public.word_similarity(v_query, a.summary) DESC,
      a.occurred_at DESC
    LIMIT 50;
  END IF;

  IF 'quote' = ANY(v_scopes) THEN
    RETURN QUERY
    SELECT 'quote'::text, qt.id
    FROM public.crm_quotes qt
    LEFT JOIN public.crm_deals d
      ON d.org_id = qt.org_id
     AND d.id = qt.deal_id
    WHERE qt.org_id = v_org_id
      AND (d.id IS NULL OR d.archived_at IS NULL)
      AND (
        d.id IS NULL
        OR v_is_admin
        OR d.visibility_scope = 'org'
        OR d.owner_id = v_actor_id
        OR (d.visibility_scope = 'team' AND d.team_id = ANY(v_team_ids))
      )
      AND (
        pg_catalog.to_tsvector('english', COALESCE(qt.title, '')) @@ v_tsq_exp
        OR v_query OPERATOR(public.<%) qt.title
      )
    ORDER BY
      pg_catalog.ts_rank_cd(pg_catalog.to_tsvector('english', COALESCE(qt.title, '')), v_tsq_rank) DESC,
      public.word_similarity(v_query, qt.title) DESC,
      qt.updated_at DESC
    LIMIT 30;
  END IF;

  IF 'memory' = ANY(v_scopes) THEN
    RETURN QUERY
    SELECT 'memory'::text, m.id
    FROM public.crm_account_memories m
    WHERE m.org_id = v_org_id
      AND (
        pg_catalog.to_tsvector('english', m.summary) @@ v_tsq_exp
        OR v_query OPERATOR(public.<%) m.summary
      )
      AND NOT (
        m.object_slug = 'deal'
        AND EXISTS (
          SELECT 1
          FROM public.crm_deals d
          WHERE d.org_id = v_org_id AND d.id = m.record_id AND d.archived_at IS NOT NULL
        )
      )
      AND NOT (
        m.object_slug = 'company'
        AND EXISTS (
          SELECT 1
          FROM public.crm_companies c
          WHERE c.org_id = v_org_id AND c.id = m.record_id AND c.archived_at IS NOT NULL
        )
      )
      AND NOT (
        m.object_slug = 'person'
        AND EXISTS (
          SELECT 1
          FROM public.crm_people p
          WHERE p.org_id = v_org_id AND p.id = m.record_id AND p.archived_at IS NOT NULL
        )
      )
    ORDER BY
      pg_catalog.ts_rank_cd(pg_catalog.to_tsvector('english', m.summary), v_tsq_rank) DESC,
      public.word_similarity(v_query, m.summary) DESC,
      m.created_at DESC
    LIMIT 30;
  END IF;
END;
$fn$;

COMMENT ON FUNCTION public.crm_hybrid_search_candidate_ids(text[], text, text, boolean, text, uuid[]) IS
  'Tenant-isolated GIN candidate-ID resolver for hybrid search under forced RLS. Returns only (object_slug, record_id) for public.archway_org_id(); callers join through forced-RLS tables.';

REVOKE ALL ON FUNCTION public.crm_hybrid_search_candidate_ids(text[], text, text, boolean, text, uuid[]) FROM PUBLIC;

DO $$
DECLARE
  role_rec record;
BEGIN
  FOR role_rec IN
    SELECT r.rolname
    FROM pg_catalog.pg_roles r
    WHERE r.rolname <> current_user
      AND (
        r.rolname = 'crm_app'
        OR (
          NOT r.rolsuper
          AND r.rolcanlogin
          AND NOT r.rolbypassrls
          AND to_regclass('public.crm_object_definitions') IS NOT NULL
          AND has_table_privilege(r.oid, 'public.crm_object_definitions', 'SELECT')
        )
      )
    ORDER BY r.rolname
  LOOP
    EXECUTE format(
      'GRANT EXECUTE ON FUNCTION public.crm_hybrid_search_candidate_ids(text[], text, text, boolean, text, uuid[]) TO %I',
      role_rec.rolname
    );
  END LOOP;
END $$;
