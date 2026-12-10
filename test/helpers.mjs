import { readFileSync } from 'node:fs';
import { createHmac } from 'node:crypto';
import { Composio } from '@composio/core';
import { createComposioVerifier } from '../src/receiver.mjs';

const load = name => JSON.parse(readFileSync(new URL(`../fixtures/${name}`, import.meta.url), 'utf8'));
export const route = load('routes.synthetic.json')[0];
export const commitEvent = () => structuredClone(load('commit-event.synthetic.json'));
export const issueCreated = () => structuredClone(load('issue-created.synthetic.json'));
export const triggerDisabled = () => structuredClone(load('trigger-disabled.synthetic.json'));
export const checkpoint = () => structuredClone(load('checkpoint.synthetic.json'));

export function issueUpdated({ state = 'closed', updatedAt = '2026-12-01T11:30:00Z', title } = {}) {
    const event = issueCreated();
    event.id = `msg_demo_issue_${updatedAt}`;
    Object.assign(event.metadata, { trigger_slug: 'GITHUB_ISSUE_UPDATED_TRIGGER', trigger_id: route.triggers.GITHUB_ISSUE_UPDATED_TRIGGER });
    Object.assign(event.data, { state, updated_at: updatedAt, ...(title ? { title } : {}) });
    return event;
}

export function commit(sha, message = 'Synthetic commit') {
    const event = commitEvent();
    event.id = `msg_commit_${sha.slice(0, 8)}`;
    Object.assign(event.data, { id: sha, message, url: `https://github.com/${route.repo}/commit/${sha}` });
    return event;
}

// Signs exactly like Composio: HMAC-SHA256 over "<webhook-id>.<webhook-timestamp>.<raw body>", base64, "v1," prefix.
export const webhookSecret = 'synthetic-fixture-webhook-secret';
export function signed(envelope, { messageId = envelope.id, secret = webhookSecret, ageSeconds = 0, headers = {} } = {}) {
    const raw = Buffer.from(JSON.stringify(envelope));
    const timestamp = String(Math.floor(Date.now() / 1000) - ageSeconds);
    const signature = createHmac('sha256', secret).update(`${messageId}.${timestamp}.`).update(raw).digest('base64');
    return {
        raw,
        headers: { 'webhook-id': messageId, 'webhook-timestamp': timestamp, 'webhook-signature': `v1,${signature}`,
            'x-composio-webhook-version': 'V3', 'content-type': 'application/json', ...headers }
    };
}

// The real SDK verifier; the API key is a placeholder because verification is local.
export const verify = createComposioVerifier({
    composio: new Composio({ apiKey: 'offline-placeholder-key', allowTracking: false }), secret: webhookSecret
});
