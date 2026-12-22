import assert from 'node:assert/strict';
import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { test } from 'node:test';

import { createTestClock, FakePerfectScale, serveFake } from './fake-perfectscale.js';
import { CLUSTERS } from './fixtures.js';

const MAIN = new URL('../dist/main.js', import.meta.url).pathname;
const SECRET = 'stdio-smoke-secret-41f0c9';

function start(args: readonly string[], env: Record<string, string>): { child: ChildProcessWithoutNullStreams; stdout: string[]; stderr: string[] } {
    const child = spawn(process.execPath, [MAIN, ...args], { env: { PATH: process.env.PATH ?? '', ...env } });
    const stdout: string[] = [];
    const stderr: string[] = [];
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => stdout.push(chunk));
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => stderr.push(chunk));
    return { child, stdout, stderr };
}

async function until<T>(read: () => T | undefined, what: string): Promise<T> {
    for (let i = 0; i < 200; i++) {
        const value = read();
        if (value !== undefined) return value;
        await new Promise((resolve) => setTimeout(resolve, 25));
    }
    return assert.fail(`timed out waiting for ${what}`);
}

function messages(stdout: readonly string[]): { id?: number; result?: Record<string, unknown> }[] {
    return stdout
        .join('')
        .split('\n')
        .filter((line) => line !== '')
        .map((line) => JSON.parse(line) as { id?: number; result?: Record<string, unknown> });
}

test('stdio: dist/main.js serves tools against the fake and stdout carries only JSON-RPC', async () => {
    const fake = new FakePerfectScale({ clock: createTestClock(), credentials: { clientId: 'smoke-id', clientSecret: SECRET }, echoCredentials: true });
    fake.seedClusters(CLUSTERS);
    fake.failNext('GET /clusters/{cluster_uid}', { status: 400, body: { message: 'bad' } });
    const upstream = await serveFake(fake);
    const { child, stdout, stderr } = start([], {
        PERFECTSCALE_CLIENT_ID: 'smoke-id',
        PERFECTSCALE_CLIENT_SECRET: SECRET,
        PERFECTSCALE_BASE_URL: upstream.baseUrl,
    });
    try {
        const send = (message: unknown) => child.stdin.write(`${JSON.stringify(message)}\n`);
        send({
            jsonrpc: '2.0',
            id: 1,
            method: 'initialize',
            params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'smoke', version: '1' } },
        });
        const init = await until(() => messages(stdout).find((message) => message.id === 1), 'initialize');
        assert.equal((init.result?.serverInfo as { name: string }).name, 'perfectscale');
        send({ jsonrpc: '2.0', method: 'notifications/initialized' });
        send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
        send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'ps_list_clusters', arguments: { limit: 1 } } });
        send({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'ps_get_cluster', arguments: { cluster: 'dev' } } });

        const list = await until(() => messages(stdout).find((message) => message.id === 2), 'tools/list');
        assert.equal((list.result?.tools as unknown[]).length, 18);
        const call = await until(() => messages(stdout).find((message) => message.id === 3), 'tools/call');
        const [block] = call.result?.content as { type: string; text: string }[];
        assert.deepEqual(
            (JSON.parse(block?.text ?? '{}') as { clusters: { name: string }[] }).clusters.map((row) => row.name),
            ['dev'],
        );
        const failed = await until(() => messages(stdout).find((message) => message.id === 4), 'failing tools/call');
        assert.equal(failed.result?.isError, true);

        for (const line of stdout.join('').split('\n').filter(Boolean)) {
            assert.equal((JSON.parse(line) as { jsonrpc?: string }).jsonrpc, '2.0', `stdout line is JSON-RPC: ${line}`);
        }
        const accessToken = fake.requests.find((request) => request.authorization !== null)?.authorization?.slice('Bearer '.length) ?? '';
        assert.ok(accessToken.length > 10);
        const everything = stdout.join('') + stderr.join('');
        assert.equal(everything.includes(SECRET), false);
        assert.equal(everything.includes(accessToken), false);
        for (const line of stderr.join('').split('\n').filter(Boolean)) assert.equal(typeof (JSON.parse(line) as { event?: string }).event, 'string');
    } finally {
        child.stdin.end();
        await once(child, 'exit');
        await upstream.close();
    }
});

test('a configuration problem stops the process with exit code 2 and nothing on stdout', async () => {
    const { child, stdout, stderr } = start(['http'], {
        PERFECTSCALE_CLIENT_ID: 'id',
        PERFECTSCALE_CLIENT_SECRET: SECRET,
        PS4K_MCP_HTTP_HOST: '0.0.0.0',
    });
    const [code] = (await once(child, 'exit')) as [number];
    assert.equal(code, 2);
    assert.equal(stdout.join(''), '');
    assert.equal(
        stderr.join(''),
        'ps4k-mcp cannot start:\n  PS4K_MCP_HTTP_HOST is not a loopback address, so PS4K_MCP_HTTP_TOKEN is required. Set PS4K_MCP_HTTP_BEHIND_PROXY=true only when a proxy in front of this server authenticates every caller.\n',
    );
});

test('http: dist/main.js http answers /healthz and stops on SIGTERM', async () => {
    const probe = createServer();
    await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
    const address = probe.address();
    const port = typeof address === 'object' && address !== null ? address.port : 0;
    await new Promise<void>((resolve) => probe.close(() => resolve()));

    const { child, stdout, stderr } = start(['http'], {
        PERFECTSCALE_CLIENT_ID: 'id',
        PERFECTSCALE_CLIENT_SECRET: SECRET,
        PS4K_MCP_HTTP_PORT: String(port),
        PS4K_MCP_HTTP_TOKEN: 'main-http-token-123456',
    });
    try {
        await until(() => (stderr.join('').includes('"serving_http"') ? true : undefined), 'serving_http');
        const health = await fetch(`http://127.0.0.1:${port}/healthz`);
        assert.equal(health.status, 200);
        assert.equal((await fetch(`http://127.0.0.1:${port}/readyz`)).status, 200);
        const denied = await fetch(`http://127.0.0.1:${port}/mcp`, { method: 'POST', body: '{}' });
        assert.equal(denied.status, 401);
    } finally {
        child.kill('SIGTERM');
        const [code] = (await once(child, 'exit')) as [number];
        assert.equal(code, 0);
    }
    assert.equal(stdout.join(''), '');
    assert.equal(stderr.join('').includes('main-http-token-123456'), false);
});
