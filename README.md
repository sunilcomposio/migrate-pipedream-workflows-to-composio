# Migrate Pipedream workflows to Composio

This demo moves two Pipedream workflows to a small Node.js backend that uses Composio for its GitHub triggers and Google Sheets writes. It starts from a Pipedream project export, so the move from Pipedream to Composio is driven by the export file itself:

| Pipedream workflow | What it did | Composio version |
| --- | --- | --- |
| **GitHub push to Google Sheets** | HTTP trigger received GitHub push webhooks, checked the signature, wrote one row per push | `GITHUB_COMMIT_EVENT` trigger → backend → `GOOGLESHEETS_SPREADSHEETS_VALUES_APPEND` |
| **New GitHub issues to Google Sheets** | GitHub "new or updated issue" source wrote one row per change | `GITHUB_ISSUE_CREATED_TRIGGER` + `GITHUB_ISSUE_UPDATED_TRIGGER` → backend → same Sheets tool |

The repository includes the Pipedream export, the Composio backend, tests, a migration planner, and a local dashboard.

## Try the demo without accounts

Use Node.js 22.13 or newer:

```bash
git clone https://github.com/sunilcomposio/migrate-pipedream-workflows-to-composio.git
cd migrate-pipedream-workflows-to-composio
npm ci
npm run demo
```

The demo needs no accounts and makes no network requests. Webhook signatures are checked by the real `@composio/core` verifier, and Google Sheets is replaced by an in-memory stand-in behind the same tool interface. The demo prints each step, saves a report and SQLite database under `data/demo-*/`, and checks that:

- a redelivered event, and a commit Pipedream had already written, produce no new rows
- a tampered body and a 10-minute-old signature are rejected
- an unknown trigger is quarantined, and a `composio.trigger.disabled` notice becomes an alert
- a rate-limited append is retried after its delay
- an append whose response never arrives is marked `uncertain`, not resent, and is later found in the sheet by `reconcile`
- a late, older issue update is logged without rolling back the issue's current state
- an issue titled `=IMPORTXML(...)` is stored as text, not run as a formula

Open the results in the dashboard (the demo prints the exact command):

```bash
DATABASE_PATH=data/demo-XXXXXX/migration.sqlite npm run dashboard
```

To run the tests:

```bash
npm test
```

See [test coverage and limits](VALIDATION.md).

## How it works

```mermaid
flowchart LR
    GH[GitHub repository] -->|events| C[Composio triggers]
    C -->|signed V3 webhook| R[Receiver<br/>src/receiver.mjs]
    R -->|verify, route, dedupe| DB[(SQLite<br/>outbox)]
    W[Worker<br/>src/worker.mjs] -->|claim one row| DB
    W -->|tools.execute| S[Composio<br/>GOOGLESHEETS_SPREADSHEETS_VALUES_APPEND]
    S --> G[Google Sheet]
    DB --> D[Dashboard<br/>src/dashboard.mjs]
    Z[Pipedream export ZIP] -->|npm run plan| P[Migration plan]
    P --> D
```

| Component | Responsibility | Replaces in Pipedream |
| --- | --- | --- |
| [`pipedream/`](pipedream/README.md) | The project export the migration starts from | |
| `src/pipedream-export.mjs` | Read the export ZIP and map each trigger and step to Composio | |
| `src/receiver.mjs` | Verify Composio's signature and route each event by trigger instance | `verify_signature`, `respond` steps |
| `src/normalize.mjs` | Turn trigger payloads into sheet rows with a stable event key | `transform_push`, `format_issue` steps |
| `src/store.mjs` | Store events, deduplicate, keep issue state, and queue rows | |
| `src/worker.mjs` | Claim queued rows, record outcomes, reconcile uncertain writes | Pipedream's step execution |
| `src/composio-sheets.mjs` | Append rows and look them up through Composio tools | `google_sheets-add-single-row` action |
| `src/checkpoint.mjs` | Record rows Pipedream already wrote, without writing them again | |
| `src/dashboard.mjs` | Show the plan, sheet writes, issue state, and anything needing attention | |

### What changes from Pipedream

- **Commits, not pushes.** Pipedream logged one row per push, keyed by the push's head commit. Composio's GitHub trigger is commit-based, so this backend writes one row per commit SHA. If you need one row per push, group commits in `src/normalize.mjs`.
- **Two issue triggers.** Pipedream's single "new or updated issue" source becomes two Composio trigger types, both routed to the `Issues` tab. The older `GITHUB_ISSUE_ADDED_EVENT` is not used: a [Composio issue](https://github.com/ComposioHQ/composio/issues/4314) reports that it forwards only newly opened issues.
- **GitHub needs a connected account.** Pipedream's push workflow took raw webhooks with a shared secret. Composio triggers run on a connected GitHub account, and Composio verifies GitHub at ingress. Your backend verifies Composio's signature instead.
- **Every row has an event key in column A.** That is what makes redeliveries, cutover overlap and uncertain writes safe to handle.

## Plan a migration from your own export

In Pipedream, open the project, select **Settings → Export Workflows**, and download `project_export-<project_id>.zip` from the project's **File Store**. Then run:

```bash
npm run plan -- path/to/project_export-<project_id>.zip
```

This prints each workflow's mapping, the accounts to connect, and the secrets to re-enter, and writes `data/migration-plan.json` (shown in the dashboard) and `data/routes.template.json`. The mapping covers the trigger and action types in this demo; anything else is marked `manual`.

## Run with GitHub and Google Sheets

You need a Composio project, a test GitHub repository, a Google Sheet with `Commits` and `Issues` tabs, and an HTTPS tunnel (for example `cloudflared` or `ngrok`) to your machine.

