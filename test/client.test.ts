import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { after, test } from 'node:test';
import * as z from 'zod/v4';

import { type Policy, Secret } from '../src/config.js';
import { type Failure, ToolError } from '../src/failure.js';
import { createLogger, createRedactor } from '../src/log.js';
import { FIRST } from '../src/paging.js';
import { PerfectScale } from '../src/perfectscale/client.js';
import { CAMEL_QUERY, dataOf, noBody, paged, pageOf, read, shape, SNAKE_BODY, write } from '../src/perfectscale/endpoint.js';
import { createTestClock, FakePerfectScale, type FakeRateHeaders, serveFake } from './fake-perfectscale.js';

// The timers behind a call's deadline do not keep the process alive. In production an open socket does.
// The fakes here open none, so on Node 22 the process would end before a deadline is reached.
const keepAlive = setInterval(() => undefined, 1_000);
after(() => clearInterval(keepAlive));

const SECRET = 'client-secret-for-client-tests';
const POLICY: Policy = { cacheTtlMs: 300_000, maxWaitMs: 30_000, maxResultChars: 24_000, callTimeoutMs: 600_000, cacheEntries: 32 };

const summary = read({
    method: 'GET',
    path: '/alerts/summary',
    parse: dataOf(z.looseObject({ active: z.record(z.string(), z.number()) })),
});
const cluster = read({
    method: 'GET',
    path: '/clusters/{cluster_uid}',
    query: shape<{ period?: string }>(),
    parse: dataOf(z.looseObject({ uid: z.string(), name: z.string() })),
});
const alerts = paged({
    method: 'POST',
    path: '/alerts',
    dialect: SNAKE_BODY,
    body: shape<{ sort?: { by: string } }>(),
    parse: pageOf(z.looseObject({ id: z.string() })),
});
const nodeGroups = paged({
    method: 'GET',
    path: '/clusters/{clusterUid}/node-groups',
    dialect: CAMEL_QUERY,
    parse: pageOf(z.looseObject({ id: z.string() }), z.looseObject({ timeframe: z.string() })),
});
const remove = write({ method: 'DELETE', path: '/clusters/{cluster_uid}', parse: noBody });

interface GatewayOptions {
    readonly rateHeaders?: FakeRateHeaders;
    readonly windowAnchorMs?: number;
    readonly limitPerMinute?: number;
}

/** The test clock starts at 10:42:07, so a gateway whose windows follow the wall-clock minute ends its first one 53 s later. */
const WALL_CLOCK_MINUTE = Date.parse('2026-12-21T10:42:00Z');

function setup(
    options: { policy?: Partial<Policy>; tokenTtlSeconds?: number; gateway?: GatewayOptions; wrapFetch?: (inner: typeof fetch) => typeof fetch } = {},
) {
    const clock = createTestClock();
    const fake = new FakePerfectScale({
        clock,
        credentials: { clientId: 'id', clientSecret: SECRET },
        tokenTtlSeconds: options.tokenTtlSeconds ?? 3600,
        ...options.gateway,
    });
    const logLines: string[] = [];
    const redactor = createRedactor([new Secret(SECRET)]);
    const ps = new PerfectScale({
        upstream: { baseUrl: new URL('https://perfectscale.test/public/v1'), clientId: 'id', clientSecret: new Secret(SECRET) },
        policy: { ...POLICY, ...options.policy },
        fetch: options.wrapFetch === undefined ? fake.fetch : options.wrapFetch(fake.fetch),
        clock,
        log: createLogger((line) => logLines.push(line), redactor),
        redactor,
    });
    fake.respond('GET /alerts/summary', { data: { active: { resilience: 3, cost: 1, waste: 7 } } });
    fake.seedClusters([{ id: '1', uid: 'c1', name: 'prod' }]);
    return { clock, fake, ps, logLines, redactor };
}

async function failureOf(promise: Promise<unknown>): Promise<Failure> {
    try {
        await promise;
    } catch (error) {
        if (error instanceof ToolError) return error.failure;
        throw error;
    }
    return assert.fail('expected a ToolError');
}

/** `ok`, or the kind of the failure. */
async function outcomeOf(promise: Promise<unknown>): Promise<string> {
    try {
        await promise;
        return 'ok';
    } catch (error) {
        if (error instanceof ToolError) return error.failure.kind;
        throw error;
    }
}

/** Lets requests that were started reach the fake, and delivered answers reach the client. */
function settle(): Promise<void> {
    return new Promise((resolve) => setImmediate(resolve));
}

