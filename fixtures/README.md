# Anonymized CRM Compatibility Fixtures

Permanent, synthetic, vendor-shaped CSV exports used by the Migration v2 automated test suite to guard against regressions in content fidelity, activity/task classification, timestamp quarantine, unkeyed deduplication, native list adaptation, pre-commit reconciliation, and clean rollback.

All names, companies, domains (`.example`), email addresses, phone numbers, and IDs are synthetic.

## Fixture Inventory

| Vendor | File | Rows | Expected Behavior |
| --- | --- | ---: | --- |
| HubSpot | `hubspot/companies.csv` | 3 | Creates 3 companies (`USD` + `EUR`), preserves `hs_co_*` external refs and annual revenue on `custom_fields.annual_revenue_cents`. |
| HubSpot | `hubspot/contacts.csv` | 3 | Creates 3 contacts, links primary company via `Associated Company IDs`, preserves secondary emails (`Additional email addresses`), and enforces sticky `withdrawn` consent + durable email suppression on `priya.natarajan@veridian-cloud.example`. |
| HubSpot | `hubspot/contacts-owner-emails.csv` | 100 | 100 contacts sharing one salesperson `owner@us.example` (`Contact owner email`) plus `Manager Email`, `Assistant Email`, `Partner Email`, and `Referrer Email` columns, with a mix of secondary customer emails, opt-outs, and 10 email-less keyed contacts (`primary_email_norm: null`); proves `0` non-contact role emails enter customer identities or suppression sets. |
| HubSpot | `hubspot/deals.csv` | 2 | Creates 2 deals (`closed_won` USD + `proposal` EUR), preserving historical `close_date` and primary company/contact links. |
| HubSpot | `hubspot/activities.csv` | 8 | Preserves byte-exact 17,500-char multilingual/HTML/multiline email body and 360-char subject with zero truncation (`hs_act_101`); classifies `hs_email_text` -> `email`, `hs_call_body` -> `call`, `hs_meeting_body` -> `meeting`, `Type=Call/Email/Meeting/Task` + `Channel=Sales` -> `call`/`email`/`meeting`/`task`; deduplicates unkeyed rows on re-import (`0` duplicates); quarantines row 8 (`hs_timestamp=2026-99-99`) with `reason_code: invalid_timestamp` instead of defaulting to `now()`. |
| HubSpot | `hubspot/tasks.csv` | 2 | Classifies BOTH `NOT_STARTED` (`status: open`) and `COMPLETED` (`status: completed`) HubSpot tasks as `task` records (never downgrading completed tasks to `note`), mapping real HubSpot `hs_timestamp` -> `due_at` and `hs_createdate` -> `occurred_at`. |
| Attio | `attio/companies.csv` | 2 | Creates 2 companies, preserving primary + secondary domains (`solstice-telemetry.example`, `solstice.example`). |
| Attio | `attio/people.csv` | 2 | Creates 2 contacts, preserving plural `Email addresses` (`ada.lovelace@solstice-telemetry.example`, `ada.alt@solstice-telemetry.example`) and linking companies. |
| Attio | `attio/lists-pipeline.csv` | 2 | Native Attio list export (`Entry ID`, `Record ID`, `Name`, `Email addresses`, `Status`, `Priority`) with no `list_name` column. Treats `Name` as record display name (not list name), resolves destination list from `target_list_name` or `list_filename`, preserves `Entry ID` as `source_external_id` / `source_entry_id`, matches by `Record ID` with plural email fallback, updates changed `entry_values_json` under `dedupe_strategy=update` (recording `action=updated` + `before_snapshot_json` for clean rollback), and records `unchanged` on identical re-imports. |
| Folk | `folk/contacts-multi-group.csv` | 3 | Creates 3 contacts and expands multi-group `Groups` memberships (`VIP Founders`, `Q2 Design Partners`, `Investors`) into curated lists and list entries cleanly. |
| Apollo | `apollo/accounts.csv` | 2 | Creates 2 companies from native `Apollo Account Id`, `Account Name`, `Website`, `Industry`, `Annual Revenue`, `# Employees`. |
| Apollo | `apollo/contacts.csv` | 3 | Creates 3 contacts from native `Apollo Contact Id` and `Work Email`, enforcing `withdrawn` consent + durable email suppression on bounced contact `liam.bouchard@redwood-freight.example`. |
