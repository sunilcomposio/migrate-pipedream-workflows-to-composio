import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';

const databasePath = process.env.DATABASE_PATH || 'data/migration.sqlite';
const planPath = process.env.PLAN_PATH || join(dirname(databasePath), 'migration-plan.json');
const port = Number(process.env.DASHBOARD_PORT || 3408);
const files = {
    '/': ['text/html', new URL('../dashboard/index.html', import.meta.url)],
    '/app.js': ['text/javascript', new URL('../dashboard/app.js', import.meta.url)],
    '/style.css': ['text/css', new URL('../dashboard/style.css', import.meta.url)]
};

function readEvidence() {
    const db = new DatabaseSync(databasePath, { readOnly: true });
    try {
        const all = sql => db.prepare(sql).all();
        const count = table => db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n;
        return {
            writes: all(`SELECT id, kind, event_key, sheet_name, status, attempts, result_range, last_error, row_json
                FROM outbox ORDER BY id DESC LIMIT 50`),
            issues: all(`SELECT repo_full_name, number, title, state, author, labels, source_updated_at, needs_reconciliation
                FROM issues ORDER BY source_updated_at DESC LIMIT 20`),
            commits: all(`SELECT repo_full_name, sha, author, message, committed_at FROM commits ORDER BY first_seen_at DESC LIMIT 20`),
            quarantine: all('SELECT received_at, reason, trigger_id FROM quarantine ORDER BY id DESC LIMIT 20'),
            alerts: all('SELECT received_at, type, trigger_id, detail FROM alerts ORDER BY id DESC LIMIT 20'),
            routes: all('SELECT trigger_slug, customer_id, repo_full_name, sheet_name FROM routes ORDER BY customer_id, trigger_slug'),
            counts: Object.fromEntries(['deliveries', 'quarantine', 'alerts'].map(t => [t, count(t)])),
            statusCounts: Object.fromEntries(all('SELECT status, count(*) AS n FROM outbox GROUP BY status').map(r => [r.status, r.n]))
        };
    } finally { db.close(); }
}

const server = createServer((req, res) => {
    const reply = (status, type, body) => {
        res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store',
            'content-security-policy': "default-src 'self'; frame-ancestors 'none'", 'x-content-type-options': 'nosniff' });
        res.end(body);
    };
    if (![`127.0.0.1:${port}`, `localhost:${port}`].includes(req.headers.host)) return reply(403, 'text/plain', 'Local access only');
    if (req.method !== 'GET') return reply(405, 'text/plain', 'Read-only view');
    if (req.url === '/favicon.ico') return reply(204, 'text/plain', '');
    if (files[req.url]) {
        const [type, file] = files[req.url];
        return reply(200, type, readFileSync(file));
    }
    if (req.url === '/api/plan') {
        if (!existsSync(planPath)) return reply(404, 'application/json', JSON.stringify({ error: 'Run npm run plan first.' }));
        return reply(200, 'application/json', readFileSync(planPath));
    }
    if (req.url !== '/api/evidence') return reply(404, 'text/plain', 'Not found');
    try {
        reply(200, 'application/json', JSON.stringify({ ...readEvidence(), readAt: new Date().toISOString() }));
    } catch {
        reply(503, 'application/json', JSON.stringify({ error: 'Database unavailable. Run npm run demo, or start the receiver and load routes.' }));
    }
});
server.listen(port, '127.0.0.1', () => console.log(`Migration dashboard: http://127.0.0.1:${port} (database: ${databasePath})`));
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => server.close());