test('concurrent calls share one auth request and identical reads share one upstream request', async () => {
    const { fake, ps } = setup();
    const results = await Promise.all([ps.read(summary, {}), ps.read(summary, {}), ps.read(cluster, { path: { cluster_uid: 'c1' }, query: {} })]);
    assert.deepEqual(results[0].value, { active: { resilience: 3, cost: 1, waste: 7 } });
    assert.equal(results[0], results[1]);
    assert.deepEqual(results[2].value, { emission: {}, id: '1', uid: 'c1', name: 'prod' });
    assert.equal(fake.count('POST /auth/public_auth'), 1);
    assert.equal(fake.count('GET /alerts/summary'), 1);
    assert.deepEqual(fake.requests[0]?.body, { client_id: 'id', client_secret: SECRET });
    assert.equal(fake.violations.length, 0);
});

test('a cached read keeps its fetch time and expires after the TTL', async () => {
    const { clock, fake, ps } = setup();
    const first = await ps.read(summary, {});
    clock.advance(299_000);
    const second = await ps.read(summary, {});
    assert.equal(second.fetchedAtMs, first.fetchedAtMs);
    clock.advance(2_000);
    const third = await ps.read(summary, {});
    assert.equal(third.fetchedAtMs, first.fetchedAtMs + 301_000);
    assert.equal(fake.count('GET /alerts/summary'), 2);
});

test('the token is refreshed before it expires', async () => {
    const { clock, fake, ps } = setup({ tokenTtlSeconds: 600, policy: { cacheTtlMs: 1 } });
    await ps.read(summary, {});
    clock.advance(569_000);
    await ps.read(summary, {});
    assert.equal(fake.count('POST /auth/public_auth'), 1);
    clock.advance(2_000);
    await ps.read(summary, {});
    assert.equal(fake.count('POST /auth/public_auth'), 2);
});

test('the redactor drops a replaced access token once it has expired, and keeps one that can still authenticate', async () => {
    const { clock, fake, ps, redactor } = setup({ tokenTtlSeconds: 600, policy: { cacheTtlMs: 1 } });
    const tokens = (): string[] =>
        fake.requests.filter((request) => request.operation === 'GET /alerts/summary').map((request) => request.authorization?.slice('Bearer '.length) ?? '');
    await ps.read(summary, {});
    clock.advance(571_000);
    await ps.read(summary, {});
    const [first, second] = tokens();
    assert.notEqual(first, second);
    assert.equal(
        redactor.scrub(`a ${first} b ${second}`),
        'a [redacted] b [redacted]',
        'the first token is valid for 29 more seconds, and a request sent with it can still be answered',
    );

    clock.advance(571_000);
    await ps.read(summary, {});
    const third = tokens()[2];
    assert.equal(fake.count('POST /auth/public_auth'), 3);
    assert.equal(redactor.scrub(`a ${first} b ${second} c ${third}`), `a ${first} b [redacted] c [redacted]`);
});

test('a 401 is retried once with a fresh token', async () => {
    const { fake, ps } = setup({ policy: { cacheTtlMs: 1 } });
    await ps.read(summary, {});
    fake.expireTokens();
    const fetched = await ps.read(cluster, { path: { cluster_uid: 'c1' }, query: {} });
    assert.equal(fetched.value.name, 'prod');
    assert.deepEqual(
        fake.requests.map((request) => request.operation),
        ['POST /auth/public_auth', 'GET /alerts/summary', 'GET /clusters/{cluster_uid}', 'POST /auth/public_auth', 'GET /clusters/{cluster_uid}'],
    );
});

test('a second 401 means the credentials are rejected, and wrong credentials fail at auth', async () => {
    const { fake, ps } = setup();
    fake.failNext('GET /alerts/summary', { status: 401, body: { message: 'Unauthorized' } });
    fake.failNext('GET /alerts/summary', { status: 401, body: { message: 'Unauthorized' } });
    assert.deepEqual(await failureOf(ps.read(summary, {})), { kind: 'credentials_rejected' });
    assert.equal(fake.count('GET /alerts/summary'), 2);

    const clock = createTestClock();
    const wrong = new FakePerfectScale({ clock, credentials: { clientId: 'id', clientSecret: 'other' } });
    const redactor = createRedactor([]);
    const client = new PerfectScale({
        upstream: { baseUrl: new URL('https://perfectscale.test/public/v1'), clientId: 'id', clientSecret: new Secret(SECRET) },
        policy: POLICY,
        fetch: wrong.fetch,
        clock,
        log: createLogger(() => undefined, redactor),
        redactor,
    });
    assert.deepEqual(await failureOf(client.read(summary, {})), { kind: 'credentials_rejected' });
    assert.equal(wrong.count('GET /alerts/summary'), 0);
});

const AUTH = 'POST /auth/public_auth';

