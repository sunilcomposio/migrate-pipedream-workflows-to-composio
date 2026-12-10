"""Build a synthetic Pipedream project export (GitHub -> Google Sheets) for demos.

Layout and manifest fields follow Pipedream's "Export Workflows" docs
(project-export/2026.01). Step/trigger shapes follow the ones used by the
pd2n8n converter's fixtures. All IDs, accounts and repos are fictional.
"""
import json
import sys
import zipfile
from pathlib import Path

PROJECT = "proj_demoGh2Sh"
NOTE = "SYNTHETIC SAMPLE for demos - not exported from a real Pipedream account."

VERIFY_CODE = '''import { createHmac, timingSafeEqual } from "node:crypto";

export default defineComponent({
  props: {
    github_secret: { type: "string", label: "GitHub webhook secret", secret: true },
  },
  async run({ steps, $ }) {
    const event = steps.trigger.event;
    const signature = event.headers["x-hub-signature-256"] || "";
    if (!/^sha256=[a-f0-9]{64}$/.test(signature)) {
      await $.respond({ status: 401, body: { error: "missing signature" } });
      return $.flow.exit("Missing signature");
    }
    const expected = createHmac("sha256", this.github_secret).update(event.bodyRaw).digest();
    if (!timingSafeEqual(expected, Buffer.from(signature.slice(7), "hex"))) {
      await $.respond({ status: 401, body: { error: "invalid signature" } });
      return $.flow.exit("Invalid signature");
    }
    if (event.headers["x-github-event"] !== "push") {
      await $.respond({ status: 200, body: { status: "ignored" } });
      return $.flow.exit("Not a push event");
    }
    return { verified: true };
  },
});
'''

TRANSFORM_PUSH_CODE = '''export default defineComponent({
  async run({ steps, $ }) {
    const push = steps.trigger.event.body;
    return {
      event_id: push.after,
      repository: push.repository?.full_name,
      pusher: push.pusher?.name,
      branch: (push.ref || "").replace("refs/heads/", ""),
      commits: push.commits?.length || 0,
      head_message: push.head_commit?.message?.split("\\n")[0] || "",
      compare_url: push.compare,
      received_at: new Date().toISOString(),
    };
  },
});
'''

RESPOND_CODE = '''export default defineComponent({
  async run({ steps, $ }) {
    await $.respond({
      status: 200,
      body: { status: "logged", event_id: steps.transform_push.$return_value.event_id },
    });
  },
});
'''

FORMAT_ISSUE_CODE = '''export default defineComponent({
  async run({ steps, $ }) {
    const issue = steps.trigger.event;
    return {
      issue_number: issue.number,
      title: issue.title,
      state: issue.state,
      author: issue.user?.login,
      labels: (issue.labels || []).map((l) => l.name).join(", "),
      url: issue.html_url,
      updated_at: issue.updated_at,
    };
  },
});
'''


def code_step(namespace, code, props=None):
    return {
        "namespace": namespace,
        "lang": "nodejs20.x",
        "disabled": False,
        "props": props or {},
        "uses": {"registry": False, "code": code},
    }


def sheets_add_row(namespace, apn, sheet_name, columns):
    return {
        "namespace": namespace,
        "lang": "nodejs20.x",
        "disabled": False,
        "props": {
            "googleSheets": {"authProvisionId": apn},
            "drive": "My Drive",
            "sheetId": "1aBcDeMoSpReAdShEeTiD_GitHubActivity",
            "worksheetId": sheet_name,
            "hasHeaders": True,
            "myColumnData": columns,
        },
        "uses": {"registry": True, "key": "google_sheets-add-single-row", "version": "2.1.0"},
        "component_key": "google_sheets-add-single-row",
    }


