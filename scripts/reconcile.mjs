// Usage: npm run reconcile [-- --requeue]
// Looks for each uncertain row's event key in column A of its sheet.
// Found -> written. Not found -> stays uncertain unless --requeue is passed.
import { Store } from '../src/store.mjs';
import { reconcile } from '../src/worker.mjs';
import { createComposio } from '../src/composio-client.mjs';
import { createComposioSheets } from '../src/composio-sheets.mjs';

const sheets = await createComposioSheets({ composio: createComposio(), version: process.env.COMPOSIO_GOOGLESHEETS_VERSION || undefined });
const store = new Store(process.env.DATABASE_PATH || 'data/migration.sqlite');
try {
    const results = await reconcile({ store, sheets, requeue: process.argv.includes('--requeue') });
    console.log(JSON.stringify(results, null, 2));
    if (results.some(r => r.outcome === 'still_uncertain')) {
        console.log('Check those rows in the sheet by hand before passing --requeue.');
    }
} finally { store.close(); }