### 1. Connect the accounts

In the Composio dashboard, add auth configs for **GitHub** and **Google Sheets** (Composio-managed OAuth is fine for testing). Connect both accounts under one Composio user ID, which this demo treats as the customer ID, and note each connected account ID (`ca_...`).

### 2. Configure the backend

```bash
cp .env.example .env
```

Set `COMPOSIO_API_KEY`. Then check what your project exposes:

```bash
npm run check-composio
```

This prints each Sheets tool's version and argument names, plus each trigger's config and payload fields. The worker resolves argument names (`spreadsheetId` or `spreadsheet_id`) from the live schema at startup and pins the toolkit version it reports. Set `COMPOSIO_GOOGLESHEETS_VERSION` to pin a specific version. **Compare the trigger payload fields with `src/normalize.mjs` before routing real events**: unrecognized payloads are quarantined, not guessed at.

### 3. Create the triggers and webhook subscription

Start a tunnel to `http://127.0.0.1:3407`, then register the webhook and create the triggers:

```bash
npm run setup-triggers -- --webhook-url https://<your-tunnel>/webhooks/composio
npm run setup-triggers -- --user <composio-user-id> --repo <owner>/<repo> --github-account <ca_github>
```

Put the printed webhook secret in `.env` as `COMPOSIO_WEBHOOK_SECRET`. The subscription is per Composio project, so this replaces any existing one.

Copy `data/routes.template.json` (from `npm run plan`) or `fixtures/routes.synthetic.json` to `routes.local.json`, fill in your IDs, including the three trigger IDs, and load it:

```bash
npm run routes -- routes.local.json
```

A route decides which sheet an event may reach. The receiver never takes a spreadsheet, tab or account from the event payload. Keep `.env` and `routes.local.json` untracked.

### 4. Run it

In three terminals:

```bash
npm start            # receiver on 127.0.0.1:3407
npm run worker       # sheet writer (use -- --once to process a single row)
npm run dashboard    # http://127.0.0.1:3408
```

Push a commit and open, edit and close an issue in the test repository. Rows should appear in the sheet and on the dashboard. Some Composio GitHub triggers poll, so allow for some delay. Redelivering an event from Composio's logs should not add a row.

Use `npm run inspect` to print the database.

## Delivery behavior

The receiver stores each accepted event, updates the issue or commit record, and queues its row in one transaction. The worker then appends the row and records the result.

| Situation | Outcome |
| --- | --- |
| Bad signature, wrong secret, or timestamp older than 5 minutes | HTTP 401, nothing stored |
| Same `webhook-id` and content | `duplicate`, no new row |
| Same `webhook-id`, different content | Quarantined |
| Same commit or issue revision under a new `webhook-id` | `duplicate_event`, no new row |
| Unknown trigger, or account, user or trigger type not matching the route | Quarantined |
| Payload fields the normalizer does not recognize | Quarantined |
| `composio.trigger.disabled`, `composio.connected_account.expired` | Alert on the dashboard |
| Older issue update arriving late | Row logged; current issue state kept |
| Append confirmed by Composio | `written`, with the range Google reports |
| `ComposioToolExecutionRateLimitError` | Retried after its delay, up to 5 attempts |
| Google says permission denied, not found, or bad range | `rejected`, kept for review |
| Timeout, network error, unknown failure, or expired worker lease | `uncertain`, never resent automatically |
| Storage failure in the receiver | HTTP 503, so Composio retries |

Appends are written with `valueInputOption: RAW`, so issue titles and commit messages stay text and are never run as formulas. The Composio SDK executes tools without automatic retries, and a test checks that this stays true.

### Resolving uncertain writes

An uncertain append may have reached the sheet. Run:

```bash
npm run reconcile
```

This looks up each uncertain row's event key in column A with `GOOGLESHEETS_LOOKUP_SPREADSHEET_ROW`. Rows that are found are marked `written`. Rows that are not found stay uncertain until you have checked the sheet yourself and run `npm run reconcile -- --requeue`. If the lookup response has a shape the adapter does not recognize, the row stays uncertain.

## Cut over from Pipedream

1. Turn off the Pipedream workflows, then let running executions finish.
2. Start the receiver and worker. Keep only one writer to the sheet active at a time.
3. Record the rows Pipedream wrote during the overlap window, so Composio deliveries of the same commits and issue revisions are skipped. Write them in the format of `fixtures/checkpoint.synthetic.json`, verify each `sheetRange` in the sheet, then:

   ```bash
   npm run import-checkpoint -- data/checkpoint.json
   ```

   The import makes no Composio calls. It refuses to run while rows are pending, in flight or uncertain, rejects entries it has already recorded, and imports all entries or none.
4. Compare the sheet with GitHub for the switch window before relying on the new pipeline. The demo does not backfill history.

To roll back, stop the worker, reconcile uncertain rows, and turn the Pipedream workflows back on. When you finish testing, delete the demo triggers and webhook subscription in Composio, and stop the tunnel.

## Adapting this for production

This demo runs on one machine with SQLite and hand-loaded routes. Before serving customers, add your own customer onboarding, hosting, monitoring, retention and recovery. It does not provide exactly-once writes or backfill.

The receiver accepts one webhook secret. To rotate it without dropping events, accept the old and new secret for a short window.

Further reading: [Composio triggers](https://docs.composio.dev/docs/triggers), [verifying webhooks](https://docs.composio.dev/docs/webhook-verification), [Pipedream export](https://pipedream.com/docs/workflows/export-workflows).
