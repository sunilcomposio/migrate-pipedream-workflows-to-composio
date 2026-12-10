// Usage: npm run import-checkpoint -- data/checkpoint.json
// Stop the worker first. Records rows Pipedream already wrote; makes no Composio calls.
import { readFileSync } from 'node:fs';
import { Store } from '../src/store.mjs';
import { importConfirmedRows } from '../src/checkpoint.mjs';

const store = new Store(process.env.DATABASE_PATH || 'data/migration.sqlite');
try {
    console.log(JSON.stringify(importConfirmedRows(store, JSON.parse(readFileSync(process.argv[2], 'utf8'))), null, 2));
} finally { store.close(); }
