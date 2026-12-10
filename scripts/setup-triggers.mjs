// Usage:
//   npm run setup-triggers -- --webhook-url https://<tunnel>/webhooks/composio
//       registers the project webhook subscription (prints the signing secret once)
//   npm run setup-triggers -- --user <composioUserId> --repo owner/name --github-account ca_...
//       creates the three GitHub trigger instances and prints their IDs for routes.local.json
import { parseArgs } from 'node:util';
import { createComposio } from '../src/composio-client.mjs';
import { SUPPORTED_TRIGGERS } from '../src/normalize.mjs';

const { values } = parseArgs({ options: {
    'webhook-url': { type: 'string' }, user: { type: 'string' }, repo: { type: 'string' }, 'github-account': { type: 'string' }
} });
const composio = createComposio();

if (values['webhook-url']) {
    if (!/^https:\/\//.test(values['webhook-url'])) throw new Error('The webhook URL must be HTTPS');
    const subscription = await composio.triggers.setWebhookSubscription({
        webhookUrl: values['webhook-url'], version: 'V3',
        // Event types the SDK knows. The receiver also records other notices (e.g. composio.trigger.disabled) as alerts.
        enabledEvents: ['composio.trigger.message', 'composio.connected_account.expired']
    });
    console.log(JSON.stringify({ subscription: subscription.id, webhookUrl: subscription.webhookUrl, version: subscription.version,
        enabledEvents: subscription.enabledEvents }, null, 2));
    if (subscription.secret) console.log(`\nAdd to .env (shown once):\nCOMPOSIO_WEBHOOK_SECRET=${subscription.secret}`);
}

if (values.user || values.repo || values['github-account']) {
    if (!values.user || !values.repo || !values['github-account']) throw new Error('--user, --repo and --github-account are all required');
    const [owner, repo] = values.repo.split('/');
    if (!owner || !repo) throw new Error('--repo must be owner/name');
    const triggers = {};
    for (const slug of SUPPORTED_TRIGGERS) {
        const created = await composio.triggers.create(values.user, slug, {
            connectedAccountId: values['github-account'], triggerConfig: { owner, repo }
        });
        triggers[slug] = created.triggerId;
    }
    console.log(JSON.stringify({ triggers }, null, 2));
    console.log('Copy these into the route\'s "triggers" object, then run npm run routes -- routes.local.json');
}

if (!values['webhook-url'] && !values.user) console.log('Nothing to do. See the usage comment at the top of this script.');
