import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { deflateRawSync } from 'node:zlib';
import { readZip, buildPlan, planToMarkdown } from '../src/pipedream-export.mjs';
import { Store } from '../src/store.mjs';
import { receive } from '../src/receiver.mjs';
import { importConfirmedRows } from '../src/checkpoint.mjs';
import { route, commit, commitEvent, checkpoint, signed, verify } from './helpers.mjs';

const exportZip = () => readFileSync(new URL('../pipedream/project_export-proj_demoGh2Sh.zip', import.meta.url));

test('the Pipedream export is read and every workflow gets a Composio mapping', () => {
    const plan = buildPlan(readZip(exportZip()));
    assert.deepEqual(plan.summary.composioTriggers, ['GITHUB_COMMIT_EVENT', 'GITHUB_ISSUE_CREATED_TRIGGER', 'GITHUB_ISSUE_UPDATED_TRIGGER']);
    assert.deepEqual(plan.summary.composioTools, ['GOOGLESHEETS_SPREADSHEETS_VALUES_APPEND']);
    assert.deepEqual(plan.workflows.map(w => w.action), ['migrate', 'migrate', 'skip']);
    const push = plan.workflows[0];
    assert.equal(push.steps.find(s => s.step === 'verify_signature').target, 'src/receiver.mjs');
    assert.equal(push.steps.find(s => s.step === 'transform_push').target, 'src/normalize.mjs');
    assert.ok(push.accounts.some(a => a.reconnectAs === 'github' && a.authProvisionId === null), 'raw webhook needs a new GitHub connection');
    assert.equal(push.secrets.length, 1);
    assert.match(planToMarkdown(plan), /GITHUB_ISSUE_CREATED_TRIGGER \+ GITHUB_ISSUE_UPDATED_TRIGGER/);
});

function zipOf(entries) {
    const locals = []; const centrals = []; let offset = 0;
    for (const [name, text] of entries) {
        const data = Buffer.from(text); const packed = deflateRawSync(data); const nameBytes = Buffer.from(name);
        const local = Buffer.alloc(30); local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(8, 8);
        local.writeUInt32LE(packed.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(nameBytes.length, 26);
        const central = Buffer.alloc(46); central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(8, 10);
        central.writeUInt32LE(packed.length, 20); central.writeUInt32LE(data.length, 24); central.writeUInt16LE(nameBytes.length, 28);
        central.writeUInt32LE(offset, 42);
        locals.push(local, nameBytes, packed); centrals.push(central, nameBytes);
        offset += 30 + nameBytes.length + packed.length;
    }
    const cd = Buffer.concat(centrals); const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
    end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
    return Buffer.concat([...locals, cd, end]);
}

test('the export reader refuses unsafe paths, unknown schemas and non-ZIP input', () => {
    assert.throws(() => readZip(zipOf([['../evil.json', '{}']])), /Unsafe path/);
    assert.throws(() => readZip(zipOf([['/abs.json', '{}']])), /Unsafe path/);
    assert.throws(() => buildPlan(readZip(zipOf([['manifest.json', '{"schema":"other/1"}']]))), /Unsupported export schema/);
    assert.throws(() => buildPlan(readZip(zipOf([['x.json', '{}']]))), /manifest.json not found/);
    assert.throws(() => readZip(Buffer.from('not a zip')), /Not a ZIP/);
    const ok = readZip(zipOf([['Folder/a.json', '{"a":1}']]));
    assert.equal(ok.get('Folder/a.json').toString(), '{"a":1}');
});

test('cutover: rows Pipedream wrote are imported without writes, and Composio replays of them are suppressed', async t => {
    const store = new Store();
    store.addRoute(route);
    t.after(() => store.close());
    const result = importConfirmedRows(store, checkpoint());
    assert.equal(result.sheetWrites, 0);
    const entry = checkpoint().rows[0];
    const replay = commit(entry.sha, entry.message);
    Object.assign(replay.data, { author: entry.author, timestamp: entry.committedAt });
    assert.equal((await receive({ store, verify, ...signed(replay) })).body.status, 'duplicate_event');
    assert.deepEqual(store.inspect().outbox.map(j => [j.status, j.last_error]), [['written', 'imported_from_pipedream']]);
    assert.throws(() => importConfirmedRows(store, checkpoint()), /Already recorded/);
});

test('checkpoint import refuses to run while writes are open, and rolls back on a bad entry', async t => {
    const store = new Store();
    store.addRoute(route);
    t.after(() => store.close());
    await receive({ store, verify, ...signed(commitEvent()) });
    assert.throws(() => importConfirmedRows(store, checkpoint()), /Drain the worker/);
    store.db.exec("UPDATE outbox SET status = 'written'");
    const bad = checkpoint();
    bad.rows.push({ kind: 'commit', sha: 'zzz', sheetRange: "'Pushes'!A2:H2" });
    assert.throws(() => importConfirmedRows(store, bad), /unrecognized_commit_payload/);
    assert.equal(store.inspect().outbox.length, 1, 'first entry rolled back with the failed batch');
    assert.throws(() => importConfirmedRows(store, { customerId: 'nobody', rows: checkpoint().rows }), /No route/);
});

test('routes are validated and a trigger cannot be moved to another customer', t => {
    const store = new Store();
    t.after(() => store.close());
    store.addRoute(route);
    assert.throws(() => store.addRoute({ ...route, customerId: 'other' }), /UNIQUE|constraint/i);
    assert.throws(() => store.addRoute({ ...route, repo: 'not a repo' }), /owner\/name/);
    assert.throws(() => store.addRoute({ ...route, triggers: { SLACK_RECEIVE_MESSAGE: 'ti_x' } }), /Unsupported trigger/);
    assert.throws(() => store.addRoute({ ...route, spreadsheetId: 'short' }), /Google Sheets ID/);
});
