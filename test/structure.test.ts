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

test('every operation in spec/operations.json is an endpoint, the auth call, or not exposed with a reason', async () => {
    const { allEndpoints, notExposed } = await import('../src/domains/index.js');
    const { AUTH_OPERATION } = await import('../src/perfectscale/client.js');
    const { operationOf } = await import('../src/perfectscale/endpoint.js');
    const spec = JSON.parse(readFileSync(new URL('../spec/operations.json', import.meta.url), 'utf8')) as { operations: { method: string; path: string }[] };
    const documented = spec.operations.map((operation) => `${operation.method} ${operation.path}`).sort();
    const endpoints = allEndpoints.map(operationOf);

    assert.deepEqual([...endpoints, AUTH_OPERATION, ...Object.keys(notExposed)].sort(), documented);
    assert.equal(new Set(endpoints).size, endpoints.length, 'no operation has two endpoints');
    for (const [operation, reason] of Object.entries(notExposed)) assert.ok(reason.length > 20, `${operation} states why it is not exposed`);
});
