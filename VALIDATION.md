# Tests and validation

## Automated checks

From the demo directory, run:

```bash
npm ci
npm test
npm run demo
```

Last verified December 10, 2026 with Node.js 22.23 and `@composio/core` 0.34.0: **24 tests passed**, and the offline demo passed all of its assertions. These commands use fixtures and an in-memory stand-in for Composio's Google Sheets tools. They make no requests to Composio, GitHub or Google.

| Area | Coverage |
| --- | --- |
| Webhook receiver | Signature checks by the real SDK verifier (raw bytes, wrong secret, stale timestamp, malformed header, swapped `webhook-id`), routing by trigger instance, quarantine, Composio notices, body size limit, 503 on storage failure |
| Persistence | Redelivery, `webhook-id` reuse with different content, the same commit or issue revision under a new `webhook-id`, issue ordering, equal-timestamp conflicts, route validation |
| Worker | Pinned version and trusted account in every call, RAW input, rate-limit backoff and its 5-attempt limit, definite rejections, timeouts, lease expiry and fencing, unexpected results |
| Composio adapter | Argument names resolved from the live schema (camelCase and snake_case), quoted sheet names, classification of SDK and Google failures, and a guard that the SDK still executes tools without retries |
| Migration | Reading the export ZIP, mapping every workflow, unsafe ZIP paths, checkpoint import without writes, all-or-nothing import, cutover replays suppressed |
| Dashboard | Checked by hand in Chrome at desktop and mobile widths: no console errors; foreign `Host` headers get 403 and non-GET requests get 405 |

## Not yet tested against live services

This demo has **not** been run against a real Composio project, GitHub repository or Google Sheet. Before relying on it:

- **Trigger payloads.** `src/normalize.mjs` accepts the field names in Composio's trigger descriptions and common alternates. Run `npm run check-composio` and compare the real payload fields. Unrecognized payloads are quarantined, so a mismatch shows up on the dashboard instead of writing bad rows.
- **Sheets tool arguments and responses.** Argument names are resolved from the live schema. The adapter reads `updatedRange` from wherever Composio places it in the response, and the reconciliation lookup treats unfamiliar response shapes as `unknown`. Confirm both with one real append and one real lookup.
- **Failure classification.** The strings treated as definite rejections (`PERMISSION_DENIED`, `NOT_FOUND`, `403`, and so on) come from Google's API errors. Other errors are treated as uncertain, which is the safe default.
- **Commit trigger granularity.** Check whether a push with several commits produces one event per commit. Rows are keyed by commit SHA either way.

## Scope of the results

Failure and concurrency cases were simulated locally. The results do not establish behavior under concurrent production cutover, backfill, or exactly-once external writes.

The Pipedream export is synthetic: it follows the documented export layout but was not downloaded from a Pipedream account.
