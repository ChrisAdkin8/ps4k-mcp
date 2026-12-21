import assert from 'node:assert/strict';
import { inspect } from 'node:util';
import { test } from 'node:test';

import { loadConfig, Secret } from '../src/config.js';

const CREDENTIALS = { PERFECTSCALE_CLIENT_ID: 'id-1', PERFECTSCALE_CLIENT_SECRET: 'secret-1' };

test('stdio needs only the two credentials and applies every default', () => {
    const result = loadConfig(CREDENTIALS, 'stdio');
    assert.equal(result.ok, true);
    if (!result.ok) return;
    const { config } = result;
    assert.equal(config.upstream.baseUrl.href, 'https://api.app.perfectscale.io/public/v1');
    assert.equal(config.upstream.clientId, 'id-1');
    assert.equal(config.upstream.clientSecret.reveal(), 'secret-1');
    assert.equal(config.allowDestructive, false);
    assert.deepEqual(config.policy, { cacheTtlMs: 300_000, maxWaitMs: 30_000, maxResultChars: 24_000, requestTimeoutMs: 60_000, cacheEntries: 32 });
    assert.deepEqual(config.transport, { kind: 'stdio' });
});

test('every problem is reported at once, by variable name and never by value', () => {
    const result = loadConfig(
        { PERFECTSCALE_CLIENT_SECRET: 'hunter2', PERFECTSCALE_BASE_URL: 'ftp://x', PS4K_MCP_ALLOW_DELETE: 'yes', PS4K_MCP_CACHE_TTL_SECONDS: '-5' },
        'stdio',
    );
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.deepEqual(result.problems, [
        'PERFECTSCALE_CLIENT_ID is required.',
        'PERFECTSCALE_BASE_URL must be an http or https URL.',
        'PS4K_MCP_ALLOW_DELETE must be true or false.',
        'PS4K_MCP_CACHE_TTL_SECONDS must be a whole number from 1 to 9007199254740991.',
    ]);
    assert.equal(result.problems.join('\n').includes('hunter2'), false);
});

test('a trailing slash on the base URL is trimmed and delete can be enabled', () => {
    const result = loadConfig({ ...CREDENTIALS, PERFECTSCALE_BASE_URL: 'https://ps.example/public/v1/', PS4K_MCP_ALLOW_DELETE: 'true' }, 'stdio');
    assert.equal(result.ok && result.config.upstream.baseUrl.href, 'https://ps.example/public/v1');
    assert.equal(result.ok && result.config.allowDestructive, true);
});

test('http on loopback starts without a token', () => {
    const result = loadConfig(CREDENTIALS, 'http');
    assert.equal(result.ok, true);
    assert.deepEqual(result.ok && result.config.transport, {
        kind: 'http',
        exposure: { kind: 'loopback', host: '127.0.0.1', port: 3000, token: null },
    });
});

test('http on a network host refuses to start without a token or a declared proxy', () => {
    const result = loadConfig({ ...CREDENTIALS, PS4K_MCP_HTTP_HOST: '0.0.0.0' }, 'http');
    assert.equal(result.ok, false);
    assert.deepEqual(!result.ok && result.problems, [
        'PS4K_MCP_HTTP_HOST is not a loopback address, so PS4K_MCP_HTTP_TOKEN is required. Set PS4K_MCP_HTTP_BEHIND_PROXY=true only when a proxy in front of this server authenticates every caller.',
    ]);
});

test('http on a network host starts with a token, or behind a declared proxy', () => {
    const withToken = loadConfig({ ...CREDENTIALS, PS4K_MCP_HTTP_HOST: '0.0.0.0', PS4K_MCP_HTTP_TOKEN: 'tok-123' }, 'http');
    assert.equal(withToken.ok, true);
    if (!withToken.ok || withToken.config.transport.kind !== 'http') return assert.fail('expected http');
    const exposure = withToken.config.transport.exposure;
    assert.equal(exposure.kind, 'network');
    assert.equal(exposure.kind === 'network' && exposure.auth.kind === 'token' && exposure.auth.token.reveal(), 'tok-123');

    const proxied = loadConfig({ ...CREDENTIALS, PS4K_MCP_HTTP_HOST: '0.0.0.0', PS4K_MCP_HTTP_BEHIND_PROXY: 'true', PS4K_MCP_HTTP_PORT: '8080' }, 'http');
    assert.deepEqual(proxied.ok && proxied.config.transport, {
        kind: 'http',
        exposure: { kind: 'network', host: '0.0.0.0', port: 8080, auth: { kind: 'proxy' } },
    });
});

test('http variables are ignored in stdio mode', () => {
    const result = loadConfig({ ...CREDENTIALS, PS4K_MCP_HTTP_HOST: '0.0.0.0', PS4K_MCP_HTTP_PORT: 'nope' }, 'stdio');
    assert.deepEqual(result.ok && result.config.transport, { kind: 'stdio' });
});

test('a Secret prints as [redacted] in strings, JSON and inspect', () => {
    const secret = new Secret('s3cr3t');
    assert.equal(`${secret}`, '[redacted]');
    assert.equal(JSON.stringify({ secret }), '{"secret":"[redacted]"}');
    assert.equal(inspect({ secret }), '{ secret: [redacted] }');
});
