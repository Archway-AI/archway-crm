# Migrate from HubSpot, Salesforce, Attio, Folk, or Apollo

Move companies, contacts, deals, historical activities, tasks, custom fields, and curated lists into a self-hosted Archway CRM workspace with dry-run planning, SHA-256 verification, explicit row-level reconciliation, staged payload purge, conflict-aware rollback, non-destructive partial re-imports, operational opt-out suppression, and locale-safe currency parsing.

## Prerequisites

Start the local stack with an **empty production workspace** before importing real customer records:

```sh
./deploy/single-host/up.sh
```

> **Evaluating with sample data?** Pass `./deploy/single-host/up.sh --seed` only for local demos or sandboxes. Omit `--seed` for real migrations so sample companies, contacts, and deals are not mixed into your production workspace.

Open `http://127.0.0.1:3020/sign-in` and create the initial workspace admin account. Export CSV files for companies, contacts, and deals from your current CRM.

## Step 1. Choose Migration v2 or legacy single-request import

Archway CRM provides two distinct migration paths with different dry-run storage behavior.

### Migration v2 resumable jobs (`/v1/migrations/jobs`, `archway-crm import`, Migration Studio)

Use Migration v2 for multi-file migrations, large CSVs, curated lists, historical activities and tasks, custom field registration, explicit row-level accounting, and 1-click rollback.

- **Dry-run storage disclosure.** A Migration v2 dry run (`POST /v1/migrations/jobs`, chunk uploads via `POST /v1/migrations/jobs/:id/chunks`, and `POST /v1/migrations/jobs/:id/plan`) leaves CRM business tables (`crm_companies`, `crm_people`, `crm_deals`, `crm_activities`, `crm_tasks`, `crm_lists`) untouched. Uploaded CSV chunks and plan metadata are staged in PostgreSQL (`crm_migration_jobs` and `crm_migration_job_chunks`) so planning and commit can verify SHA-256 digests and resume cleanly.
- **Purging staged CSVs.** After a dry run or completed import, clear staged CSV payloads from PostgreSQL at any time via `DELETE /v1/migrations/jobs/:id/staged-payloads`, the **Purge Staged CSVs** button in Migration Studio, or `archway-crm import --dry-run --purge-staged` (or `archway-crm import purge <jobId>`). Purging clears `payload_csv` on staged chunks while keeping reconciliation audit metadata intact.
- **Dedupe strategy (`update` | `skip` | `fail`).** Pass `--dedupe-strategy` (or `options.dedupe_strategy`) to enforce identical matching behavior across both `/plan` and `/commit`:
  - `update` (default) updates matched records when mapped fields change and records identical rows as `unchanged` without issuing redundant writes.
  - `skip` leaves matched records untouched while still enforcing sticky `withdrawn` consent and `crm_email_suppressions` when an incoming contact is opted out.
  - `fail` surfaces `dedupe_conflicts` with `has_blocking_conflicts: true` in `/plan` and rejects `/commit` with HTTP `409 DEDUPE_CONFLICT` before writing any business records.
