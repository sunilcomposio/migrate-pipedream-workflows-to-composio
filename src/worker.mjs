const rangeFor = sheet => new RegExp(`^(?:'${sheet.replaceAll("'", "''").replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}'|${sheet.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})!`);

export function normalizeResult(result, job) {
    if (result?.status === 'written' && (result.range === null || result.range === undefined ||
        (typeof result.range === 'string' && rangeFor(job.sheet_name).test(result.range)))) {
        return { status: 'written', range: result.range ?? null };
    }
    if (result?.status === 'rate_limited' && Number.isInteger(result.retryAfterSeconds) &&
        result.retryAfterSeconds >= 1 && result.retryAfterSeconds <= 86_400) return result;
    if (result?.status === 'rejected' && typeof result.error === 'string' && /^[\w-]{1,100}$/.test(result.error)) return result;
    // Includes a success that reports a range in another sheet: investigate, do not resend.
    return { status: 'uncertain', error: result?.error && /^[\w-]{1,100}$/.test(result.error) ? result.error : 'unconfirmed_append' };
}

export async function runOnce({ store, sheets, now = Date.now, timeoutMs = 60_000, leaseMs = 120_000 }) {
    if (leaseMs <= timeoutMs) throw new Error('The lease must outlast the request timeout');
    const job = store.claim(now(), leaseMs);
    if (!job) return null;
    let timer;
    let result;
    try {
        // A timeout does not prove the append was cancelled. Google may still write the row.
        const response = await Promise.race([
            Promise.resolve().then(() => sheets.append(job)),
            new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), timeoutMs); })
        ]);
        result = normalizeResult(response, job);
    } catch {
        result = { status: 'uncertain', error: 'append_failed_or_timed_out' };
    } finally {
        clearTimeout(timer);
    }
    store.finish(job, result, now());
    return { id: job.id, eventKey: job.event_key, ...result };
}

// Resolve uncertain appends by looking for the event key in column A.
// Found -> written. Not found -> stays uncertain unless requeue is explicitly allowed.
export async function reconcile({ store, sheets, requeue = false, now = Date.now }) {
    const results = [];
    for (const job of store.uncertain()) {
        const lookup = await sheets.lookup(job);
        if (lookup.status === 'found') {
            store.resolveUncertain(job.id, 'written', lookup.detail ?? null, now());
            results.push({ id: job.id, eventKey: job.event_key, outcome: 'written' });
        } else if (lookup.status === 'not_found' && requeue) {
            store.resolveUncertain(job.id, 'pending', null, now());
            results.push({ id: job.id, eventKey: job.event_key, outcome: 'requeued' });
        } else {
            results.push({ id: job.id, eventKey: job.event_key, outcome: 'still_uncertain', lookup: lookup.status, reason: lookup.reason });
        }
    }
    return results;
}
