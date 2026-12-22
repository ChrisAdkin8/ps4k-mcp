import assert from 'node:assert/strict';
import { test } from 'node:test';

import { admit, type Budget, initialBudget, observe, parseRateHeaders, type RateHeaders, type Reset, viewBudget } from '../src/perfectscale/rate.js';

const NOW = 1_800_000_000_000;
const NONE: RateHeaders = { limit: null, remaining: null, reset: null, retryAfterMs: null };

/** The reset an epoch header names. */
function at(ms: number): Reset {
    return { earliestMs: ms, latestMs: ms };
}

/** A budget in window 3 with two requests in flight, so every test shows what happens to both. */
function budgetOf(remaining: number, resetAtMs: number): Budget {
    return { limit: 10, remaining, resetAtMs, window: 3, inFlight: 2 };
}

function headers(values: Record<string, string>): (name: string) => string | null {
    const lower = new Map(Object.entries(values).map(([key, value]) => [key.toLowerCase(), value]));
    return (name) => lower.get(name.toLowerCase()) ?? null;
}

test('admit reserves a slot and counts the request as in flight, then waits for a near window, then rejects a far one', () => {
    assert.deepEqual(admit(budgetOf(2, NOW + 40_000), NOW, 30_000), {
        kind: 'send',
        budget: { limit: 10, remaining: 1, resetAtMs: NOW + 40_000, window: 3, inFlight: 3 },
    });
    assert.deepEqual(admit(budgetOf(0, NOW + 20_000), NOW, 30_000), { kind: 'wait', ms: 20_250 });
    assert.deepEqual(admit(budgetOf(0, NOW + 40_000), NOW, 30_000), { kind: 'reject', retryInSeconds: 41 });
    assert.deepEqual(admit(budgetOf(0, NOW + 20_000), NOW, 20_249), { kind: 'reject', retryInSeconds: 21 });
});

test('admit opens the next window once the old one has passed', () => {
    assert.deepEqual(admit(budgetOf(0, NOW - 1), NOW, 0), {
        kind: 'send',
        budget: { limit: 10, remaining: 9, resetAtMs: NOW + 60_000, window: 4, inFlight: 3 },
    });
});

test('parseRateHeaders reads an epoch reset as an instant, a countdown as the interval the answer took, and both header families', () => {
    const SENT = NOW - 4_000;
    assert.deepEqual(
        parseRateHeaders(headers({ 'RateLimit-Limit': '10', 'RateLimit-Remaining': '7', 'RateLimit-Reset': String(NOW / 1000 + 30) }), SENT, NOW),
        { limit: 10, remaining: 7, reset: { earliestMs: NOW + 30_000, latestMs: NOW + 30_000 }, retryAfterMs: null },
    );
    assert.deepEqual(parseRateHeaders(headers({ 'RateLimit-Reset': '12' }), SENT, NOW), {
        limit: null,
        remaining: null,
        reset: { earliestMs: NOW + 8_000, latestMs: NOW + 12_000 },
        retryAfterMs: null,
    });
    assert.deepEqual(
        parseRateHeaders(headers({ 'X-RateLimit-Limit-Minute': '10', 'X-RateLimit-Remaining-Minute': '3', 'RateLimit-Remaining': '5' }), SENT, NOW),
        { limit: 10, remaining: 3, reset: null, retryAfterMs: null },
    );
});

test('parseRateHeaders reads Retry-After as seconds or a date and ignores garbage', () => {
    assert.equal(parseRateHeaders(headers({ 'Retry-After': '41' }), NOW, NOW).retryAfterMs, 41_000);
    assert.equal(parseRateHeaders(headers({ 'Retry-After': new Date(NOW + 9_000).toUTCString() }), NOW, NOW).retryAfterMs, 9_000);
    assert.deepEqual(parseRateHeaders(headers({ 'Retry-After': 'soon', 'RateLimit-Remaining': 'x' }), NOW, NOW), NONE);
});

