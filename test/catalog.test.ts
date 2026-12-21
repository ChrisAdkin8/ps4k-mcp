import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';

import { connect } from './harness.js';

const SNAPSHOT = new URL('./catalog.snapshot.json', import.meta.url);

test('tools/list equals the checked-in catalog, and every tool is read-only by default', async () => {
    const h = await connect();
    const { tools } = await h.client.listTools();
    const catalog = tools.map((tool) => ({
        name: tool.name,
        title: tool.title,
        description: tool.description,
        arguments: Object.keys(tool.inputSchema.properties ?? {}),
        required: tool.inputSchema.required ?? [],
    }));
    if (process.env.UPDATE_SNAPSHOT === '1') writeFileSync(SNAPSHOT, `${JSON.stringify(catalog, null, 2)}\n`);
    assert.deepEqual(catalog, JSON.parse(readFileSync(SNAPSHOT, 'utf8')));
    assert.equal(tools.every((tool) => tool.annotations?.readOnlyHint === true && tool.outputSchema === undefined), true);
    await h.close();
});
