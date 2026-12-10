import { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { normalizeEvent, SUPPORTED_TRIGGERS } from './normalize.mjs';

const MAX_RATE_LIMIT_ATTEMPTS = 5;
const sha256 = value => createHash('sha256').update(value).digest('hex');

export class Store {
    constructor(path = ':memory:') {
        if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
        this.db = new DatabaseSync(path);
        this.db.exec(`
            PRAGMA busy_timeout = 5000;
            PRAGMA journal_mode = WAL;
            PRAGMA foreign_keys = ON;
            CREATE TABLE IF NOT EXISTS routes (
                trigger_id TEXT PRIMARY KEY,
                trigger_slug TEXT NOT NULL,
                customer_id TEXT NOT NULL,
                composio_user_id TEXT NOT NULL,
                github_connected_account_id TEXT NOT NULL,
                repo_full_name TEXT NOT NULL,
                sheets_connected_account_id TEXT NOT NULL,
                spreadsheet_id TEXT NOT NULL,
                sheet_name TEXT NOT NULL,
                UNIQUE (customer_id, trigger_slug, repo_full_name)
            );
            CREATE TABLE IF NOT EXISTS deliveries (
                customer_id TEXT NOT NULL, message_id TEXT NOT NULL,
                fingerprint TEXT NOT NULL, received_at INTEGER NOT NULL,
                PRIMARY KEY (customer_id, message_id)
            );
            CREATE TABLE IF NOT EXISTS commits (
                customer_id TEXT NOT NULL, repo_full_name TEXT NOT NULL, sha TEXT NOT NULL,
                author TEXT NOT NULL, message TEXT NOT NULL, committed_at TEXT NOT NULL, url TEXT NOT NULL,
                first_seen_at INTEGER NOT NULL,
                PRIMARY KEY (customer_id, repo_full_name, sha)
            );
            CREATE TABLE IF NOT EXISTS issues (
                customer_id TEXT NOT NULL, repo_full_name TEXT NOT NULL, number INTEGER NOT NULL,
                title TEXT NOT NULL, state TEXT NOT NULL, author TEXT NOT NULL, labels TEXT NOT NULL,
                url TEXT NOT NULL, source_updated_at INTEGER NOT NULL,
                needs_reconciliation INTEGER NOT NULL DEFAULT 0,
                PRIMARY KEY (customer_id, repo_full_name, number)
            );
            CREATE TABLE IF NOT EXISTS outbox (
                id INTEGER PRIMARY KEY, customer_id TEXT NOT NULL, message_id TEXT NOT NULL,
                kind TEXT NOT NULL, event_key TEXT NOT NULL,
                composio_user_id TEXT NOT NULL, sheets_connected_account_id TEXT NOT NULL,
                spreadsheet_id TEXT NOT NULL, sheet_name TEXT NOT NULL, row_json TEXT NOT NULL,
                status TEXT NOT NULL CHECK(status IN ('pending','in_flight','written','rejected','uncertain')),
                attempts INTEGER NOT NULL DEFAULT 0, available_at INTEGER NOT NULL,
                lease_token TEXT, lease_until INTEGER,
                result_range TEXT, last_error TEXT,
                UNIQUE (customer_id, message_id),
                UNIQUE (customer_id, event_key),
                FOREIGN KEY (customer_id, message_id) REFERENCES deliveries(customer_id, message_id)
            );
            CREATE INDEX IF NOT EXISTS outbox_ready ON outbox(status, available_at);
            CREATE TABLE IF NOT EXISTS quarantine (
                id INTEGER PRIMARY KEY, received_at INTEGER NOT NULL, reason TEXT NOT NULL,
                trigger_id TEXT, payload_sha256 TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS alerts (
                id INTEGER PRIMARY KEY, received_at INTEGER NOT NULL, type TEXT NOT NULL,
                trigger_id TEXT, detail TEXT NOT NULL
            );
        `);
    }

    transaction(fn) {
        this.db.exec('BEGIN IMMEDIATE');
        try {
            const result = fn();
            this.db.exec('COMMIT');
            return result;
        } catch (error) {
            this.db.exec('ROLLBACK');
            throw error;
        }
    }

    // One customer route expands into one row per Composio trigger instance.
    addRoute(route) {
        const required = ['customerId', 'composioUserId', 'repo', 'githubConnectedAccountId',
            'sheetsConnectedAccountId', 'spreadsheetId', 'commitsSheet', 'issuesSheet'];
        for (const field of required) {
            if (typeof route[field] !== 'string' || !route[field].trim() || route[field].length > 200) {
                throw new Error(`Invalid route field: ${field}`);
            }
        }
        if (!/^[\w.-]+\/[\w.-]+$/.test(route.repo)) throw new Error('repo must be owner/name');
        if (!/^[\w-]{20,}$/.test(route.spreadsheetId)) throw new Error('spreadsheetId does not look like a Google Sheets ID');
        if (!route.triggers || typeof route.triggers !== 'object') throw new Error('triggers must map trigger slugs to trigger IDs');
        const entries = Object.entries(route.triggers);
        if (!entries.length) throw new Error('A route needs at least one trigger');
        this.transaction(() => {
            for (const [slug, triggerId] of entries) {
                if (!SUPPORTED_TRIGGERS.includes(slug)) throw new Error(`Unsupported trigger slug: ${slug}`);
                if (typeof triggerId !== 'string' || !/^[\w-]{3,200}$/.test(triggerId)) throw new Error(`Invalid trigger ID for ${slug}`);
                const sheet = slug === 'GITHUB_COMMIT_EVENT' ? route.commitsSheet : route.issuesSheet;
                // Plain INSERT: never silently move a trigger instance to another customer.
                this.db.prepare('INSERT INTO routes VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(triggerId, slug,
                    route.customerId, route.composioUserId, route.githubConnectedAccountId, route.repo,
                    route.sheetsConnectedAccountId, route.spreadsheetId, sheet);
            }
        });
    }

    quarantine(raw, reason, now, triggerId = null) {
        this.db.prepare('INSERT INTO quarantine(received_at, reason, trigger_id, payload_sha256) VALUES (?, ?, ?, ?)')
            .run(now, reason, triggerId, sha256(raw));
        return { status: 'quarantined', reason };
    }

    alert(type, triggerId, detail, now) {
        this.db.prepare('INSERT INTO alerts(received_at, type, trigger_id, detail) VALUES (?, ?, ?, ?)')
            .run(now, type, triggerId, JSON.stringify(detail).slice(0, 2000));
        return { status: 'alert_recorded', type };
    }

    accept(event, raw, now = Date.now()) {
        return this.transaction(() => {
            const route = this.db.prepare('SELECT * FROM routes WHERE trigger_id = ?').get(event.triggerId);
            if (!route) return this.quarantine(raw, 'unknown_trigger', now, event.triggerId);
            // Everything below comes from trusted configuration, never from the payload.
            if (route.trigger_slug !== event.triggerSlug || route.github_connected_account_id !== event.connectedAccountId ||
                route.composio_user_id !== event.userId) {
                return this.quarantine(raw, 'route_mismatch', now, event.triggerId);
            }
            const normalized = normalizeEvent(event.triggerSlug, event.data, route);
            if (normalized.error) return this.quarantine(raw, normalized.error, now, event.triggerId);
            const fingerprint = sha256(JSON.stringify({ triggerId: event.triggerId, eventKey: normalized.eventKey, row: normalized.row }));
            const previous = this.db.prepare('SELECT fingerprint FROM deliveries WHERE customer_id = ? AND message_id = ?')
                .get(route.customer_id, event.messageId);
            if (previous) {
                return previous.fingerprint === fingerprint ? { status: 'duplicate' }
                    : this.quarantine(raw, 'message_id_conflict', now, event.triggerId);
            }
            this.db.prepare('INSERT INTO deliveries VALUES (?, ?, ?, ?)').run(route.customer_id, event.messageId, fingerprint, now);
            this.#updateSnapshot(route, normalized, now);
            // The same commit or issue revision can arrive under a new message ID (re-created trigger,
            // overlapping cutover). The event key, not the message ID, decides whether a row is written.
            const existing = this.db.prepare('SELECT id FROM outbox WHERE customer_id = ? AND event_key = ?')
                .get(route.customer_id, normalized.eventKey);
            if (existing) return { status: 'duplicate_event', eventKey: normalized.eventKey };
            this.db.prepare(`INSERT INTO outbox (customer_id, message_id, kind, event_key, composio_user_id,
                sheets_connected_account_id, spreadsheet_id, sheet_name, row_json, status, available_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`)
                .run(route.customer_id, event.messageId, normalized.kind, normalized.eventKey, route.composio_user_id,
                    route.sheets_connected_account_id, route.spreadsheet_id, route.sheet_name, JSON.stringify(normalized.row), now);
            return { status: 'accepted', eventKey: normalized.eventKey };
        });
    }

    #updateSnapshot(route, normalized, now) {
        const s = normalized.snapshot;
        if (normalized.kind === 'commit') {
            this.db.prepare(`INSERT INTO commits VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(customer_id, repo_full_name, sha) DO NOTHING`)
                .run(route.customer_id, route.repo_full_name, s.sha, s.author, s.message, s.committedAt, s.url, now);
            return;
        }
        const key = [route.customer_id, route.repo_full_name, s.number];
        const old = this.db.prepare('SELECT * FROM issues WHERE customer_id = ? AND repo_full_name = ? AND number = ?').get(...key);
        if (!old) {
            this.db.prepare(`INSERT INTO issues (customer_id, repo_full_name, number, title, state, author, labels, url,
                source_updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
                .run(...key, s.title, s.state, s.author, s.labels, s.url, s.updatedAt);
        } else if (s.updatedAt > old.source_updated_at) {
            this.db.prepare(`UPDATE issues SET title = ?, state = ?, author = ?, labels = ?, url = ?, source_updated_at = ?
                WHERE customer_id = ? AND repo_full_name = ? AND number = ?`)
                .run(s.title, s.state, s.author, s.labels, s.url, s.updatedAt, ...key);
        } else if (s.updatedAt === old.source_updated_at && (s.title !== old.title || s.state !== old.state || s.labels !== old.labels)) {
            this.db.prepare(`UPDATE issues SET needs_reconciliation = 1
                WHERE customer_id = ? AND repo_full_name = ? AND number = ?`).run(...key);
        }
        // An older, out-of-order event keeps the newer snapshot but is still logged as its own row.
    }

    claim(now = Date.now(), leaseMs = 120_000) {
        return this.transaction(() => {
            // A worker that died mid-request may have appended the row. Never turn that into a resend.
            this.db.prepare(`UPDATE outbox SET status = 'uncertain', last_error = 'lease_expired'
                WHERE status = 'in_flight' AND lease_until <= ?`).run(now);
            const row = this.db.prepare(`SELECT * FROM outbox WHERE status = 'pending' AND available_at <= ?
                ORDER BY id LIMIT 1`).get(now);
            if (!row) return null;
            const token = randomUUID();
            this.db.prepare(`UPDATE outbox SET status = 'in_flight', attempts = attempts + 1,
                lease_token = ?, lease_until = ? WHERE id = ?`).run(token, now + leaseMs, row.id);
            return { ...row, attempts: row.attempts + 1, lease_token: token, row: JSON.parse(row.row_json) };
        });
    }

    finish(job, result, now = Date.now()) {
        const limited = result.status === 'rate_limited';
        const retry = limited && job.attempts < MAX_RATE_LIMIT_ATTEMPTS;
        const status = limited ? (retry ? 'pending' : 'rejected') : result.status;
        const error = limited ? (retry ? 'rate_limited' : 'rate_limit_attempts_exhausted') : result.error ?? null;
        // The lease token fences late workers. An expired lease may still be resolved by its own response.
        return this.db.prepare(`UPDATE outbox SET status = ?, available_at = ?, lease_until = NULL, lease_token = NULL,
            result_range = ?, last_error = ? WHERE id = ? AND lease_token = ? AND status IN ('in_flight', 'uncertain')`)
            .run(status, now + (retry ? result.retryAfterSeconds * 1000 : 0), result.range ?? null, error, job.id, job.lease_token)
            .changes;
    }

    uncertain() {
        return this.db.prepare(`SELECT * FROM outbox WHERE status = 'uncertain' ORDER BY id`).all()
            .map(row => ({ ...row, row: JSON.parse(row.row_json) }));
    }

    // Used by reconciliation after a person or a lookup has established what happened.
    resolveUncertain(id, outcome, detail, now = Date.now()) {
        if (!['written', 'pending'].includes(outcome)) throw new Error('outcome must be written or pending');
        return this.db.prepare(`UPDATE outbox SET status = ?, available_at = ?, result_range = COALESCE(?, result_range),
            last_error = ? WHERE id = ? AND status = 'uncertain'`)
            .run(outcome, now, outcome === 'written' ? detail : null, outcome === 'written' ? 'reconciled_found_in_sheet'
                : 'reconciled_not_found_requeued', id).changes;
    }

    inspect() {
        return Object.fromEntries(['routes', 'deliveries', 'commits', 'issues', 'outbox', 'quarantine', 'alerts']
            .map(table => [table, this.db.prepare(`SELECT * FROM ${table}`).all()]));
    }

    close() {
        if (this.closed) return;
        this.closed = true;
        this.db.close();
    }
}
