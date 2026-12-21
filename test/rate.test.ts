import assert from 'node:assert/strict';
import { test } from 'node:test';

import { admit, type Budget, initialBudget, observe, parseRateHeaders, type RateHeaders, viewBudget } from '../src/perfectscale/rate.js';

const NOW = 1_800_000_000_000;
const NONE: RateHeaders = { limit: null, remaining: null, resetAtMs: null, retryAfterMs: null };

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

test('parseRateHeaders reads epoch and delta resets and both header families, taking the lower remaining', () => {
    assert.deepEqual(
        parseRateHeaders(headers({ 'RateLimit-Limit': '10', 'RateLimit-Remaining': '7', 'RateLimit-Reset': String(NOW / 1000 + 30) }), NOW),
        { limit: 10, remaining: 7, resetAtMs: NOW + 30_000, retryAfterMs: null },
    );
    assert.deepEqual(parseRateHeaders(headers({ 'RateLimit-Reset': '12' }), NOW), {
        limit: null,
        remaining: null,
        resetAtMs: NOW + 12_000,
        retryAfterMs: null,
    });
    assert.deepEqual(
        parseRateHeaders(
            headers({ 'X-RateLimit-Limit-Minute': '10', 'X-RateLimit-Remaining-Minute': '3', 'RateLimit-Remaining': '5' }),
            NOW,
        ),
        { limit: 10, remaining: 3, resetAtMs: null, retryAfterMs: null },
    );
});

test('parseRateHeaders reads Retry-After as seconds or a date and ignores garbage', () => {
    assert.equal(parseRateHeaders(headers({ 'Retry-After': '41' }), NOW).retryAfterMs, 41_000);
    assert.equal(parseRateHeaders(headers({ 'Retry-After': new Date(NOW + 9_000).toUTCString() }), NOW).retryAfterMs, 9_000);
    assert.deepEqual(parseRateHeaders(headers({ 'Retry-After': 'soon', 'RateLimit-Remaining': 'x' }), NOW), {
        limit: null,
        remaining: null,
        resetAtMs: null,
        retryAfterMs: null,
    });
});

test('observe settles the request and takes the lower count within a window, after subtracting what is still in flight', () => {
    const budget = budgetOf(4, NOW + 30_000);
    const answer = (headers: Partial<RateHeaders>) => observe(budget, { window: 3, limited: false, headers: { ...NONE, ...headers } }, NOW);
    assert.deepEqual(answer({ limit: 10, remaining: 6, resetAtMs: NOW + 30_000 }), { ...budget, inFlight: 1 });
    assert.deepEqual(answer({ limit: 10, remaining: 3 }), { ...budget, remaining: 2, inFlight: 1 });
    assert.deepEqual(answer({ limit: 5, remaining: 3, resetAtMs: NOW + 20_000 }), { limit: 5, remaining: 2, resetAtMs: NOW + 20_000, window: 3, inFlight: 1 });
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

    const first = parseRateHeaders(headers({ 'RateLimit-Limit': '10', 'RateLimit-Remaining': '8', 'RateLimit-Reset': '59' }), NOW + 3_000);
    const adopted = observe(budget, { window: 0, limited: false, headers: first }, NOW + 3_000);
    assert.deepEqual(adopted, { limit: 10, remaining: 0, resetAtMs: NOW + 62_000, window: 1, inFlight: 9 });
    assert.deepEqual(admit(adopted, NOW + 3_000, 30_000), { kind: 'reject', retryInSeconds: 60 });

    const alone = observe(budgetOf(0, NOW + 60_000), { window: 3, limited: false, headers: { ...NONE, remaining: 8, resetAtMs: NOW + 62_000 } }, NOW);
    assert.deepEqual(alone, { limit: 10, remaining: 7, resetAtMs: NOW + 62_000, window: 4, inFlight: 1 });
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

    const spent = parseRateHeaders(headers({ 'X-RateLimit-Remaining-Minute': '0' }), 61_000);
    assert.deepEqual(observe(next.budget, { window: 0, limited: false, headers: spent }, 61_000), { ...next.budget, inFlight: 10 });
    const later = { ...NONE, remaining: 5, resetAtMs: 200_000 };
    assert.deepEqual(observe(next.budget, { window: 0, limited: false, headers: later }, 61_000), { ...next.budget, inFlight: 10 });
    assert.deepEqual(observe(next.budget, { window: 1, limited: false, headers: spent }, 61_000), { ...next.budget, remaining: 0, inFlight: 10 });
});

test('a 429 closes the budget until the time the gateway names, or for 60 seconds when it names none', () => {
    const budget = budgetOf(4, NOW + 30_000);
    const limited = (headers: Partial<RateHeaders>, window = 3) => observe(budget, { window, limited: true, headers: { ...NONE, ...headers } }, NOW);
    const closedUntil = (resetAtMs: number) => ({ limit: 10, remaining: 0, resetAtMs, window: 4, inFlight: 1 });
    assert.deepEqual(limited({ retryAfterMs: 12_000 }), closedUntil(NOW + 12_000));
    assert.deepEqual(limited({ retryAfterMs: 12_000, remaining: 0, resetAtMs: NOW + 45_000 }), closedUntil(NOW + 12_000));
    assert.deepEqual(limited({ remaining: 0, resetAtMs: NOW + 45_000 }), closedUntil(NOW + 45_000));
    assert.deepEqual(limited({ remaining: 0, resetAtMs: NOW - 5_000 }), closedUntil(NOW + 60_000));
    assert.deepEqual(limited({}), closedUntil(NOW + 60_000));
    assert.deepEqual(limited({}, 1), closedUntil(NOW + 60_000), 'a 429 for a request of an earlier window closes the budget too');

    const closed = limited({});
    assert.deepEqual(admit(closed, NOW + 59_000, 30_000), { kind: 'wait', ms: 1_250 });
    assert.deepEqual(observe(closed, { window: 3, limited: false, headers: { ...NONE, remaining: 9, resetAtMs: NOW + 200_000 } }, NOW + 5_000), {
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
