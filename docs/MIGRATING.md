# Migrate from HubSpot, Attio, Folk, or Apollo in five minutes

Move your companies, contacts, deals, and lists into a self-hosted Archway CRM workspace without manual column remapping or custom scripts.

## Prerequisites

Start the local stack before importing records:

```sh
./deploy/single-host/up.sh --seed
```

Open `http://127.0.0.1:3020/sign-in` and create the initial workspace admin account. Export CSV files for companies, people, and deals from your current CRM.

## Step 1. Import CSV exports from HubSpot, Attio, Folk, or Apollo

Use the `archway-crm import` CLI command or `POST /v1/import/migrate`. Pass `--source` with one of `hubspot`, `attio`, `folk`, `apollo`, or `salesforce`.

When you run the single-host Docker Compose stack, execute the CLI through the `crm-api` container. The container reads `DATABASE_URL` and `ARCHWAY_CRM_ORG_ID` from `deploy/.env` (pass `--org <org_id>` to target another workspace):

```sh
docker compose --env-file deploy/.env -f deploy/docker-compose.prod.yml run --rm --no-deps \
  -v "$(pwd)/exports:/exports:ro" \
  crm-api \
  node packages/cli/dist/index.js import \
    --source hubspot \
    --companies /exports/companies.csv \
    --people /exports/contacts.csv \
    --deals /exports/deals.csv
```

When running from a local Node checkout against local PostgreSQL 18, invoke `packages/cli/dist/index.js` directly:

```sh
node packages/cli/dist/index.js import \
  --source attio \
  --database-url "$DATABASE_URL" \
  --org org_demo \
  --companies ./exports/companies.csv \
  --people ./exports/people.csv \
  --deals ./exports/deals.csv
```

You can also pass `--pipeline <slug>` to `archway-crm import` to override the workspace's active default pipeline (deals default to the workspace's `is_default = true` pipeline, such as `sales` on `b2b-core`), upload the same CSV strings over HTTP via `POST /v1/import/migrate` with JSON fields `source`, `default_pipeline_slug`, `companies_csv`, `people_csv`, and `deals_csv`, or upload from the **Import** button on `/directory/company`.

### Recognized CSV columns

`parseIncumbentCrmExport` (`packages/contracts/src/importers.ts`) normalizes common headers from HubSpot, Attio, Folk, Apollo, and Salesforce automatically. Unknown columns are never dropped. The importer stores unknown columns in `custom_fields` and preserves original record IDs in `external_refs.<source>_id`.

| Object | Recognized headers | Normalization behavior |
| --- | --- | --- |
| Companies | Names (`name`, `account_name`, `company_name`, `company`, `record_name`, `organization_name`), domains (`domains`, `primary_domain`, `domain`, `domain_norm`, `website`, `company_domain_name`, `urls`, `web_url`, `company_website`), industries (`industry`, `categories`, `category`, `sector`), revenue (`annualrevenue`, `annual_revenue`, `arr`, `estimated_arr`, `estimated_arr_usd`), lifecycle (`lifecycle_stage`, `type`, `status`, `customer_status`), and IDs (`id`, `account_id`, `company_id`, `record_id`, `attio_id`, `apollo_id`, `object_record_id`, `external_id__c`). | Upserts companies with a domain on `(org_id, domain_norm)`. Matches domainless companies by `external_refs.<source>_id` or lowercase name before inserting. Converts revenue strings to integer minor units (`arr_cents`). |
| People | Emails (`email`, `primary_email`, `primary_email_address`, `email_address`, `email_addresses`, `emails`), names (`firstname`, `first_name`, `lastname`, `last_name`, `full_name`, `name`, `person_name`), titles (`title`, `job_title`, `role`, `headline`), company links (`company_domain`, `company_domains`, `associated_company_domain`, `primary_company_domain`, `company_website`, `website`, `account_name`, `associated_company`, `primary_company`, `company`, `company_name`, `organization`), lists (`groups`, `folk_groups`, `lists`, `list`, `list_name`, `attio_lists`, `collections`), and IDs (`id`, `record_id`, `contact_id`, `person_id`, `attio_id`, `apollo_id`, `object_record_id`). | Upserts people on `(org_id, primary_email_norm)`. Splits `full_name` when first and last name columns are absent. Converts Folk `groups` and Attio or HubSpot `lists` into curated CRM lists automatically. |
| Deals | Titles (`name`, `opportunity_name`, `deal_name`, `title`, `record_name`), stages (`stagename`, `deal_stage`, `stage`, `status`, `pipeline_stage`), values (`amount`, `deal_value`, `value`, `estimated_value`, `deal_amount`), currencies (`currency`, `deal_currency`), close dates (`closedate`, `close_date`, `expected_close_date`, `target_close_date`), and associations (`company_domain`, `account_domain`, `associated_company_domain`, `associated_company_domains`, `domains`, `account_name`, `associated_company`, `associated_company_name`, `company`, `company_name`, `contact_email`, `primary_contact_email`, `associated_people`, `associated_person_email`, `associated_contacts`, `people_emails`, `email`). | Maps stage labels to `qualification`, `sample_review`, `proposal`, `negotiation`, `closed_won`, or `closed_lost`. Parses currency amounts into integer `amount_cents` and ISO `YYYY-MM-DD` close dates. |

### Cross-upload company and contact association linking

You do not need to upload companies, people, and deals in the same file or the same request. `executeIncumbentMigration` (`packages/db/src/phase4.ts`) resolves associations across both the current upload batch and existing `crm_companies` and `crm_people` rows in PostgreSQL:

1. Companies upsert first, populating lookup maps by normalized domain and lowercase company name.
2. Before upserting people and deals, the importer queries `public.crm_companies` for any company domain, work email domain, or lowercase company name not already in the current upload.
3. Each person links to `company_id` in priority order of explicit `company_domain`, exact lowercase `company_name`, and email domain fallback.
4. Before upserting deals, the importer queries `public.crm_people` for any `contact_email` not already in the current upload and links each deal to both `company_id` and `primary_person_id`.

Re-running an import with the same CSV files updates existing records in place instead of creating duplicates.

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

## Step 4. Connect Claude Desktop or Cursor over MCP

Archway CRM exposes 94 tools over `/v1/mcp` (HTTP JSON-RPC 2.0) and a stdio bridge via `archway-crm mcp-stdio`. Every agent key starts with zero tools until explicitly listed in `allowed_tools`, and high-risk actions (closing deals as `closed_won`, issuing quotes, sending outbound email, bulk mutations, merges, and destructive pipeline edits) pause for a single-use approval warrant.

### Option A. Stdio MCP bridge for Claude Desktop and Cursor

Build the CLI once with `pnpm --filter @archwayai/crm-cli... build`. Add this entry to `claude_desktop_config.json` or `.cursor/mcp.json`, and set `/path/to/archway-crm` to the absolute path of your checkout:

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

Configure MCP clients that support Streamable HTTP or JSON-RPC 2.0 directly against `http://127.0.0.1:4201/v1/mcp` with headers `Authorization: Bearer <agent-key-or-token>` and `Content-Type: application/json`. Verify connectivity by calling `tools/list` or `crm_query_records` for `company` and `subscription`.
