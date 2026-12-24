# Archway CRM Chrome Clipper (Manifest V3)

Capture contacts and companies from LinkedIn, Gmail, X, or any website directly into your Archway CRM workspace.

## Load locally in Chrome or Arc

1. Open `chrome://extensions` and enable **Developer mode**.
2. Click **Load unpacked** and select `extensions/chrome-clipper`.
3. Click the extension icon, open **Connection Settings**, enter `https://api.crm.archwayai.com` (or your self-hosted API URL), and paste a person's token: your Console sign-in token, or the operator token (`ARCHWAY_CRM_TOKEN`) if you run the server. Agent keys (`acrm_ag.…`) cannot save records.
