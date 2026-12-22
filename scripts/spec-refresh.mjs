#!/usr/bin/env node
// Regenerates spec/operations.json from the PerfectScale public API docs.
// The docs embed one OpenAPI fragment per operation, and the fragments disagree on four schema
// names, so each operation is resolved against its own fragment and nothing is merged.
// Usage: node scripts/spec-refresh.mjs            fetches the live docs
//        node scripts/spec-refresh.mjs a.md b.json  reads local copies instead
import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const SOURCES = ['https://docs.perfectscale.io/api/public-api.md', 'https://openapi.gitbook.com/o/nm9j21i0V5wdxMTftXMN/spec/api-alerts.json'];
const OUT = fileURLToPath(new URL('../spec/operations.json', import.meta.url));

// The auth operation is referenced by the docs page but its fragment is not embedded.
const AUTH = {
    method: 'POST',
    path: '/auth/public_auth',
    operationId: null,
    summary: 'Public authentication for clients',
    query: [],
    body: { client_id: null, client_secret: null },
};

async function load(source) {
    if (!/^https?:/.test(source)) return readFile(source, 'utf8');
    const res = await fetch(source);
    if (!res.ok) throw new Error(`${source}: HTTP ${res.status}`);
    return res.text();
}

function fragments(text) {
    const trimmed = text.trimStart();
    if (trimmed.startsWith('{')) return [JSON.parse(trimmed)];
    return text
        .split('\n')
        .filter((line) => line.startsWith('{"openapi"'))
        .map((line) => JSON.parse(line));
}

function operationsOf(doc) {
    const deref = (schema) => {
        let s = schema;
        for (let hop = 0; s?.$ref && hop < 8; hop++) s = doc.components?.schemas?.[s.$ref.split('/').pop()];
        if (s?.allOf?.length === 1) return deref(s.allOf[0]);
        return s;
    };
    // Property names of an object schema, one nested level deep. null marks a non-object leaf.
    const keysOf = (schema, depth = 0) => {
        const s = deref(schema);
        if (!s?.properties) return null;
        return Object.fromEntries(Object.entries(s.properties).map(([key, value]) => [key, depth < 1 ? keysOf(value, depth + 1) : null]));
    };
    const out = [];
    for (const [path, item] of Object.entries(doc.paths ?? {})) {
        for (const method of ['get', 'post', 'put', 'patch', 'delete']) {
            const op = item[method];
            if (!op) continue;
            const params = [...(item.parameters ?? []), ...(op.parameters ?? [])].map(deref);
            out.push({
                method: method.toUpperCase(),
                path,
                operationId: op.operationId ?? null,
                summary: (op.summary ?? '').trim(),
                query: params.filter((p) => p.in === 'query').map((p) => p.name),
                body: keysOf(op.requestBody?.content?.['application/json']?.schema),
            });
        }
    }
    return out;
}

const sources = process.argv.length > 2 ? process.argv.slice(2) : SOURCES;
const byKey = new Map([[`${AUTH.method} ${AUTH.path}`, AUTH]]);
for (const source of sources) {
    for (const doc of fragments(await load(source))) {
        for (const op of operationsOf(doc)) byKey.set(`${op.method} ${op.path}`, op);
    }
}
const operations = [...byKey.values()].sort((a, b) => a.path.localeCompare(b.path) || a.method.localeCompare(b.method));
await writeFile(OUT, `${JSON.stringify({ baseUrl: 'https://api.app.perfectscale.io/public/v1', operations }, null, 2)}\n`);
console.error(`wrote ${operations.length} operations to ${OUT}`);