test('observe settles the request and takes the lower count within a window, after subtracting what is still in flight', () => {
    const budget = budgetOf(4, NOW + 30_000);
    const answer = (headers: Partial<RateHeaders>) => observe(budget, { window: 3, limited: false, headers: { ...NONE, ...headers } }, NOW);
    assert.deepEqual(answer({ limit: 10, remaining: 6, reset: at(NOW + 30_000) }), { ...budget, inFlight: 1 });
    assert.deepEqual(answer({ limit: 10, remaining: 3 }), { ...budget, remaining: 2, inFlight: 1 });
    assert.deepEqual(answer({ limit: 5, remaining: 3, reset: at(NOW + 20_000) }), { limit: 5, remaining: 2, resetAtMs: NOW + 20_000, window: 3, inFlight: 1 });
    assert.deepEqual(answer({}), { ...budget, inFlight: 1 });
    assert.deepEqual(answer({ retryAfterMs: 12_000 }), { ...budget, inFlight: 1 }, 'Retry-After closes the budget on a 429 only');
});

test('a count taken with a later gateway reset starts a window and leaves room for the requests still in flight', () => {
    let budget = initialBudget(NOW);
    for (let i = 0; i < 10; i++) {
        const admission = admit(budget, NOW, 30_000);
        assert.equal(admission.kind, 'send');
        if (admission.kind === 'send') budget = admission.budget;
    }
    assert.deepEqual(budget, { limit: 10, remaining: 0, resetAtMs: NOW + 60_000, window: 0, inFlight: 10 });

    const first = { limit: 10, remaining: 8, reset: at(NOW + 62_000), retryAfterMs: null };
    const adopted = observe(budget, { window: 0, limited: false, headers: first }, NOW + 3_000);
    assert.deepEqual(adopted, { limit: 10, remaining: 0, resetAtMs: NOW + 62_000, window: 1, inFlight: 9 });
    assert.deepEqual(admit(adopted, NOW + 3_000, 30_000), { kind: 'reject', retryInSeconds: 60 });

    const alone = observe(budgetOf(0, NOW + 60_000), { window: 3, limited: false, headers: { ...NONE, remaining: 8, reset: at(NOW + 62_000) } }, NOW);
    assert.deepEqual(alone, { limit: 10, remaining: 7, resetAtMs: NOW + 62_000, window: 4, inFlight: 1 });
});

test('a countdown reset opens a window by its early end only, so an answer that was merely slow stays in the window it was sent in', () => {
    const budget = budgetOf(0, NOW + 60_000);
    const answer = (countdown: string, sentAtMs: number, nowMs: number) =>
        observe(
            budget,
            { window: 3, limited: false, headers: parseRateHeaders(headers({ 'RateLimit-Remaining': '8', 'RateLimit-Reset': countdown }), sentAtMs, nowMs) },
            nowMs,
        );

    assert.deepEqual(answer('59', NOW, NOW + 3_000), { ...budget, inFlight: 1 }, 'sent with 59 s left, arrived 3 s later');
    assert.deepEqual(
        answer('59', NOW + 2_001, NOW + 5_000),
        { limit: 10, remaining: 7, resetAtMs: NOW + 64_000, window: 4, inFlight: 1 },
        'sent after the reset the budget holds could have been counted',
    );
});

test('inside a window an answer never raises the count, and moves the reset only into the range it names', () => {
    const budget = budgetOf(4, NOW + 30_000);
    const answer = (reset: Reset) => observe(budget, { window: 3, limited: false, headers: { ...NONE, remaining: 9, reset } }, NOW);
    const sameWindow = (resetAtMs: number) => ({ ...budget, resetAtMs, inFlight: 1 });

    assert.deepEqual(answer({ earliestMs: NOW + 28_000, latestMs: NOW + 33_000 }), sameWindow(NOW + 30_000), 'the reset the budget holds is in range');
    assert.deepEqual(answer({ earliestMs: NOW + 20_000, latestMs: NOW + 25_000 }), sameWindow(NOW + 25_000), 'the window ends earlier than the budget held');
    assert.deepEqual(
        answer({ earliestMs: NOW + 30_400, latestMs: NOW + 39_000 }),
        sameWindow(NOW + 30_400),
        'later by the early end, within the second a header rounds to, and not by the 8.6 s the answer took',
    );
    assert.deepEqual(answer(at(NOW + 31_000)), sameWindow(NOW + 31_000));
    assert.deepEqual(answer(at(NOW + 31_001)), { limit: 10, remaining: 8, resetAtMs: NOW + 31_001, window: 4, inFlight: 1 });
});

