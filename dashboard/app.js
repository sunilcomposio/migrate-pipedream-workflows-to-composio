const el = (tag, value = '', className) => {
    const item = document.createElement(tag);
    item.textContent = value;
    if (className) item.className = className;
    return item;
};
const empty = text => el('p', text, 'empty');
const time = ms => new Date(ms).toISOString().replace('T', ' ').replace('.000Z', 'Z');

function renderStats(data) {
    const s = data.statusCounts;
    const items = [
        ['Written', s.written ?? 0, 'written'], ['Pending', (s.pending ?? 0) + (s.in_flight ?? 0), 'pending'],
        ['Uncertain', s.uncertain ?? 0, 'uncertain'], ['Rejected', s.rejected ?? 0, 'rejected'],
        ['Deliveries', data.counts.deliveries, ''], ['Quarantined', data.counts.quarantine, data.counts.quarantine ? 'uncertain' : ''],
        ['Alerts', data.counts.alerts, data.counts.alerts ? 'uncertain' : '']
    ];
    document.querySelector('#stats').replaceChildren(...items.map(([label, value, tone]) => {
        const box = el('div', '', `stat ${tone}`);
        box.append(el('span', String(value), 'value'), el('span', label, 'label'));
        return box;
    }));
}

function renderPlan(plan) {
    const target = document.querySelector('#plan');
    if (!plan) return target.replaceChildren(empty('No plan yet. Run npm run plan (or npm run demo).'));
    const cards = plan.workflows.map(w => {
        const card = el('article', '', 'card');
        card.append(el('span', w.status === 'exported' ? w.action : 'skipped', `badge ${w.status === 'exported' ? 'written' : 'muted'}`),
            el('h3', w.name));
        if (w.status !== 'exported') { card.append(el('p', 'Never deployed in Pipedream, so the export has no file for it.', 'detail')); return card; }
        const table = el('table', '', 'map');
        const head = el('tr');
        head.append(el('th', 'Pipedream'), el('th', 'Composio / backend'));
        table.append(head);
        for (const t of w.triggers) {
            const row = el('tr');
            row.append(el('td', `Trigger · ${t.pipedream}`), el('td', (t.composio ?? ['manual']).join(' + ')));
            table.append(row);
        }
        for (const s of w.steps) {
            const row = el('tr');
            row.append(el('td', `${s.step} · ${s.pipedream}`), el('td', s.composio ?? s.target));
            table.append(row);
        }
        card.append(table);
        for (const t of w.triggers) if (t.note) card.append(el('p', t.note, 'detail'));
        for (const a of w.accounts) {
            card.append(el('p', a.authProvisionId ? `Reconnect ${a.reconnectAs} (was ${a.authProvisionId})` : `Connect ${a.reconnectAs}: ${a.note}`, 'attention'));
        }
        return card;
    });
    target.replaceChildren(...cards);
}

function renderWrites(rows) {
    const target = document.querySelector('#writes');
    if (!rows.length) return target.replaceChildren(empty('No events queued yet.'));
    target.replaceChildren(...rows.map(row => {
        const card = el('article', '', 'card');
        const values = JSON.parse(row.row_json);
        const title = row.kind === 'commit' ? `${values[2].slice(0, 7)} · ${values[4]}` : `#${values[2]} ${values[3]} · ${values[4]}`;
        const imported = row.last_error === 'imported_from_pipedream';
        card.append(el('span', row.status.replace('_', ' '), `badge ${row.status}`), el('h3', title),
            el('p', imported ? row.event_key : `${row.sheet_name} tab · ${row.event_key}`, 'detail mono'),
            el('p', imported ? `Written by Pipedream at ${row.result_range}; recorded so Composio will not write it again`
                : `Attempts: ${row.attempts}${row.result_range ? ` · Range: ${row.result_range}` : ''}`, 'detail'));
        if (row.last_error && !imported) card.append(el('p', row.last_error.replaceAll('_', ' '), row.status === 'written' ? 'detail' : 'attention'));
        return card;
    }));
}

function renderIssues(rows) {
    const target = document.querySelector('#issues');
    if (!rows.length) return target.replaceChildren(empty('No issue events yet.'));
    target.replaceChildren(...rows.map(row => {
        const card = el('article', '', 'card compact');
        card.append(el('span', row.state, `badge ${row.state}`), el('h3', `#${row.number} ${row.title}`),
            el('p', `${row.repo_full_name} · ${row.author}${row.labels ? ` · ${row.labels}` : ''}`, 'detail'),
            el('p', `Source updated ${time(row.source_updated_at)}`, 'detail'));
        if (row.needs_reconciliation) card.append(el('p', 'Two different snapshots share a timestamp; check GitHub.', 'attention'));
        return card;
    }));
}

function renderCommits(rows) {
    const target = document.querySelector('#commits');
    if (!rows.length) return target.replaceChildren(empty('No commits yet.'));
    target.replaceChildren(...rows.map(row => {
        const card = el('article', '', 'card compact');
        card.append(el('h3', row.message || '(no message)'), el('p', `${row.sha.slice(0, 7)} · ${row.author} · ${row.committed_at}`, 'detail mono'));
        return card;
    }));
}

function renderAttention(data) {
    const target = document.querySelector('#attention');
    const items = [
        ...data.quarantine.map(q => [`Quarantined: ${q.reason.replaceAll('_', ' ')}`, `${time(q.received_at)}${q.trigger_id ? ` · trigger ${q.trigger_id}` : ''}`]),
        ...data.alerts.map(a => {
            const detail = JSON.parse(a.detail);
            return [`Composio notice: ${a.type}`, `${time(a.received_at)}${a.trigger_id ? ` · trigger ${a.trigger_id}` : ''}${detail.reason ? ` · ${detail.reason}` : ''}`];
        })
    ];
    if (!items.length) return target.replaceChildren(empty('Nothing quarantined and no Composio notices.'));
    target.replaceChildren(...items.map(([title, detail]) => {
        const card = el('article', '', 'card compact');
        card.append(el('h3', title), el('p', detail, 'detail'));
        return card;
    }));
}

async function refresh() {
    try {
        const [evidence, plan] = await Promise.all([fetch('/api/evidence'), fetch('/api/plan')]);
        const data = await evidence.json();
        if (!evidence.ok) throw new Error(data.error || 'Database unavailable');
        document.querySelector('#connection').textContent = `Database read at ${data.readAt} · ${data.routes.length} trigger route(s)`;
        renderStats(data);
        renderPlan(plan.ok ? await plan.json() : null);
        renderWrites(data.writes); renderIssues(data.issues); renderCommits(data.commits); renderAttention(data);
    } catch (error) {
        document.querySelector('#connection').textContent = error.message;
    } finally { setTimeout(refresh, 5000); }
}
refresh();