- **Full imported content fidelity up to `1 MiB` (`1,048,576` chars).** Imported emails, notes, calls, and meetings preserve full UTF-8 bodies up to `1,048,576` chars (`1 MiB`) and subjects up to `4,000` chars with zero silent truncation. Over-limit rows quarantine explicitly with `reason_code: content_exceeds_limit` (`action: rejected`) and force `clean: false` in reconciliation.
- **5-tier activity and task classification, timestamp quarantine, and unkeyed deduplication.** HubSpot engagement columns (`hs_email_text`, `hs_call_body`, `hs_meeting_body`), HubSpot task states (`NOT_STARTED` mapped to `open` task, `COMPLETED` mapped to `completed` task and never downgraded to `note`), and generic `Type` plus `Channel=Sales` exports classify into `email`, `call`, `meeting`, `note`, or `task`. Malformed timestamps quarantine explicitly with `reason_code: invalid_timestamp` rather than defaulting to `now()`. Identical unkeyed activities deduplicate deterministically across `update`, `skip`, and `fail` strategies (`0` duplicates).
- **Complete `plan_sha256`-bound pre-commit, partial, and post-commit reconciliation.** `GET /v1/migrations/jobs/:id/reconciliation` (JSON and formula-neutralized `?format=csv`) returns every planned source row before commit (`commit_status: pending`, `record_id: null` on brand-new planned child rows, bound to exact `plan_sha256`), merges committed and pending rows across partial commits, clears stale `plan_sha256` when a new chunk is staged, and completes post-commit accounting (`balanced: true` when `unaccounted === 0`; `clean: true` when balanced with zero `skipped`, `rejected`, or `orphaned` rows).
- **Native Attio list exports and tracked anonymized compatibility fixtures.** Native Attio list CSVs (`Entry ID`, `Record ID`, `Name`, `Email addresses`, `Status`) resolve destination lists from `target_list_name` or `list_filename` without turning `Name` into per-record list names, preserve `Entry ID`, update changed entry attributes (`action: updated`) with clean rollback restoration, and orphan archived targets cleanly. See the tracked synthetic corpus in [fixtures/README.md](../fixtures/README.md) (`fixtures/hubspot/`, `fixtures/attio/`, `fixtures/folk/`, `fixtures/apollo/`) for verified reference CSV shapes.
- **Chunk integrity, immutability, and `< 4 MiB` byte-bounded chunking.** Chunks must be numbered contiguously per entity (`0, 1, ..., N-1`) with compatible headers and stay under the `4 MiB` per-chunk payload limit (the CLI splits large exports automatically into valid byte-bounded chunks). Committed chunks are immutable (re-uploading an identical SHA-256 returns the committed receipt idempotently; uploading mutated bytes fails with `409 COMMITTED_CHUNK_IMMUTABLE`). Passing `chunk_limit` to `POST /v1/migrations/jobs/:id/commit` commits only the next `chunk_limit` pending chunks, keeps job status at `partial` across subsequent replans, and rejects `/plan` on terminal jobs with `409 MIGRATION_JOB_LOCKED`.
- **Task source-identity parity and full UTC timestamps.** Historical tasks persist their source provider IDs in `crm_migration_source_identities` (`sql/0043_migration_v2_source_identity_and_task_fields.sql`), retain full `occurred_at` time-of-day timestamps (for example `06/16/2026 15:45` to `2026-06-16T15:45:00.000Z`) and `description` bodies, and avoid duplicate creation on keyed or unkeyed re-imports even when `due_at` is omitted.
- **Conflict-aware, email-identity-safe, consent-preserving rollback.** `POST /v1/migrations/jobs/:id/rollback` locks imported records and checks dependent tables (`crm_quotes`, `crm_deal_line_items`, `crm_deal_room_milestones`, `crm_deal_room_comments`, `crm_activities`, `crm_tasks`, `crm_record_links`, `crm_subscriptions`, `crm_list_entries`, `crm_cadence_runs`, `crm_contact_email_identities`, child `crm_deals`, and child `crm_people`). If post-migration work or manual email-identity edits exist, rollback aborts with HTTP `409 ROLLBACK_CONFLICT` without deleting anything. Pass `skip_modified: true` (`--skip-modified`) to preserve records with dependent work or manual edits and roll back safe unmodified records into `partially_rolled_back`. Rollback restores `stage_entered_at` on updated deals, prior list-entry attributes, and prior `crm_contact_email_identities` (removing mistakenly attached aliases), while never weakening `crm_email_suppressions` or sticky `withdrawn` consent.

When running the single-host Docker Compose stack, execute the CLI through `crm-api`:

```sh
docker compose --env-file deploy/.env -f deploy/docker-compose.prod.yml run --rm --no-deps \
  -v "$(pwd)/exports:/exports:ro" \
  crm-api \
  node packages/cli/dist/index.js import \
    --source hubspot \
    --api-url http://crm-api:4201 \
    --token "$ARCHWAY_CRM_TOKEN" \
    --dry-run \
    --dedupe-strategy update \
    --preserve-custom-schema \
    --number-format auto \
    --companies /exports/companies.csv \
    --people /exports/contacts.csv \
    --deals /exports/deals.csv \
    --activities /exports/activities.csv \
    --purge-staged
```

Inspect, purge staged CSVs, or roll back a Migration v2 job at any time:

```sh
node packages/cli/dist/index.js import status <jobId> --api-url http://127.0.0.1:4201 --token "$ARCHWAY_CRM_TOKEN"
node packages/cli/dist/index.js import purge <jobId> --api-url http://127.0.0.1:4201 --token "$ARCHWAY_CRM_TOKEN"
node packages/cli/dist/index.js import rollback <jobId> --skip-modified --api-url http://127.0.0.1:4201 --token "$ARCHWAY_CRM_TOKEN"
```

