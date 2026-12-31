# Lead event migration

Only `crm_lead_routed` is a published [Flows routing trigger](../packages/flow-extension/crm.manifest.json). The CRM event stream, signed webhooks and Connections also carry the two versioned events below. Configure a paired receiver to distinguish these names before applying the routing schema.

| Event | When to use it | Properties |
| --- | --- | --- |
| `crm_lead_routed` | Act on an owner assignment from inbound routing or a public lead form. | `person_id`, `company_id`, `assigned_owner_id`, `routing_reason`, `source`, `occurred_at` and optional `deal_id`. The provider limits labels to 128 characters. |
| `crm_lead_form_context_v1` | Read attribution or qualification for a form that supplied either. | The same assignment and occurrence time with the original source and available `utm_source`, `utm_medium`, `utm_campaign`, `page_url`, `qualification_grade`, `qualification_tier`, `qualification_score` and `self_reported_bucket`. |
| `crm_lead_scored_v1` | Receive high-intent GTM capture notifications and journey simulations. | `origin_bucket`, `latest_bucket`, `motion_lane`, `promoted`, `score`, `message`, `occurred_at`, `simulated` and nullable `person_id` and `company_id`. Ignore `simulated: true` for live automation. |

## Upgrade subscribers

1. Keep assignment playbooks on `crm_lead_routed`. A score alone never assigns an owner. Use the form context event for workflows that need both assignment and enrichment. Counting both events as assignments would double count a form.
2. Update listeners before upgrading CRM. During a rolling upgrade or an old delivery retry, a legacy `crm_lead_routed` with a score and no owner is a scoring signal. Legacy form events may contain attribution inline. Stop accepting these legacy shapes after the old producers and delivery queues drain.
3. Use `GET /v1/webhooks` to inspect `event_types_json`. An admin can use `PATCH /v1/webhooks/{id}` to replace the entire `event_types` list, retaining existing entries and adding only required names. Existing exact-name subscriptions stay unchanged. Wildcards such as `crm_lead_*` already include both new names.

An assignment and scoring subscriber could send the following body.

```json
{"event_types":["crm_lead_routed","crm_lead_scored_v1"]}
```

## Delivery failures

Treat a 201 as a saved mutation. Authenticated lead endpoints report the initial event attempt as `notification_status` when applicable. A dispatch can be local only in standalone mode. A failed attempt can still reach local listeners or be retried by the configured Connections outbox. Deduplicate on the event ID and never replay the original lead write to retry delivery. Each event has a separate ID and retries can arrive out of order.

Public forms keep notification status private. Check CRM logs for failed notifications and auto-replies. The Connections outbox covers events successfully enqueued for HTTP delivery. A failed enqueue or auto-reply requires separate operator attention.

### Reconcile Connections failures

When the built-in emitter uses a Connections URL and the CRM PostgreSQL database, these REST writes commit the record, audit entry and outgoing event in one transaction.

| Record operation | Event |
| --- | --- |
| Create | `crm_record_created` |
| Change a deal's stage with PATCH | `crm_deal_stage_changed` |
| Transfer a deal using `POST /v1/deals/:id/transfer-pipeline` | `crm_record_updated` |
| Archive | `crm_record_archived` |
| Restore (REST and MCP share this operation) | `crm_record_restored` |

When creation uses round-robin territory assignment, the same transaction reserves the owner's turn. A rollback leaves the turn available. Intervening successful creates may take it before a retry.

For these writes, an API response of **503 with `CONNECTIONS_ENQUEUE_FAILED`** means CRM rolled back the write. Resolve the queue failure and retry with the original idempotency key. After commit, an HTTP failure from the destination preserves the saved response. A worker can recover a pending event after the initial lease expires, including when the API stops before sending. Local listeners and independent webhooks run after commit and are not replayed by this worker.

The initial 60-second lease starts at insertion using the database wall clock. A delay after insertion, including a slow commit, still consumes lease time. A worker and the initial sender can both reach the destination. Deduplicate on the event ID.

Stage changes and transfers that use a verified Action Ledger warrant still wait for the external completion receipt before enqueueing. These writes, lead events, tasks, quotes and other producers retain separate post-commit delivery. A crash between transactions can leave a saved mutation with no event or log. Periodically reconcile downstream records. Standalone local delivery, shadow mode and senders without a PostgreSQL outbox have no durable Connections retry.

The API keeps saved results available to the idempotency cache on post-commit Connections failures. Direct `ConnectionsEventEmitter.emit()` calls still reject. For separate post-commit delivery, local listeners and webhook subscriptions can see a saved event even when Connections cannot confirm its enqueue.

Alert on structured `CRM Connections delivery` logs. Use `event_id` to correlate an incident with the affected tenant's subscription records, receiver logs and `crm_connections_outbox` under normal tenant access controls. The signal excludes the payload and destination.

| Logged phase | Operator action |
| --- | --- |
| `enqueue` with `rollback` | The record transaction failed. Diagnose queue availability before retrying the write. |
| `enqueue` with `unconfirmed` | Check whether the outbox row exists. A lost commit acknowledgement can leave a valid row. No direct Connections POST is attempted. If absent, reconcile the committed CRM state with the destination using the original event ID and verified event data where available. Without a retained event, reconcile the record manually. |
| `send` | Allow the worker to process `retrying` rows. For `dead_letter`, investigate the destination and reconcile before retention expires. A `no_outbox` sender has no durable retries. |
| `settle` | The receiver may already have accepted the event. Verify the receiver's event ID before acting. An expired lease can result in another attempt with the same ID. |

If a request times out or loses its commit acknowledgement, check CRM state before submitting again. The HTTP idempotency cache only covers completed, eligible writes on one running API instance during the cache window. Concurrent submissions, restarts and requests to other instances can still repeat a mutation.
