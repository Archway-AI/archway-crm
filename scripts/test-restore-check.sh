#!/usr/bin/env bash
# Standalone PG18 test. Never use a supplied database, socket, credentials or service.
set -euo pipefail
umask 077
repo="$(cd "$(dirname "$0")/.." && pwd)"
fixture="$(mktemp -d "${TMPDIR:-/tmp}/crm-check.XXXXXXXX")"
password() { od -An -N32 -tx1 /dev/urandom | tr -d ' \n'; }
admin_password="$(password)"
app_password="$(password)"
run() {
  env -i PATH="$PATH" HOME="$fixture" LC_ALL=C PGHOST="$fixture" PGUSER=postgres PGDATABASE=postgres \
    PGPASSWORD="$admin_password" FIXTURE_APP="$app_password" "$@"
}
cleanup() {
  if [[ -e "$fixture/db/postmaster.pid" ]]; then
    run pg_ctl -D "$fixture/db" -w -m fast stop >/dev/null || return 1
  fi
  rm -rf -- "$fixture"
}
trap cleanup EXIT
printf '%s\n' "$admin_password" > "$fixture/generated"
run initdb -D "$fixture/db" -U postgres -A scram-sha-256 --pwfile="$fixture/generated" --encoding=UTF8 >/dev/null
printf "listen_addresses=''\nunix_socket_directories='%s'\nunix_socket_permissions=0700\n" "$fixture" >> "$fixture/db/postgresql.conf"
run pg_ctl -D "$fixture/db" -w -l "$fixture/postgres.log" start >/dev/null
admin() { run psql -X -qAtw -v ON_ERROR_STOP=1 "$@"; }
for migration in "$repo"/sql/[0-9]*.sql; do
  admin -1 -f "$migration" >/dev/null
done
admin <<SQL
BEGIN;
\\getenv app_password FIXTURE_APP
SET LOCAL crm.app_password = :'app_password';
SELECT set_config('crm.backup_password', gen_random_uuid()::text, true) AS unused \\gset
\\i '$repo/sql/setup-app-role.sql'
\\i '$repo/sql/setup-backup-role.sql'
INSERT INTO public.crm_deals(org_id,title) VALUES ('test_a','Sample'),('test_b','Sample');
INSERT INTO public.crm_connections_outbox(org_id,event_id,destination_sha256,payload,next_attempt_at)
  SELECT org_id,'sample',repeat('a',64),'{}',now()-interval '1 minute' FROM public.crm_deals;
INSERT INTO public.crm_buyer_effect_outbox(org_id,effect_key,kind,payload_json,next_attempt_at)
  SELECT org_id,'booking_create:sample','booking_created','{}'::jsonb,now()-interval '1 minute' FROM public.crm_deals;
COMMIT;
SQL
check="$repo/deploy/single-host/verify-restore.sql"
expect_failure() {
  local category="$1" change="$2" code=0
  admin -c "BEGIN; $change" -f "$check" > "$fixture/output" 2>&1 || code=$?
  if [[ $code != 3 ]] || ! grep -Fq "CRM_RESTORE_NOT_READY: $category" "$fixture/output"; then
    echo "Expected rejection for $category" >&2
    exit 1
  fi
  echo "Rejected $category"
}
discovery() {
  run env PGUSER=crm_app PGPASSWORD="$app_password" psql -X -qAtw -v ON_ERROR_STOP=1 -c "
    SELECT current_user, current_setting('row_security'), coalesce(current_setting('app.org_id',true),''),
      (SELECT count(*) FROM public.crm_deals),
      (SELECT count(*) FROM public.crm_discover_active_orgs(10)),
      (SELECT count(*) FROM public.crm_connections_due_orgs(repeat('a',64))),
      (SELECT count(*) FROM public.crm_buyer_effect_due_orgs(10));"
}
[[ "$(admin -f "$check")" == CRM_RESTORE_READY ]]
[[ "$(discovery)" == 'crm_app|on||0|2|2|2' ]]
echo 'App role sees no direct rows and discovers both organizations'
expect_failure 'snapshot recapture column' 'ALTER TABLE public.crm_pipeline_snapshots RENAME COLUMN superseded_at TO old_superseded_at'
expect_failure 'Helpdesk ticket metadata column' 'ALTER TABLE public.crm_activities RENAME COLUMN helpdesk_ticket_json TO old_ticket_json'
admin <<'SQL'
CREATE ROLE test_owner NOLOGIN NOBYPASSRLS;
GRANT USAGE ON SCHEMA public TO test_owner;
GRANT EXECUTE ON FUNCTION public.archway_org_id() TO test_owner;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO test_owner;
ALTER FUNCTION public.crm_discover_active_orgs(integer) OWNER TO test_owner;
ALTER FUNCTION public.crm_connections_due_orgs(text) OWNER TO test_owner;
ALTER FUNCTION public.crm_buyer_effect_due_orgs(integer) OWNER TO test_owner;
ALTER FUNCTION public.crm_hybrid_search_candidate_ids(text[], text, text, boolean, text, uuid[]) OWNER TO test_owner;
SQL
[[ "$(discovery)" == 'crm_app|on||0|0|0|0' ]]
echo 'Restricted function owner hides both organizations'
expect_failure 'worker function ownership' 'SELECT 1'
admin -c 'ALTER ROLE test_owner BYPASSRLS'
[[ "$(admin -f "$check")" == CRM_RESTORE_READY ]]
[[ "$(discovery)" == 'crm_app|on||0|2|2|2' ]]
echo 'Dedicated owner restores discovery'
expect_failure 'worker function ownership' 'REVOKE SELECT ON public.crm_deals FROM test_owner'
expect_failure 'worker function ownership' 'REVOKE SELECT ON public.crm_connections_outbox FROM test_owner'
expect_failure 'worker function ownership' 'REVOKE SELECT ON public.crm_buyer_effect_outbox FROM test_owner'
expect_failure 'scheduler column' 'ALTER TABLE public.crm_cadence_runs RENAME COLUMN scheduler_polled_at TO approval_polled_at'
expect_failure 'scheduler column' 'ALTER TABLE public.crm_cadence_runs ALTER COLUMN scheduler_polled_at TYPE timestamp'
expect_failure 'function search path' 'ALTER FUNCTION public.crm_connections_due_orgs(text) RESET search_path'
expect_failure 'function search path' 'ALTER FUNCTION public.crm_buyer_effect_due_orgs(integer) RESET search_path'
expect_failure 'function search path' 'ALTER FUNCTION public.crm_hybrid_search_candidate_ids(text[], text, text, boolean, text, uuid[]) RESET search_path'
expect_failure 'similarity function grant' 'REVOKE EXECUTE ON FUNCTION public.crm_cosine_similarity(real[], real[]) FROM crm_app'
expect_failure 'tenant helper grant' 'REVOKE EXECUTE ON FUNCTION public.archway_org_id() FROM crm_app'
expect_failure 'idempotency receipt_uncertain state' 'ALTER TABLE public.crm_rest_idempotency_keys DROP CONSTRAINT crm_rest_idempotency_keys_state_check'
expect_failure 'mailbox sync threading columns' 'ALTER TABLE public.crm_mailbox_sync_events DROP COLUMN provider_thread_id'
expect_failure 'application grants' 'GRANT DELETE ON public.crm_outbound_mail_intents TO crm_app'
expect_failure 'application grants' 'GRANT DELETE ON public.crm_mailbox_daily_sends TO crm_app'
