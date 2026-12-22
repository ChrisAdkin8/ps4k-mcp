import assert from 'node:assert/strict';
import { test } from 'node:test';

import * as z from 'zod/v4';

import { type Failure, ToolError } from '../src/failure.js';
import { createRedactor } from '../src/log.js';
import { encodeCursor } from '../src/paging.js';
import { PerfectScale } from '../src/perfectscale/client.js';
import { destructiveTool, listTool, record, rows, unpaged } from '../src/tooling/tool.js';
import { createTestClock } from './fake-perfectscale.js';
import { testConfig } from './harness.js';

test('a destructive tool advertises the idempotentHint it declares', () => {
    const declared = (idempotent: boolean): unknown => {
        const spec = {
            name: 'ps_test_remove' as const,
            title: 'Remove',
            description: 'Remove a thing.',
            input: z.object({}),
            idempotent,
            run: async () => record({}, { identity: [] }),
        };
        const tool: { readonly name: string; readonly annotations?: unknown } = destructiveTool(spec);
        return tool.annotations;
    };
    assert.deepEqual(declared(true), { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true });
    assert.deepEqual(declared(false), { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true });
});

test('a list tool with a default that depends on the clock adds its own note to the refusal of a cursor, and only for a call that relied on the default', async () => {
    const STALE =
        'This cursor does not belong to these arguments. Pass next_cursor with every other argument exactly as in the call that returned it, or drop cursor to start from the first page.';
    const NOTE = 'A cursor from a call without day stops working when the day changes.';
    const tool = listTool({
        name: 'ps_test_events',
        title: 'Events',
        description: 'Events of one day.',
        filters: z.object({ day: z.iso.date().optional() }),
        limit: { default: 2, max: 3 },
        clockDefaults: {
            resolve: (args, nowMs) => ({ ...args, day: args.day ?? new Date(nowMs).toISOString().slice(0, 10) }),
            cursorNote: NOTE,
        },
        run: async (args, page) =>
            rows({
                head: { day: args.day },
                key: 'events',
                fetched: unpaged(['a', 'b', 'c'], page, { value: null, fetchedAtMs: 0 }),
                row: (name) => ({ name }),
            }),
    });
    const clock = createTestClock();
    const { upstream, policy } = testConfig();
    const ps = new PerfectScale({
        upstream,
        policy,
        fetch: () => assert.fail('the tool reads nothing'),
        clock,
        log: () => undefined,
        redactor: createRedactor([]),
    });
    const env = { ps, now: clock.now };
    const page = async (args: Record<string, unknown>): Promise<{ day: unknown; names: unknown[]; cursor: string | undefined }> => {
        const output = await tool.invoke(args, env);
        if (output.kind !== 'list') return assert.fail('a list tool returns a list');
        return {
            day: output.head.day,
            names: output.rows.map((row) => row.name),
            cursor: output.after === null ? undefined : encodeCursor(output.print, output.after),
        };
    };
    const refusal = (args: Record<string, unknown>): Promise<Failure> =>
        tool.invoke(args, env).then(
            () => assert.fail('expected a refusal'),
            (error: unknown) => (error instanceof ToolError ? error.failure : assert.fail(String(error))),
        );

    const first = await page({ limit: 2 });
    assert.deepEqual([first.day, first.names], ['2026-12-21', ['a', 'b']]);
    const { cursor } = first;
    assert.deepEqual(await page({ limit: 2, cursor }), { day: '2026-12-21', names: ['c'], cursor: undefined });

    clock.advance(24 * 3_600_000);
    assert.deepEqual(await refusal({ limit: 2, cursor }), { kind: 'usage', message: `${STALE} ${NOTE}` }, 'the default day moved on');
    assert.deepEqual(
        await page({ limit: 2, cursor, day: '2026-12-21' }),
        { day: '2026-12-21', names: ['c'], cursor: undefined },
        'the day of the first result keeps the cursor valid',
    );
    assert.deepEqual(
        await refusal({ limit: 3, cursor, day: '2026-12-21' }),
        { kind: 'usage', message: STALE },
        'a call that passed the day relied on no default',
    );
});