test('an auth call carries no bearer token, and a refused one is judged by its status alone, without a refresh', async () => {
    const cases: readonly (readonly [number, Failure])[] = [
        [400, { kind: 'credentials_rejected' }],
        [401, { kind: 'credentials_rejected' }],
        [403, { kind: 'forbidden', effect: 'read' }],
        [404, { kind: 'unavailable', status: 404, retryable: false }],
        [422, { kind: 'unavailable', status: 422, retryable: false }],
        [500, { kind: 'unavailable', status: 500, retryable: true }],
    ];
    for (const [status, failure] of cases) {
        const { fake, ps, logLines } = setup();
        fake.failNext(AUTH, { status, body: { message: `refused for client_secret=${SECRET}`, detail: 'refused', code: 'echo', retryable: true } });
        assert.deepEqual(await failureOf(ps.read(summary, {})), failure, `auth ${status}`);
        assert.deepEqual(
            fake.requests.map((request) => [request.operation, request.authorization]),
            [[AUTH, null]],
            `auth ${status} is one request without a bearer`,
        );
        assert.deepEqual(
            logLines.filter((line) => line.includes('refused')),
            [],
            `the body of auth ${status} reaches no log line`,
        );
    }
});

test('an auth call answered 429 waits as a data call does, within the same deadline as the data call after it', async () => {
    const { clock, fake, ps } = setup();
    fake.failNext(AUTH, { status: 429, body: { message: 'slow down' }, headers: { 'Retry-After': '7' } });
    assert.equal((await ps.read(summary, {})).value.active.waste, 7);
    assert.deepEqual(clock.sleeps, [7_250]);
    assert.deepEqual(
        fake.requests.map((request) => request.operation),
        [AUTH, AUTH, 'GET /alerts/summary'],
    );

    const late = setup();
    late.fake.failNext(AUTH, { status: 429, body: { message: 'slow down' }, headers: { 'Retry-After': '20' } });
    late.fake.failNext('GET /alerts/summary', { status: 429, body: { message: 'slow down' }, headers: { 'Retry-After': '20' } });
    assert.deepEqual(await failureOf(late.ps.read(summary, {})), { kind: 'throttled', retryInSeconds: 20 });
    assert.deepEqual(late.clock.sleeps, [20_250], 'the second wait would end after the 30 s the call may wait');

    const far = setup();
    far.fake.failNext(AUTH, { status: 429, body: { message: 'slow down' }, headers: { 'Retry-After': '120' } });
    assert.deepEqual(await failureOf(far.ps.read(summary, {})), { kind: 'throttled', retryInSeconds: 120 });
    assert.equal(far.fake.requests.length, 1);
});

test('a short wait for the rate window is slept through, a long one fails without sending', async () => {
    const { clock, fake, ps } = setup({ policy: { cacheTtlMs: 1 } });
    for (let i = 0; i < 9; i++) {
        await ps.read(summary, {});
        clock.advance(2);
    }
    assert.equal(fake.requests.length, 10);
    assert.deepEqual(ps.budget(), { remaining: 0, resets_in_s: 60 });

    clock.advance(35_000);
    const fetched = await ps.read(summary, {});
    assert.equal(fetched.value.active.cost, 1);
    assert.deepEqual(clock.sleeps, [25_232]);
    assert.equal(fake.requests.length, 11);

    const { fake: fake2, ps: ps2 } = setup({ policy: { cacheTtlMs: 1, maxWaitMs: 5_000 } });
    for (let i = 0; i < 9; i++) await ps2.read(cluster, { path: { cluster_uid: 'c1' }, query: { period: String(i) } });
    const sentBefore = fake2.requests.length;
    assert.deepEqual(await failureOf(ps2.read(summary, {})), { kind: 'rate_limited', retryInSeconds: 61, limit: 10 });
    assert.equal(fake2.requests.length, sentBefore);
});

test('a 429 from upstream is honoured: a short Retry-After is waited out once, a long one fails', async () => {
    const { clock, fake, ps } = setup();
    fake.failNext('GET /alerts/summary', { status: 429, body: { message: 'API rate limit exceeded' }, headers: { 'Retry-After': '7' } });
    const fetched = await ps.read(summary, {});
    assert.equal(fetched.value.active.waste, 7);
    assert.deepEqual(clock.sleeps, [7_250]);
    assert.equal(fake.count('GET /alerts/summary'), 2);

    fake.failNext('GET /clusters/{cluster_uid}', { status: 429, body: { message: 'API rate limit exceeded' }, headers: { 'Retry-After': '120' } });
    assert.deepEqual(await failureOf(ps.read(cluster, { path: { cluster_uid: 'c1' }, query: {} })), { kind: 'throttled', retryInSeconds: 120 });
    assert.equal(fake.count('GET /clusters/{cluster_uid}'), 1);
});

test('a count taken from the gateway leaves room for the requests still in flight', async () => {
    const { clock, fake, ps } = setup({ gateway: { rateHeaders: 'delta' } });
    const distinct = (name: string) => ps.read(cluster, { path: { cluster_uid: 'c1' }, query: { period: name } });
    await ps.read(summary, {});
    fake.holdNext(8);
    const inFlight = Array.from({ length: 8 }, (_, i) => outcomeOf(distinct(`first-${i}`)));
    await settle();
    assert.equal(fake.requests.length, 10);

    clock.advance(3_000);
    fake.release(1);
    await settle();
    assert.deepEqual(ps.budget(), { remaining: 0, resets_in_s: 57 });

    const more = await Promise.all(Array.from({ length: 8 }, (_, i) => outcomeOf(distinct(`second-${i}`))));
    assert.deepEqual(
        more,
        Array.from({ length: 8 }, () => 'rate_limited'),
    );
    assert.equal(fake.requests.length, 10, 'the gateway saw its limit of 10 and nothing more');
    fake.release();
    assert.deepEqual(
        await Promise.all(inFlight),
        Array.from({ length: 8 }, () => 'ok'),
    );
});

