import assert from 'node:assert/strict';
import { test } from 'node:test';

import { decodeCursor, FIRST } from '../src/paging.js';
import { fitRows, renderFailure, renderOutput } from '../src/tooling/render.js';

const ENV = { maxChars: 24_000, budget: { remaining: 7, resets_in_s: 52 }, print: 'print-1', scrub: (text: string) => text.replaceAll('s3cret', '[redacted]') };
const AS_OF = Date.parse('2026-12-21T10:42:07.123Z');

function textOf(result: ReturnType<typeof renderOutput>): string {
    const [block] = result.content;
    return block?.type === 'text' ? block.text : assert.fail('expected text');
}

test('a record ends with meta and sheds keys in order until it fits', () => {
    const output = { kind: 'record' as const, body: { name: 'big', labels: { a: 'x'.repeat(200) }, spec: 'y'.repeat(200), reasons: ['r'] }, shed: ['labels', 'spec'], asOfMs: AS_OF };
    assert.equal(
        textOf(renderOutput(output, ENV)),
        JSON.stringify({ ...output.body, meta: { as_of: '2026-12-21T10:42:07Z', api_budget: { remaining: 7, resets_in_s: 52 } } }),
    );
    assert.deepEqual(JSON.parse(textOf(renderOutput(output, { ...ENV, maxChars: 400 }))), {
        name: 'big',
        spec: 'y'.repeat(200),
        reasons: ['r'],
        omitted: ['labels'],
        meta: { as_of: '2026-12-21T10:42:07Z', api_budget: { remaining: 7, resets_in_s: 52 } },
    });
});

test('a list over the budget is trimmed and its cursor resumes at the first row not shown', () => {
    const rows = Array.from({ length: 10 }, (_, i) => ({ id: `row-${i}`, pad: 'z'.repeat(80) }));
    const output = { kind: 'list' as const, head: { cluster: { uid: 'c1' } }, key: 'items', rows, total: 25, at: { token: 'p1', offset: 0 }, after: { token: 'p2', offset: 0 }, asOfMs: AS_OF };

    const full = JSON.parse(textOf(renderOutput(output, ENV))) as Record<string, unknown>;
    assert.equal(full.returned, 10);
    assert.deepEqual(decodeCursor(full.next_cursor as string, 'print-1'), { token: 'p2', offset: 0 });
    assert.equal(full.note, undefined);

    const text = textOf(renderOutput(output, { ...ENV, maxChars: 700 }));
    assert.ok(text.length <= 700, `fits the budget (${text.length})`);
    const trimmed = JSON.parse(text) as Record<string, unknown>;
    assert.equal(trimmed.returned, 3);
    assert.deepEqual((trimmed.items as { id: string }[]).map((row) => row.id), ['row-0', 'row-1', 'row-2']);
    assert.deepEqual(decodeCursor(trimmed.next_cursor as string, 'print-1'), { token: 'p1', offset: 3 });
    assert.equal(trimmed.note, 'Trimmed to fit the result size budget. Continue with next_cursor.');
    assert.equal(trimmed.total, 25);
});

test('the last page has no cursor and every result is scrubbed', () => {
    const output = { kind: 'list' as const, head: {}, key: 'items', rows: [{ id: 's3cret' }], total: null, at: FIRST, after: null, asOfMs: null };
    assert.equal(textOf(renderOutput(output, ENV)), '{"items":[{"id":"[redacted]"}],"returned":1,"meta":{"api_budget":{"remaining":7,"resets_in_s":52}}}');
    assert.deepEqual(renderFailure({ kind: 'usage', message: 'bad s3cret' }, { toolName: 'ps_x', cacheTtlSeconds: 300 }, ENV.scrub), {
        content: [{ type: 'text', text: 'bad [redacted]' }],
        isError: true,
    });
});

test('fitRows always delivers one row so paging advances', () => {
    assert.equal(fitRows([{ a: 'x'.repeat(500) }, { b: 1 }], 100, 200), 1);
    assert.equal(fitRows([{ a: 1 }, { b: 2 }, { c: 3 }], 0, 16), 2);
    assert.equal(fitRows([], 0, 10), 0);
});