push_workflow = {
    "name": "GitHub push to Google Sheets",
    "description": "Logs every push to acme-demo/web-app as a row in the GitHub Activity sheet. " + NOTE,
    "inactive": False,
    "settings": {"retries": False, "concurrency": 1},
    "triggers": [
        {
            "type": "http",
            "disabled": False,
            "props": {"method": "POST", "path": "github-push", "response": "custom", "body": "raw"},
        }
    ],
    "steps": [
        code_step("verify_signature", VERIFY_CODE, {"github_secret": "<redacted>"}),
        code_step("transform_push", TRANSFORM_PUSH_CODE),
        sheets_add_row(
            "add_push_row",
            "apn_demoSheets01",
            "Pushes",
            {
                "Event ID": "{{steps.transform_push.$return_value.event_id}}",
                "Repository": "{{steps.transform_push.$return_value.repository}}",
                "Pusher": "{{steps.transform_push.$return_value.pusher}}",
                "Branch": "{{steps.transform_push.$return_value.branch}}",
                "Commits": "{{steps.transform_push.$return_value.commits}}",
                "Head commit": "{{steps.transform_push.$return_value.head_message}}",
                "Compare URL": "{{steps.transform_push.$return_value.compare_url}}",
                "Received at": "{{steps.transform_push.$return_value.received_at}}",
            },
        ),
        code_step("respond", RESPOND_CODE),
    ],
    "deployments": {},
}

issue_workflow = {
    "name": "New GitHub issues to Google Sheets",
    "description": "Adds a row to the Issues tab when an issue is opened or updated in acme-demo/web-app. " + NOTE,
    "inactive": False,
    "settings": {"retries": False, "concurrency": 1},
    "triggers": [
        {
            "type": "source",
            "disabled": False,
            "props": {
                "component_key": "github-new-or-updated-issue",
                "github": {"authProvisionId": "apn_demoGitHub01"},
                "repoFullname": "acme-demo/web-app",
            },
        }
    ],
    "steps": [
        code_step("format_issue", FORMAT_ISSUE_CODE),
        sheets_add_row(
            "add_issue_row",
            "apn_demoSheets01",
            "Issues",
            {
                "Issue #": "{{steps.format_issue.$return_value.issue_number}}",
                "Title": "{{steps.format_issue.$return_value.title}}",
                "State": "{{steps.format_issue.$return_value.state}}",
                "Author": "{{steps.format_issue.$return_value.author}}",
                "Labels": "{{steps.format_issue.$return_value.labels}}",
                "URL": "{{steps.format_issue.$return_value.url}}",
                "Updated at": "{{steps.format_issue.$return_value.updated_at}}",
            },
        ),
    ],
    "deployments": {},
}

files = {
    "github-push-to-google-sheets-p_demoPush01.json": push_workflow,
    "GitHub/new-github-issues-to-google-sheets-p_demoIssue02.json": issue_workflow,
}

manifest = {
    "schema": "project-export/2026.01",
    "workflow_schema": "workflow.json/2026.01",
    "project_hashid": PROJECT,
    "exported_at": "2026-12-10T09:30:00Z",
    "truncated": False,
    "truncated_reason": None,
    "limits": {"workflows": 500, "bytes": 268435456},
    "workflows": [
        {
            "hashid": "p_demoPush01",
            "name": push_workflow["name"],
            "path": "github-push-to-google-sheets-p_demoPush01.json",
            "status": "exported",
            "warnings": [
                "step verify_signature: secret prop github_secret was omitted from the export and must be re-entered after import",
                "step add_push_row: connected account googleSheets (Google Sheets) must be reconnected after import",
                "trigger http: the HTTP endpoint URL changes after import; update the webhook in GitHub",
            ],
        },
        {
            "hashid": "p_demoIssue02",
            "name": issue_workflow["name"],
            "path": "GitHub/new-github-issues-to-google-sheets-p_demoIssue02.json",
            "status": "exported",
            "warnings": [
                "trigger source github-new-or-updated-issue: connected account github (GitHub) must be reconnected after import",
                "step add_issue_row: connected account googleSheets (Google Sheets) must be reconnected after import",
            ],
        },
        {
            "hashid": "p_demoDraft03",
            "name": "GitHub stars digest (draft)",
            "status": "skipped_never_deployed",
            "warnings": [],
        },
    ],
}

out = Path(sys.argv[1])
out.parent.mkdir(parents=True, exist_ok=True)
with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
    z.writestr("manifest.json", json.dumps(manifest, indent=2) + "\n")
    for path, wf in files.items():
        z.writestr(path, json.dumps(wf, indent=2) + "\n")
print(out)
