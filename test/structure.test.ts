import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import { connect } from './harness.js';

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

/**
 * A file in src/domains/ is one of four kinds:
 * - `index.ts` lists the domains.
 * - `shared.ts` holds the rules that more than one domain uses.
 * - `<domain>.<part>.ts` is a helper of `<domain>.ts`, which must exist.
 * - Any other file is a domain, and `index.ts` registers its tools and endpoints.
 * Only a domain exports `tools` or `endpoints`, so a file cannot hold either without being registered.
 * This test does not see a tool that a domain declares and leaves out of its `tools` array. The
 * type check refuses that tool as a declaration nothing reads (`noUnusedLocals`), as long as the
 * file does not export it.
 */
test('every file in src/domains/ is the index, the shared rules, a registered domain, or a helper next to its domain', async () => {
    const { allEndpoints, allTools } = await import('../src/domains/index.js');
    const files = readdirSync(join(SRC, 'domains')).filter((name) => name.endsWith('.ts'));
    const misplaced: string[] = [];
    for (const file of files) {
        if (file === 'index.ts') continue;
        const module = (await import(`../src/domains/${file.replace(/\.ts$/, '.js')}`)) as { tools?: readonly unknown[]; endpoints?: Record<string, unknown> };
        const helperOf = /^([^.]+)\.[^.]+\.ts$/.exec(file)?.[1];
        if (file === 'shared.ts' || helperOf !== undefined) {
            const orphan = helperOf !== undefined && !files.includes(`${helperOf}.ts`);
            if (orphan || module.tools !== undefined || module.endpoints !== undefined) misplaced.push(file);
            continue;
        }
        const registered =
            module.tools !== undefined &&
            module.endpoints !== undefined &&
            module.tools.every((tool) => allTools.includes(tool as never)) &&
            Object.values(module.endpoints).every((endpoint) => allEndpoints.includes(endpoint as never));
        if (!registered) misplaced.push(file);
    }
    assert.deepEqual(misplaced, []);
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

test('the Node version the package declares is the one the Docker image, CI, the README, the type definitions and the lockfile use', () => {
    const file = (name: string): string => readFileSync(new URL(`../${name}`, import.meta.url), 'utf8');
    const manifest = JSON.parse(file('package.json')) as { engines: { node: string }; devDependencies: Record<string, string> };
    const lock = JSON.parse(file('package-lock.json')) as { packages: Record<string, { version?: string; engines?: { node: string } }> };
    const declared = /^>=(\d+)$/.exec(manifest.engines.node)?.[1];
    assert.deepEqual(
        {
            image: [...file('Dockerfile').matchAll(/^FROM node:(\d+)/gm)].map((match) => match[1]),
            ci: [...file('.github/workflows/ci.yml').matchAll(/node-version: '(\d+)'/g)].map((match) => match[1]),
            readme: /It needs Node\.js (\d+) or later\./.exec(file('README.md'))?.[1],
            types: /^\^(\d+)\./.exec(manifest.devDependencies['@types/node'] ?? '')?.[1],
            installedTypes: lock.packages['node_modules/@types/node']?.version?.split('.')[0],
            lockEngines: lock.packages['']?.engines?.node,
        },
        { image: [declared, declared], ci: [declared], readme: declared, types: declared, installedTypes: declared, lockEngines: manifest.engines.node },
    );
});

test('the server reports the version that package.json declares', async () => {
    const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
    const h = await connect();
    assert.deepEqual(h.client.getServerVersion(), { name: 'perfectscale', version });
    await h.close();
});

/** Paths of the object schemas under `schema` that accept keys they do not name. A free-form map carries a schema in `additionalProperties`. */
function openObjects(schema: unknown, path: string): string[] {
    if (Array.isArray(schema)) return schema.flatMap((item, index) => openObjects(item, `${path}[${index}]`));
    if (schema === null || typeof schema !== 'object') return [];
    const node = schema as Record<string, unknown>;
    const open = node.type === 'object' && (node.additionalProperties === undefined || node.additionalProperties === true);
    return [...(open ? [path] : []), ...Object.entries(node).flatMap(([key, value]) => openObjects(value, `${path}.${key}`))];
}

test('every advertised input schema is closed at every object level, and label maps stay free-form', async () => {
    const h = await connect({ allowDestructive: true });
    const { tools } = await h.client.listTools();
    assert.equal(tools.length, 19);
    assert.deepEqual(
        tools.flatMap((tool) => openObjects(tool.inputSchema, tool.name)),
        [],
    );
    const schemaOf = (name: string) =>
        tools.find((tool) => tool.name === name)?.inputSchema as { properties: Record<string, { additionalProperties?: unknown }> };
    assert.deepEqual(
        ['filters', 'exclude'].map((key) => schemaOf('ps_list_alerts').properties[key]?.additionalProperties),
        [false, false],
    );
    assert.deepEqual(schemaOf('ps_list_workloads').properties.labels?.additionalProperties, { type: 'string' });
    assert.deepEqual(schemaOf('ps_list_unevictable_pods').properties.labels?.additionalProperties, { type: 'string' });
    await h.close();
});
