# Set up standalone Slack notifications and interactive approvals

Configure a standalone Slack App so Archway CRM can deliver Block Kit deal alerts, meeting briefs, and interactive Approve and Reject proposal cards directly to Slack without an external broker.

## Prerequisites

- An Archway CRM deployment reachable from Slack over public HTTPS (`CRM_PUBLIC_BASE_URL=https://<your-crm-api>`). Slack cannot deliver interactive callbacks to `http://127.0.0.1:4201` unless you expose the API behind an HTTPS reverse proxy or tunnel.
- A workspace admin account in Archway CRM. Only human admins can save Slack settings through `PUT /v1/integrations/slack`.
- Permission to create and install a Slack App in a development Slack workspace before connecting production.

## 1. Create the Slack app

1. Open [Slack API Apps](https://api.slack.com/apps), select **Create New App**, and select **From scratch**.
2. Name the app and pick your target Slack workspace.
3. Open **OAuth & Permissions** and add these **Bot Token Scopes**:
   - `chat:write` (required so Archway CRM can post messages through `https://slack.com/api/chat.postMessage`)
   - `chat:write.public` (optional, lets the bot post to public channels without inviting the bot first)
4. Optional webhook fallback: if you prefer an Incoming Webhook instead of a Bot Token for outbound alerts, enable **Incoming Webhooks** and create a webhook URL on `https://hooks.slack.com/...` or `https://hooks.gov-slack.com/...`. Archway CRM rejects webhook URLs on any other host. When both a Bot Token and a webhook URL are configured, Archway CRM uses the Bot Token.
5. Select **Install to Workspace** and record these values:
   - **Bot User OAuth Token** (`xoxb-...`) from **OAuth & Permissions**
   - **Signing Secret** from **Basic Information** under **App Credentials**
   - **Workspace Team ID** (`T...`) from your Slack workspace info
   - Target Slack channel IDs (`C...`) for meeting briefs, approvals, deal alerts, and default notifications
6. Invite the bot to any private target channels with `/invite @YourAppName`.

## 2. Configure the interactivity request URL

1. In your Slack App settings, open **Interactivity & Shortcuts** and turn **Interactivity** on.
2. Set **Request URL** to your public `crm-api` callback endpoint:

```text
https://<your-crm-api>/v1/public/slack/interactions/<orgId>
```

Replace `<your-crm-api>` with your `CRM_PUBLIC_BASE_URL` host and `<orgId>` with your Archway CRM organization ID (for example `org_demo`). You can also copy this exact URL in Archway CRM at `/governance?section=connectors&view=Slack` under **More** and **Slack Interactivity Callback URL**.

3. Select **Save Changes**.

Interactive approval cards emit action IDs `crm_proposal_approve` and `crm_proposal_reject`. Archway CRM resolves the pending agent proposal, returns an updated Block Kit card to Slack, and deduplicates repeated clicks in `crm_slack_deliveries`.

## 3. Set environment variables for `crm-api` and `crm-worker`

Archway CRM stores third-party credentials behind `$secretRef` pointers (`env:CRM_SLACK_*`) and never saves raw tokens or signing secrets in PostgreSQL.

`deploy/docker-compose.prod.yml` forwards three Slack variables to both `crm-api` and `crm-worker` (enforced by `scripts/check-invariants.mjs`):

- `CRM_SLACK_BOT_TOKEN`
- `CRM_SLACK_SIGNING_SECRET`
- `CRM_SLACK_WEBHOOK_URL`

Add the variables to `deploy/.env` (mode `0600`) and set `CRM_PUBLIC_BASE_URL`, `CRM_APP_URL`, and `CRM_PORTALS_URL` to your public HTTPS origins so record links inside Slack cards open outside localhost:

```sh
CRM_PUBLIC_BASE_URL=https://api.crm.example.com
CRM_APP_URL=https://crm.example.com
CRM_PORTALS_URL=https://portals.crm.example.com
CRM_SLACK_BOT_TOKEN=xoxb-replace-with-your-bot-token
CRM_SLACK_SIGNING_SECRET=replace-with-your-app-signing-secret
# Optional fallback if not using CRM_SLACK_BOT_TOKEN:
# CRM_SLACK_WEBHOOK_URL=https://hooks.slack.com/services/T000/B000/XXXX
```

Recreate all four services (`crm-api`, `crm-worker`, `crm-app`, and `crm-portals`) after changing hosted public URLs (`CRM_PUBLIC_BASE_URL`, `CRM_APP_URL`, and `CRM_PORTALS_URL`) or Slack variables in `deploy/.env` so `crm-api` and `crm-worker` load the Slack credentials and Next.js (`crm-app`) and Astro (`crm-portals`) also pick up the updated hosted URLs:

```sh
docker compose --env-file deploy/.env -f deploy/docker-compose.prod.yml up -d crm-api crm-worker crm-app crm-portals
```

For multi-org hosts that need separate Slack apps per organization, define additional environment variables starting with `CRM_SLACK_` (for example `CRM_SLACK_ACME_SIGNING_SECRET`) and pass them into both `crm-api` and `crm-worker`. `resolveSlackSecretRef` accepts only `env:CRM_SLACK_*` references.

## 4. Configure Slack in Workspace Settings

### Option A. Operator UI

1. Sign in to Archway CRM as a workspace admin and open `/governance?section=connectors&view=Slack` (**Governance**, **Mail and services**, **Slack**).
2. Expand **More** and fill in these fields:
   - **Workspace:** display name for your Slack workspace
   - **Slack Team ID:** your `T...` workspace ID (recommended; rejects callbacks from any other Slack workspace)
   - **Bot Credential Ref ($secretRef):** `env:CRM_SLACK_BOT_TOKEN`
   - **Signing Secret Ref ($secretRef):** `env:CRM_SLACK_SIGNING_SECRET`
   - **Incoming Webhook Ref ($secretRef):** `env:CRM_SLACK_WEBHOOK_URL` (leave blank when using a Bot Token)
   - Channel IDs (`C...`) or names (`#sales`) for meeting notes, approvals, deal alerts, and default notifications
3. Check **Send future messages** and select **Save**.

### Option B. REST API

Save the same configuration through `PUT /v1/integrations/slack` using `$secretRef` pointers (never paste raw tokens):

```sh
TOKEN=$(awk -F= '/^ARCHWAY_CRM_TOKEN=/{print $2}' deploy/.env)
curl -fsS -X PUT https://api.crm.example.com/v1/integrations/slack \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "workspace_name": "Acme Revenue Slack",
    "team_id": "T0123456789",
    "bot_credential_ref": "env:CRM_SLACK_BOT_TOKEN",
    "signing_secret_ref": "env:CRM_SLACK_SIGNING_SECRET",
    "default_channel_id": "C0123456789",
    "approvals_channel_id": "C0123456789",
    "deal_alerts_channel_id": "C0123456789",
    "meeting_prep_channel_id": "C0123456789",
    "lead_minutes_before_meeting": 30,
    "enabled": true
  }'
```

Confirm the response includes your expected `interaction_webhook_url`.

## 5. Fail-closed production signature verification

`POST /v1/public/slack/interactions/:orgId` verifies every interactive callback against the raw HTTP request body before parsing the JSON payload or modifying CRM state:

- **Signature check.** Computes `v0=<hex>` HMAC-SHA256 over `v0:<timestamp>:<rawBody>` and compares it to `X-Slack-Signature` with `crypto.timingSafeEqual`.
- **Replay window.** Requires `X-Slack-Request-Timestamp` in Unix seconds within 300 seconds of server time. Missing headers, stale timestamps, or mismatched signatures return `401 INVALID_SLACK_SIGNATURE`.
- **Secret resolution order:**
  1. If the org Slack connection sets `signing_secret_ref`, `crm-api` resolves that `env:CRM_SLACK_*` variable. If the variable is missing or empty, `crm-api` fails closed with `401 SLACK_SECRET_UNRESOLVED`.
  2. Otherwise, if `CRM_SLACK_SIGNING_SECRET` is set in the process environment, `crm-api` verifies directly against `CRM_SLACK_SIGNING_SECRET`.
  3. Otherwise, when `NODE_ENV=production`, `crm-api` fails closed with `503 SLACK_SIGNING_SECRET_NOT_CONFIGURED`. Production never falls back to a derived internal secret.
  4. Only in non-production development (`NODE_ENV !== 'production'`), when neither secret is configured, does `crm-api` fall back to `deriveOrgSlackSigningSecret`.
- **Workspace binding and replay deduplication.** If `team_id` is configured on the org connection, callbacks with a different Slack `team.id` fail with `401 SLACK_TEAM_MISMATCH`. Disabled or unconfigured workspaces return `403 SLACK_NOT_ENABLED`. Each verified callback claims a replay key derived from `X-Slack-Request-Timestamp` and `X-Slack-Signature` in `crm_slack_deliveries`, so duplicate Slack retries return `200` without re-applying a proposal decision.

## 6. Verify end to end against a development Slack workspace

Run these three checks against a development Slack workspace before enabling production alerts.

1. **Send a live test notification.** Select **Send test** on `/governance?section=connectors&view=Slack`, or run:

```sh
curl -fsS -X POST https://api.crm.example.com/v1/integrations/slack/notify \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "event_kind": "test",
    "headline": "Archway CRM connectivity check",
    "body_markdown": "Standalone Slack delivery test."
  }'
```

Confirm the JSON response has `"status": "sent"` (not `simulated` or `failed`) and verify the Block Kit message appears in your target Slack channel.

2. **Confirm unsigned callbacks are rejected.** Send an unsigned request to your interactivity URL and verify HTTP `401` with `INVALID_SLACK_SIGNATURE`:

```sh
curl -i -X POST https://api.crm.example.com/v1/public/slack/interactions/org_demo \
  -H "Content-Type: application/x-www-form-urlencoded" \
  --data-urlencode 'payload={"type":"block_actions"}'
```

3. **Exercise a live interactive approval card.** Queue a pending agent proposal on a test deal, send its approval card to Slack:

```sh
curl -fsS -X POST https://api.crm.example.com/v1/integrations/slack/notify \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "event_kind": "approval_card",
    "proposal_id": "<pending-proposal-id>",
    "headline": "Test proposal approval",
    "body_markdown": "Verify interactive Slack approval callback."
  }'
```

Click **Approve** or **Reject** in Slack and verify all three outcomes:

- Slack replaces or updates the message with the recorded decision card.
- `GET /v1/integrations/slack/deliveries` shows an `interaction_callback` entry with `status: "acked"`.
- The proposal status in Archway CRM matches your decision, and clicking the button a second time does not re-apply the decision.

## Troubleshooting

| Symptom | Cause | Fix |
| --- | --- | --- |
| Delivery status is `simulated` | Connection is disabled or `env:CRM_SLACK_BOT_TOKEN` and `env:CRM_SLACK_WEBHOOK_URL` did not resolve. | Check `enabled: true` in Slack settings, confirm `CRM_SLACK_BOT_TOKEN` is set in `deploy/.env`, and recreate `crm-api` and `crm-worker`. |
| `503 SLACK_SIGNING_SECRET_NOT_CONFIGURED` | Production callback arrived with neither `signing_secret_ref` nor `CRM_SLACK_SIGNING_SECRET` configured. | Set `CRM_SLACK_SIGNING_SECRET` in `deploy/.env`, set `signing_secret_ref` to `env:CRM_SLACK_SIGNING_SECRET`, and recreate `crm-api`. |
| `401 SLACK_SECRET_UNRESOLVED` | Org `signing_secret_ref` points to an unset or non-`CRM_SLACK_*` variable. | Use an `env:CRM_SLACK_*` variable name and export it in `crm-api`. |
| `401 INVALID_SLACK_SIGNATURE` | Wrong signing secret, modified request body, or server clock skew past 300 seconds. | Compare `CRM_SLACK_SIGNING_SECRET` against **Signing Secret** under **App Credentials** and confirm NTP clock sync on the host. |
| `401 SLACK_TEAM_MISMATCH` | Callback `team.id` does not match the saved `team_id`. | Update **Slack Team ID** in Workspace Settings to match the Slack workspace's `T...` ID. |
| `slack_api:not_in_channel` or `slack_api:channel_not_found` | Bot is not a member of the channel or channel name could not be resolved. | Invite the bot with `/invite @YourAppName`, add `chat:write.public` for public channels, or use the `C...` channel ID. |
