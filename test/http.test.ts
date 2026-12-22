import assert from 'node:assert/strict';
import { test } from 'node:test';

import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';

import { createApp } from '../src/app.js';
import { type HttpExposure, Secret } from '../src/config.js';
import { createHttpHandler, listen } from '../src/http.js';
import { createLogger, createRedactor } from '../src/log.js';
import { createTestClock, FakePerfectScale } from './fake-perfectscale.js';
import { CLUSTERS, PROD } from './fixtures.js';
import { TEST_SECRET, testConfig } from './harness.js';

const HTTP_TOKEN = 'http-bearer-token-7c1d9a2e5b';

async function serve(exposure: HttpExposure, options: { echoCredentials?: boolean; allowDestructive?: boolean; wrongSecret?: boolean } = {}) {
    const clock = createTestClock();
    const fake = new FakePerfectScale({
        clock,
        credentials: { clientId: 'test-client-id', clientSecret: options.wrongSecret === true ? 'another-secret' : TEST_SECRET },
        echoCredentials: options.echoCredentials ?? false,
    });
    fake.seedClusters(CLUSTERS);
    const config = testConfig({ allowDestructive: options.allowDestructive ?? false });
    const redactor = createRedactor([config.upstream.clientSecret]);
    if (exposure.kind === 'loopback' && exposure.token !== null) redactor.add(exposure.token);
    const logLines: string[] = [];
    const log = createLogger((line) => logLines.push(line), redactor);
    const app = createApp(config, { fetch: fake.fetch, clock, log, redactor });
    const listening = await listen(exposure, createHttpHandler(exposure, app.factory, { log, ready: app.ready }), log);
    const base = `http://127.0.0.1:${listening.port}`;
    return { base, fake, logLines, close: () => listening.close() };
}

async function connectClient(url: string, headers: Record<string, string> = {}): Promise<Client> {
    const client = new Client({ name: 'http-test', version: '1.0.0' }, { versionNegotiation: { mode: 'auto' } });
    await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers } }));
    return client;
}

const INITIALIZE = JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'curl', version: '1' } },
});
const POST_HEADERS = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };

test('a bearer token is required when configured: 401 without it, 401 with a wrong one, tools with the right one', async () => {
    const server = await serve({ kind: 'loopback', host: '127.0.0.1', port: 0, token: new Secret(HTTP_TOKEN) });
    try {
        const missing = await fetch(`${server.base}/mcp`, { method: 'POST', headers: POST_HEADERS, body: INITIALIZE });
        assert.equal(missing.status, 401);
        assert.match(missing.headers.get('www-authenticate') ?? '', /^Bearer/);

        const wrong = await fetch(`${server.base}/mcp`, { method: 'POST', headers: { ...POST_HEADERS, authorization: 'Bearer nope' }, body: INITIALIZE });
        assert.equal(wrong.status, 401);

        const health = await fetch(`${server.base}/healthz`);
        assert.deepEqual([health.status, await health.text()], [200, 'ok']);
        assert.equal((await fetch(`${server.base}/other`)).status, 404);

        const client = await connectClient(`${server.base}/mcp`, { authorization: `Bearer ${HTTP_TOKEN}` });
        const { tools } = await client.listTools();
        assert.equal(tools.length, 18);
        const result = await client.callTool({ name: 'ps_list_clusters', arguments: { limit: 1 } });
        assert.equal(result.isError, undefined);
        await client.close();

        const log = server.logLines.join('');
        assert.equal(log.includes(HTTP_TOKEN), false);
        const listening = server.logLines.map((line) => JSON.parse(line) as { event: string; auth?: string }).find((event) => event.event === 'http_listening');
        assert.equal(listening?.auth, 'token');
    } finally {
        await server.close();
    }
});

test('a loopback bind rejects a foreign Host header, which defeats DNS rebinding', async () => {
    const server = await serve({ kind: 'loopback', host: '127.0.0.1', port: 0, token: null });
    try {
        const { request } = await import('node:http');
        const status = await new Promise<number>((resolve, reject) => {
            const outgoing = request(`${server.base}/mcp`, { method: 'POST', headers: { ...POST_HEADERS, host: 'evil.example' } }, (response) => {
                response.resume();
                resolve(response.statusCode ?? 0);
            });
            outgoing.on('error', reject);
            outgoing.end(INITIALIZE);
        });
        assert.equal(status, 403);

        const client = await connectClient(`${server.base}/mcp`);
        assert.equal((await client.listTools()).tools.length, 18);
        await client.close();
    } finally {
        await server.close();
    }
});

