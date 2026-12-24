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

A contact is matched by email and a company by domain, so a clip with the same email or domain updates the record instead of adding another. A repeat clip keeps the stored names. It fills in a missing first or last name only when the other one matches, and takes the whole name when none is stored. It updates the title, industry and page address from the popup. Without an email or domain, each save creates a new record. A note is logged on each save that has one.

The popup never fills in the domain from the page, because a page about a company is not always on that company's website. It offers the page's host as a button under the Domain field. Choose it only when the page is on the company's own website.

After a save the popup says when the CRM kept a different name, and names any field the server did not store.
