// Ports the Pipedream `transform_push` and `format_issue` code steps.
// Each Composio trigger event becomes one sheet row with a stable event key in column A,
// so a row can be found again during reconciliation and cutover.

export const COMMIT = 'GITHUB_COMMIT_EVENT';
export const ISSUE_CREATED = 'GITHUB_ISSUE_CREATED_TRIGGER';
export const ISSUE_UPDATED = 'GITHUB_ISSUE_UPDATED_TRIGGER';
export const SUPPORTED_TRIGGERS = [COMMIT, ISSUE_CREATED, ISSUE_UPDATED];

export const COMMIT_HEADERS = ['Event key', 'Repository', 'Commit', 'Author', 'Message', 'Committed at', 'URL'];
export const ISSUE_HEADERS = ['Event key', 'Repository', 'Issue #', 'Event', 'Title', 'State', 'Author', 'Labels', 'URL', 'Updated at'];

const object = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const text = (v, max = 1024) => typeof v === 'string' && v.length <= max ? v : null;
const first = (...values) => values.find(v => v !== undefined && v !== null);
const isoSeconds = v => {
    if (typeof v !== 'string' || !Number.isFinite(Date.parse(v))) return null;
    return new Date(v).toISOString().replace('.000Z', 'Z');
};
const login = v => text(typeof v === 'string' ? v : first(v?.login, v?.name, v?.username), 200);

// Trigger payload shapes vary by trigger version, so accept the documented field names and
// their common alternates, and refuse anything we cannot map instead of guessing.
export function normalizeCommit(data, route) {
    const sha = first(data.id, data.sha, data.commit_id, data.commit?.sha);
    if (typeof sha !== 'string' || !/^[0-9a-f]{7,40}$/i.test(sha)) return { error: 'unrecognized_commit_payload' };
    const repo = first(data.repository?.full_name, data.repository_full_name, data.repo);
    if (repo !== undefined && repo !== route.repo_full_name) return { error: 'repository_mismatch' };
    const message = text(first(data.message, data.commit?.message), 65_536) ?? '';
    const author = login(first(data.author, data.author_name, data.commit?.author)) ?? '';
    const committedAt = isoSeconds(first(data.timestamp, data.committed_at, data.commit?.author?.date)) ?? '';
    const url = text(first(data.url, data.html_url), 2048) ?? '';
    const eventKey = `commit:${route.repo_full_name}@${sha.toLowerCase()}`;
    return {
        kind: 'commit', eventKey,
        snapshot: { sha: sha.toLowerCase(), author, message: message.split('\n')[0].slice(0, 500), committedAt, url },
        row: [eventKey, route.repo_full_name, sha.toLowerCase(), author, message.split('\n')[0].slice(0, 500), committedAt, url]
    };
}

export function normalizeIssue(data, route, triggerSlug) {
    const issue = object(data.issue) ? data.issue : data;
    const number = first(issue.number, issue.issue_number);
    const title = text(issue.title);
    const state = typeof issue.state === 'string' ? issue.state.toLowerCase() : null;
    const updatedAt = isoSeconds(first(issue.updated_at, issue.updatedAt));
    if (!Number.isSafeInteger(number) || number < 1 || title === null || !['open', 'closed'].includes(state) || !updatedAt) {
        return { error: 'unrecognized_issue_payload' };
    }
    if (issue.pull_request) return { error: 'pull_request_not_issue' };
    const repo = first(data.repository?.full_name, issue.repository?.full_name, data.repository_full_name);
    if (repo !== undefined && repo !== route.repo_full_name) return { error: 'repository_mismatch' };
    const labels = Array.isArray(issue.labels)
        ? issue.labels.map(l => typeof l === 'string' ? l : l?.name).filter(l => typeof l === 'string').join(', ') : '';
    const author = login(first(issue.user, issue.creator, issue.author)) ?? '';
    const url = text(first(issue.html_url, issue.url), 2048) ?? '';
    const event = triggerSlug === ISSUE_CREATED ? 'created' : 'updated';
    const eventKey = `issue:${route.repo_full_name}#${number}@${updatedAt}`;
    return {
        kind: 'issue', eventKey,
        snapshot: { number, title, state, author, labels, url, updatedAt: Date.parse(updatedAt) },
        row: [eventKey, route.repo_full_name, number, event, title, state, author, labels, url, updatedAt]
    };
}

export function normalizeEvent(triggerSlug, data, route) {
    if (!object(data)) return { error: 'missing_payload' };
    if (triggerSlug === COMMIT) return normalizeCommit(data, route);
    if (triggerSlug === ISSUE_CREATED || triggerSlug === ISSUE_UPDATED) return normalizeIssue(data, route, triggerSlug);
    return { error: 'unsupported_trigger' };
}
