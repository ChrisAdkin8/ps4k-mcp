import assert from 'node:assert/strict';
import { test } from 'node:test';

import { ToolError } from '../src/failure.js';
import { anchorAfter, decodeCursor, encodeCursor, FIRST, fingerprint, paginate } from '../src/paging.js';

test('paginate slices an in-memory list and stops at the end', () => {
    const all = ['a', 'b', 'c', 'd', 'e'];
    assert.deepEqual(paginate(all, { limit: 2, at: FIRST }), {
        items: ['a', 'b'],
        total: 5,
        at: { token: null, offset: 0 },
        after: { token: null, offset: 2 },
    });
    assert.deepEqual(paginate(all, { limit: 2, at: { token: null, offset: 4 } }), {
        items: ['e'],
        total: 5,
        at: { token: null, offset: 4 },
        after: null,
    });
});

test('anchorAfter resumes inside the upstream page when rows were held back', () => {
    const page = { items: [1, 2, 3], at: { token: 'p2', offset: 1 }, after: { token: 'p3', offset: 0 } };
    assert.deepEqual(anchorAfter(page, 3), { token: 'p3', offset: 0 });
    assert.deepEqual(anchorAfter(page, 2), { token: 'p2', offset: 3 });
});

test('the fingerprint ignores the cursor and key order, and changes with any other argument', () => {
    const base = fingerprint('ps_list_alerts', { limit: 5, sort_by: 'created_at' });
    assert.equal(fingerprint('ps_list_alerts', { sort_by: 'created_at', limit: 5, cursor: 'x' }), base);
    assert.notEqual(fingerprint('ps_list_alerts', { limit: 6, sort_by: 'created_at' }), base);
    assert.notEqual(fingerprint('ps_list_clusters', { limit: 5, sort_by: 'created_at' }), base);
});

test('a cursor round-trips, and one from other arguments or garbage is a usage failure', () => {
    const print = fingerprint('ps_list_alerts', { limit: 5 });
    assert.deepEqual(decodeCursor(encodeCursor(print, { token: 'tok', offset: 3 }), print), { token: 'tok', offset: 3 });
    assert.deepEqual(decodeCursor(encodeCursor(print, { token: null, offset: 3 }), print), { token: null, offset: 3 });
    assert.deepEqual(decodeCursor(undefined, print), FIRST);

    for (const cursor of [encodeCursor('other', { token: null, offset: 3 }), '%%%', 'e30']) {
        assert.throws(
            () => decodeCursor(cursor, print),
            (error: unknown) => error instanceof ToolError && error.failure.kind === 'usage',
        );
    }
});
