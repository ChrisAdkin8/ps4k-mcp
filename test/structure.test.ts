import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

const SRC = new URL('../src/', import.meta.url).pathname;

function sourceFiles(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
        entry.isDirectory() ? sourceFiles(join(dir, entry.name)) : entry.name.endsWith('.ts') ? [join(dir, entry.name)] : [],
    );
}

test('nothing in src/ writes to stdout, which is the protocol channel in stdio mode', () => {
    const offenders = sourceFiles(SRC).filter((file) => /\bconsole\.|process\.stdout/.test(readFileSync(file, 'utf8')));
    assert.deepEqual(offenders, []);
});

test('every file in src/domains/ is registered in domains/index.ts', async () => {
    const { allEndpoints, allTools } = await import('../src/domains/index.js');
    const files = readdirSync(join(SRC, 'domains')).filter((name) => name.endsWith('.ts') && name !== 'index.ts');
    const unregistered: string[] = [];
    for (const file of files) {
        const domain = (await import(`../src/domains/${file.replace(/\.ts$/, '.js')}`)) as { tools: readonly unknown[]; endpoints: Record<string, unknown> };
        const registered = domain.tools.every((tool) => allTools.includes(tool as never)) && Object.values(domain.endpoints).every((endpoint) => allEndpoints.includes(endpoint as never));
        if (!registered) unregistered.push(file);
    }
    assert.deepEqual(unregistered, []);
});
