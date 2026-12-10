// Prints what the live Composio project exposes for this migration, so you can confirm
// argument names, toolkit versions and trigger payload fields before sending real data.
import { createComposio } from '../src/composio-client.mjs';
import { APPEND_TOOL, LOOKUP_TOOL, resolveArgumentNames } from '../src/composio-sheets.mjs';
import { SUPPORTED_TRIGGERS } from '../src/normalize.mjs';

const composio = createComposio();
for (const [slug, wanted, optional] of [[APPEND_TOOL, ['spreadsheetId', 'range', 'values', 'valueInputOption'], ['insertDataOption']],
    [LOOKUP_TOOL, ['spreadsheetId', 'query'], ['range']]]) {
    try {
        const tool = await composio.tools.getRawComposioToolBySlug(slug);
        let mapping;
        try { mapping = resolveArgumentNames(tool, wanted, optional); } catch (error) { mapping = { error: error.message }; }
        console.log(JSON.stringify({ tool: slug, version: tool.version, arguments: Object.keys(tool.inputParameters?.properties ?? {}),
            required: tool.inputParameters?.required ?? [], resolved: mapping }, null, 2));
    } catch (error) {
        console.log(JSON.stringify({ tool: slug, error: error.message }));
    }
}
for (const slug of SUPPORTED_TRIGGERS) {
    try {
        const type = await composio.triggers.getType(slug);
        console.log(JSON.stringify({ trigger: slug, config: type.config, payloadFields: Object.keys(type.payload?.properties ?? {}) }, null, 2));
    } catch (error) {
        console.log(JSON.stringify({ trigger: slug, error: error.message }));
    }
}
console.log('Compare payloadFields with src/normalize.mjs before enabling the routes.');