### Legacy single-request migration (`POST /v1/import/migrate`)

For small single-request imports without chunk staging, `POST /v1/import/migrate` accepts `companies_csv`, `people_csv`, and `deals_csv` in one JSON request (up to 4 MiB combined CSV payload). Passing `dry_run: true` runs parsing, matching, conflict detection, and suppression counting inside a read-only pass with zero PostgreSQL writes and no staged chunks.

When running from a local Node checkout against local PostgreSQL 18 directly via `--database-url`, `packages/cli/dist/index.js import` executes the direct single-request importer:

```sh
node packages/cli/dist/index.js import \
  --source attio \
  --database-url "$DATABASE_URL" \
  --org org_demo \
  --number-format auto \
  --companies ./exports/companies.csv \
  --people ./exports/people.csv \
  --deals ./exports/deals.csv
```

### Migration CLI flags and HTTP parameters

| CLI flag | Migration v2 (`/v1/migrations/jobs`) | Legacy (`POST /v1/import/migrate`) | Behavior |
| --- | --- | --- | --- |
| `--source <provider>` | `source` | `source` | Selects header normalization and `external_refs.<source>_id` key (`hubspot`, `salesforce`, `attio`, `folk`, `apollo`, or `generic` in v2). |
| `--pipeline <slug>` | `options.default_pipeline_slug` | `default_pipeline_slug` | Overrides the workspace default pipeline for deals that omit a `Pipeline` column. Must match an active workspace pipeline when pipelines exist. |
| `--dry-run` | Stages chunks and runs `/plan` without mutating business records | `dry_run: true` (zero DB writes) | Previews `would_create`, `would_update`, `unchanged`, `skipped`, `conflicts`, `dedupe_conflicts`, `suppressed_contacts`, planned lists, currency totals, and `warnings`. |
| `--dedupe-strategy update\|skip\|fail` | `options.dedupe_strategy` | n/a | Controls duplicate handling across plan and commit (`update`, `skip`, or `fail`). |
| `--purge-staged` | Calls `DELETE /v1/migrations/jobs/:id/staged-payloads` | n/a | Clears staged CSV payloads from PostgreSQL after a dry run or completed import while retaining reconciliation metadata. |
| `--skip-modified` | `skip_modified: true` on `/rollback` | n/a | Preserves records with post-migration edits or dependent work and rolls back safe unmodified records into `partially_rolled_back`. |
| `--number-format auto\|us\|eu` | `options.number_format` | `number_format` | Controls decimal and thousands separator parsing for monetary fields (`auto` warns on ambiguous 3-digit separators such as `1.234` or `1,234`; pass `us` or `eu` to resolve them deterministically). |
| `--confirm-ambiguous-matches` | `options.confirm_ambiguous_matches` | `confirm_ambiguous_matches` | Allows unkeyed rows that collide with existing records to update the earliest match instead of being skipped. |
| `--companies`, `--people`, `--deals`, `--activities`, `--lists` | Chunk uploads by `entity_type` | `companies_csv`, `people_csv`, `deals_csv` | Uploads one or more entity CSVs in any order (activities and standalone lists are supported in Migration v2). |

### Workspace UI CSV presets and Migration Studio

Open `/directory/company`, `/directory/person`, or `/directory/deal` and select **Import** to upload CSVs in the browser. Choose **Open Migration Studio** for multi-entity Migration v2 jobs (with full dry-run summary, dedupe strategy, persistent history, staged payload purge, row-level reconciliation CSV download, and conflict-aware rollback), or use one of the six single-file presets:

- **Generic** (`Any CSV, columns matched for you`), direct spreadsheet column mapping using the shared monetary and consent normalizers (`Annual Revenue` maps to company profile `annual_revenue_cents`, never customer `arr_cents`; `Unsubscribed`, `Do Not Contact`, and subscription opt-out columns combine into operational `consent_state`). Generic deal imports default to **Create new deals** (`unique_field: "none"`, allowing duplicate deal names) or **Update by external ID** (`unique_field: "external_id"`).
- **HubSpot** (`HubSpot Export CSV`), runs a server-backed `dry_run: true` preview before apply, preserving HubSpot Record IDs, associated company/contact IDs, opt-out flags (including subscription-specific opt-out columns), and extra columns.
- **Salesforce** (`Salesforce Export CSV`), runs a server-backed dry-run preview before apply and normalizes Accounts, Contacts, and Opportunities including `AnnualRevenue`, `HasOptedOutOfEmail`, and `StageName`.
- **Folk** (`Folk CRM Export CSV`), runs a server-backed dry-run preview before apply, splits full names, and converts Folk `groups` into curated CRM lists.
- **Attio** (`Attio Export CSV`), runs a server-backed dry-run preview before apply, extracts primary domains and emails from multi-value cells, and converts Attio `lists` into CRM lists.
- **Apollo** (`Apollo.io Export CSV`), runs a server-backed dry-run preview before apply and maps `Apollo Contact Id` / `apollo_id`, `Email Status`, and company links into contacts and accounts.

