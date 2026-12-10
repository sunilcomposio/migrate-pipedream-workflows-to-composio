import { Store } from './store.mjs';
import { createReceiver, createComposioVerifier } from './receiver.mjs';
import { createComposio } from './composio-client.mjs';

const store = new Store(process.env.DATABASE_PATH || 'data/migration.sqlite');
const verify = createComposioVerifier({ composio: createComposio(), secret: process.env.COMPOSIO_WEBHOOK_SECRET });
const server = createReceiver({ store, verify });
const port = Number(process.env.PORT || 3407);
server.listen(port, '127.0.0.1', () => console.log(`Receiver: http://127.0.0.1:${port}/webhooks/composio`));
for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, () => server.close(() => { store.close(); process.exit(0); }));
}
