import assert from 'node:assert/strict';
import { test } from 'node:test';

import { describeFailure, type Failure, failureFromUpstream } from '../src/failure.js';

const CONTEXT = { toolName: 'ps_realized_savings_summary', cacheTtlSeconds: 300, callTimeoutSeconds: 50, requestsSent: 0 };
const AFTER_TWO_REQUESTS = { ...CONTEXT, cacheTtlSeconds: 90, requestsSent: 2 };
const asIs = (text: string): string => text;

test('an RFC 9457 problem keeps its code and detail', () => {
    assert.deepEqual(
        failureFromUpstream(
            {
                effect: 'read',
                status: 422,
                retryAfterSeconds: 0,
                body: {
                    type: 'about:blank',
                    title: 'Unprocessable',
                    status: 422,
                    code: 'partial_month_range',
                    retryable: false,
                    detail: 'Use startDate 2026-04-01.',
                },
            },
            asIs,
        ),
        { kind: 'rejected', status: 422, code: 'partial_month_range', detail: 'Use startDate 2026-04-01.', retryable: false },
    );
});

test('field errors are joined into the detail', () => {
    assert.deepEqual(
        failureFromUpstream(
            {
                effect: 'read',
                status: 400,
                retryAfterSeconds: 0,
                body: {
                    message: 'Invalid request',
                    error: { field: 'from', message: 'cannot be in the future' },
                    errors: [{ field: 'to', message: 'must be UTC' }],
                },
            },
            asIs,
        ),
        { kind: 'rejected', status: 400, code: null, detail: 'Invalid request. from: cannot be in the future. to: must be UTC', retryable: null },
    );
});

test('a plain body with a string error keeps both strings', () => {
    assert.deepEqual(
        failureFromUpstream({ effect: 'read', status: 400, retryAfterSeconds: 0, body: { message: 'Bad request', error: 'invalid sort field' } }, asIs),
        { kind: 'rejected', status: 400, code: null, detail: 'Bad request. invalid sort field', retryable: null },
    );
});

test('the detail is scrubbed before it is cut to 600 characters', () => {
    const scrub = (text: string): string => text.replaceAll('hunter2-secret', '[redacted]');
    assert.deepEqual(
        failureFromUpstream({ effect: 'read', status: 400, retryAfterSeconds: 0, body: { message: `${'x'.repeat(590)} hunter2-secret` } }, scrub),
        { kind: 'rejected', status: 400, code: null, detail: `${'x'.repeat(590)} [redacted`, retryable: null },
    );
});

test('status classes map to their kinds', () => {
    const at = (status: number, body: unknown = null, effect: 'read' | 'write' = 'read'): Failure =>
        failureFromUpstream({ effect, status, body, retryAfterSeconds: 17 }, asIs);
    assert.deepEqual(at(401), { kind: 'credentials_rejected' });
    assert.deepEqual(at(403, null, 'write'), { kind: 'forbidden', effect: 'write' });
    assert.deepEqual(at(404, { message: 'Cluster not found' }), { kind: 'not_found', what: 'Cluster not found', hint: null });
    assert.deepEqual(at(429), { kind: 'throttled', retryInSeconds: 17 });
    assert.deepEqual(at(503, { code: 'unavailable', retryable: false }), { kind: 'unavailable', status: 503, retryable: false });
    assert.deepEqual(at(502, '<html>'), { kind: 'unavailable', status: 502, retryable: true });
    assert.deepEqual(at(409, { message: 'Conflict' }), { kind: 'unavailable', status: 409, retryable: false });
    assert.deepEqual(at(409, { code: 'busy', retryable: true }), { kind: 'unavailable', status: 409, retryable: true });
    assert.deepEqual(at(408), { kind: 'unavailable', status: 408, retryable: true });
});

