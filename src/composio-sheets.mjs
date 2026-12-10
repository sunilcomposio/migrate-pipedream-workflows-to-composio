// Replaces Pipedream's `google_sheets-add-single-row` action with Composio tool calls.
// The SDK sends tool executions without automatic retries, so a timeout is never silently resent.

export const APPEND_TOOL = 'GOOGLESHEETS_SPREADSHEETS_VALUES_APPEND';
export const LOOKUP_TOOL = 'GOOGLESHEETS_LOOKUP_SPREADSHEET_ROW';

// Composio tool schemas have used both camelCase and snake_case argument names across versions.
// Resolve the names from the live schema once at startup instead of hard-coding one spelling.
const CANDIDATES = {
    spreadsheetId: ['spreadsheetId', 'spreadsheet_id'],
    range: ['range'],
    values: ['values'],
    valueInputOption: ['valueInputOption', 'value_input_option'],
    insertDataOption: ['insertDataOption', 'insert_data_option'],
    query: ['query', 'lookup_value', 'search_value']
};

export function resolveArgumentNames(tool, wanted, optional = []) {
    const properties = tool?.inputParameters?.properties ?? {};
    const names = {};
    for (const key of [...wanted, ...optional]) {
        const found = CANDIDATES[key].find(name => Object.hasOwn(properties, name));
        if (found) names[key] = found;
        else if (wanted.includes(key)) {
            throw new Error(`${tool?.slug ?? 'tool'} schema has no ${key} argument (looked for ${CANDIDATES[key].join(', ')}). ` +
                'Run npm run check-composio and update CANDIDATES in src/composio-sheets.mjs.');
        }
    }
    return names;
}

const quoteSheet = name => `'${name.replaceAll("'", "''")}'`;

// Find a string field by name anywhere in a small response object (Composio wraps provider data).
function findString(value, key, depth = 0) {
    if (!value || typeof value !== 'object' || depth > 4) return null;
    if (typeof value[key] === 'string') return value[key];
    for (const child of Object.values(value)) {
        const found = findString(child, key, depth + 1);
        if (found) return found;
    }
    return null;
}

// Google answered and nothing was written: wrong spreadsheet, no access, bad range.
const DEFINITE_REJECTION = /\b(PERMISSION_DENIED|NOT_FOUND|INVALID_ARGUMENT|UNAUTHENTICATED|403|404|Unable to parse range|Requested entity was not found|insufficient authentication scopes)\b/i;

export function classifyFailure(errorText) {
    const message = String(errorText ?? '');
    const match = message.match(DEFINITE_REJECTION);
    if (match) return { status: 'rejected', error: `sheets_${match[1].toLowerCase().replace(/\W+/g, '_')}` };
    // Anything else (5xx, network, unknown) may have reached Google. Do not resend automatically.
    return { status: 'uncertain', error: 'unconfirmed_append' };
}

export async function createComposioSheets({ composio, version, requestTimeoutMs = 30_000 }) {
    const appendTool = await composio.tools.getRawComposioToolBySlug(APPEND_TOOL);
    const appendArgs = resolveArgumentNames(appendTool, ['spreadsheetId', 'range', 'values', 'valueInputOption'], ['insertDataOption']);
    const pinned = version || appendTool.version;
    if (!pinned) throw new Error('Could not determine the Google Sheets toolkit version; set COMPOSIO_GOOGLESHEETS_VERSION');
    let lookupTool = null;
    let lookupArgs = null;
    try {
        lookupTool = await composio.tools.getRawComposioToolBySlug(LOOKUP_TOOL);
        lookupArgs = resolveArgumentNames(lookupTool, ['spreadsheetId', 'query'], ['range']);
    } catch { lookupTool = null; }

    const execute = (slug, job, args) => composio.tools.execute(slug, {
        userId: job.composio_user_id,
        connectedAccountId: job.sheets_connected_account_id,
        version: pinned,
        arguments: args
    }, { signal: AbortSignal.timeout(requestTimeoutMs) });

    return {
        version: pinned,
        argumentNames: { append: appendArgs, lookup: lookupArgs },

        async append(job) {
            const args = {
                [appendArgs.spreadsheetId]: job.spreadsheet_id,
                [appendArgs.range]: `${quoteSheet(job.sheet_name)}!A1`,
                [appendArgs.values]: [job.row],
                // RAW: titles and commit messages are stored as text, never evaluated as formulas.
                [appendArgs.valueInputOption]: 'RAW'
            };
            if (appendArgs.insertDataOption) args[appendArgs.insertDataOption] = 'INSERT_ROWS';
            let response;
            try {
                response = await execute(APPEND_TOOL, job, args);
            } catch (error) {
                if (error?.name === 'ComposioToolExecutionRateLimitError') {
                    const wait = Number.isInteger(error.retryAfterSeconds) ? error.retryAfterSeconds : 60;
                    return { status: 'rate_limited', retryAfterSeconds: Math.min(Math.max(wait, 1), 3600) };
                }
                if (['ComposioConnectedAccountNotFoundError', 'ComposioToolNotFoundError', 'ComposioToolVersionRequiredError',
                    'ComposioInvalidToolArgumentsError'].includes(error?.name)) {
                    return { status: 'rejected', error: error.name.replace(/^Composio/, '').replace(/Error$/, '').toLowerCase() };
                }
                return classifyFailure(error?.message);
            }
            if (response?.successful === true) {
                return { status: 'written', range: findString(response.data, 'updatedRange') };
            }
            return classifyFailure(response?.error);
        },

        // Used by reconciliation: is a row with this event key already in the sheet?
        async lookup(job) {
            if (!lookupTool) return { status: 'unknown', reason: 'lookup_tool_unavailable' };
            const args = { [lookupArgs.spreadsheetId]: job.spreadsheet_id, [lookupArgs.query]: job.event_key };
            if (lookupArgs.range) args[lookupArgs.range] = `${quoteSheet(job.sheet_name)}!A:A`;
            let response;
            try { response = await execute(LOOKUP_TOOL, job, args); } catch { return { status: 'unknown', reason: 'lookup_failed' }; }
            if (response?.successful !== true) return { status: 'unknown', reason: 'lookup_unsuccessful' };
            const data = response.data ?? {};
            const raw = JSON.stringify(data);
            if (raw.includes(job.event_key)) return { status: 'found', detail: findString(data, 'range') ?? 'matched event key' };
            if (data.found === false || data.row === null || data.row_data === null) return { status: 'not_found' };
            // An unfamiliar response shape is not evidence of absence.
            return { status: 'unknown', reason: 'unrecognized_lookup_response' };
        }
    };
}
