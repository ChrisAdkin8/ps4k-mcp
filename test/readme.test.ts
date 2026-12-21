import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { renderReadme } from '../scripts/readme-tables.js';

test('the README configuration and tool tables match ENV and allTools (run npm run docs)', () => {
    const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
    assert.equal(readme, renderReadme(readme));
    assert.match(readme, /\| `PS4K_MCP_HTTP_BEHIND_PROXY` \|/);
    assert.match(readme, /\| `ps_delete_cluster` \(only with `PS4K_MCP_ALLOW_DELETE=true`\) \|/);
});