For every single-file incumbent preset, Step 3 calls `POST /api/crm/import/migrate` with `dry_run: true` and displays server-computed creates, updates, skipped rows, conflicts, suppressed contacts, warnings, and deal monetary totals by currency (with an `auto | us | eu` number-format selector) before requiring explicit confirmation to apply.

### Non-destructive partial re-imports and authoritative external IDs

Re-running an import with a subset of columns updates only the fields present in the CSV and leaves omitted fields untouched:

- **Companies** preserve existing `name`, `domain_norm`, `industry`, `arr_cents`, `currency`, `owner_id`, `visibility_scope`, and `lifecycle_stage` when those columns are omitted (both in incumbent migrations and generic bulk upserts).
- **People** preserve existing names, titles, `consent_state`, and existing `company_id` links during partial updates without clobbering `company_id` via email-domain fallback.
- **Deals** preserve existing `pipeline_slug`, `stage_slug`, `status`, `amount_cents`, `currency`, `probability_bps`, `close_date`, and associations when omitted.

External ID matching is strictly authoritative **before** domain, email, or name matching across companies, people, and deals:

- When a CSV row provides a source ID (`Record ID`, `Id`, `Deal ID`, `Account ID`, `Apollo Contact Id`, `apollo_id`, `attio_id`, and similar columns), Archway CRM resolves `external_refs.<source>_id` first. If an existing company changes domain (`old.test` to `new.test`) or an existing contact changes email (`old@co.test` to `new@co.test`) under the same external ID, Archway CRM updates the existing record instead of creating a duplicate (after verifying the new domain/email does not collide with another record). If an unkeyed row in the same batch carries the freed `old.test` domain or `old@co.test` email, it is never merged back into the moved record; it is created as a separate record on the freed key while the keyed record keeps its new domain or email.
- If an incoming row carries a **new** external ID whose domain or email already belongs to a record with a **different** external ID (or if two distinct external IDs share one domain or email in the same CSV batch, or if `multiple_external_id_matches` with `confirm_ambiguous_matches: true` would collide with another record's domain or email), Archway CRM skips the collision and reports an explicit `identity_conflict` in `conflicts` instead of silently overwriting or crashing the batch.
- When an incoming unkeyed row omits an external ID and matches multiple existing records by name/title, matches an existing keyed record by name/title, or matches a keyed record updated in the same batch, the importer skips the row and records it in `conflicts` unless `--confirm-ambiguous-matches` (`confirm_ambiguous_matches: true`) is passed. Every created or updated record logs an audit event tagged with `import_batch_id` and before/after field values.

### Operational opt-out and unsubscribe suppression

The importer converts opt-out, unsubscribe, bounce, and do-not-contact columns into operational `crm_people.consent_state` (`withdrawn` or `granted`) across both incumbent migrations and generic CSV imports:

- **HubSpot**: `Opted out of email`, subscription-specific opt-out columns (`Opted out of email: Marketing Information`, `hs_email_optout_*`, `unsubscribed_from_*`), `hs_email_optout`, `Unsubscribed from all email`, `hs_email_quarantined`, `hs_email_bad_address`, and numeric `hs_email_bounce` counts greater than zero.
- **Salesforce**: `HasOptedOutOfEmail`, `Do Not Call`, `EmailBouncedReason`, and `EmailBouncedDate`.
- **Apollo, Attio, Folk, and generic exports**: `Email Opt Out`, `Email Status`, `Do Not Contact`, `Unsubscribed`, `Suppressed`, `Bounced`, `Consent State`, `Marketing Consent`, `Email Consent`, and `Email Opt In`.

When a contact resolves to `withdrawn`:

1. `crm_people.consent_state` is set to `withdrawn` and counted in the response field `suppressed_contacts`.
2. Any active cadence runs for that contact stop immediately with status `stopped_consent`.
3. Any pending outbound reply proposals for that contact expire immediately.
4. An activity note and `person.consent_withdrawn` audit event record the batch ID and stopped runs.
5. `withdrawn` consent is sticky across every import and bulk-upsert path. Later re-imports with omitted, unknown, or `granted` consent never downgrade an already-withdrawn contact.

### Revenue semantics, currency parsing, and deal probabilities

Archway CRM separates prospect company size from contracted customer recurring revenue:

- **Prospect revenue**: `Annual Revenue`, `AnnualRevenue`, and `Estimated Annual Revenue` map to `custom_fields.annual_revenue_cents`, and `Estimated ARR` maps to `custom_fields.estimated_arr_cents`. Neither populates `crm_companies.arr_cents`, so prospect companies are never misclassified as existing paying customers.
- **Customer ARR**: Only explicit customer ARR columns (`ARR`, `Customer ARR`, `Contracted ARR`, and `arr_cents`) populate operational `crm_companies.arr_cents`.
- **Locale-safe numbers and embedded currencies**: `parseMoneyCentsDetailed` handles US (`$1,234.56`), EU (`€1.234,56`, `1.234,56`, `1 234,56`, `1234,56`), Swiss (`CHF 1'200.00`), and prefixed or suffixed ISO currency cells (`EUR 1.234,56`, `£2,500.00`, `GBP 2500`, `CAD 500`, `AUD 500`, `JPY 10000`). When a row omits `Currency` (or leaves it blank) and the amount cell carries an unambiguous currency symbol or ISO code, the importer assigns that currency instead of defaulting to `USD`. Bare `$` leaves default `USD` behavior intact without overwriting an existing non-USD currency on partial updates.
- **Active pipelines and cross-pipeline updates**: A CSV `Pipeline` column matches active workspace pipelines by slug, case-insensitive name, or slugified name. Unknown pipeline values emit a warning and fall back to the active default pipeline instead of persisting a nonexistent `pipeline_slug`. Updating an existing deal's `Stage` without a `Pipeline` column resolves exact and fuzzy stages against that deal's current pipeline. Changing an existing deal's `Pipeline` without a `Stage` column moves it to the target pipeline's first open stage and emits a warning.
- **Stage-derived deal probabilities**: When a deal CSV omits a probability column, `probability_bps` is derived from the resolved pipeline stage (`0` for lost, `10000` for won, or the stage's configured `probability_bps`, defaulting to `2500` when unset) and updates automatically when a re-import changes a deal's stage. Explicit probability columns (`Probability`, `Deal Probability`, `Win Probability`, `Close Probability`, `probability_bps`, and HubSpot 0 to 1 `hs_deal_stage_probability`) override the stage default.

### Recognized CSV columns

`parseIncumbentCrmExport` (`packages/contracts/src/importers.ts`) normalizes common headers from HubSpot, Salesforce, Attio, Folk, and Apollo automatically. Unknown columns are preserved in `custom_fields`, and source record IDs are stored in `external_refs.<source>_id`.

| Object | Recognized headers | Normalization behavior |
| --- | --- | --- |
| Companies | Names (`name`, `account_name`, `company_name`, `company`, `record_name`, `organization_name`), domains (`domains`, `primary_domain`, `domain`, `domain_norm`, `website`, `company_domain_name`, `urls`, `web_url`, `company_website`), industries (`industry`, `categories`, `category`, `sector`), prospect revenue (`annualrevenue`, `annual_revenue`, `estimated_annual_revenue`, `estimated_arr`, `estimated_arr_usd`), customer ARR (`arr`, `customer_arr`, `contracted_arr`, `arr_cents`), currency (`currency`, `company_currency`), lifecycle (`lifecycle_stage`, `type`, `status`, `customer_status`), and IDs (`id`, `account_id`, `company_id`, `record_id`, `attio_id`, `apollo_id`, `apollo_account_id`, `object_record_id`, `external_id`, `external_id__c`). | Matches strictly on authoritative `external_refs.<source>_id` first (supporting domain updates and flagging `identity_conflict` on cross-ID domain collisions), then domain or unkeyed lowercase name with ambiguity protection. Keeps prospect revenue in `custom_fields.annual_revenue_cents` and explicit customer ARR in `arr_cents`. |
| People | Emails (`email`, `work_email`, `primary_email`, `primary_email_address`, `email_address`, `email_addresses`, `emails`), names (`firstname`, `first_name`, `lastname`, `last_name`, `full_name`, `name`, `person_name`), titles (`title`, `job_title`, `role`, `headline`), company links (`associated_company_ids`, `associated_company_id`, `company_domain`, `company_domains`, `associated_company_domain`, `primary_company_domain`, `company_website`, `website`, `account_name`, `associated_company`, `primary_company`, `company`, `company_name`, `organization`), consent and opt-out columns (`opted_out_of_email`, `opted_out_of_email_*`, `hs_email_optout`, `hs_email_optout_*`, `unsubscribed_from_*`, `hs_email_bounce`, `hasoptedoutofemail`, `do_not_call`, `do_not_contact`, `unsubscribed`, `suppressed`, `email_status`, `consent_state`, and related flags), lists (`groups`, `folk_groups`, `lists`, `list`, `list_name`, `attio_lists`, `collections`), and IDs (`id`, `record_id`, `contact_id`, `person_id`, `attio_id`, `apollo_id`, `apollo_contact_id`, `object_record_id`, `external_id`). | Matches strictly on authoritative `external_refs.<source>_id` first (supporting email updates and flagging `identity_conflict` on cross-ID email collisions), then `primary_email_norm` without overwriting omitted fields or existing `company_id` links. Resolves `associated_company_ids` into `company_id`, enforces sticky `withdrawn` consent, and converts Folk `groups` and Attio or HubSpot `lists` into curated CRM lists. |
| Deals | Titles (`name`, `opportunity_name`, `deal_name`, `title`, `record_name`), pipelines (`pipeline`, `pipeline_slug`, `deal_pipeline`), stages (`stagename`, `deal_stage`, `stage`, `status`, `pipeline_stage`), values (`amount`, `deal_value`, `value`, `estimated_value`, `deal_amount`, `amount_cents`), currencies (`currency`, `deal_currency`), probabilities (`probability`, `deal_probability`, `win_probability`, `close_probability`, `probability_bps`, `hs_deal_stage_probability`), close dates (`closedate`, `close_date`, `expected_close_date`, `target_close_date`), associations (`associated_company_ids`, `associated_company_id`, `associated_contact_ids`, `associated_contact_id`, `company_domain`, `account_domain`, `associated_company_domain`, `associated_company_domains`, `domains`, `account_name`, `associated_company`, `associated_company_name`, `company`, `company_name`, `contact_email`, `primary_contact_email`, `associated_people`, `associated_person_email`, `associated_contacts`, `people_emails`, `email`), and IDs (`id`, `record_id`, `deal_id`, `opportunity_id`, `attio_id`, `apollo_id`, `object_record_id`, `external_id`). | Validates pipelines against active workspace pipelines, resolves stages and stage-derived probabilities on the deal's target pipeline, resolves `associated_company_ids` and `associated_contact_ids` into `company_id` and `primary_person_id` before falling back to domain/name/email, parses US/EU monetary formats and embedded currencies into integer `amount_cents`, and validates ISO `YYYY-MM-DD` close dates. |

### Cross-upload company and contact association linking

You do not need to upload companies, people, and deals in the same file or the same request. `executeIncumbentMigration` (`packages/db/src/phase4.ts`) resolves associations across both the current upload batch and existing `crm_companies` and `crm_people` rows in PostgreSQL:

1. Companies upsert first, populating lookup maps by authoritative `external_refs.<source>_id`, normalized domain, and lowercase company name.
2. Before upserting people and deals, the importer queries `public.crm_companies` for any associated company external ID, company domain, work email domain, or lowercase company name not already in the current upload.
3. New or unlinked people link to `company_id` in priority order of `associated_company_ids`, explicit `company_domain`, exact lowercase `company_name`, and email domain fallback. Existing linked people keep their current `company_id` unless an explicit company column is provided.
4. Before upserting deals, the importer queries `public.crm_people` for any associated contact external ID or `contact_email` not already in the current upload and links each deal to both `company_id` and `primary_person_id` (resolving `associated_company_ids` and `associated_contact_ids` before domain/name/email fallbacks).

## Step 2. Configure a BYO Apollo API key

Archway CRM stores third-party credentials behind `$secretRef` pointers (`env:CRM_ENRICH_*` or `connect:<profile>/<binding>`) and never writes raw provider keys to PostgreSQL.

1. Add your Apollo API key to `deploy/.env` (or your host environment):

```sh
CRM_ENRICH_APOLLO_KEY=your_apollo_api_key
```

2. Restart `crm-api` and `crm-worker` so they read the updated environment variable:

```sh
docker compose --env-file deploy/.env -f deploy/docker-compose.prod.yml up -d crm-api crm-worker
```

3. Enable Apollo in the organization's enrichment policy via the UI on **CRM settings** or via `PUT /v1/enrichment/policy`:

```sh
TOKEN=$(awk -F= '/^ARCHWAY_CRM_TOKEN=/{print $2}' deploy/.env)
curl -fsS -X PUT http://127.0.0.1:4201/v1/enrichment/policy \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "auto_enrich_on_create": false,
    "provider_order": ["apollo", "live_domain", "deterministic"],
    "providers_config": {
      "apollo": { "enabled": true, "credential_ref": "env:CRM_ENRICH_APOLLO_KEY" },
      "live_domain": { "enabled": true },
      "deterministic": { "enabled": true }
    }
  }'
```

Once enabled, `POST /v1/enrichment/apollo/search` and the **Enrich** button on company and person records call Apollo using your key without exposing it to other organizations.

## Step 3. Load the Chrome Browser Clipper

Build and load the zero-dependency Manifest V3 extension from `apps/extension`:

1. Build the unpacked extension bundle:

```sh
pnpm --filter @archwayai/crm-extension build
```

2. Open `chrome://extensions` in Chrome, Brave, or Arc.
3. Enable **Developer mode**, select **Load unpacked**, and choose `apps/extension/dist`.
4. Open `/governance` in Archway CRM and mint a scoped agent key (`acrm_ag.<org>.<hex>`) with autonomy rung **Human Approved** or **Bounded Autonomous**, `max_mutations_per_hour` set to `1000`, and exact tool allowlist `crm_clip_upsert`, `crm_hybrid_search`, and `crm_log_activity` (add `crm_ask_revenue_agent` if you want the sidebar Ask input).
5. Open the extension popup, open **Settings**, enter `http://127.0.0.1:4201` (or your deployed API URL), and paste the scoped agent key.

All clips route through `POST /v1/mcp` (`crm_clip_upsert`) with live duplicate checks on LinkedIn profiles, LinkedIn company pages, Gmail threads, and arbitrary web pages.

## Step 4. Connect Claude Desktop, Cursor, or Codex over MCP

Archway CRM exposes `104` tools (`48` read-only, `56` read-write, `11` warrant-annotated) over `/v1/mcp` (HTTP JSON-RPC 2.0) and a stdio bridge via `archway-crm mcp-stdio`. Every agent key starts with zero tools until explicitly listed in `allowed_tools`, and high-risk actions (closing deals as `closed_won`, issuing quotes, sending outbound email, bulk mutations, canonical subscription mutations, record merges and merge undos, and destructive pipeline edits) pause for a single-use approval warrant.

### Option A. Generate client config or configure stdio bridge

Run `archway-crm mcp-config` to output ready-to-paste config for Claude Desktop, Cursor, Codex, or Streamable HTTP:

```sh
node packages/cli/dist/index.js mcp-config --client claude --api-url http://127.0.0.1:4201 --org org_demo
node packages/cli/dist/index.js mcp-config --client cursor --api-url http://127.0.0.1:4201 --org org_demo
```

Or build the CLI with `pnpm --filter @archwayai/crm-cli... build` and add this entry to `claude_desktop_config.json` or `.cursor/mcp.json`:

```json
{
	"mcpServers": {
		"archway-crm": {
			"command": "node",
			"args": [
				"/path/to/archway-crm/packages/cli/dist/index.js",
				"mcp-stdio",
				"--api-url",
				"http://127.0.0.1:4201",
				"--org",
				"org_demo"
			],
			"env": {
				"ARCHWAY_CRM_AGENT_KEY": "acrm_ag.org_demo.REPLACE_WITH_SCOPED_KEY"
			}
		}
	}
}
```

### Option B. Direct HTTP JSON-RPC 2.0 (`/v1/mcp`)

Configure MCP clients that support Streamable HTTP or JSON-RPC 2.0 directly against `http://127.0.0.1:4201/v1/mcp` with headers `Authorization: Bearer <agent-key-or-token>` and `Content-Type: application/json`. Verify connectivity by calling `tools/list`, `crm_query_records` for `company` or `workspace_deployment`, or `crm_list_subscriptions`.
