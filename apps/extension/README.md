# Archway CRM Clipper and Sidebar (Manifest V3)

Clip LinkedIn profiles, company pages, Gmail threads, and web pages into Archway CRM.

## Load locally

1. Run `pnpm --filter @archwayai/crm-extension build`.
2. Open `chrome://extensions`, enable **Developer mode**, click **Load unpacked**, and select `apps/extension/dist`.
3. Open the extension, click **Settings**, enter your API URL, and paste your agent key.

## The key

Create an agent principal for the clipper on the **Governance** page (`/governance`) with the autonomy rung **Human Approved** or **Bounded Autonomous**. A key in Shadow Mode cannot save. Name only the tools you use:

| Tool | Used for |
|---|---|
| `crm_clip_upsert` | Saving a person, a company and the clip note. Saving needs nothing else |
| `crm_hybrid_search` | Duplicate check and sidebar lookup |
| `crm_log_activity` | The sidebar note logger |
| `crm_ask_revenue_agent` | The sidebar Ask box. Leave it out if you do not use Ask |

Enter them in the **Tools** field. If your version of the Governance page has no Tools field, create the key with `POST /v1/agents/principals`:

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

Every request to `/v1/mcp` counts against the key's hourly limit, lookups included. The default of 120 runs out quickly with the sidebar open, so set a higher one.

## What a save stores

A person is matched by email and a company by domain, so saving the same email or domain again updates the record instead of adding another. A repeat clip keeps the stored names. It fills in a missing first or last name only when the other one matches, and takes the whole name when none is stored. It updates the title, industry, LinkedIn URLs and page address from the form. Without an email or domain, each save creates a new record. A note is logged on each save that has one.

After a save the extension names any field the server did not store.

On a plain web page the popup fills no company field, because neither the address nor the title says which company the page is about. A directory page is an example. The page title goes into the note. A company is saved only when you type one or select **Use** with the page's host, which fills the domain and, if the name is empty, a name. The sidebar's **Save Current Page** saves a company and no person. It shows the same **Use** choice as a box above the button. The company is named from the host when the box is checked or the page has no title, and from the page title otherwise. Take the host only when the page is on the company's own website. Without a domain, each save creates another company.

A record that the duplicate check or the sidebar finds by the page's host is only a possible match, and is labelled as one. On a site that many companies share, such as YouTube, the sidebar does not search by itself. Look up a name, email, or domain there.

A typed domain or email that the extension cannot use is named, and nothing is saved. Mail and social sites are not accepted as a company domain. A company industry or LinkedIn URL needs a company name or domain.

The extension does not start enrichment. Start it in the CRM: open a record and select **Enrich**, or select records in a list and select **Enrich Selected**.
