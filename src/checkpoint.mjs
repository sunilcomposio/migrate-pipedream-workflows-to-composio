import { createHash } from 'node:crypto';
import { normalizeEvent, COMMIT, ISSUE_CREATED, ISSUE_UPDATED } from './normalize.mjs';

// Record rows Pipedream already wrote to the sheet, without calling Composio.
// Entries go through the same normalizer as live events, so a later Composio delivery of the
// same commit or issue revision resolves to the same event key and is not written again.
function toTriggerEvent(entry) {
    if (entry?.kind === 'commit') {
        return { slug: COMMIT, data: { id: entry.sha, author: entry.author, message: entry.message,
            timestamp: entry.committedAt, url: entry.url } };
    }
    if (entry?.kind === 'issue') {
        return { slug: entry.event === 'created' ? ISSUE_CREATED : ISSUE_UPDATED, data: { number: entry.number,
            title: entry.title, state: entry.state, user: { login: entry.author }, labels: entry.labels ?? [],
            html_url: entry.url, updated_at: entry.updatedAt } };
    }
    throw new Error('Each checkpoint entry needs kind "commit" or "issue"');
}

export function importConfirmedRows(store, checkpoint, now = Date.now()) {
    if (!checkpoint || typeof checkpoint.customerId !== 'string' || !Array.isArray(checkpoint.rows) || !checkpoint.rows.length) {
        throw new Error('Checkpoint needs customerId and a non-empty rows array');
    }
    return store.transaction(() => {
        const open = store.db.prepare(`SELECT count(*) AS n FROM outbox WHERE customer_id = ?
            AND status IN ('pending', 'in_flight', 'uncertain')`).get(checkpoint.customerId).n;
        if (open) throw new Error('Drain the worker and reconcile uncertain writes before importing');
        const imported = [];
        for (const entry of checkpoint.rows) {
            const { slug, data } = toTriggerEvent(entry);
            const route = store.db.prepare('SELECT * FROM routes WHERE customer_id = ? AND trigger_slug = ?')
                .get(checkpoint.customerId, slug);
            if (!route) throw new Error(`No route for ${checkpoint.customerId} / ${slug}; load routes first`);
            if (typeof entry.sheetRange !== 'string' || !entry.sheetRange.includes('!')) {
                throw new Error('Each entry needs the sheetRange where Pipedream wrote the row (verify it in the sheet)');
            }
            const normalized = normalizeEvent(slug, data, route);
            if (normalized.error) throw new Error(`Invalid checkpoint entry: ${normalized.error}`);
            if (store.db.prepare('SELECT 1 FROM outbox WHERE customer_id = ? AND event_key = ?').get(route.customer_id, normalized.eventKey)) {
                throw new Error(`Already recorded: ${normalized.eventKey}`);
            }
            const messageId = `pipedream-checkpoint:${normalized.eventKey}`;
            const fingerprint = createHash('sha256').update(JSON.stringify({ eventKey: normalized.eventKey, row: normalized.row })).digest('hex');
            store.db.prepare('INSERT INTO deliveries VALUES (?, ?, ?, ?)').run(route.customer_id, messageId, fingerprint, now);
            store.db.prepare(`INSERT INTO outbox (customer_id, message_id, kind, event_key, composio_user_id,
                sheets_connected_account_id, spreadsheet_id, sheet_name, row_json, status, attempts, available_at,
                result_range, last_error) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'written', 0, ?, ?, 'imported_from_pipedream')`)
                .run(route.customer_id, messageId, normalized.kind, normalized.eventKey, route.composio_user_id,
                    route.sheets_connected_account_id, route.spreadsheet_id, route.sheet_name, JSON.stringify(normalized.row),
                    now, entry.sheetRange);
            imported.push(normalized.eventKey);
        }
        return { status: 'imported', imported, sheetWrites: 0 };
    });
}
