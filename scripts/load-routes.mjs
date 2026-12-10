// Usage: npm run routes -- routes.local.json
import { readFileSync } from 'node:fs';
import { Store } from '../src/store.mjs';

const routes = JSON.parse(readFileSync(process.argv[2] || 'routes.local.json', 'utf8'));
if (!Array.isArray(routes) || !routes.length) throw new Error('Expected a non-empty array of routes');
const store = new Store(process.env.DATABASE_PATH || 'data/migration.sqlite');
try {
    for (const route of routes) store.addRoute(route);
    console.log(`Loaded ${routes.length} customer route(s)`);
} finally { store.close(); }