test('a network bind behind a declared proxy checks no token and warns once at startup', async () => {
    const server = await serve({ kind: 'network', host: '127.0.0.1', port: 0, auth: { kind: 'proxy' } });
    try {
        const client = await connectClient(`${server.base}/mcp`, { authorization: 'Bearer platform-iam-token' });
        assert.equal((await client.listTools()).tools.length, 18);
        await client.close();
        const events = server.logLines.map((line) => JSON.parse(line) as { level: string; event: string });
        assert.deepEqual(
            events.filter((event) => event.level === 'warn' && event.event !== 'sdk').map((event) => event.event),
            ['http_unauthenticated'],
        );
    } finally {
        await server.close();
    }
});

test('over HTTP, credentials echoed by PerfectScale reach neither the result nor the log', async () => {
    const server = await serve({ kind: 'loopback', host: '127.0.0.1', port: 0, token: new Secret(HTTP_TOKEN) }, { echoCredentials: true });
    try {
        server.fake.failNext('GET /clusters/{cluster_uid}', { status: 400, body: { message: 'bad' } });
        const client = await connectClient(`${server.base}/mcp`, { authorization: `Bearer ${HTTP_TOKEN}` });
        const result = await client.callTool({ name: 'ps_get_cluster', arguments: { cluster: PROD } });
        await client.close();
        const [block] = result.content as { type: string; text: string }[];
        const accessToken = server.fake.requests.find((request) => request.authorization !== null)?.authorization?.slice('Bearer '.length) ?? '';
        assert.ok(accessToken.length > 10);
        for (const secret of [TEST_SECRET, accessToken, HTTP_TOKEN]) {
            assert.equal(block?.text.includes(secret), false);
            assert.equal(server.logLines.join('').includes(secret), false);
        }
        assert.match(block?.text ?? '', /received client_secret=\[redacted\]/);
    } finally {
        await server.close();
    }
});

test('/readyz answers ok until PerfectScale refuses the configured credentials, and 503 from then on, without a request of its own', async () => {
    const server = await serve({ kind: 'loopback', host: '127.0.0.1', port: 0, token: null }, { wrongSecret: true });
    try {
        const before = await fetch(`${server.base}/readyz`);
        assert.deepEqual([before.status, await before.text()], [200, 'ok']);
        assert.equal(server.fake.requests.length, 0, 'a readiness check sends nothing upstream');

        const client = await connectClient(`${server.base}/mcp`);
        const result = await client.callTool({ name: 'ps_list_clusters', arguments: {} });
        assert.equal(result.isError, true);
        await client.close();

        const after = await fetch(`${server.base}/readyz`);
        assert.deepEqual([after.status, await after.text()], [503, 'PerfectScale refused the configured credentials']);
        assert.equal((await fetch(`${server.base}/healthz`)).status, 200, 'liveness does not depend on the credentials');
    } finally {
        await server.close();
    }
});

test('a delete over HTTP is audited with its arguments, its caller and its result', async () => {
    const server = await serve({ kind: 'loopback', host: '127.0.0.1', port: 0, token: new Secret(HTTP_TOKEN) }, { allowDestructive: true });
    try {
        const client = await connectClient(`${server.base}/mcp`, { authorization: `Bearer ${HTTP_TOKEN}` });
        const result = await client.callTool({ name: 'ps_delete_cluster', arguments: { cluster_uid: PROD, confirm_name: 'prod-us-east-1' } });
        assert.equal(result.isError, undefined);
        await client.close();

        const events = server.logLines.map((line) => JSON.parse(line) as Record<string, unknown>);
        const args = JSON.stringify({ cluster_uid: PROD, confirm_name: 'prod-us-east-1' });
        const before = events.find((event) => event.event === 'destructive_call');
        assert.deepEqual([before?.level, before?.tool, before?.caller, before?.args], ['warn', 'ps_delete_cluster', 'operator', args]);
        const after = events.find((event) => event.event === 'tool_call' && event.tool === 'ps_delete_cluster');
        assert.deepEqual([after?.level, after?.outcome, after?.caller, after?.args], ['warn', 'ok', 'operator', args]);
        assert.equal(after?.result, JSON.stringify({ deleted: { uid: PROD, name: 'prod-us-east-1' } }));
        const read = events.find((event) => event.event === 'tool_call' && event.tool !== 'ps_delete_cluster');
        assert.equal(read, undefined, 'the delete reads the cluster list inside its own call');
    } finally {
        await server.close();
    }
});
