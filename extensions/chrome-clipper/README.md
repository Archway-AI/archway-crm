# Archway CRM Chrome Clipper (Manifest V3)

Capture contacts and companies from LinkedIn, Gmail, X, or any website directly into your Archway CRM workspace.

## Load locally in Chrome or Arc

1. Open `chrome://extensions` and enable **Developer mode**.
2. Click **Load unpacked** and select `extensions/chrome-clipper`.
3. Click the extension icon, open **Connection Settings**, enter `https://api.crm.archwayai.com` (or your self-hosted API URL), and paste your agent key.

## The key

Create an agent principal for the clipper on the **Governance** page (`/governance`) with the autonomy rung **Human Approved** or **Bounded Autonomous**. A key in Shadow Mode cannot save. Name exactly one tool:

```
crm_clip_upsert
```

Enter it in the **Tools** field. If your version of the Governance page has no Tools field, create the key with `POST /v1/agents/principals` and `"allowed_tools": ["crm_clip_upsert"]`.

## What a save stores

A contact is matched by email and a company by domain, so saving the same page again updates the record instead of adding another. A repeat clip keeps the stored names and fills an empty one. It updates the title, industry and page address from the popup. Without an email or domain, each save creates a new record. A note is logged on each save that has one.

After a save the popup says when the CRM kept a different name, and names any field the server did not store.