test('a slow answer whose reset is a countdown neither reopens a spent budget nor moves its reset later', async () => {
    const { clock, fake, ps } = setup({ gateway: { rateHeaders: 'delta' } });
    const distinct = (name: string) => outcomeOf(ps.read(cluster, { path: { cluster_uid: 'c1' }, query: { period: name } }));
    await ps.read(summary, {});
    fake.holdNext(1);
    const slow = distinct('slow');
    await settle();

    clock.advance(5_000);
    const quick: string[] = [];
    for (let i = 0; i < 8; i++) quick.push(await distinct(`quick-${i}`));
    assert.deepEqual(
        quick,
        [...Array<string>(6).fill('ok'), 'rate_limited', 'rate_limited'],
        'the request in flight is held against the count, so nine are sent',
    );
    assert.deepEqual(ps.budget(), { remaining: 0, resets_in_s: 55 });

    fake.release();
    assert.equal(await slow, 'ok');
    assert.deepEqual(ps.budget(), { remaining: 0, resets_in_s: 55 }, 'the answer says 7 remain and counts 60 s, both as of 5 s ago');
    const after = await Promise.all(Array.from({ length: 5 }, (_, i) => distinct(`after-${i}`)));
    assert.deepEqual(after, Array<string>(5).fill('rate_limited'));
    assert.equal(fake.requests.length, 9, 'nothing was sent that the gateway would refuse');
});

test('a gateway window that starts well after the one the client assumed is followed from a countdown reset', async () => {
    const { clock, fake, ps } = setup({ gateway: { rateHeaders: 'delta' } });
    const distinct = (name: string) => ps.read(cluster, { path: { cluster_uid: 'c1' }, query: { period: name } });
    clock.advance(20_000);
    for (let i = 0; i < 9; i++) await distinct(String(i));
    assert.deepEqual(ps.budget(), { remaining: 0, resets_in_s: 60 }, 'the gateway window began with the first request, 20 s into the one the client assumed');

    clock.advance(41_000);
    await distinct('next');
    assert.deepEqual(clock.sleeps, [19_250], 'the client waited for the gateway window to end, not for its own first guess');
    assert.equal(fake.requests.length, 11);
    assert.deepEqual(ps.budget(), { remaining: 9, resets_in_s: 60 });
});

test('a gateway window that starts within a second of the one the client assumed is followed from a countdown reset', async () => {
    const { clock, fake, ps } = setup({ gateway: { rateHeaders: 'delta' } });
    const distinct = (name: string) => ps.read(cluster, { path: { cluster_uid: 'c1' }, query: { period: name } });
    clock.advance(500);
    for (let i = 0; i < 9; i++) await distinct(String(i));

    clock.advance(35_000);
    await distinct('next');
    assert.deepEqual(clock.sleeps, [25_250], 'the gateway window ends 60.5 s after the client was built, and waiting only 60 s would earn a 429');
    assert.equal(fake.requests.length, 11);
    assert.deepEqual(ps.budget(), { remaining: 9, resets_in_s: 60 });
});

test('one call waits at most the configured time in total, across the window wait and a 429 wait', async () => {
    const { clock, fake, ps } = setup();
    for (let i = 0; i < 9; i++) await ps.read(cluster, { path: { cluster_uid: 'c1' }, query: { period: String(i) } });
    clock.advance(31_000);
    fake.failNext('GET /alerts/summary', { status: 429, body: { message: 'API rate limit exceeded' }, headers: { 'Retry-After': '29' } });
    assert.deepEqual(await failureOf(ps.read(summary, {})), { kind: 'throttled', retryInSeconds: 29 });
    assert.deepEqual(clock.sleeps, [29_250]);
    assert.equal(fake.count('GET /alerts/summary'), 1);
});

test('a late answer from the previous window that carries only a count does not close the current window', async () => {
    const { clock, fake, ps } = setup({ gateway: { rateHeaders: 'count' } });
    const distinct = (name: string) => ps.read(cluster, { path: { cluster_uid: 'c1' }, query: { period: name } });
    for (let i = 0; i < 8; i++) await distinct(String(i));
    fake.holdNext(1);
    const late = distinct('late');
    await settle();
    assert.equal(fake.requests.length, 10);

    clock.advance(61_000);
    await ps.read(summary, {});
    fake.release();
    await late;
    assert.deepEqual(ps.budget(), { remaining: 8, resets_in_s: 60 });
    await distinct('next');
    assert.deepEqual(clock.sleeps, []);
    assert.equal(fake.requests.length, 12);
});

