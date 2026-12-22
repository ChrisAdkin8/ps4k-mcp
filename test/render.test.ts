import assert from 'node:assert/strict';
import { test } from 'node:test';

import { decodeCursor, FIRST } from '../src/paging.js';
import { renderFailure, renderOutput } from '../src/tooling/render.js';

const ENV = { maxChars: 24_000, budget: { remaining: 7, resets_in_s: 52 }, scrub: (text: string) => text.replaceAll('s3cret', '[redacted]') };
const AS_OF = Date.parse('2026-12-21T10:42:07.123Z');

function textOf(result: ReturnType<typeof renderOutput>): string {
    const [block] = result.content;
    return block?.type === 'text' ? block.text : assert.fail('expected text');
}

test('a record ends with meta and sheds keys in order until it fits', () => {
    const output = {
        kind: 'record' as const,
        body: { name: 'big', labels: { a: 'x'.repeat(200) }, spec: 'y'.repeat(200), reasons: ['r'] },
        shed: ['labels', 'spec'],
        identity: ['name'],
        asOfMs: AS_OF,
    };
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

test('a record still over the budget after its shed list drops its largest remaining keys, names them, and keeps the keys that identify it', () => {
    const meta = { api_budget: { remaining: 7, resets_in_s: 52 } };
    const body = {
        cluster: { uid: 'c1' },
        id: 'pod-1',
        small: 'a'.repeat(50),
        medium: 'b'.repeat(150),
        large: 'c'.repeat(300),
        labels: { l: 'd'.repeat(100) },
    };
    const output = { kind: 'record' as const, body, shed: ['labels'], identity: ['cluster', 'id'], asOfMs: null };
    const at = (maxChars: number): { text: string; json: unknown } => {
        const text = textOf(renderOutput(output, { ...ENV, maxChars }));
        return { text, json: JSON.parse(text) };
    };
    const { cluster, id, small, medium, large } = body;

    const shed = at(700);
    assert.deepEqual(shed.json, { cluster, id, small, medium, large, omitted: ['labels'], meta });
    assert.ok(shed.text.length <= 700, `fits (${shed.text.length})`);

    const one = at(400);
    assert.deepEqual(one.json, { cluster, id, small, medium, omitted: ['labels', 'large'], meta });
    assert.ok(one.text.length <= 400, `fits (${one.text.length})`);

    const two = at(200);
    assert.deepEqual(two.json, { cluster, id, small, omitted: ['labels', 'large', 'medium'], meta });
    assert.ok(two.text.length <= 200, `fits (${two.text.length})`);

    assert.deepEqual(
        at(10).json,
        { cluster, id, omitted: ['labels', 'large', 'medium', 'small'], meta },
        'the identifying keys are delivered even when they alone exceed the budget',
    );
});

test('a dotted identity key keeps its parent and lets the other keys of the parent be dropped one by one', () => {
    const meta = { api_budget: { remaining: 7, resets_in_s: 52 } };
    const workload = { id: 'w1', name: 'api', containers: 'x'.repeat(300), labels: 'y'.repeat(100), cost: 'z'.repeat(40) };
    const output = {
        kind: 'record' as const,
        body: { period: '30d', note: 'n'.repeat(60), workload },
        shed: [],
        identity: ['period', 'workload.id', 'workload.name'],
        asOfMs: null,
    };
    const at = (maxChars: number): { text: string; json: unknown } => {
        const text = textOf(renderOutput(output, { ...ENV, maxChars }));
        return { text, json: JSON.parse(text) };
    };
    const { id, name, labels, cost } = workload;

    const one = at(400);
    assert.deepEqual(one.json, { period: '30d', note: output.body.note, workload: { id, name, labels, cost }, omitted: ['workload.containers'], meta });
    assert.ok(one.text.length <= 400, `fits (${one.text.length})`);

    const two = at(300);
    assert.deepEqual(two.json, {
        period: '30d',
        note: output.body.note,
        workload: { id, name, cost },
        omitted: ['workload.containers', 'workload.labels'],
        meta,
    });
    assert.ok(two.text.length <= 300, `fits (${two.text.length})`);

    assert.deepEqual(at(10).json, {
        period: '30d',
        workload: { id, name },
        omitted: ['workload.containers', 'workload.labels', 'note', 'workload.cost'],
        meta,
    });
});

test('a list over the budget is trimmed and its cursor resumes at the first row not shown', () => {
    const rows = Array.from({ length: 10 }, (_, i) => ({ id: `row-${i}`, pad: 'z'.repeat(80) }));
    const output = {
        kind: 'list' as const,
        head: { cluster: { uid: 'c1' } },
        key: 'items',
        rows,
        total: 25,
        at: { token: 'p1', offset: 0 },
        after: { token: 'p2', offset: 0 },
        asOfMs: AS_OF,
        print: 'print-1',
    };

    const full = JSON.parse(textOf(renderOutput(output, ENV))) as Record<string, unknown>;
    assert.equal(full.returned, 10);
    assert.deepEqual(decodeCursor(full.next_cursor as string, 'print-1'), { token: 'p2', offset: 0 });
    assert.equal(full.note, undefined);

    const text = textOf(renderOutput(output, { ...ENV, maxChars: 700 }));
    assert.ok(text.length <= 700, `fits the budget (${text.length})`);
    const trimmed = JSON.parse(text) as Record<string, unknown>;
    assert.equal(trimmed.returned, 4);
    assert.deepEqual(
        (trimmed.items as { id: string }[]).map((row) => row.id),
        ['row-0', 'row-1', 'row-2', 'row-3'],
    );
    assert.deepEqual(decodeCursor(trimmed.next_cursor as string, 'print-1'), { token: 'p1', offset: 4 });
    assert.equal(trimmed.note, 'Trimmed to fit the result size budget. Continue with next_cursor.');
    assert.equal(trimmed.total, 25);
});

test('a list is cut where the rendered document stops fitting, and a list that fits exactly is not cut', () => {
    const rows = Array.from({ length: 10 }, (_, i) => ({ id: `row-${i}`, pad: 'z'.repeat(80) }));
    const output = {
        kind: 'list' as const,
        head: { cluster: { uid: 'c1' } },
        key: 'items',
        rows,
        total: 25,
        at: { token: 'p1', offset: 0 },
        after: { token: 'p2', offset: 0 },
        asOfMs: AS_OF,
        print: 'print-1',
    };
    const render = (maxChars: number): { length: number; returned: unknown } => {
        const text = textOf(renderOutput(output, { ...ENV, maxChars }));
        return { length: text.length, returned: (JSON.parse(text) as Record<string, unknown>).returned };
    };
    const whole = render(24_000).length;
    assert.deepEqual(render(whole), { length: whole, returned: 10 });

    const cut = render(whole - 1);
    assert.equal(cut.returned, 9);
    assert.ok(cut.length <= whole - 1, `fits (${cut.length})`);
    assert.equal(render(cut.length).returned, 9);
    assert.equal(render(cut.length - 1).returned, 8, 'one character less is one row less');
});

test('the last page has no cursor and every result is scrubbed', () => {
    const output = {
        kind: 'list' as const,
        head: {},
        key: 'items',
        rows: [{ id: 's3cret' }],
        total: null,
        at: FIRST,
        after: null,
        asOfMs: null,
        print: 'print-1',
    };
    assert.equal(textOf(renderOutput(output, ENV)), '{"items":[{"id":"[redacted]"}],"returned":1,"meta":{"api_budget":{"remaining":7,"resets_in_s":52}}}');
    assert.deepEqual(
        renderFailure({ kind: 'usage', message: 'bad s3cret' }, { toolName: 'ps_x', cacheTtlSeconds: 300, callTimeoutSeconds: 50, requestsSent: 0 }, ENV.scrub),
        {
            content: [{ type: 'text', text: 'bad [redacted]' }],
            isError: true,
        },
    );
});

test('a list always delivers one row, however small the budget, so paging advances', () => {
    const output = {
        kind: 'list' as const,
        head: {},
        key: 'items',
        rows: [{ a: 'x'.repeat(500) }, { b: 1 }],
        total: null,
        at: FIRST,
        after: null,
        asOfMs: null,
        print: 'print-1',
    };
    const result = JSON.parse(textOf(renderOutput(output, { ...ENV, maxChars: 10 }))) as Record<string, unknown>;
    assert.deepEqual([result.items, result.returned], [[{ a: 'x'.repeat(500) }], 1]);
    assert.deepEqual(decodeCursor(result.next_cursor as string, 'print-1'), { token: null, offset: 1 });
    const empty = { ...output, rows: [] };
    assert.equal(textOf(renderOutput(empty, { ...ENV, maxChars: 10 })), '{"items":[],"returned":0,"meta":{"api_budget":{"remaining":7,"resets_in_s":52}}}');
});
