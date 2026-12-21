/**
 * Connects a real MCP `Client` to the real app, in process. The upstream is the fake, the
 * transport is `createMcpHandler(app.factory).fetch`, and time is a clock the test advances.
 * Tests therefore call tools exactly as a host does and assert on what the model would read.
 */
import assert from 'node:assert/strict';

import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createMcpHandler } from '@modelcontextprotocol/server';

import { createApp } from '../src/app.js';
import { type Config, Secret } from '../src/config.js';
import { createLogger, createRedactor } from '../src/log.js';
import { createTestClock, type FakeRateHeaders, FakePerfectScale, type TestClock } from './fake-perfectscale.js';

export const TEST_SECRET = 'test-client-secret-9f3a';

export interface CallResult {
    readonly isError: boolean;
    readonly text: string;
    /** The parsed JSON document of a successful call, `undefined` for an error. */
    readonly json: Record<string, unknown> | undefined;
}

export interface Harness {
    readonly client: Client;
    readonly fake: FakePerfectScale;
    readonly clock: TestClock;
    /** Every line the server wrote to its log sink. The secrets test greps this. */
    readonly logLines: readonly string[];
    /** Call a tool and return its text, parsed as JSON when the call succeeded. */
    call(name: string, args?: Readonly<Record<string, unknown>>): Promise<CallResult>;
    /** Closes the client and fails the test if the server sent a request the vendored spec does not declare. */
    close(): Promise<void>;
}

export function testConfig(overrides?: Partial<Pick<Config, 'allowDestructive' | 'policy'>>): Config {
    return {
        upstream: {
            baseUrl: new URL('https://perfectscale.test/public/v1'),
            clientId: 'test-client-id',
            clientSecret: new Secret(TEST_SECRET),
        },
        allowDestructive: false,
        policy: { cacheTtlMs: 300_000, maxWaitMs: 30_000, maxResultChars: 24_000, requestTimeoutMs: 60_000, cacheEntries: 32 },
        transport: { kind: 'stdio' },
        ...overrides,
    };
}

export interface ConnectOptions extends NonNullable<Parameters<typeof testConfig>[0]> {
    readonly echoCredentials?: boolean;
    readonly tokenTtlSeconds?: number;
    readonly rateHeaders?: FakeRateHeaders;
    readonly limitPerMinute?: number;
}

export async function connect(options: ConnectOptions = {}): Promise<Harness> {
    const { echoCredentials, tokenTtlSeconds, rateHeaders, limitPerMinute, ...overrides } = options;
    const config = testConfig(overrides);
    const clock = createTestClock();
    const fake = new FakePerfectScale({
        clock,
        credentials: { clientId: config.upstream.clientId, clientSecret: TEST_SECRET },
        ...(echoCredentials === undefined ? {} : { echoCredentials }),
        ...(tokenTtlSeconds === undefined ? {} : { tokenTtlSeconds }),
        ...(rateHeaders === undefined ? {} : { rateHeaders }),
        ...(limitPerMinute === undefined ? {} : { limitPerMinute }),
    });
    const logLines: string[] = [];
    const redactor = createRedactor([config.upstream.clientSecret]);
    const log = createLogger((line) => logLines.push(line), redactor);

    const app = createApp(config, { fetch: fake.fetch, clock, log, redactor });
    const handler = createMcpHandler(app.factory);
    const transport = new StreamableHTTPClientTransport(new URL('http://test.local/mcp'), {
        fetch: (url, init) => handler.fetch(new Request(url, init)),
    });
    const client = new Client({ name: 'test-harness', version: '1.0.0' }, { versionNegotiation: { mode: 'auto' } });
    await client.connect(transport);

    return {
        client,
        fake,
        clock,
        logLines,
        async call(name, args) {
            const result = await client.callTool({ name, arguments: { ...args } });
            assert.equal(result.content.length, 1, 'a result is one content block');
            const [block] = result.content;
            assert.equal(block?.type, 'text', 'a result is text');
            const text = block?.type === 'text' ? block.text : '';
            const isError = result.isError === true;
            return { isError, text, json: isError ? undefined : (JSON.parse(text) as Record<string, unknown>) };
        },
        async close() {
            await client.close();
            await handler.close();
            assert.deepEqual(fake.violations, [], 'every upstream request is declared in spec/operations.json');
        },
    };
}
