# Archway CRM Clipper and Sidebar (Manifest V3)

Clip LinkedIn profiles, LinkedIn company pages, Gmail threads, and web pages into Archway CRM over `/v1/mcp`.

## Load unpacked in Chromium

1. Run `pnpm --filter @archwayai/crm-extension build`.
2. Open `chrome://extensions`, turn on **Developer mode**, select **Load unpacked**, and choose `apps/extension/dist`.
3. Open the extension, select **Settings**, enter your API URL (such as `http://127.0.0.1:4201`), and paste your scoped agent key.

## Package a release ZIP

Build the verified bundle and write a zero-dependency release archive in one command:

```sh
pnpm --filter @archwayai/crm-extension package
```

The command validates `manifest.json` and every referenced asset, then writes `apps/extension/dist/archway-crm-clipper-v2.7.0.zip` using Node `node:zlib` with zero external `zip` binary dependency. Upload that archive to the Chrome Web Store or attach it to a GitHub Release.

## Real MV3 DOM clipping

The extension reads the active tab through Manifest V3 `chrome.scripting.executeScript` when you open the popup or sidepanel:

- **LinkedIn person profiles.** Extracts full name, title, profile URL, and current company details from the live DOM.
- **LinkedIn company pages.** Extracts company name, domain, industry, and company page URL.
- **Gmail threads.** Extracts sender name, sender email, and thread subject for quick contact and note capture.
- **Web pages.** Reads the page title, canonical URL, and host while refusing to auto-fill a company domain from shared social or webmail hosts.

## Scoped `/v1/mcp` agent key setup

Create an agent principal for the clipper on the **Governance** page (`/governance`) with the autonomy rung **Human Approved** or **Bounded Autonomous**. A key in Shadow Mode cannot save. Name only the exact tools you use:

| Tool | Used for |
| --- | --- |
| `crm_clip_upsert` | Saving a person, a company, and the clip note. Saving requires no other tool. |
| `crm_hybrid_search` | Duplicate lookup in the popup and Record 360 lookup in the sidepanel. |
| `crm_log_activity` | Logging notes from the sidepanel. |
| `crm_ask_revenue_agent` | Querying the sidepanel Ask box. Omit this tool if you do not use Ask. |

Enter those tool names in the **Tools** field on `/governance`, or mint the key via `POST /v1/agents/principals`:

```json
{
	"slug": "browser-clipper",
	"display_name": "Browser clipper",
	"role": "rep",
	"autonomy_rung": "human_approved",
	"max_mutations_per_hour": 1000,
	"allowed_tools": ["crm_clip_upsert", "crm_hybrid_search", "crm_log_activity"]
}
```

Every `/v1/mcp` call counts toward `max_mutations_per_hour`, including duplicate checks and sidebar searches. Raise the limit above the default 120 when keeping the sidepanel open.

## What a save stores

A person matches by normalized email and a company matches by normalized domain, so saving the same email or domain updates the existing record instead of creating a duplicate. Repeat clips preserve stored names, fill a missing first or last name only when the other name matches, and update title, industry, LinkedIn URLs, and page address from the form. Without an email or domain, each save creates a new record.

After a save, the extension reports any field the server did not store.

On a plain web page, the popup leaves the company fields blank and puts the page title into the note. A company saves only when you enter one or choose **Use** next to the page host. The sidepanel **Save Current Page** action saves a company only and offers the same host checkbox. Select the host only when viewing that company's own website.

Records found only by the page host are labeled as possible matches. On shared multi-company hosts such as YouTube, the sidepanel skips automatic lookup so you can search manually by name, email, or domain.

Invalid emails, invalid domains, and consumer mail or social hosts are rejected before saving. The extension does not trigger enrichment directly. Start enrichment from a record page or directory view in the CRM.