test('a 429 without Retry-After or rate headers closes the budget for 60 seconds', async () => {
    const { clock, fake, ps } = setup({ gateway: { rateHeaders: 'none', limitPerMinute: 3 } });
    const distinct = (name: string) => ps.read(cluster, { path: { cluster_uid: 'c1' }, query: { period: name } });
    await ps.read(summary, {});
    await distinct('a');
    assert.deepEqual(await failureOf(distinct('b')), { kind: 'throttled', retryInSeconds: 60 });
    assert.equal(fake.requests.length, 4);
    assert.deepEqual(ps.budget(), { remaining: 0, resets_in_s: 60 });

    assert.deepEqual(
        await failureOf(distinct('c')),
        { kind: 'rate_limited', retryInSeconds: 61, limit: 10 },
        'the gateway named no limit, so the budget holds the documented one',
    );
    assert.equal(fake.requests.length, 4, 'the second call sent nothing');

    clock.advance(60_000);
    assert.equal((await distinct('c')).value.name, 'prod');
    assert.deepEqual(clock.sleeps, []);
    assert.equal(fake.requests.length, 5);
});

test('the client follows the gateway window when the gateway names its reset', async () => {
    const { clock, fake, ps } = setup({ gateway: { windowAnchorMs: WALL_CLOCK_MINUTE } });
    const distinct = (name: string) => ps.read(cluster, { path: { cluster_uid: 'c1' }, query: { period: name } });
    for (let i = 0; i < 9; i++) await distinct(String(i));
    assert.deepEqual(ps.budget(), { remaining: 0, resets_in_s: 53 });

    clock.advance(53_000);
    await distinct('next');
    assert.deepEqual(clock.sleeps, []);
    assert.deepEqual(ps.budget(), { remaining: 9, resets_in_s: 60 });
    assert.equal(fake.requests.length, 11);
});

test('a gateway with its own window and no rate headers refuses a burst across its boundary once, and the client then holds back', async () => {
    const { clock, fake, ps } = setup({ gateway: { rateHeaders: 'none', windowAnchorMs: WALL_CLOCK_MINUTE } });
    const distinct = (name: string) => ps.read(cluster, { path: { cluster_uid: 'c1' }, query: { period: name } });
    await ps.read(summary, {});
    clock.advance(54_000);
    for (let i = 0; i < 8; i++) await distinct(`first-${i}`);
    assert.deepEqual(ps.budget(), { remaining: 0, resets_in_s: 6 });

    clock.advance(6_000);
    const outcomes: string[] = [];
    for (let i = 0; i < 5; i++) outcomes.push(await outcomeOf(distinct(`second-${i}`)));
    assert.deepEqual(outcomes, ['ok', 'ok', 'throttled', 'rate_limited', 'rate_limited']);
    assert.equal(fake.requests.length, 13, 'ten in the first client window, then two accepted and one refused by the gateway');
});

test('a gateway with its own window that reports only a count is never sent more than it allows, across either window boundary', async () => {
    const { clock, fake, ps } = setup({ policy: { maxWaitMs: 60_000 }, gateway: { rateHeaders: 'count', windowAnchorMs: WALL_CLOCK_MINUTE } });
    const distinct = (name: string) => outcomeOf(ps.read(cluster, { path: { cluster_uid: 'c1' }, query: { period: name } }));
    const outcomes: string[] = [];
    for (let i = 0; i < 6; i++) outcomes.push(await distinct(`first-${i}`));
    clock.advance(56_000);
    for (let i = 0; i < 16; i++) outcomes.push(await distinct(`second-${i}`));
    assert.deepEqual(outcomes, [...Array<string>(16).fill('ok'), ...Array<string>(6).fill('rate_limited')], 'the gateway refused nothing');
    assert.deepEqual(clock.sleeps, [4_250], 'the client held back from 10:43:03 to the end of its own window at 10:43:07');
    assert.equal(
        fake.requests.length,
        17,
        'seven in the gateway window to 10:43:00, then three in the client window and seven after it, ten in the gateway window to 10:44:00',
    );
    assert.deepEqual(ps.budget(), { remaining: 0, resets_in_s: 60 });
});

