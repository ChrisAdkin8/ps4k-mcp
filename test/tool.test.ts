import assert from 'node:assert/strict';
import { test } from 'node:test';

import * as z from 'zod/v4';

import { destructiveTool, record } from '../src/tooling/tool.js';

test('a destructive tool advertises the idempotentHint it declares', () => {
    const declared = (idempotent: boolean): unknown => {
        const spec = { name: 'ps_test_remove' as const, title: 'Remove', description: 'Remove a thing.', input: z.object({}), idempotent, run: async () => record({}, { identity: [] }) };
        const tool: { readonly name: string; readonly annotations?: unknown } = destructiveTool(spec);
        return tool.annotations;
    };
    assert.deepEqual(declared(true), { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true });
    assert.deepEqual(declared(false), { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true });
});
