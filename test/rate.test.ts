import assert from 'node:assert/strict';
import { test } from 'node:test';

import { admit, initialBudget, observe, parseRateHeaders, viewBudget } from '../src/perfectscale/rate.js';

const NOW = 1_800_000_000_000;

function headers(values: Record<string, string>): (name: string) => string | null {
    const lower = new Map(Object.entries(values).map(([key, value]) => [key.toLowerCase(), value]));
    return (name) => lower.get(name.toLowerCase()) ?? null;
}

test('admit reserves a slot, then waits for a near window, then rejects a far one', () => {
    assert.deepEqual(admit({ limit: 10, remaining: 2, resetAtMs: NOW + 40_000 }, NOW, 30_000), {
        kind: 'send',
        budget: { limit: 10, remaining: 1, resetAtMs: NOW + 40_000 },
    });
    assert.deepEqual(admit({ limit: 10, remaining: 0, resetAtMs: NOW + 20_000 }, NOW, 30_000), { kind: 'wait', ms: 20_250 });
    assert.deepEqual(admit({ limit: 10, remaining: 0, resetAtMs: NOW + 40_000 }, NOW, 30_000), { kind: 'reject', retryInSeconds: 41 });
});

test('admit opens a new window once the old one has passed', () => {
    assert.deepEqual(admit({ limit: 10, remaining: 0, resetAtMs: NOW - 1 }, NOW, 0), {
        kind: 'send',
        budget: { limit: 10, remaining: 9, resetAtMs: NOW + 60_000 },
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

test('observe takes the lower count within a window, adopts a new gateway window, and empties on 429', () => {
    const budget = { limit: 10, remaining: 4, resetAtMs: NOW + 30_000 };
    assert.deepEqual(observe(budget, { limit: 10, remaining: 6, resetAtMs: NOW + 30_000, retryAfterMs: null }, NOW), budget);
    assert.deepEqual(observe(budget, { limit: 10, remaining: 2, resetAtMs: null, retryAfterMs: null }, NOW), { ...budget, remaining: 2 });
    assert.deepEqual(observe(budget, { limit: 10, remaining: 9, resetAtMs: NOW + 60_000, retryAfterMs: null }, NOW), {
        limit: 10,
        remaining: 9,
        resetAtMs: NOW + 60_000,
    });
    assert.deepEqual(observe(budget, { limit: null, remaining: null, resetAtMs: null, retryAfterMs: 12_000 }, NOW), {
        limit: 10,
        remaining: 0,
        resetAtMs: NOW + 12_000,
    });
    assert.deepEqual(observe(budget, { limit: null, remaining: null, resetAtMs: null, retryAfterMs: null }, NOW), budget);
});

test('viewBudget reports seconds to reset and a full budget after the window', () => {
    assert.deepEqual(viewBudget({ limit: 10, remaining: 3, resetAtMs: NOW + 51_200 }, NOW), { remaining: 3, resets_in_s: 52 });
    assert.deepEqual(viewBudget(initialBudget(NOW - 61_000), NOW), { remaining: 10, resets_in_s: 0 });
});
