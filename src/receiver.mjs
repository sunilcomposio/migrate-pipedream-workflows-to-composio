import { createServer } from 'node:http';

const identifier = value => typeof value === 'string' && /^[\w.:-]{1,200}$/.test(value);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);

// Production verifier: Composio's SDK checks the webhook-id / webhook-timestamp / webhook-signature
// headers against the raw bytes and rejects deliveries older than five minutes.
export function createComposioVerifier({ composio, secret, tolerance = 300 }) {
    if (!secret) throw new Error('COMPOSIO_WEBHOOK_SECRET is required');
    return (raw, headers) => composio.triggers.parse({ body: new Uint8Array(raw), headers }, { verifySecret: secret, tolerance });
}

export async function receive({ store, verify, raw, headers, now = Date.now() }) {
    let verified;
    try {
        verified = await verify(raw, headers);
    } catch (error) {
        // Nothing unsigned is stored. A payload error can follow a valid signature, so tell them apart for operators.
        return error?.name === 'ComposioWebhookPayloadError'
            ? { code: 400, body: { status: 'unreadable_payload' } }
            : { code: 401, body: { status: 'invalid_signature' } };
    }
    const envelope = verified.rawPayload;
    if (verified.version !== 'V3' || !object(envelope)) {
        return { code: 202, body: store.quarantine(raw, 'unsupported_webhook_version', now) };
    }
    const meta = object(envelope.metadata) ? envelope.metadata : {};
    const data = object(envelope.data) ? envelope.data : {};
    if (envelope.type !== 'composio.trigger.message') {
        // e.g. composio.trigger.disabled or composio.connected_account.expired: an operator needs to act.
        const triggerId = identifier(data.id) ? data.id : identifier(meta.trigger_id) ? meta.trigger_id : null;
        return { code: 200, body: store.alert(String(envelope.type).slice(0, 100), triggerId,
            { reason: data.disabled_reason ?? data.status ?? null, connectedAccount: data.connected_account_id ?? null }, now) };
    }
    const messageId = headers['webhook-id'];
    if (!identifier(messageId)) return { code: 202, body: store.quarantine(raw, 'missing_message_id', now) };
    if (![meta.trigger_id, meta.trigger_slug, meta.connected_account_id, meta.user_id].every(identifier)) {
        return { code: 202, body: store.quarantine(raw, 'unattributed_event', now) };
    }
    const result = store.accept({
        messageId, triggerId: meta.trigger_id, triggerSlug: meta.trigger_slug,
        connectedAccountId: meta.connected_account_id, userId: meta.user_id, data
    }, raw, now);
    return { code: result.status === 'quarantined' ? 202 : 200, body: result };
}

export function createReceiver({ store, verify, maxBytes = 1024 * 1024 }) {
    if (typeof verify !== 'function') throw new Error('A webhook verifier is required');
    const server = createServer(async (req, res) => {
        const reply = (code, body) => {
            res.writeHead(code, { 'content-type': 'application/json' });
            res.end(JSON.stringify(body));
        };
        if (req.method === 'GET' && req.url === '/health') return reply(200, { status: 'ok' });
        if (req.method !== 'POST' || req.url !== '/webhooks/composio') return reply(404, { status: 'not_found' });
        try {
            let size = 0;
            const chunks = [];
            for await (const chunk of req) {
                size += chunk.length;
                if (size > maxBytes) { reply(413, { status: 'payload_too_large' }); return; }
                chunks.push(chunk);
            }
            const result = await receive({ store, verify, raw: Buffer.concat(chunks), headers: req.headers });
            reply(result.code, result.body);
        } catch {
            // A persistence failure must make Composio retry, not look like an acknowledgment.
            reply(503, { status: 'temporarily_unavailable' });
        }
    });
    server.requestTimeout = 15_000;
    server.headersTimeout = 10_000;
    return server;
}