test('the real fetch follows no redirect, so neither the client secret nor the access token reaches the address it names', async () => {
    const received: string[] = [];
    const elsewhere = createServer((request, response) => {
        received.push(`${request.method} ${request.url}`);
        response.writeHead(500).end();
    });
    await new Promise<void>((resolve) => elsewhere.listen(0, '127.0.0.1', resolve));
    const address = elsewhere.address();
    const location = `http://127.0.0.1:${typeof address === 'object' && address !== null ? address.port : 0}/elsewhere`;

    const clock = { now: () => Date.now(), sleep: (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)) };
    const fake = new FakePerfectScale({ clock, credentials: { clientId: 'id', clientSecret: SECRET } });
    fake.respond('GET /alerts/summary', { data: { active: { resilience: 3, cost: 1, waste: 7 } } });
    const upstream = await serveFake(fake);
    const logLines: string[] = [];
    const redactor = createRedactor([new Secret(SECRET)]);
    const ps = new PerfectScale({
        upstream: { baseUrl: new URL(upstream.baseUrl), clientId: 'id', clientSecret: new Secret(SECRET) },
        policy: POLICY,
        fetch: globalThis.fetch,
        clock,
        log: createLogger((line) => logLines.push(line), redactor),
        redactor,
    });
    try {
        fake.failNext(AUTH, { status: 307, body: null, headers: { location } });
        const atAuth = await failureOf(ps.read(summary, {}));
        fake.failNext('GET /alerts/summary', { status: 308, body: null, headers: { location } });
        const atData = await failureOf(ps.read(summary, {}));

        assert.deepEqual(received, [], 'the address the redirects name received nothing');
        assert.deepEqual(
            [atAuth, atData],
            [
                { kind: 'redirected', status: 307 },
                { kind: 'redirected', status: 308 },
            ],
        );
        assert.deepEqual(
            fake.requests.map((request) => request.operation),
            [AUTH, AUTH, 'GET /alerts/summary'],
        );
        assert.equal(logLines.join('').includes('elsewhere'), false, 'no log line carries the redirect target');
    } finally {
        await upstream.close();
        await new Promise((resolve) => elsewhere.close(resolve));
    }
});

test('a 5xx is not retried and is not cached', async () => {
    const { fake, ps } = setup();
    fake.failNext('GET /alerts/summary', { status: 503, body: { message: 'upstream unavailable' } });
    assert.deepEqual(await failureOf(ps.read(summary, {})), { kind: 'unavailable', status: 503, retryable: true });
    assert.equal(fake.count('GET /alerts/summary'), 1);
    assert.equal((await ps.read(summary, {})).value.active.resilience, 3);
    assert.equal(fake.count('GET /alerts/summary'), 2);
});

test('a malformed 200 names the operation and the JSON path, never the payload', async () => {
    const { fake, ps } = setup();
    fake.respond('GET /alerts/summary', { data: { active: 'lots' } });
    assert.deepEqual(await failureOf(ps.read(summary, {})), { kind: 'unexpected_response', operation: 'GET /alerts/summary', where: '$.data.active' });
    assert.equal(fake.count('GET /alerts/summary'), 1);
});

test('a network failure is reported as unavailable', async () => {
    const clock = createTestClock();
    const redactor = createRedactor([]);
    const ps = new PerfectScale({
        upstream: { baseUrl: new URL('https://perfectscale.test/public/v1'), clientId: 'id', clientSecret: new Secret(SECRET) },
        policy: POLICY,
        fetch: async () => {
            throw new TypeError('fetch failed');
        },
        clock,
        log: createLogger(() => undefined, redactor),
        redactor,
    });
    assert.deepEqual(await failureOf(ps.read(summary, {})), { kind: 'unavailable', status: null, retryable: true });
});

test('readPage places size and token in each dialect and resumes inside a cached page', async () => {
    const { fake, ps } = setup();
    fake.seed(
        'POST /alerts',
        ['a1', 'a2', 'a3', 'a4', 'a5'].map((id) => ({ id })),
    );
    fake.seed(
        'GET /clusters/{clusterUid}/node-groups',
        ['n1', 'n2', 'n3'].map((id) => ({ id })),
        { timeframe: 'P30D' },
    );

    const first = await ps.readPage(alerts, { body: { sort: { by: 'created_at' } } }, { limit: 2, at: FIRST });
    assert.deepEqual(first.value, { items: [{ id: 'a1' }, { id: 'a2' }], total: 5, at: FIRST, after: { token: 'off-2', offset: 0 }, extra: undefined });
    const resumed = await ps.readPage(alerts, { body: { sort: { by: 'created_at' } } }, { limit: 2, at: { token: null, offset: 1 } });
    assert.deepEqual(resumed.value.items, [{ id: 'a2' }]);
    assert.equal(fake.count('POST /alerts'), 1);

    const groups = await ps.readPage(nodeGroups, { path: { clusterUid: 'c1' } }, { limit: 600, at: { token: 'off-1', offset: 0 } });
    assert.deepEqual(groups.value, {
        items: [{ id: 'n2' }, { id: 'n3' }],
        total: null,
        at: { token: 'off-1', offset: 0 },
        after: null,
        extra: { timeframe: 'P30D', pagination: { next: null, prev: 'off-0', pageSize: 500 } },
    });

    assert.deepEqual(fake.sent('POST /alerts'), [{ path: '/alerts', query: {}, body: { page_size: 2, sort: { by: 'created_at' } } }]);
    assert.deepEqual(fake.sent('GET /clusters/{clusterUid}/node-groups'), [
        { path: '/clusters/c1/node-groups', query: { pageSize: '500', pageToken: 'off-1' }, body: null },
    ]);
    assert.equal(fake.violations.length, 0);
});

