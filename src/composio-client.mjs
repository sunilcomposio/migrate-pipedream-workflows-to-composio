import { Composio } from '@composio/core';

export function createComposio({ apiKey = process.env.COMPOSIO_API_KEY } = {}) {
    if (!apiKey) throw new Error('COMPOSIO_API_KEY is required');
    // Anonymous SDK analytics off: this backend handles customer data.
    return new Composio({ apiKey, allowTracking: false });
}
