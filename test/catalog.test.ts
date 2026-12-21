import assert from 'node:assert/strict';
import { test } from 'node:test';

import { connect } from './harness.js';

test('every tool is read-only by default and declares no output schema', async () => {
    const h = await connect();
    const { tools } = await h.client.listTools();
    assert.equal(tools.length, 18);
    assert.deepEqual(
        tools.filter((tool) => tool.annotations?.readOnlyHint !== true || tool.outputSchema !== undefined).map((tool) => tool.name),
        [],
    );
    await h.close();
});
