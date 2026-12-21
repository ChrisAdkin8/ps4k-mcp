import assert from 'node:assert/strict';
import { test } from 'node:test';

import { describeFailure, type Failure, failureFromUpstream } from '../src/failure.js';

const CONTEXT = { toolName: 'ps_realized_savings_summary', cacheTtlSeconds: 300 };
const asIs = (text: string): string => text;

test('an RFC 9457 problem keeps its code and detail', () => {
    assert.deepEqual(
        failureFromUpstream({
            effect: 'read',
            status: 422,
            retryAfterSeconds: null,
            body: { type: 'about:blank', title: 'Unprocessable', status: 422, code: 'partial_month_range', retryable: false, detail: 'Use startDate 2026-04-01.' },
        }, asIs),
        { kind: 'rejected', status: 422, code: 'partial_month_range', detail: 'Use startDate 2026-04-01.' },
    );
});

test('field errors are joined into the detail', () => {
    assert.deepEqual(
        failureFromUpstream({
            effect: 'read',
            status: 400,
            retryAfterSeconds: null,
            body: { message: 'Invalid request', error: { field: 'from', message: 'cannot be in the future' }, errors: [{ field: 'to', message: 'must be UTC' }] },
        }, asIs),
        { kind: 'rejected', status: 400, code: null, detail: 'Invalid request. from: cannot be in the future. to: must be UTC' },
    );
});

test('a plain body with a string error keeps both strings', () => {
    assert.deepEqual(
        failureFromUpstream({ effect: 'read', status: 400, retryAfterSeconds: null, body: { message: 'Bad request', error: 'invalid sort field' } }, asIs),
        { kind: 'rejected', status: 400, code: null, detail: 'Bad request. invalid sort field' },
    );
});

test('the detail is scrubbed before it is cut to 600 characters', () => {
    const scrub = (text: string): string => text.replaceAll('hunter2-secret', '[redacted]');
    assert.deepEqual(
        failureFromUpstream({ effect: 'read', status: 400, retryAfterSeconds: null, body: { message: `${'x'.repeat(590)} hunter2-secret` } }, scrub),
        { kind: 'rejected', status: 400, code: null, detail: `${'x'.repeat(590)} [redacted` },
    );
});

test('status classes map to their kinds', () => {
    const at = (status: number, body: unknown = null, effect: 'read' | 'write' = 'read'): Failure =>
        failureFromUpstream({ effect, status, body, retryAfterSeconds: status === 429 ? 17 : null }, asIs);
    assert.deepEqual(at(401), { kind: 'credentials_rejected' });
    assert.deepEqual(at(403, null, 'write'), { kind: 'forbidden', effect: 'write' });
    assert.deepEqual(at(404, { message: 'Cluster not found' }), { kind: 'not_found', what: 'Cluster not found', hint: null });
    assert.deepEqual(at(429), { kind: 'rate_limited', retryInSeconds: 17 });
    assert.deepEqual(at(503, { code: 'unavailable', retryable: false }), { kind: 'unavailable', status: 503, retryable: false });
    assert.deepEqual(at(502, '<html>'), { kind: 'unavailable', status: 502, retryable: true });
});

test('describeFailure tells the model what to do next', () => {
    assert.equal(
        describeFailure({ kind: 'rejected', status: 422, code: 'partial_month_range', detail: 'Use startDate 2026-04-01 and endDate 2026-12-01 instead.' }, CONTEXT),
        'PerfectScale rejected the request (422 partial_month_range): Use startDate 2026-04-01 and endDate 2026-12-01 instead. Call ps_realized_savings_summary again with start_date and end_date set to that range.',
    );
    assert.equal(
        describeFailure({ kind: 'rate_limited', retryInSeconds: 41 }, CONTEXT),
        'PerfectScale rate limit reached (10 requests per minute, shared by every tool on this server). The next request is possible in 41 seconds. Nothing was sent. Results fetched in the last 5 minutes are cached, so repeating an earlier call or following a next_cursor is still free.',
    );
    assert.equal(
        describeFailure({ kind: 'not_found', what: 'PerfectScale has no cluster named "x"', hint: 'Known clusters: a (1)' }, CONTEXT),
        'Not found: PerfectScale has no cluster named "x". Known clusters: a (1).',
    );
    assert.equal(
        describeFailure({ kind: 'unexpected_response', operation: 'GET /clusters', where: '$.data' }, CONTEXT),
        'PerfectScale answered GET /clusters in a shape this server does not understand (at $.data). The server needs an update. Do not retry.',
    );
    assert.match(describeFailure({ kind: 'credentials_rejected' }, CONTEXT), /PERFECTSCALE_CLIENT_ID and PERFECTSCALE_CLIENT_SECRET/);
    assert.match(describeFailure({ kind: 'forbidden', effect: 'write' }, CONTEXT), /Read Only/);
    assert.match(describeFailure({ kind: 'not_ready', what: 'unevictable-pods snapshot' }, CONTEXT), /still processing the unevictable-pods snapshot/);
    assert.equal(describeFailure({ kind: 'usage', message: 'Pass cluster.' }, CONTEXT), 'Pass cluster.');
});
