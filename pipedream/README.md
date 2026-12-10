# Pipedream source

`project_export-proj_demoGh2Sh.zip` is the starting point for the migration. It follows the layout and manifest of a Pipedream project export (`project-export/2026.01`):

```
project_export-proj_demoGh2Sh.zip
├── manifest.json
├── github-push-to-google-sheets-p_demoPush01.json
└── GitHub/
    └── new-github-issues-to-google-sheets-p_demoIssue02.json
```

| Workflow | Trigger | Steps |
| --- | --- | --- |
| GitHub push to Google Sheets | HTTP POST `/github-push` | `verify_signature` (code), `transform_push` (code), `add_push_row` (Google Sheets: Add Single Row), `respond` (code) |
| New GitHub issues to Google Sheets | GitHub source `github-new-or-updated-issue` | `format_issue` (code), `add_issue_row` (Google Sheets: Add Single Row) |
| GitHub stars digest (draft) | | Listed in the manifest only: never deployed, so not exported |

**This export is synthetic.** It was written by hand, not downloaded from a Pipedream account, and every account, ID and repository in it is fictional. The manifest fields come from Pipedream's export documentation. Step and trigger shapes, component keys and versions are best guesses. The GitHub webhook secret appears as `<redacted>`, and connected accounts appear as `authProvisionId` references.

`build-synthetic-export.py` regenerates the ZIP:

```bash
python3 pipedream/build-synthetic-export.py pipedream/project_export-proj_demoGh2Sh.zip
```

To use your own project, export it from Pipedream (**Settings → Export Workflows**, then download from **File Store**) and run `npm run plan -- <zip>`. Exports cover the latest deployed version of each workflow. They leave out secrets, environment variables, connected-account credentials, data stores and event history, so reconnect accounts in Composio and re-enter secrets in `.env`.
