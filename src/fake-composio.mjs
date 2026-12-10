// In-memory stand-in for the Composio client's `tools` API, used by `npm run demo` and the tests.
// It exercises the real adapter in src/composio-sheets.mjs; no network requests are made.

const APPEND_SCHEMA = {
    slug: 'GOOGLESHEETS_SPREADSHEETS_VALUES_APPEND', version: '20261208_00',
    inputParameters: { type: 'object', properties: {
        spreadsheetId: { type: 'string' }, range: { type: 'string' }, values: { type: 'array' },
        valueInputOption: { type: 'string' }, insertDataOption: { type: 'string' } } }
};
// Deliberately snake_case, to exercise argument-name resolution.
const LOOKUP_SCHEMA = {
    slug: 'GOOGLESHEETS_LOOKUP_SPREADSHEET_ROW', version: '20261208_00',
    inputParameters: { type: 'object', properties: {
        spreadsheet_id: { type: 'string' }, query: { type: 'string' }, range: { type: 'string' } } }
};

export function createFakeComposio({ behaviors = {}, schemas = {} } = {}) {
    const sheets = new Map(); // "<spreadsheetId>/<sheet>" -> rows
    const calls = [];
    const tabOf = range => range.split('!')[0].replace(/^'|'$/g, '').replaceAll("''", "'");
    const rowsFor = (spreadsheetId, sheet) => {
        const key = `${spreadsheetId}/${sheet}`;
        if (!sheets.has(key)) sheets.set(key, []);
        return sheets.get(key);
    };
    const remaining = new Map(Object.entries(behaviors).map(([key, list]) => [key, [...list]]));
    return {
        sheets, calls,
        tools: {
            async getRawComposioToolBySlug(slug) {
                const schema = schemas[slug] ?? { [APPEND_SCHEMA.slug]: APPEND_SCHEMA, [LOOKUP_SCHEMA.slug]: LOOKUP_SCHEMA }[slug];
                if (!schema) throw Object.assign(new Error('Tool not found'), { name: 'ComposioToolNotFoundError' });
                return structuredClone(schema);
            },
            async execute(slug, body) {
                calls.push({ slug, body: structuredClone(body) });
                const args = body.arguments;
                if (slug === APPEND_SCHEMA.slug) {
                    const row = args.values[0];
                    const behavior = remaining.get(row[0])?.shift();
                    if (behavior === 'rate_limit') {
                        throw Object.assign(new Error('429 Too Many Requests'), { name: 'ComposioToolExecutionRateLimitError', retryAfterSeconds: 2 });
                    }
                    if (behavior === 'permission_denied') {
                        return { successful: false, error: 'PERMISSION_DENIED: The caller does not have permission', data: {} };
                    }
                    const rows = rowsFor(args.spreadsheetId, tabOf(args.range));
                    rows.push(row);
                    const range = `'${tabOf(args.range)}'!A${rows.length + 1}:${String.fromCharCode(64 + row.length)}${rows.length + 1}`;
                    if (behavior === 'write_then_hang') return new Promise(() => {}); // Written, but the response never arrives.
                    return { successful: true, error: null, data: { spreadsheetId: args.spreadsheetId, updates: { updatedRange: range, updatedRows: 1 } } };
                }
                if (slug === LOOKUP_SCHEMA.slug) {
                    const rows = rowsFor(args.spreadsheet_id, tabOf(args.range));
                    const index = rows.findIndex(r => r[0] === args.query);
                    return index < 0 ? { successful: true, error: null, data: { found: false, row_data: null } }
                        : { successful: true, error: null, data: { found: true, range: `'${tabOf(args.range)}'!A${index + 2}`, row_data: rows[index] } };
                }
                throw Object.assign(new Error('Tool not found'), { name: 'ComposioToolNotFoundError' });
            }
        }
    };
}