test('a write is sent once and clears the read cache', async () => {
    const { fake, ps } = setup();
    await ps.read(cluster, { path: { cluster_uid: 'c1' }, query: {} });
    await ps.write(remove, { path: { cluster_uid: 'c1' } });
    assert.deepEqual(await failureOf(ps.read(cluster, { path: { cluster_uid: 'c1' }, query: {} })), {
        kind: 'not_found',
        what: 'Cluster not found',
        hint: null,
    });
    assert.equal(fake.count('DELETE /clusters/{cluster_uid}'), 1);
    assert.equal(fake.count('GET /clusters/{cluster_uid}'), 2);
});

test('the fake rejects a request the vendored spec does not declare', async () => {
    const { fake, ps } = setup();
    const undeclared = read({ method: 'GET', path: '/clusters/{cluster_uid}', query: shape<{ window?: string }>(), parse: noBody });
    await ps.read(undeclared, { path: { cluster_uid: 'c1' }, query: { window: '7d' } });
    const unknown = read({ method: 'GET', path: '/nodes', parse: noBody });
    await failureOf(ps.read(unknown, {}));
    assert.deepEqual(fake.violations, ['GET /clusters/{cluster_uid}: undeclared query parameter window', 'undeclared operation GET /nodes']);
});

test('the log carries one line per request and never a credential', async () => {
    const { logLines, ps } = setup();
    await ps.read(summary, {});
    const log = logLines.join('');
    assert.equal(log.includes(SECRET), false);
    assert.equal(/Bearer|at-[0-9a-f]{24}/.test(log), false);
    const events = logLines.map((line) => JSON.parse(line) as { event: string; operation?: string; status?: number });
    assert.deepEqual(
        events.map(({ event, operation, status }) => [event, operation, status]),
        [
            ['upstream', 'POST /auth/public_auth', 200],
            ['upstream', 'GET /alerts/summary', 200],
        ],
    );
});

/** Answers the auth call from the fake, and holds every other request until its signal aborts it. */
function hangAfterAuth(inner: typeof fetch): typeof fetch {
    return async (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url.includes('/auth/')) return inner(input, init);
        const signal = init?.signal;
        return new Promise<Response>((_resolve, reject) => {
            signal?.addEventListener('abort', () => reject(signal.reason as Error), { once: true });
        });
    };
}

test('a request that does not answer is cut off at the end of the call, and the failure says whether a change may have happened', async () => {
    const { ps } = setup({ policy: { callTimeoutMs: 50 }, wrapFetch: hangAfterAuth });
    assert.deepEqual(await failureOf(ps.read(summary, {})), { kind: 'timed_out', sent: true, effect: 'read' });
    assert.deepEqual(await failureOf(ps.write(remove, { path: { cluster_uid: 'c1' } })), { kind: 'timed_out', sent: true, effect: 'write' });
});

test('a call whose time is used up by waiting fails without sending its next request', async () => {
    const { clock, fake, ps } = setup({ policy: { maxWaitMs: 60_000, callTimeoutMs: 20_000 } });
    for (let i = 0; i < 9; i++) await ps.read(cluster, { path: { cluster_uid: 'c1' }, query: { period: String(i) } });
    const call = ps.forCall();
    clock.advance(20_000);
    assert.deepEqual(await failureOf(call.read(summary, {})), { kind: 'timed_out', sent: false, effect: 'read' });
    assert.equal(fake.count('GET /alerts/summary'), 0);
});

test('a rate wait stops at the end of the call even when the wait limit is longer', async () => {
    const { clock, fake, ps } = setup({ policy: { maxWaitMs: 60_000, callTimeoutMs: 20_000 } });
    for (let i = 0; i < 9; i++) await ps.read(cluster, { path: { cluster_uid: 'c1' }, query: { period: String(i) } });
    clock.advance(30_000);
    assert.deepEqual(await failureOf(ps.read(summary, {})), { kind: 'rate_limited', retryInSeconds: 31, limit: 10 });
    assert.deepEqual(clock.sleeps, []);
    assert.equal(fake.count('GET /alerts/summary'), 0);
});

test('a call that joined a request another call gave up on for its own wait limit sends the request itself', async () => {
    const { clock, fake, ps } = setup();
    for (let i = 0; i < 9; i++) await ps.read(cluster, { path: { cluster_uid: 'c1' }, query: { period: String(i) } });
    // The budget is spent until 60 s after the start. The first call may wait until 50 s, the second until 70 s.
    clock.advance(20_000);
    const first = ps.forCall();
    clock.advance(20_000);
    const second = ps.forCall();
    const [a, b] = await Promise.all([outcomeOf(first.read(summary, {})), outcomeOf(second.read(summary, {}))]);
    assert.deepEqual([a, b], ['rate_limited', 'ok']);
    assert.deepEqual(clock.sleeps, [20_250]);
    assert.equal(fake.count('GET /alerts/summary'), 1);
});

