import { inflateRawSync } from 'node:zlib';

// Minimal reader for Pipedream's project_export-<id>.zip: central directory, stored or deflated entries.
export function readZip(buffer, { maxEntries = 600, maxBytes = 256 * 1024 * 1024 } = {}) {
    let eocd = -1;
    for (let i = buffer.length - 22; i >= Math.max(0, buffer.length - 65_557); i--) {
        if (buffer.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error('Not a ZIP archive');
    const count = buffer.readUInt16LE(eocd + 10);
    if (count > maxEntries) throw new Error(`Archive has ${count} entries; the export limit is 500 workflows`);
    let offset = buffer.readUInt32LE(eocd + 16);
    const files = new Map();
    let total = 0;
    for (let n = 0; n < count; n++) {
        if (buffer.readUInt32LE(offset) !== 0x02014b50) throw new Error('Corrupt central directory');
        const method = buffer.readUInt16LE(offset + 10);
        const compressed = buffer.readUInt32LE(offset + 20);
        const size = buffer.readUInt32LE(offset + 24);
        const nameLength = buffer.readUInt16LE(offset + 28);
        const extra = buffer.readUInt16LE(offset + 30);
        const comment = buffer.readUInt16LE(offset + 32);
        const local = buffer.readUInt32LE(offset + 42);
        const name = buffer.toString('utf8', offset + 46, offset + 46 + nameLength);
        offset += 46 + nameLength + extra + comment;
        if (name.endsWith('/')) continue;
        if (name.startsWith('/') || name.includes('\\') || name.split('/').includes('..')) {
            throw new Error(`Unsafe path in archive: ${name}`);
        }
        total += size;
        if (total > maxBytes) throw new Error('Archive exceeds the 256 MB export limit');
        const start = local + 30 + buffer.readUInt16LE(local + 26) + buffer.readUInt16LE(local + 28);
        const data = buffer.subarray(start, start + compressed);
        const content = method === 0 ? data : method === 8 ? inflateRawSync(data) : null;
        if (!content) throw new Error(`Unsupported compression method ${method} for ${name}`);
        if (content.length !== size) throw new Error(`Size mismatch for ${name}`);
        files.set(name, content);
    }
    return files;
}

// How each Pipedream building block maps onto this Composio implementation.
const TRIGGER_MAP = {
    'github-new-or-updated-issue': {
        composio: ['GITHUB_ISSUE_CREATED_TRIGGER', 'GITHUB_ISSUE_UPDATED_TRIGGER'],
        note: 'Pipedream used one source for new and updated issues; Composio splits them into two trigger types.'
    }
};
const ACTION_MAP = {
    'google_sheets-add-single-row': {
        composio: 'GOOGLESHEETS_SPREADSHEETS_VALUES_APPEND',
        target: 'src/worker.mjs via src/composio-sheets.mjs (outbox, one write per event)'
    }
};

function classifyCodeStep(step) {
    const code = step.uses?.code ?? '';
    if (/createHmac|x-hub-signature/i.test(code)) {
        return { target: 'src/receiver.mjs', how: 'Replaced: Composio verifies GitHub at ingress; the receiver verifies Composio\'s signature.' };
    }
    if (/\$\.respond\(/.test(code) && !/createHmac/.test(code)) {
        return { target: 'src/receiver.mjs', how: 'Replaced: the receiver answers Composio after the event is stored.' };
    }
    return { target: 'src/normalize.mjs', how: 'Ported: field mapping now runs in the backend before the row is queued.' };
}

function accountsIn(value, path, found) {
    if (!value || typeof value !== 'object') return;
    if (typeof value.authProvisionId === 'string') found.push({ prop: path, authProvisionId: value.authProvisionId });
    for (const [key, child] of Object.entries(value)) accountsIn(child, path ? `${path}.${key}` : key, found);
}

export function buildPlan(files) {
    const manifestRaw = files.get('manifest.json');
    if (!manifestRaw) throw new Error('manifest.json not found; is this a Pipedream project export?');
    const manifest = JSON.parse(manifestRaw.toString('utf8'));
    if (manifest.schema !== 'project-export/2026.01') throw new Error(`Unsupported export schema: ${manifest.schema}`);
    const workflows = [];
    for (const entry of manifest.workflows ?? []) {
        const item = { hashid: entry.hashid, name: entry.name, status: entry.status, warnings: entry.warnings ?? [] };
        workflows.push(item);
        if (entry.status !== 'exported') { item.action = 'skip'; continue; }
        const raw = files.get(entry.path);
        if (!raw) throw new Error(`Workflow file missing from archive: ${entry.path}`);
        const wf = JSON.parse(raw.toString('utf8'));
        const accounts = [];
        item.triggers = (wf.triggers ?? []).filter(t => !t.disabled).map(t => {
            accountsIn(t.props, 'trigger', accounts);
            if (t.type === 'source') {
                const map = TRIGGER_MAP[t.props?.component_key];
                return { pipedream: `source:${t.props?.component_key}`, composio: map?.composio ?? null,
                    config: { repo: t.props?.repoFullname }, note: map?.note ?? 'No mapping; rebuild by hand.' };
            }
            if (t.type === 'http') {
                const verifiesGitHub = (wf.steps ?? []).some(s => /x-hub-signature/.test(s.uses?.code ?? ''));
                return verifiesGitHub
                    ? { pipedream: `http:${t.props?.method} /${t.props?.path}`, composio: ['GITHUB_COMMIT_EVENT'],
                        note: 'GitHub push webhook. Composio\'s GITHUB_COMMIT_EVENT is commit-based, so rows are keyed by commit SHA, not by push.' }
                    : { pipedream: `http:${t.props?.method} /${t.props?.path}`, composio: null, note: 'Generic HTTP trigger; no Composio equivalent.' };
            }
            return { pipedream: t.type, composio: null, note: 'No mapping; rebuild by hand.' };
        });
        item.steps = (wf.steps ?? []).filter(s => !s.disabled).map(step => {
            accountsIn(step.props, `step ${step.namespace}`, accounts);
            if (step.uses?.registry) {
                const key = step.uses.key ?? step.component_key;
                const map = ACTION_MAP[key];
                return { step: step.namespace, pipedream: `action:${key}`, composio: map?.composio ?? null,
                    target: map?.target ?? 'manual', config: { spreadsheetId: step.props?.sheetId, sheet: step.props?.worksheetId } };
            }
            return { step: step.namespace, pipedream: `code:${step.lang}`, ...classifyCodeStep(step) };
        });
        item.accounts = accounts.map(a => ({ ...a,
            reconnectAs: a.prop.includes('googleSheets') ? 'googlesheets' : a.prop.includes('github') ? 'github' : 'unknown' }));
        // A raw GitHub webhook needed no connected account in Pipedream; Composio triggers do.
        if (item.triggers.some(t => t.composio?.some(slug => slug.startsWith('GITHUB_'))) &&
            !item.accounts.some(a => a.reconnectAs === 'github')) {
            item.accounts.push({ prop: 'trigger', authProvisionId: null, reconnectAs: 'github',
                note: 'New connection: Pipedream received a raw webhook signed with a shared secret.' });
        }
        item.secrets = item.warnings.filter(w => /secret prop/.test(w));
        item.action = [...item.triggers, ...item.steps].some(p => p.composio === null && p.target !== 'src/normalize.mjs'
            && p.target !== 'src/receiver.mjs') ? 'manual' : 'migrate';
    }
    const exported = workflows.filter(w => w.status === 'exported');
    return {
        project: manifest.project_hashid,
        exportedAt: manifest.exported_at,
        truncated: manifest.truncated === true,
        summary: {
            workflows: workflows.length,
            exported: exported.length,
            skipped: workflows.length - exported.length,
            composioTriggers: [...new Set(exported.flatMap(w => w.triggers.flatMap(t => t.composio ?? [])))],
            composioTools: [...new Set(exported.flatMap(w => w.steps.map(s => s.composio).filter(Boolean)))],
            toolkitsToConnect: [...new Set(exported.flatMap(w => w.accounts.map(a => a.reconnectAs)))]
        },
        workflows
    };
}

export function planToMarkdown(plan) {
    const lines = [`# Migration plan for ${plan.project}`, '',
        `Exported ${plan.exportedAt}: ${plan.summary.exported} workflow(s) to migrate, ${plan.summary.skipped} skipped.`, '',
        `Connect in Composio: ${plan.summary.toolkitsToConnect.join(', ')}`,
        `Triggers to create: ${plan.summary.composioTriggers.join(', ')}`,
        `Tools the worker calls: ${plan.summary.composioTools.join(', ')}`, ''];
    for (const w of plan.workflows) {
        lines.push(`## ${w.name} (${w.status})`);
        if (w.action === 'skip') { lines.push('', 'Not exported; nothing to migrate.', ''); continue; }
        lines.push('');
        for (const t of w.triggers) lines.push(`- Trigger ${t.pipedream} -> ${t.composio?.join(' + ') ?? 'MANUAL'}. ${t.note}`);
        for (const s of w.steps) lines.push(`- Step ${s.step} (${s.pipedream}) -> ${s.composio ?? s.target}${s.how ? `. ${s.how}` : ''}`);
        for (const a of w.accounts) {
            lines.push(a.authProvisionId ? `- Reconnect ${a.reconnectAs} (was ${a.authProvisionId} on ${a.prop})`
                : `- Connect ${a.reconnectAs}. ${a.note}`);
        }
        for (const s of w.secrets) lines.push(`- Secret: ${s}`);
        lines.push('');
    }
    return lines.join('\n');
}
