# Set up Gmail and Microsoft 365 OAuth mailboxes and calendars

Configure Google Cloud Console and Microsoft Entra ID OAuth 2.0 apps so operators can connect Gmail, Google Calendar, Microsoft 365 Mail, and Microsoft 365 Calendar directly in Archway CRM with AES-256-GCM sealed token storage in PostgreSQL.

## Prerequisites

- **Public HTTPS origins for hosted deployments.** Set `CRM_PUBLIC_BASE_URL`, `CRM_APP_URL`, and `CRM_PORTALS_URL` to your public HTTPS origins before starting `crm-api` and `crm-worker`.
- **Sealed vault master key.** Set `CRM_VAULT_MASTER_KEY` to a random secret of at least 16 characters (use 32-byte hex from `openssl rand -hex 32` in production) on both `crm-api` and `crm-worker`. Archway CRM derives an AES-256-GCM key via HKDF-SHA256 to seal PKCE verifiers in `crm_oauth_states` and OAuth token bundles in `crm_oauth_sealed_bindings`.
- **Human operator account.** Only non-read-only human operators can initiate OAuth connections (`POST /v1/oauth/:provider/start`) or revoke bindings (`POST /v1/oauth/bindings/revoke`). Agent principals receive `403 FORBIDDEN`.
- **Provider console access.** Access to Google Cloud Console (for Gmail and Google Calendar) or Microsoft Entra admin center (for Microsoft 365 Graph Mail and Calendar).

## 1. Hosted URL checklist and startup preflight

When any public origin is non-loopback (or when `CRM_HOSTED_MODE=1` is set), `crm-api` runs `validateHostedPublicUrls()` at startup and refuses to boot if any customer-facing or provider-facing URL resolves to a loopback host (`localhost`, `127.0.0.1`, `::1`, or `0.0.0.0`). Remove deprecated legacy variables (`CRM_PUBLIC_API_URL`, `CRM_APP_PUBLIC_URL`, `PORTALS_URL`) once the canonical variables are set.

| Canonical variable | Purpose | Example |
| --- | --- | --- |
| `CRM_PUBLIC_BASE_URL` | Public origin for `crm-api` | `https://api.crm.example.com` |
| `CRM_APP_URL` | Public origin for the Next.js operator app (`crm-app`) | `https://crm.example.com` |
| `CRM_PORTALS_URL` | Public origin for Astro buyer portals (`crm-portals`) | `https://portals.crm.example.com` |

The startup preflight validates all seven customer and provider URL categories generated from those origins:

1. **Quote buyer room:** `${CRM_PORTALS_URL}/q/<token>`
2. **Quote PDF download:** `${CRM_PUBLIC_BASE_URL}/v1/public/quotes/<token>/pdf`
3. **Booking portal:** `${CRM_PORTALS_URL}/book/<token>`
4. **Operator approval link:** `${CRM_APP_URL}/governance?warrant=<actionId>`
5. **Slack interactivity callback:** `${CRM_PUBLIC_BASE_URL}/v1/public/slack/interactions/<orgId>`
6. **RFC 8058 unsubscribe link:** `${CRM_PUBLIC_BASE_URL}/v1/public/unsubscribe/<token>`
7. **OAuth provider callbacks:** `${CRM_PUBLIC_BASE_URL}/v1/oauth/google/callback` (or `GOOGLE_OAUTH_REDIRECT_URI`) and `${CRM_PUBLIC_BASE_URL}/v1/oauth/microsoft/callback` (or `MICROSOFT_OAUTH_REDIRECT_URI`)

Set `CRM_ALLOW_LOOPBACK_PUBLIC_URLS=1` only for local development when intentionally testing against loopback URLs.

## 2. Configure Google Cloud Console (Gmail and Google Calendar)

Archway CRM uses OAuth 2.0 Authorization Code flow with PKCE (`S256`), `access_type=offline`, `prompt=consent`, and `include_granted_scopes=true` so Google issues a refresh token for background mailbox and calendar sync.

### 2.1 Enable APIs and configure the OAuth consent screen

