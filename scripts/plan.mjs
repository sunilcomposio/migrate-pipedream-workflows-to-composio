// Usage: npm run plan -- [path/to/project_export-<id>.zip]
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { readZip, buildPlan, planToMarkdown } from '../src/pipedream-export.mjs';

const zipPath = process.argv[2] || 'pipedream/project_export-proj_demoGh2Sh.zip';
const plan = buildPlan(readZip(readFileSync(zipPath)));
mkdirSync('data', { recursive: true });
writeFileSync('data/migration-plan.json', JSON.stringify(plan, null, 2) + '\n');

// A route template to fill in once accounts are connected and triggers exist (see README step 3).
const sheetsStep = plan.workflows.flatMap(w => w.steps ?? []).find(s => s.config?.spreadsheetId);
const issueWorkflow = plan.workflows.find(w => w.triggers?.some(t => t.config?.repo));
const template = [{
    customerId: 'your_customer_id',
    composioUserId: 'your_customer_id',
    repo: issueWorkflow?.triggers.find(t => t.config?.repo)?.config.repo ?? 'owner/repo',
    githubConnectedAccountId: 'ca_...',
    sheetsConnectedAccountId: 'ca_...',
    spreadsheetId: sheetsStep?.config.spreadsheetId ?? 'spreadsheet-id',
    commitsSheet: 'Commits',
    issuesSheet: 'Issues',
    triggers: Object.fromEntries(plan.summary.composioTriggers.map(slug => [slug, 'ti_...']))
}];
writeFileSync('data/routes.template.json', JSON.stringify(template, null, 2) + '\n');
console.log(planToMarkdown(plan));
console.log('Wrote data/migration-plan.json and data/routes.template.json');