test('a late answer from an earlier window settles its request and changes nothing else', () => {
    let budget = initialBudget(0);
    for (let i = 0; i < 10; i++) {
        const admission = admit(budget, 59_000, 30_000);
        if (admission.kind === 'send') budget = admission.budget;
    }
    const next = admit(budget, 60_500, 30_000);
    assert.deepEqual(next, { kind: 'send', budget: { limit: 10, remaining: 9, resetAtMs: 120_500, window: 1, inFlight: 11 } });
    if (next.kind !== 'send') return;

    const spent = parseRateHeaders(headers({ 'X-RateLimit-Remaining-Minute': '0' }), 59_000, 61_000);
    assert.deepEqual(observe(next.budget, { window: 0, limited: false, headers: spent }, 61_000), { ...next.budget, inFlight: 10 });
    const later = { ...NONE, remaining: 5, reset: at(200_000) };
    assert.deepEqual(observe(next.budget, { window: 0, limited: false, headers: later }, 61_000), { ...next.budget, inFlight: 10 });
    assert.deepEqual(observe(next.budget, { window: 1, limited: false, headers: spent }, 61_000), { ...next.budget, remaining: 0, inFlight: 10 });
});

test('a 429 closes the budget until the time the gateway names, or for 60 seconds when it names none', () => {
    const budget = budgetOf(4, NOW + 30_000);
    const limited = (headers: Partial<RateHeaders>, window = 3) => observe(budget, { window, limited: true, headers: { ...NONE, ...headers } }, NOW);
    const closedUntil = (resetAtMs: number) => ({ limit: 10, remaining: 0, resetAtMs, window: 4, inFlight: 1 });
    assert.deepEqual(limited({ retryAfterMs: 12_000 }), closedUntil(NOW + 12_000));
    assert.deepEqual(limited({ retryAfterMs: 12_000, remaining: 0, reset: at(NOW + 45_000) }), closedUntil(NOW + 12_000));
    assert.deepEqual(limited({ remaining: 0, reset: at(NOW + 45_000) }), closedUntil(NOW + 45_000));
    assert.deepEqual(
        limited({ remaining: 0, reset: { earliestMs: NOW + 41_000, latestMs: NOW + 45_000 } }),
        closedUntil(NOW + 45_000),
        'a countdown closes the budget to its late end',
    );
    assert.deepEqual(limited({ remaining: 0, reset: at(NOW - 5_000) }), closedUntil(NOW + 60_000));
    assert.deepEqual(limited({}), closedUntil(NOW + 60_000));
    assert.deepEqual(limited({}, 1), closedUntil(NOW + 60_000), 'a 429 for a request of an earlier window closes the budget too');

    const closed = limited({});
    assert.deepEqual(admit(closed, NOW + 59_000, 30_000), { kind: 'wait', ms: 1_250 });
    assert.deepEqual(observe(closed, { window: 3, limited: false, headers: { ...NONE, remaining: 9, reset: at(NOW + 200_000) } }, NOW + 5_000), {
        ...closed,
        inFlight: 0,
    });
});

test('a request that fails without an answer is no longer in flight and costs its slot', () => {
    const admission = admit(budgetOf(4, NOW + 30_000), NOW, 0);
    assert.equal(admission.kind, 'send');
    if (admission.kind !== 'send') return;
    assert.deepEqual(observe(admission.budget, { window: 3, limited: false, headers: NONE }, NOW + 100), {
        limit: 10,
        remaining: 3,
        resetAtMs: NOW + 30_000,
        window: 3,
        inFlight: 2,
    });
});

test('viewBudget reports seconds to reset and a full budget after the window', () => {
    assert.deepEqual(viewBudget(budgetOf(3, NOW + 51_200), NOW), { remaining: 3, resets_in_s: 52 });
    assert.deepEqual(viewBudget(initialBudget(NOW - 61_000), NOW), { remaining: 10, resets_in_s: 0 });
});