test('a call that joined another call request stops at its own deadline, which may come first', async () => {
    const { clock, fake, ps } = setup({ policy: { callTimeoutMs: 500 }, wrapFetch: hangAfterAuth });
    const joiner = ps.forCall();
    clock.advance(200);
    const owner = ps.forCall();
    const started = performance.now();
    const ownerOutcome = failureOf(owner.read(summary, {}));
    assert.deepEqual(await failureOf(joiner.read(summary, {})), { kind: 'timed_out', sent: false, effect: 'read' });
    assert.ok(performance.now() - started < 450, 'the joiner stopped at its own deadline, 300 ms in, not at the owner deadline');
    assert.deepEqual(await ownerOutcome, { kind: 'timed_out', sent: true, effect: 'read' });
    assert.equal(fake.count('GET /alerts/summary'), 0, 'the one request never reached PerfectScale');
});

test('a call that joined a request whose owner timed out tries again with the time it has left', async () => {
    let held = false;
    const { clock, fake, ps } = setup({
        policy: { callTimeoutMs: 1000 },
        wrapFetch: (inner) => async (input, init) => {
            const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
            if (url.includes('/auth/') || held) return inner(input, init);
            held = true;
            return hangAfterAuth(inner)(input, init);
        },
    });
    const owner = ps.forCall();
    clock.advance(400);
    const joiner = ps.forCall();
    const [a, b] = await Promise.all([outcomeOf(owner.read(summary, {})), outcomeOf(joiner.read(summary, {}))]);
    assert.deepEqual([a, b], ['timed_out', 'ok']);
    assert.equal(fake.count('GET /alerts/summary'), 1, 'the first request hung before it reached PerfectScale, the retry answered');
});

test('a call that joined an auth request another call gave up on for its own wait limit authenticates itself', async () => {
    const { clock, fake, ps } = setup({ tokenTtlSeconds: 50 });
    for (let i = 0; i < 9; i++) await ps.read(cluster, { path: { cluster_uid: 'c1' }, query: { period: String(i) } });
    // The token needs replacing from 20 s on. The budget is spent until 60 s. The first call may wait until 50 s, the second until 70 s.
    clock.advance(20_000);
    const first = ps.forCall();
    clock.advance(20_000);
    const second = ps.forCall();
    const [a, b] = await Promise.all([outcomeOf(first.read(summary, {})), outcomeOf(second.read(cluster, { path: { cluster_uid: 'c1' }, query: {} }))]);
    assert.deepEqual([a, b], ['rate_limited', 'ok']);
    assert.equal(fake.count('POST /auth/public_auth'), 2);
    assert.equal(fake.count('GET /alerts/summary'), 0);
});

test('a rate wait that would leave the request less than its reserve before the deadline is refused, and nothing is sent', async () => {
    const { clock, fake, ps } = setup({ policy: { maxWaitMs: 60_000, callTimeoutMs: 30_000 } });
    for (let i = 0; i < 9; i++) await ps.read(cluster, { path: { cluster_uid: 'c1' }, query: { period: String(i) } });
    clock.advance(33_000);
    assert.deepEqual(await failureOf(ps.write(remove, { path: { cluster_uid: 'c1' } })), { kind: 'rate_limited', retryInSeconds: 28, limit: 10 });
    assert.deepEqual(clock.sleeps, [], 'a wait of 27.25 s fits the 30 s call but would leave under 5 s for the delete');
    assert.equal(fake.count('DELETE /clusters/{cluster_uid}'), 0);
});

test('a response whose body stops arriving is cut off at the deadline', async () => {
    const { ps } = setup({
        policy: { callTimeoutMs: 50 },
        wrapFetch: (inner) => async (input, init) => {
            const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
            if (url.includes('/auth/')) return inner(input, init);
            const signal = init?.signal;
            const body = new ReadableStream<Uint8Array>({
                start(controller) {
                    controller.enqueue(new TextEncoder().encode('{"data":'));
                    signal?.addEventListener('abort', () => controller.error(signal.reason), { once: true });
                },
            });
            return new Response(body, { status: 200 });
        },
    });
    assert.deepEqual(await failureOf(ps.read(summary, {})), { kind: 'timed_out', sent: true, effect: 'read' });
});

test('two 401s from a data endpoint do not mark the credentials as rejected', async () => {
    const { fake, ps } = setup();
    fake.failNext('GET /alerts/summary', { status: 401, body: { message: 'Unauthorized' } });
    fake.failNext('GET /alerts/summary', { status: 401, body: { message: 'Unauthorized' } });
    assert.equal(await outcomeOf(ps.read(summary, {})), 'credentials_rejected');
    assert.equal(ps.credentialsRejected(), false, 'two 401s from a data endpoint say nothing about the client secret');
});