test('describeFailure tells the model what to do next', () => {
    assert.equal(
        describeFailure(
            {
                kind: 'rejected',
                status: 422,
                code: 'partial_month_range',
                detail: 'Use startDate 2026-04-01 and endDate 2026-12-01 instead.',
                retryable: false,
            },
            CONTEXT,
        ),
        'PerfectScale rejected the request (422 partial_month_range): Use startDate 2026-04-01 and endDate 2026-12-01 instead. Call ps_realized_savings_summary again with start_date and end_date set to that range.',
    );
    assert.equal(
        describeFailure({ kind: 'rate_limited', retryInSeconds: 41, limit: 10 }, CONTEXT),
        'PerfectScale rate limit reached (the documented default of 10 requests per minute, shared by every tool on this server). The next request is possible in 41 seconds. Nothing was sent. Responses are cached for up to 5 minutes, so repeating a call made in that time is normally still free.',
    );
    assert.equal(
        describeFailure({ kind: 'rate_limited', retryInSeconds: 1, limit: 30 }, AFTER_TWO_REQUESTS),
        'PerfectScale rate limit reached (30 requests per minute, shared by every tool on this server). The next request is possible in 1 second. This call stopped after 2 requests, and its next one was not sent. Responses are cached for up to 90 seconds, so repeating a call made in that time is normally still free.',
    );
    assert.equal(
        describeFailure({ kind: 'not_found', what: 'PerfectScale has no cluster named "x"', hint: 'Known clusters: a (1)' }, CONTEXT),
        'Not found: PerfectScale has no cluster named "x". Known clusters: a (1).',
    );
    assert.equal(
        describeFailure({ kind: 'unexpected_response', operation: 'GET /clusters', where: '$.data' }, CONTEXT),
        'PerfectScale answered GET /clusters in a shape this server does not understand (at $.data). The server needs an update. Do not retry.',
    );
    assert.equal(
        describeFailure({ kind: 'throttled', retryInSeconds: 60 }, CONTEXT),
        'PerfectScale refused a request with HTTP 429, so its rate limit is reached. The next request is possible in 60 seconds. Responses are cached for up to 5 minutes, so repeating a call made in that time is normally still free.',
    );
    assert.equal(
        describeFailure({ kind: 'rejected', status: 400, code: 'busy', detail: 'Try later', retryable: true }, CONTEXT),
        'PerfectScale rejected the request (400 busy): Try later. PerfectScale marks this as retryable, so the same call may succeed later. A retry costs an API request.',
    );
    assert.equal(
        describeFailure({ kind: 'rejected', status: 400, code: null, detail: '', retryable: null }, CONTEXT),
        'PerfectScale rejected the request (400). Correct the arguments and call ps_realized_savings_summary again.',
    );
    assert.equal(
        describeFailure({ kind: 'not_processed', what: 'unevictable-pods snapshot', code: null, detail: '', retryable: false }, CONTEXT),
        'PerfectScale could not process the unevictable-pods snapshot (422). The arguments are not the cause, and retrying the same call is unlikely to help.',
    );
    assert.equal(
        describeFailure({ kind: 'unavailable', status: null, retryable: false }, CONTEXT),
        'The call to PerfectScale failed or timed out, or this server failed while handling it. Retrying the same call is unlikely to help.',
    );
    assert.match(describeFailure({ kind: 'credentials_rejected' }, CONTEXT), /PERFECTSCALE_CLIENT_ID and PERFECTSCALE_CLIENT_SECRET/);
    assert.match(describeFailure({ kind: 'forbidden', effect: 'write' }, CONTEXT), /Read Only/);
    assert.match(describeFailure({ kind: 'not_ready', what: 'unevictable-pods snapshot' }, CONTEXT), /still processing the unevictable-pods snapshot/);
    assert.equal(describeFailure({ kind: 'usage', message: 'Pass cluster.' }, CONTEXT), 'Pass cluster.');
});

test('a call that reached its time limit says whether a change may have happened', () => {
    assert.equal(
        describeFailure({ kind: 'timed_out', sent: true, effect: 'read' }, CONTEXT),
        'This call reached its time limit of 50 seconds before PerfectScale answered. One retry later may succeed, and it costs at least one API request. Responses are cached for up to 5 minutes, so repeating a call made in that time is normally still free.',
    );
    assert.equal(
        describeFailure({ kind: 'timed_out', sent: true, effect: 'write' }, CONTEXT),
        'This call reached its time limit of 50 seconds before PerfectScale answered. The change was sent and may have taken effect. Check its result with a read tool before you try it again.',
    );
    assert.match(describeFailure({ kind: 'timed_out', sent: false, effect: 'write' }, CONTEXT), /One retry later may succeed/);
});
