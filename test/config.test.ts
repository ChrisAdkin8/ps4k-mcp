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
    assert.deepEqual(config.policy, { cacheTtlMs: 300_000, maxWaitMs: 30_000, maxResultChars: 24_000, callTimeoutMs: 50_000, cacheEntries: 32 });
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
        'PERFECTSCALE_BASE_URL must be an https URL. Plain http is accepted only for a loopback host.',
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
    const withToken = loadConfig({ ...CREDENTIALS, PS4K_MCP_HTTP_HOST: '0.0.0.0', PS4K_MCP_HTTP_TOKEN: 'tok-0123456789abcdef' }, 'http');
    assert.equal(withToken.ok, true);
    if (!withToken.ok || withToken.config.transport.kind !== 'http') return assert.fail('expected http');
    const exposure = withToken.config.transport.exposure;
    assert.equal(exposure.kind, 'network');
    assert.equal(exposure.kind === 'network' && exposure.auth.kind === 'token' && exposure.auth.token.reveal(), 'tok-0123456789abcdef');

    const proxied = loadConfig({ ...CREDENTIALS, PS4K_MCP_HTTP_HOST: '0.0.0.0', PS4K_MCP_HTTP_BEHIND_PROXY: 'true', PS4K_MCP_HTTP_PORT: '8080' }, 'http');
    assert.deepEqual(proxied.ok && proxied.config.transport, {
        kind: 'http',
        exposure: { kind: 'network', host: '0.0.0.0', port: 8080, auth: { kind: 'proxy' } },
    });
});

function problemsOf(env: Record<string, string>, mode: 'stdio' | 'http' = 'http'): readonly string[] {
    const result = loadConfig({ ...CREDENTIALS, ...env }, mode);
    return result.ok ? [] : result.problems;
}

test('an HTTP token must be at least 16 visible ASCII characters with no space and no comma, on any host', () => {
    const problem = 'PS4K_MCP_HTTP_TOKEN must be at least 16 visible ASCII characters, with no space and no comma.';
    const refused = [
        'x',
        'fifteen-chars-0',
        'my secret token of enough length',
        'aaaaaaaaaaaaaaaa,bbbbbbbb',
        'tökén-of-sufficient-length',
        'tab\tinside-a-long-token',
    ];
    for (const token of refused) {
        assert.deepEqual(problemsOf({ PS4K_MCP_HTTP_HOST: '0.0.0.0', PS4K_MCP_HTTP_TOKEN: token }), [problem], JSON.stringify(token));
        assert.deepEqual(problemsOf({ PS4K_MCP_HTTP_TOKEN: token }), [problem], `on loopback: ${JSON.stringify(token)}`);
    }
    assert.deepEqual(problemsOf({ PS4K_MCP_HTTP_HOST: '0.0.0.0', PS4K_MCP_HTTP_TOKEN: 'sixteen-chars-01' }), []);
    assert.deepEqual(problemsOf({ PS4K_MCP_HTTP_HOST: '0.0.0.0', PS4K_MCP_HTTP_TOKEN: 'A-Za-z0-9!#$%&*+./:;=?@^_~-' }), []);
});

test('the API URL must be https, or http to a loopback host, and carries no query string, fragment or userinfo', () => {
    const scheme = 'PERFECTSCALE_BASE_URL must be an https URL. Plain http is accepted only for a loopback host.';
    const extras = 'PERFECTSCALE_BASE_URL must not carry a query string, a fragment, or a user name and password.';
    const cases: [string, readonly string[]][] = [
        ['http://api.example.com/public/v1', [scheme]],
        ['ftp://api.example.com/public/v1', [scheme]],
        ['not a url', [scheme]],
        ['https://api.example.com/public/v1?x=1', [extras]],
        ['https://api.example.com/public/v1?', [extras]],
        ['https://api.example.com/public/v1#top', [extras]],
        ['https://user:hunter2@api.example.com/public/v1', [extras]],
        ['https://user@api.example.com/public/v1', [extras]],
        ['http://user:hunter2@api.example.com/public/v1?x=1', [scheme, extras]],
        ['https://ps.example/public/v1', []],
        ['http://127.0.0.1:8080/public/v1', []],
        ['http://localhost:8080/public/v1/', []],
        ['http://[::1]:8080/public/v1', []],
    ];
    for (const [url, problems] of cases) {
        assert.deepEqual(problemsOf({ PERFECTSCALE_BASE_URL: url }, 'stdio'), problems, url);
        assert.equal(problems.join(' ').includes('hunter2'), false);
    }
});

test('a token together with the proxy flag is refused, on any host', () => {
    const problem =
        'PS4K_MCP_HTTP_TOKEN and PS4K_MCP_HTTP_BEHIND_PROXY=true cannot both be set. Behind such a proxy the Authorization header carries the proxy token, so this server could never check its own. Set one of the two.';
    const both = { PS4K_MCP_HTTP_TOKEN: 'tok-0123456789abcdef', PS4K_MCP_HTTP_BEHIND_PROXY: 'true' };
    assert.deepEqual(problemsOf({ ...both, PS4K_MCP_HTTP_HOST: '0.0.0.0' }), [problem]);
    assert.deepEqual(problemsOf(both), [problem]);
    assert.deepEqual(problemsOf({ ...both, PS4K_MCP_HTTP_BEHIND_PROXY: 'false' }), []);
});

test('PORT is the port when PS4K_MCP_HTTP_PORT is unset, as on Cloud Run', () => {
    const portOf = (env: Record<string, string>) => {
        const result = loadConfig({ ...CREDENTIALS, ...env }, 'http');
        return result.ok && result.config.transport.kind === 'http' ? result.config.transport.exposure.port : null;
    };
    assert.equal(portOf({ PORT: '8080' }), 8080);
    assert.equal(portOf({ PORT: '8080', PS4K_MCP_HTTP_PORT: '9000' }), 9000);
    assert.equal(portOf({ PORT: '8080', PS4K_MCP_HTTP_PORT: ' ' }), 8080);
    assert.equal(portOf({}), 3000);
    assert.deepEqual(problemsOf({ PORT: 'http' }), ['PORT must be a whole number from 1 to 65535.']);
    assert.deepEqual(problemsOf({ PORT: 'http', PS4K_MCP_HTTP_PORT: '9000' }), []);
    assert.deepEqual(problemsOf({ PORT: 'http' }, 'stdio'), []);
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
