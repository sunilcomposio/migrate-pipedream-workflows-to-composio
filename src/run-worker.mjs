import { setTimeout as delay } from 'node:timers/promises';
import { Store } from './store.mjs';
import { runOnce } from './worker.mjs';
import { createComposio } from './composio-client.mjs';
import { createComposioSheets } from './composio-sheets.mjs';

const sheets = await createComposioSheets({
    composio: createComposio(), version: process.env.COMPOSIO_GOOGLESHEETS_VERSION || undefined
});
console.log(JSON.stringify({ worker: 'started', googlesheetsVersion: sheets.version, argumentNames: sheets.argumentNames }));
const store = new Store(process.env.DATABASE_PATH || 'data/migration.sqlite');
let running = true;
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { running = false; });
try {
    do {
        const result = await runOnce({ store, sheets });
        if (result) console.log(JSON.stringify(result));
        if (process.argv.includes('--once')) break;
        if (running && !result) await delay(1000);
    } while (running);
} finally {
    store.close();
}
