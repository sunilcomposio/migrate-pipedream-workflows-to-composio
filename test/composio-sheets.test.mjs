import test from 'node:test';
import assert from 'node:assert/strict';
import { Composio, ComposioToolExecutionRateLimitError } from '@composio/core';
import { createComposioSheets, resolveArgumentNames, classifyFailure, APPEND_TOOL } from '../src/composio-sheets.mjs';

const job = {
    composio_user_id: 'u1', sheets_connected_account_id: 'ca_s', spreadsheet_id: 'sheet123456789012345678',
    sheet_name: "Bob's log", event_key: 'commit:o/r@abc', row: ['commit:o/r@abc', 'o/r', 'abc']
};

function client({ properties, version = '20261208_00', execute }) {
    return { tools: {
        getRawComposioToolBySlug: async slug => ({ slug, version, inputParameters: { properties: slug === APPEND_TOOL ? properties : { spreadsheet_id: {}, query: {} } } }),
        execute
    } };
}

test('argument names are resolved from the live schema, camelCase or snake_case', () => {
    const camel = resolveArgumentNames({ inputParameters: { properties: { spreadsheetId: {}, range: {}, values: {}, valueInputOption: {} } } },
        ['spreadsheetId', 'range', 'values', 'valueInputOption'], ['insertDataOption']);
    assert.deepEqual(camel, { spreadsheetId: 'spreadsheetId', range: 'range', values: 'values', valueInputOption: 'valueInputOption' });
    const snake = resolveArgumentNames({ inputParameters: { properties: { spreadsheet_id: {}, range: {}, values: {}, value_input_option: {} } } },
        ['spreadsheetId', 'range', 'values', 'valueInputOption']);
    assert.equal(snake.spreadsheetId, 'spreadsheet_id');
    assert.throws(() => resolveArgumentNames({ slug: 'X', inputParameters: { properties: { range: {} } } }, ['spreadsheetId']), /no spreadsheetId argument/);
});

test('append sends RAW values to a quoted sheet range with the pinned version and the trusted account', async () => {
    let seen;
    const sheets = await createComposioSheets({ version: '20990101_00', composio: client({
        properties: { spreadsheet_id: {}, range: {}, values: {}, value_input_option: {}, insert_data_option: {} },
        execute: async (slug, body) => { seen = { slug, body }; return { successful: true, data: { response_data: { updates: { updatedRange: "'Bob''s log'!A5:C5" } } } }; }
    }) });
    const result = await sheets.append(job);
    assert.deepEqual(result, { status: 'written', range: "'Bob''s log'!A5:C5" });
    assert.equal(seen.body.version, '20990101_00', 'explicit version wins over the reported one');
    assert.deepEqual(seen.body.arguments, { spreadsheet_id: job.spreadsheet_id, range: "'Bob''s log'!A1", values: [job.row],
        value_input_option: 'RAW', insert_data_option: 'INSERT_ROWS' });
    assert.equal(seen.body.userId, 'u1');
    assert.equal(seen.body.connectedAccountId, 'ca_s');
});

test('SDK and provider failures are classified conservatively', async () => {
    const properties = { spreadsheetId: {}, range: {}, values: {}, valueInputOption: {} };
    const limited = new ComposioToolExecutionRateLimitError('slow down', new Error('429 Too Many Requests'));
    limited.retryAfterSeconds = 30;
    const outcomes = [];
    for (const behavior of [
        () => { throw limited; },
        () => { throw Object.assign(new Error('x'), { name: 'ComposioConnectedAccountNotFoundError' }); },
        () => ({ successful: false, error: 'Requested entity was not found.' }),
        () => ({ successful: false, error: 'Internal error encountered.' }),
        () => { throw new Error('socket hang up'); }
    ]) {
        const sheets = await createComposioSheets({ composio: client({ properties, execute: async () => behavior() }) });
        outcomes.push(await sheets.append(job));
    }
    assert.deepEqual(outcomes.map(o => o.status), ['rate_limited', 'rejected', 'rejected', 'uncertain', 'uncertain']);
    assert.equal(outcomes[0].retryAfterSeconds, 30);
    assert.equal(classifyFailure('HTTP 403 PERMISSION_DENIED').status, 'rejected');
    assert.equal(classifyFailure('502 Bad Gateway').status, 'uncertain');
});

test('the real SDK executes tools without automatic retries', async () => {
    // Guard for the no-resend design: if a future SDK starts retrying tool executions, this fails.
    const composio = new Composio({ apiKey: 'offline-placeholder-key', allowTracking: false });
    const source = (await import('node:fs')).readFileSync(new URL('../node_modules/@composio/core/dist/index.mjs', import.meta.url), 'utf8');
    assert.match(source, /function withoutRetries\(requestOptions\)\s*\{\s*return\s*\{\s*\.\.\.requestOptions,\s*maxRetries: 0/);
    assert.equal(typeof composio.tools.execute, 'function');
});
