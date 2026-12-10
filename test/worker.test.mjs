import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/store.mjs';
import { receive } from '../src/receiver.mjs';
import { runOnce, reconcile, normalizeResult } from '../src/worker.mjs';
import { createComposioSheets } from '../src/composio-sheets.mjs';
import { createFakeComposio } from '../src/fake-composio.mjs';
import { route, commitEvent, commit, signed, verify } from './helpers.mjs';

const keyOf = sha => `commit:${route.repo}@${sha}`;
const SHA_A = commitEvent().data.id;

async function setup(t, behaviors = {}) {
    const store = new Store();
    store.addRoute(route);
    t.after(() => store.close());
    const fake = createFakeComposio({ behaviors });
    const sheets = await createComposioSheets({ composio: fake });
    return { store, fake, sheets };
}
const deliver = (store, envelope) => receive({ store, verify, ...signed(envelope) });

test('a confirmed append is recorded with its range and pinned toolkit version', async t => {
    const { store, fake, sheets } = await setup(t);
    await deliver(store, commitEvent());
    const result = await runOnce({ store, sheets });
    assert.equal(result.status, 'written');
    assert.match(result.range, /^'Commits'!A2:/);
    const [call] = fake.calls;
    assert.equal(call.body.version, '20261208_00');
    assert.equal(call.body.userId, route.composioUserId);
    assert.equal(call.body.connectedAccountId, route.sheetsConnectedAccountId);
    assert.equal(call.body.arguments.valueInputOption, 'RAW');
    assert.equal(store.inspect().outbox[0].status, 'written');
});

test('rate limits back off and give up after five attempts', async t => {
    const { store, sheets } = await setup(t, { [keyOf(SHA_A)]: Array(5).fill('rate_limit') });
    await deliver(store, commitEvent());
    let clock = Date.now();
    const now = () => clock;
    for (let attempt = 1; attempt <= 5; attempt++) {
        const result = await runOnce({ store, sheets, now });
        assert.equal(result.status, 'rate_limited');
        assert.equal(await runOnce({ store, sheets, now }), null, 'not before Retry-After');
        clock += 2000;
    }
    const [job] = store.inspect().outbox;
    assert.equal(job.status, 'rejected');
    assert.equal(job.last_error, 'rate_limit_attempts_exhausted');
});

test('a definite Google rejection is not retried', async t => {
    const { store, sheets } = await setup(t, { [keyOf(SHA_A)]: ['permission_denied'] });
    await deliver(store, commitEvent());
    const result = await runOnce({ store, sheets });
    assert.deepEqual([result.status, result.error], ['rejected', 'sheets_permission_denied']);
});

test('a timeout is uncertain and is never resent automatically', async t => {
    const { store, fake, sheets } = await setup(t, { [keyOf(SHA_A)]: ['write_then_hang'] });
    await deliver(store, commitEvent());
    assert.equal((await runOnce({ store, sheets, timeoutMs: 20, leaseMs: 40 })).status, 'uncertain');
    assert.equal(await runOnce({ store, sheets, timeoutMs: 20, leaseMs: 40 }), null);
    assert.equal(fake.calls.length, 1);
});

test('an expired lease becomes uncertain and fences the late worker', async t => {
    const { store } = await setup(t);
    await deliver(store, commitEvent());
    const start = Date.now();
    const job = store.claim(start, 100);
    assert.ok(job);
    assert.equal(store.claim(start + 200, 100), null, 'the expired lease is converted, not handed out again');
    assert.equal(store.inspect().outbox[0].status, 'uncertain');
    assert.equal(store.finish({ ...job, lease_token: 'stale' }, { status: 'written', range: null }), 0);
    assert.equal(store.finish(job, { status: 'written', range: "'Commits'!A2:G2" }), 1, 'its own response may still resolve it');
});

test('unexpected results never count as written', () => {
    const job = { sheet_name: 'Commits' };
    assert.equal(normalizeResult({ status: 'written', range: "'Issues'!A2:J2" }, job).status, 'uncertain');
    assert.equal(normalizeResult({ status: 'written', range: 'Commits!A9:G9' }, job).status, 'written');
    assert.equal(normalizeResult({ status: 'rate_limited', retryAfterSeconds: 0 }, job).status, 'uncertain');
    assert.equal(normalizeResult({ ok: true }, job).status, 'uncertain');
    assert.equal(normalizeResult(undefined, job).status, 'uncertain');
});

test('reconcile marks found rows written and only requeues missing rows when asked', async t => {
    const sha = 'd'.repeat(40);
    const { store, fake, sheets } = await setup(t, { [keyOf(SHA_A)]: ['write_then_hang'] });
    await deliver(store, commitEvent());
    await deliver(store, commit(sha));
    await runOnce({ store, sheets, timeoutMs: 20, leaseMs: 40 }); // A: written but unconfirmed
    store.claim(Date.now(), 1); // B: worker dies mid-request
    await new Promise(resolve => setTimeout(resolve, 5));
    store.claim(Date.now(), 1);
    assert.equal(store.uncertain().length, 2);
    const first = await reconcile({ store, sheets });
    assert.deepEqual(first.map(r => r.outcome), ['written', 'still_uncertain']);
    const second = await reconcile({ store, sheets, requeue: true });
    assert.deepEqual(second.map(r => r.outcome), ['requeued']);
    assert.equal((await runOnce({ store, sheets })).status, 'written');
    assert.equal(fake.sheets.get(`${route.spreadsheetId}/Commits`).length, 2, 'each commit appears exactly once');
});
