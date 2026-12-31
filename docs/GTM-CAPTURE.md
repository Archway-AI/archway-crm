# First-touch acquisition sources

Send a stable `submission_id` with each distinct signal to `POST /v1/gtm/capture`. Reuse it on retries, even if the transport assigns a new idempotency key. Include a person email for the email-based duplicate check. The capture endpoint accepts these feed names in addition to the canonical CRM values.

| Incoming feed | Stored origin |
| --- | --- |
| li_page_follower | linkedin_company_page |
| li_connection | linkedin_connection |
| li_profile_viewer | linkedin_profile_viewer |
| li_post_engager | linkedin_post_engager |
| li_dm | linkedin_dm |
| web_visitor | website_intent |
| newsletter_sub | newsletter_sub |
| demo_or_early_access | demo_or_early_access |

Use canonical names for imports, outcome feedback and clipper requests. Set `event_type` to preserve the specific interaction, such as a company page follow. The first recognized origin stays fixed. The latest capture and history record subsequent interactions.

The two additional origins reuse existing intent weights. A newsletter signup starts at the direct traffic baseline (12 points) and a demo or early access request uses the website form baseline (34 points). These defaults need validation against closed outcomes. A score grants no permission to send a message.

For a sandbox check, leave automated outbound disabled, use a synthetic address and set `auto_enrich` to false. Submit a newsletter signup twice with one submission ID, then submit a website revisit with a new ID. Check for one person, two touches, a first origin of `newsletter_sub` and a latest bucket of `website_intent`. Keep consent, commercial eligibility and approval checks in force at execution.