1. Open [Google Cloud Console](https://console.cloud.google.com/) and select or create a project.
2. Open **APIs & Services**, then **Library**, and enable both **Gmail API** and **Google Calendar API**.
3. Open **Google Auth platform** (or **APIs & Services**, **OAuth consent screen**) and configure the app branding and support email:
	- **Internal (Google Workspace organization only):** Choose **Internal** if every operator signs in with a mailbox in your own Google Workspace domain. Internal apps skip Google public verification and issue long-lived refresh tokens.
	- **External (multiple domains or personal Gmail):** Choose **External**. While the app status is **Testing**, add every operator email address under **Audience**, **Test users** (up to 100 test users). Google expires refresh tokens after 7 days in **Testing** mode. Publish the app to **In production** and complete Google verification for restricted Gmail scopes (`gmail.readonly` and `gmail.send`) before onboarding external users.
4. Under **Data Access** (or **Scopes**), register the exact scopes Archway CRM requests for your chosen scope preset:

| Scope preset (`scope_preset`) | Exact Google scopes requested |
| --- | --- |
| `mail_only` | `openid`, `email`, `profile`, `https://www.googleapis.com/auth/gmail.readonly`, `https://www.googleapis.com/auth/gmail.send` |
| `calendar_only` | `openid`, `email`, `profile`, `https://www.googleapis.com/auth/calendar.readonly`, `https://www.googleapis.com/auth/calendar.events` |
| `mail_and_calendar` (default) | `openid`, `email`, `profile`, `https://www.googleapis.com/auth/gmail.readonly`, `https://www.googleapis.com/auth/gmail.send`, `https://www.googleapis.com/auth/calendar.readonly`, `https://www.googleapis.com/auth/calendar.events` |

### 2.2 Create OAuth 2.0 Web application credentials

1. Open **Clients** (or **APIs & Services**, **Credentials**), select **Create Credentials**, and select **OAuth client ID**.
2. Set **Application type** to **Web application** and give the client a clear name such as `Archway CRM Production`.
3. Under **Authorized redirect URIs**, add the exact callback URL for `crm-api`:

```text
https://<your-api-host>/v1/oauth/google/callback
```

Replace `<your-api-host>` with the host from `CRM_PUBLIC_BASE_URL` (for example `https://api.crm.example.com/v1/oauth/google/callback`). For local loopback testing only, you can register `http://127.0.0.1:4201/v1/oauth/google/callback`.

4. Select **Create** and copy the **Client ID** and **Client secret**.

### 2.3 Google environment variables

Set these variables for both `crm-api` and `crm-worker`:

- `GOOGLE_OAUTH_CLIENT_ID`: Google OAuth 2.0 Web Client ID
- `GOOGLE_OAUTH_CLIENT_SECRET`: Google OAuth 2.0 Web Client Secret
- `GOOGLE_OAUTH_REDIRECT_URI` (optional): overrides `${CRM_PUBLIC_BASE_URL}/v1/oauth/google/callback` if your reverse proxy uses a different callback URL

## 3. Configure Microsoft Entra ID (Microsoft 365 Graph Mail and Calendar)

Archway CRM connects to Microsoft 365 mailboxes and calendars through Microsoft Graph using OAuth 2.0 Authorization Code flow with PKCE (`S256`) and `response_mode=query`.

### 3.1 Register the application

1. Open the [Microsoft Entra admin center](https://entra.microsoft.com/), then open **Identity**, **Applications**, **App registrations**, and select **New registration**.
2. Name the application (for example `Archway CRM`).
3. Choose **Supported account types**:
	- For a single organization tenant, select **Accounts in this organizational directory only** and record the **Directory (tenant) ID** for `MICROSOFT_OAUTH_TENANT_ID`.
	- For multi-tenant Microsoft 365 work accounts (the default `MICROSOFT_OAUTH_TENANT_ID=common`), select **Accounts in any organizational directory and personal Microsoft accounts** (or **Accounts in any organizational directory** paired with `MICROSOFT_OAUTH_TENANT_ID=organizations`).
4. Under **Redirect URI**, choose platform **Web** and enter your exact `crm-api` callback URL:

```text
https://<your-api-host>/v1/oauth/microsoft/callback
```

Replace `<your-api-host>` with the host from `CRM_PUBLIC_BASE_URL` (for example `https://api.crm.example.com/v1/oauth/microsoft/callback`).

5. Select **Register** and copy the **Application (client) ID** from the **Overview** page.

### 3.2 Create a client secret and grant Microsoft Graph permissions

1. Open **Certificates & secrets**, select **Client secrets**, and select **New client secret**.
2. Add a description and expiration window, select **Add**, and copy the secret **Value** immediately (do not copy the Secret ID).
3. Open **API permissions**, select **Add a permission**, select **Microsoft Graph**, and choose **Delegated permissions**.
4. Add the exact delegated permissions matching your target scope preset:

| Scope preset (`scope_preset`) | Exact Microsoft Graph delegated scopes requested |
| --- | --- |
| `mail_only` | `openid`, `email`, `profile`, `offline_access`, `User.Read`, `Mail.ReadWrite`, `Mail.Send` |
| `calendar_only` | `openid`, `email`, `profile`, `offline_access`, `User.Read`, `Calendars.ReadWrite` |
| `mail_and_calendar` (default) | `openid`, `email`, `profile`, `offline_access`, `User.Read`, `Mail.ReadWrite`, `Mail.Send`, `Calendars.ReadWrite` |

5. Standard Microsoft 365 outbound sends use Microsoft Graph Draft-then-Send (`POST /v1.0/me/messages` followed by `POST /v1.0/me/messages/{id}/send`) so Exchange Online assigns authoritative `internetMessageId` and `conversationId` values for Sent Items reconciliation. Creating the draft requires delegated `Mail.ReadWrite`, and sending requires `Mail.Send`.
6. **Upgrading existing Entra connections:** If an earlier connection only consented `Mail.Read` + `Mail.Send`, add `Mail.ReadWrite` under **API permissions** -> **Microsoft Graph** -> **Delegated permissions**, grant admin consent if your tenant restricts user consent, then disconnect and reconnect the mailbox on `/governance?section=mailboxes`. Until re-consented, outbound Microsoft 365 sends fail closed with `403 MAILBOX_INSUFFICIENT_SCOPE`.
7. If your Entra tenant restricts user consent, select **Grant admin consent for <your tenant>** on the **API permissions** page.

### 3.3 Microsoft environment variables

Set these variables for both `crm-api` and `crm-worker`:

- `MICROSOFT_OAUTH_CLIENT_ID`: Application (client) ID
- `MICROSOFT_OAUTH_CLIENT_SECRET`: Client secret **Value**
- `MICROSOFT_OAUTH_TENANT_ID` (optional, defaults to `common`): Directory (tenant) ID, `organizations`, or `common`
- `MICROSOFT_OAUTH_REDIRECT_URI` (optional): overrides `${CRM_PUBLIC_BASE_URL}/v1/oauth/microsoft/callback`

## 4. Apply environment variables and restart services

`deploy/docker-compose.prod.yml` forwards `CRM_PUBLIC_BASE_URL`, `CRM_APP_URL`, and `CRM_PORTALS_URL` to `crm-api`, `crm-worker`, `crm-app`, and `crm-portals`, and forwards `CRM_VAULT_MASTER_KEY`, `GOOGLE_OAUTH_CLIENT_ID`, `GOOGLE_OAUTH_CLIENT_SECRET`, `MICROSOFT_OAUTH_CLIENT_ID`, and `MICROSOFT_OAUTH_CLIENT_SECRET` to both `crm-api` and `crm-worker`.

Add your values to `deploy/.env` (mode `0600`):

```sh
CRM_PUBLIC_BASE_URL=https://api.crm.example.com
CRM_APP_URL=https://crm.example.com
CRM_PORTALS_URL=https://portals.crm.example.com
CRM_VAULT_MASTER_KEY=replace-with-32-byte-hex-from-openssl-rand-hex-32

# Google Workspace / Gmail
GOOGLE_OAUTH_CLIENT_ID=replace-with-google-client-id.apps.googleusercontent.com
GOOGLE_OAUTH_CLIENT_SECRET=replace-with-google-client-secret

# Microsoft 365 / Entra ID
MICROSOFT_OAUTH_CLIENT_ID=replace-with-entra-application-client-id
MICROSOFT_OAUTH_CLIENT_SECRET=replace-with-entra-client-secret-value
```

If you need `MICROSOFT_OAUTH_TENANT_ID`, `GOOGLE_OAUTH_REDIRECT_URI`, or `MICROSOFT_OAUTH_REDIRECT_URI` on Docker Compose, forward those variables in the `environment` blocks of both `crm-api` and `crm-worker` in `deploy/docker-compose.prod.yml` (or a Compose override file).

Recreate all four services (`crm-api`, `crm-worker`, `crm-app`, and `crm-portals`) after changing hosted public URLs or OAuth credentials in `deploy/.env` so `crm-api` and `crm-worker` share the same OAuth client credentials and `CRM_VAULT_MASTER_KEY`, and so Next.js (`crm-app`) and Astro (`crm-portals`) also pick up updated `CRM_PUBLIC_BASE_URL`, `CRM_APP_URL`, and `CRM_PORTALS_URL`:

```sh
docker compose --env-file deploy/.env -f deploy/docker-compose.prod.yml up -d crm-api crm-worker crm-app crm-portals
```

Confirm both providers report `"configured": true` and show your expected redirect URIs:

```sh
TOKEN=$(awk -F= '/^ARCHWAY_CRM_TOKEN=/{print $2}' deploy/.env)
curl -fsS https://api.crm.example.com/v1/integrations/status \
  -H "Authorization: Bearer $TOKEN"
```

## 5. Connect and verify in Archway CRM

### Connect from the operator UI

1. Sign in to Archway CRM as a human operator and open `/governance?section=mailboxes` (**Governance**, **Mail and services**, **Mail and calendar**). You can also open it from **Connect a mailbox** in `/inbox`.
2. Under **Connect**, select **Connect** next to **Google Workspace** or **Microsoft 365**.
3. Enter your work email address (sent as `login_hint`) and choose the mailbox privacy tier (**Save from each message**):
	- `subject_and_metadata` (**recommended default**, alias `headers_and_snippet`): preserves email `Subject`, `Message-ID`, `In-Reply-To`, and thread headers so threaded Gmail and Microsoft 365 inbox replies keep the original `Re: <Subject>` without storing message bodies. Because Gmail `format=metadata` and Microsoft 365 metadata sync omit reply bodies (`optOutBodyDetectionAvailable: false`), automatic body-based unsubscribe detection cannot read body-only opt-out replies in this tier. When an inbound reply arrives without a readable body, Archway CRM fails safe by pausing active cadences for that contact, queueing an `opt_out_compliance` human-review card (`metadata_only_reply_requires_review`), and emitting `crm_inbound_reply_metadata_review_required` so an operator inspects the reply before resuming outreach.
	- `full_content`: stores subjects, headers, and message bodies inside the shared inbox and enables automatic body-based opt-out detection (`optOutBodyDetectionAvailable: true`) with zero-lag consent withdrawal, suppression across all linked contact emails, and cadence termination.
	- `metadata_only`: stores participants and timestamps only and redacts subjects and bodies (`optOutBodyDetectionAvailable: false`). Because neither the original subject nor the reply body is stored, replying from `/inbox` prompts for a new subject and inbound replies pause active cadences for human opt-out review.
4. Select **Continue at Google** or **Continue at Microsoft** and approve the requested scopes on the provider consent screen. The provider redirects to `/v1/oauth/google/callback` or `/v1/oauth/microsoft/callback`, which exchanges the authorization code with PKCE, seals the token bundle in `crm_oauth_sealed_bindings`, provisions the mailbox and calendar rows, and redirects back to `/governance?connected=<provider>&account=<email>`.

### Connect via REST API (optional custom `scope_preset` and `privacy_tier`)

To request `mail_only` or `calendar_only` instead of the default `mail_and_calendar` preset, or pick an explicit `privacy_tier` (`subject_and_metadata`, `full_content`, or `metadata_only`), call `POST /v1/oauth/:provider/start` and open the returned `authorize_url` in a browser:

```sh
curl -fsS -X POST https://api.crm.example.com/v1/oauth/google/start \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "scope_preset": "mail_and_calendar",
    "privacy_tier": "subject_and_metadata",
    "return_to": "/governance",
    "login_hint": "founder@example.com"
  }'
```

### Verify mailbox sync, replies, and calendar checks

1. On `/governance?section=mailboxes`, select **Check sync** (or **Sync**) next to your connected mailbox. Verify the status stays active with no check error.
2. Open `/inbox`. Confirm synced threads appear, select a thread, choose the connected mailbox, and send a reply to a controlled test address. Verify the response reports `delivery_status: "provider_accepted"` (`simulated: false`) and the message appears in your provider Sent folder.
3. Create or open a booking portal link (`/book/[token]`) assigned to the connected host. Confirm the page renders the HTML confirmation (`Times confirmed by ... calendar.`) and excludes real busy slots from Google Calendar or Microsoft 365. To verify the API payload directly, call `GET /v1/public/bookings/:token/slots` or `POST /v1/public/bookings/:token` and confirm the JSON response includes `availability_status: "verified"`.
4. To disconnect an account cleanly, select **Disconnect** on `/governance?section=mailboxes` (or call `POST /v1/oauth/bindings/revoke`). Archway CRM attempts provider token revocation, wipes the sealed ciphertext, pauses the mailbox and calendar, and fails closed on future booking availability checks until reconnected.

## 6. Monitor sync health and troubleshoot

Open `/governance` (or `/governance?section=runtime&view=Agents%20at%20work`) to inspect **Delivery & Operations Health** (`GET /v1/ops/delivery-health`). Archway CRM enforces fail-closed mailbox and calendar rules so automated sequences and buyer bookings never run on stale or broken connections:

- **Multi-tick Gmail reconciliation:** When Gmail history resets or spans more pages than one tick budget, Archway CRM persists `nextPageToken` across ticks and holds outbound sequence advancement until recovery completes. If a stored page token expires (`400`), Archway CRM performs one bounded reset instead of dropping unread pages.
- **Microsoft 365 delta continuation deferral:** Unfinished `@odata.nextLink` delta pages stay isolated from the completed `@odata.deltaLink` checkpoint and hold automated outreach until drained.
- **Fail-closed worker sweeps and 15-minute freshness window:** If a mailbox sync sweep fails, automated cadence advancement pauses for that mailbox. By default, outbound sequences require a verified sync within the last 15 minutes (`DEFAULT_MAILBOX_MAX_SYNC_AGE_MS = 900000`, override with `CRM_MAILBOX_MAX_SYNC_AGE_MS`; production ignores `0` so freshness cannot be disabled).
- **Verified calendar availability and retry-idempotent event writes:** Google `freeBusy` and Microsoft 365 `getSchedule` inspect HTTP 200 per-calendar error arrays and return `503 CALENDAR_AVAILABILITY_UNAVAILABLE` when availability cannot be verified or when a previously connected external calendar was revoked. Booking event creation uses retry-idempotent keys (`archwayBookingId` extended property and deterministic conference `requestId` on Google Calendar; deterministic `transactionId` on Microsoft 365) so outbox retries do not duplicate calendar invites.

### Troubleshooting

| Symptom or error code | Cause | Fix |
| --- | --- | --- |
| `422 OAUTH_PROVIDER_NOT_CONFIGURED` | Client ID or client secret is missing in `crm-api`. | Set `GOOGLE_OAUTH_CLIENT_ID` and `GOOGLE_OAUTH_CLIENT_SECRET` (or the Microsoft equivalents) in `deploy/.env` and recreate both `crm-api` and `crm-worker`. |
| `503 VAULT_MASTER_KEY_MISSING` | `CRM_VAULT_MASTER_KEY` is unset or shorter than 16 characters. | Generate a 32-byte hex key with `openssl rand -hex 32`, add it to `deploy/.env`, and recreate `crm-api` and `crm-worker`. |
| Provider shows `redirect_uri_mismatch` or `AADSTS50011` | Callback URL registered in Google Cloud Console or Microsoft Entra ID does not match `${CRM_PUBLIC_BASE_URL}/v1/oauth/<provider>/callback`. | Match scheme, host, port, and exact path (`/v1/oauth/google/callback` or `/v1/oauth/microsoft/callback`) on both sides. |
| `400 INVALID_OAUTH_STATE` or `400 OAUTH_STATE_EXPIRED` | OAuth consent took longer than 10 minutes, callback was replayed, or `crm-api` signing secret changed mid-flow. | Start a fresh authorization from `/governance?section=mailboxes`. |
| `403 MAILBOX_INSUFFICIENT_SCOPE` | Connected Microsoft 365 or Gmail OAuth token lacks required send scopes (for example an existing Entra connection granted only `Mail.Read` instead of `Mail.ReadWrite` + `Mail.Send`). | Add `Mail.ReadWrite` and `Mail.Send` in Microsoft Entra ID (with admin consent if required), then disconnect and reconnect the mailbox on `/governance?section=mailboxes`. |
| `503 MAILBOX_CREDENTIALS_UNAVAILABLE` | Sealed OAuth token was revoked, expired without refresh, or Google external app is in 7-day Testing expiry. | Check **Delivery & Operations Health** on `/governance`, reconnect the mailbox on `/governance?section=mailboxes`, and move external Google apps out of Testing mode if tokens expire weekly. |
| `503 CALENDAR_AVAILABILITY_UNAVAILABLE` on `/book/[token]` | Host's external calendar binding was revoked, token refresh failed, or provider returned a per-calendar error. | Reconnect the host's Google or Microsoft account on `/governance?section=mailboxes` and confirm Calendar scopes were granted. |
| Startup error: `Hosted public URL preflight failed` | A hosted deployment left `CRM_PUBLIC_BASE_URL`, `CRM_APP_URL`, `CRM_PORTALS_URL`, or an OAuth redirect URI pointing at loopback. | Set all three canonical URLs to public HTTPS origins and remove legacy loopback variables. |
