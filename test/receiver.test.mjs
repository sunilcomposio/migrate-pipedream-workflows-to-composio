import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { Store } from '../src/store.mjs';
import { receive, createReceiver } from '../src/receiver.mjs';
import { route, commitEvent, commit, issueCreated, issueUpdated, triggerDisabled, signed, verify } from './helpers.mjs';

function setup(t) {
    const store = new Store();
    store.addRoute(route);
    t.after(() => store.close());
    return store;
}
const deliver = (store, envelope, options) => receive({ store, verify, ...signed(envelope, options) });

test('a verified commit is stored and queued for the sheet named in trusted configuration', async t => {
    const store = setup(t);
    const event = commitEvent();
    event.data.spreadsheetId = 'attacker-sheet';
    event.data.sheet = 'Evil';
    const result = await deliver(store, event);
    assert.equal(result.code, 200);
    assert.equal(result.body.status, 'accepted');
    const [job] = store.inspect().outbox;
    assert.equal(job.spreadsheet_id, route.spreadsheetId);
    assert.equal(job.sheet_name, 'Commits');
    assert.equal(job.sheets_connected_account_id, route.sheetsConnectedAccountId);
    assert.equal(JSON.parse(job.row_json)[4], 'Fix checkout total rounding', 'only the first line of the message');
});

test('signatures are checked against the raw bytes, the secret, and the timestamp', async t => {
    const store = setup(t);
    const tampered = signed(commitEvent());
    tampered.raw = Buffer.concat([tampered.raw, Buffer.from(' ')]);
    const cases = [
        tampered,
        signed(commitEvent(), { secret: 'wrong-secret' }),
        signed(commitEvent(), { ageSeconds: 600 }),
        signed(commitEvent(), { headers: { 'webhook-signature': '' } }),
        signed(commitEvent(), { headers: { 'webhook-signature': 'v0,abc' } }),
        { ...signed(commitEvent()), headers: { ...signed(commitEvent()).headers, 'webhook-id': 'msg_other' } }
    ];
    for (const request of cases) assert.equal((await receive({ store, verify, ...request })).code, 401);
    assert.equal(store.inspect().deliveries.length, 0);
});

test('unknown triggers, mismatched accounts, users and payload shapes are quarantined without writes', async t => {
    const store = setup(t);
    const unknown = commitEvent(); unknown.metadata.trigger_id = 'ti_unknown';
    const wrongAccount = commitEvent(); wrongAccount.metadata.connected_account_id = 'ca_other';
    const wrongUser = commitEvent(); wrongUser.metadata.user_id = 'someone_else';
    const wrongSlug = commitEvent(); wrongSlug.metadata.trigger_slug = 'GITHUB_ISSUE_CREATED_TRIGGER';
    const badSha = commitEvent(); badSha.data.id = 'not-a-sha';
    const otherRepo = commitEvent(); otherRepo.data.repository = { full_name: 'someone/else' };
    const pr = issueCreated(); pr.data.pull_request = { url: 'x' };
    const missingMeta = commitEvent(); delete missingMeta.metadata.user_id;
    const reasons = [];
    for (const envelope of [unknown, wrongAccount, wrongUser, wrongSlug, badSha, otherRepo, pr, missingMeta]) {
        const result = await deliver(store, envelope);
        assert.equal(result.code, 202);
        reasons.push(result.body.reason);
    }
    assert.deepEqual(reasons, ['unknown_trigger', 'route_mismatch', 'route_mismatch', 'route_mismatch',
        'unrecognized_commit_payload', 'repository_mismatch', 'pull_request_not_issue', 'unattributed_event']);
    assert.equal(store.inspect().outbox.length, 0);
});

test('redelivery is a duplicate; a reused webhook-id with different content is quarantined', async t => {
    const store = setup(t);
    assert.equal((await deliver(store, commitEvent())).body.status, 'accepted');
    assert.equal((await deliver(store, commitEvent())).body.status, 'duplicate');
    const changed = commitEvent(); changed.data.message = 'Different content';
    assert.equal((await deliver(store, changed)).body.reason, 'message_id_conflict');
    assert.equal(store.inspect().outbox.length, 1);
});

test('the same commit under a new webhook-id does not produce a second row', async t => {
    const store = setup(t);
    await deliver(store, commitEvent());
    const again = commitEvent(); again.id = 'msg_recreated_trigger';
    const result = await deliver(store, again);
    assert.equal(result.body.status, 'duplicate_event');
    assert.equal(store.inspect().outbox.length, 1);
});

test('issue snapshots follow updated_at; late events are logged but do not roll the snapshot back', async t => {
    const store = setup(t);
    await deliver(store, issueCreated());
    await deliver(store, issueUpdated({ state: 'closed', updatedAt: '2026-12-01T11:30:00Z' }));
    await deliver(store, issueUpdated({ state: 'open', updatedAt: '2026-12-01T11:15:00Z', title: 'Older title' }));
    const state = store.inspect();
    assert.equal(state.issues[0].state, 'closed');
    assert.equal(state.issues[0].title, 'Checkout total off by one cent');
    assert.equal(state.outbox.length, 3);
    // Same timestamp, different content from a different message: flag it.
    const conflict = issueUpdated({ state: 'open', updatedAt: '2026-12-01T11:30:00Z' });
    conflict.id = 'msg_conflict';
    assert.equal((await deliver(store, conflict)).body.status, 'duplicate_event');
    assert.equal(store.inspect().issues[0].needs_reconciliation, 1);
});

test('Composio notices such as trigger.disabled become alerts, not rows', async t => {
    const store = setup(t);
    const result = await deliver(store, triggerDisabled());
    assert.equal(result.body.status, 'alert_recorded');
    const [alert] = store.inspect().alerts;
    assert.equal(alert.type, 'composio.trigger.disabled');
    assert.equal(alert.trigger_id, route.triggers.GITHUB_ISSUE_UPDATED_TRIGGER);
    assert.match(alert.detail, /connection_expired/);
    assert.equal(store.inspect().outbox.length, 0);
});

test('the HTTP receiver enforces path, size, and turns storage failures into 503', async t => {
    const store = setup(t);
    const server = createReceiver({ store, verify, maxBytes: 4096 });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => { server.closeAllConnections(); server.close(); });
    const base = `http://127.0.0.1:${server.address().port}`;
    const post = (path, request) => fetch(`${base}${path}`, { method: 'POST', headers: request.headers, body: request.raw });
    assert.equal((await post('/webhooks/composio', signed(commit('a'.repeat(40))))).status, 200);
    assert.equal((await post('/other', signed(commitEvent()))).status, 404);
    const big = commitEvent(); big.data.message = 'x'.repeat(10_000);
    assert.equal((await post('/webhooks/composio', signed(big))).status, 413);
    store.close();
    assert.equal((await post('/webhooks/composio', signed(commit('b'.repeat(40))))).status, 503);
});
