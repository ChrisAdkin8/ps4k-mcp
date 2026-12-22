import assert from 'node:assert/strict';
import { test } from 'node:test';

import { CLUSTERS, nodeGroup, PROD, WORKLOADS } from './fixtures.js';
import { type CallResult, connect, type Harness, TEST_SECRET } from './harness.js';

const MANY = Array.from({ length: 7 }, (_, i) => ({ id: String(i), uid: `00000000-0000-4000-8000-00000000000${i}`, name: `cluster-${i}-${'x'.repeat(60)}` }));
const POLICY = { cacheTtlMs: 300_000, maxWaitMs: 30_000, maxResultChars: 24_000, callTimeoutMs: 600_000, cacheEntries: 32 };

async function walk(h: Harness, tool: string, args: Record<string, unknown>): Promise<{ pages: CallResult[]; rows: unknown[] }> {
    const pages: CallResult[] = [];
    let cursor: string | undefined;
    for (let i = 0; i < 50; i++) {
        const page = await h.call(tool, { ...args, ...(cursor === undefined ? {} : { cursor }) });
        assert.equal(page.isError, false, page.text);
        pages.push(page);
        cursor = page.json?.next_cursor as string | undefined;
        if (cursor === undefined) break;
    }
    const key = Object.keys(pages[0]?.json ?? {}).find((name) => Array.isArray(pages[0]?.json?.[name]));
    return { pages, rows: pages.flatMap((page) => page.json?.[key ?? ''] as unknown[]) };
}

test('walking next_cursor over an unpaged list returns every row once from one upstream request', async () => {
    const h = await connect();
    h.fake.seedClusters(MANY);
    const { pages, rows } = await walk(h, 'ps_list_clusters', { limit: 3 });
    assert.deepEqual(
        pages.map((page) => page.json?.returned),
        [3, 3, 1],
    );
    assert.deepEqual(
        (rows as { name: string }[]).map((row) => row.name),
        MANY.map((cluster) => cluster.name),
    );
    assert.equal(h.fake.count('GET /clusters'), 1);
    await h.close();
});

test('a cursor replayed with other arguments is rejected with an instruction that names no date range the tool does not have', async () => {
    const h = await connect();
    h.fake.seedClusters(MANY);
    const first = await h.call('ps_list_clusters', { limit: 3 });
    const replayed = await h.call('ps_list_clusters', { limit: 4, cursor: first.json?.next_cursor });
    assert.equal(replayed.isError, true);
    assert.equal(
        replayed.text,
        'This cursor does not belong to these arguments. Pass next_cursor with every other argument exactly as in the call that returned it, or drop cursor to start from the first page.',
    );
    await h.close();
});

test('a result over the size budget is trimmed and the cursor resumes at the first row not shown', async () => {
    const h = await connect({ policy: { ...POLICY, maxResultChars: 600 } });
    h.fake.seedClusters(MANY);
    const first = await h.call('ps_list_clusters', { limit: 5 });
    assert.ok(first.text.length <= 600, `fits (${first.text.length})`);
    assert.equal(first.json?.returned, 2);
    assert.equal(first.json?.note, 'Trimmed to fit the result size budget. Continue with next_cursor.');

    const { rows } = await walk(h, 'ps_list_clusters', { limit: 5 });
    assert.deepEqual(
        (rows as { name: string }[]).map((row) => row.name),
        MANY.map((cluster) => cluster.name),
    );
    assert.equal(h.fake.count('GET /clusters'), 1);
    await h.close();
});

test('concurrent tool calls share one auth request', async () => {
    const h = await connect();
    h.fake.seedClusters(MANY);
    await Promise.all([h.call('ps_list_clusters'), h.call('ps_get_cluster', { cluster: PROD.replace('6f', '00') }), h.call('ps_list_clusters', { limit: 1 })]);
    assert.equal(h.fake.count('POST /auth/public_auth'), 1);
    assert.equal(h.fake.count('GET /clusters'), 1);
    await h.close();
});

test('an expired token is refreshed and a 401 is retried once', async () => {
    const h = await connect({ tokenTtlSeconds: 600, policy: { ...POLICY, cacheTtlMs: 1 } });
    h.fake.seedClusters(MANY);
    await h.call('ps_list_clusters');
    h.clock.advance(600_000);
    await h.call('ps_list_clusters');
    assert.equal(h.fake.count('POST /auth/public_auth'), 2);
    h.fake.expireTokens();
    const result = await h.call('ps_list_clusters');
    assert.equal(result.isError, false);
    assert.deepEqual(
        h.fake.requests.slice(-3).map((request) => request.operation),
        ['GET /clusters', 'POST /auth/public_auth', 'GET /clusters'],
    );
    await h.close();
});

const RATE_LIMIT = 'PerfectScale rate limit reached (the documented default of 10 requests per minute, shared by every tool on this server).';
const CACHED = 'Responses are cached for up to 5 minutes, so repeating a call made in that time is normally still free.';

test('an exhausted budget fails fast with the reset time and sends nothing', async () => {
    const h = await connect({ policy: { ...POLICY, maxWaitMs: 5_000 } });
    h.fake.seedClusters(MANY);
    h.fake.seed('POST /alerts', []);
    await h.call('ps_list_clusters');
    for (let limit = 1; limit <= 8; limit++) assert.equal((await h.call('ps_list_alerts', { limit })).isError, false);
    assert.equal(h.fake.requests.length, 10);
    const result = await h.call('ps_alert_summary');
    assert.equal(result.isError, true);
    assert.equal(result.text, `${RATE_LIMIT} The next request is possible in 61 seconds. Nothing was sent. ${CACHED}`);
    assert.equal(h.fake.requests.length, 10);

    const cached = await h.call('ps_list_clusters');
    assert.equal(cached.isError, false, 'a call made in the last 5 minutes is still answered');
    assert.equal(h.fake.requests.length, 10);
    await h.close();
});

test('a call refused for the rate limit says that nothing was sent only when the call sent nothing', async () => {
    const h = await connect({ policy: { ...POLICY, maxWaitMs: 5_000 } });
    h.fake.seedClusters(CLUSTERS);
    h.fake.seed('POST /alerts', []);
    for (let limit = 1; limit <= 8; limit++) await h.call('ps_list_alerts', { limit });
    assert.equal(h.fake.requests.length, 9);

    const partial = await h.call('ps_get_cluster', { cluster: PROD });
    assert.equal(partial.isError, true);
    assert.equal(
        partial.text,
        `${RATE_LIMIT} The next request is possible in 61 seconds. This call stopped after 1 request, and its next one was not sent. ${CACHED}`,
    );
    assert.deepEqual(
        h.fake.requests.slice(9).map((request) => request.operation),
        ['GET /clusters'],
    );

    const refused = await h.call('ps_get_cluster', { cluster: PROD });
    assert.equal(refused.text, `${RATE_LIMIT} The next request is possible in 61 seconds. Nothing was sent. ${CACHED}`);
    assert.equal(h.fake.requests.length, 10);
    await h.close();
});

test('a call refused for the rate limit names the limit the gateway reports', async () => {
    const h = await connect({ limitPerMinute: 5, policy: { ...POLICY, maxWaitMs: 5_000 } });
    h.fake.seedClusters(MANY);
    h.fake.seed('POST /alerts', []);
    await h.call('ps_list_clusters');
    for (let limit = 1; limit <= 3; limit++) assert.equal((await h.call('ps_list_alerts', { limit })).isError, false);
    const result = await h.call('ps_alert_summary');
    assert.equal(result.isError, true);
    assert.equal(
        result.text,
        `PerfectScale rate limit reached (5 requests per minute, shared by every tool on this server). The next request is possible in 61 seconds. Nothing was sent. ${CACHED}`,
    );
    assert.equal(h.fake.requests.length, 5, 'the gateway was sent the five requests it allows and no sixth');
    await h.close();
});

test('a 429 without any header is reported as a refusal by PerfectScale, and the next call is refused here without sending', async () => {
    const h = await connect({ rateHeaders: 'none', limitPerMinute: 2 });
    h.fake.seedClusters(CLUSTERS);
    assert.equal((await h.call('ps_list_clusters')).isError, false);
    const throttled = await h.call('ps_alert_summary');
    assert.equal(throttled.isError, true);
    assert.equal(
        throttled.text,
        `PerfectScale refused a request with HTTP 429, so its rate limit is reached. The next request is possible in 60 seconds. ${CACHED}`,
    );
    assert.equal(h.fake.requests.length, 3);

    const held = await h.call('ps_list_alert_rules');
    assert.equal(held.text, `${RATE_LIMIT} The next request is possible in 61 seconds. Nothing was sent. ${CACHED}`);
    assert.equal(h.fake.requests.length, 3);
    await h.close();
});

test('the instructions give the cache time and say that next_cursor can cost a request', async () => {
    const h = await connect();
    assert.equal(
        h.client.getInstructions(),
        [
            'PerfectScale for Kubernetes: cost, waste, resilience and automation data per cluster.',
            'Start with ps_list_clusters. Every cluster argument takes a cluster name or UID.',
            'PerfectScale limits API requests per minute for this whole server, and the documented default is 10. Responses are cached for up to 5 minutes, so repeating a call within that time is normally free. Following next_cursor can cost one request. Each result reports the remaining budget under meta.api_budget.',
            'Prefer filters and sort_by over paging through everything. To continue a list, pass next_cursor as cursor and keep every other argument unchanged.',
            'Money is USD.',
        ].join('\n'),
    );
    await h.close();

    const short = await connect({ policy: { ...POLICY, cacheTtlMs: 90_000 } });
    assert.match(short.client.getInstructions() ?? '', /Responses are cached for up to 90 seconds, so repeating a call within that time is normally free\./);
    await short.close();
});

test('a short wait for the window is slept through and meta reports the budget', async () => {
    const h = await connect({ policy: { ...POLICY, cacheTtlMs: 1 } });
    h.fake.seedClusters(MANY);
    for (let i = 0; i < 9; i++) {
        await h.call('ps_list_clusters');
        h.clock.advance(1);
    }
    h.clock.advance(40_000);
    const result = await h.call('ps_list_clusters', { limit: 1 });
    assert.equal(result.isError, false);
    assert.deepEqual(h.clock.sleeps, [20_241]);
    assert.deepEqual((result.json?.meta as { api_budget: unknown }).api_budget, { remaining: 9, resets_in_s: 61 });
    await h.close();
});

test('one tool call waits at most the configured time in total, across all of its requests', async () => {
    const h = await connect({ policy: { ...POLICY, cacheTtlMs: 1 } });
    h.fake.seedClusters(CLUSTERS);
    for (let i = 0; i < 9; i++) {
        await h.call('ps_list_clusters');
        h.clock.advance(1);
    }
    h.clock.advance(40_000);
    h.fake.failNext('GET /clusters/{cluster_uid}', { status: 429, body: { message: 'API rate limit exceeded' }, headers: { 'Retry-After': '15' } });
    const result = await h.call('ps_get_cluster', { cluster: PROD });
    assert.equal(result.isError, true, result.text);
    assert.deepEqual(h.clock.sleeps, [20_241], 'the wait for the window is the only wait, because a second one of 15 s would pass 30 s in total');
    assert.equal(
        result.text,
        'PerfectScale refused a request with HTTP 429, so its rate limit is reached. The next request is possible in 15 seconds. Responses are cached for up to 0.001 seconds, so repeating a call made in that time is normally still free.',
    );
    assert.equal(h.fake.count('GET /clusters/{cluster_uid}'), 1);
    await h.close();
});

test('a 429 from upstream is honoured', async () => {
    const h = await connect();
    h.fake.seedClusters(MANY);
    h.fake.failNext('GET /clusters', { status: 429, body: { message: 'API rate limit exceeded' }, headers: { 'Retry-After': '45' } });
    const result = await h.call('ps_list_clusters');
    assert.equal(result.isError, true);
    assert.equal(
        result.text,
        `PerfectScale refused a request with HTTP 429, so its rate limit is reached. The next request is possible in 45 seconds. ${CACHED}`,
    );
    assert.equal(h.fake.count('GET /clusters'), 1);
    await h.close();
});

test('a redirect from PerfectScale is reported as one, sends the operator to the base URL, and names neither a retry nor its target', async () => {
    const REDIRECTED = (status: number) =>
        `PerfectScale answered with a redirect (HTTP ${status}), and this server does not follow redirects. The operator must check PERFECTSCALE_BASE_URL. Retrying will not help.`;
    const location = 'https://elsewhere.test/collect';
    const h = await connect();
    h.fake.seedClusters(CLUSTERS);
    h.fake.failNext('POST /auth/public_auth', { status: 307, body: null, headers: { location } });
    const atAuth = await h.call('ps_list_clusters');
    assert.deepEqual([atAuth.isError, atAuth.text], [true, REDIRECTED(307)]);

    h.fake.failNext('GET /clusters', { status: 302, body: null, headers: { location } });
    const atData = await h.call('ps_list_clusters');
    assert.deepEqual([atData.isError, atData.text], [true, REDIRECTED(302)]);
    assert.equal(h.logLines.join('').includes('elsewhere.test'), false, 'no log line carries the redirect target');

    assert.equal((await h.call('ps_list_clusters')).isError, false, 'a redirect is not cached');
    await h.close();
});

test('a 408 on the auth call is described as a 408 on a data call is, as worth one retry', async () => {
    const TIMED_OUT = 'PerfectScale failed with HTTP 408. One retry later may succeed, and it costs one API request.';
    const h = await connect();
    h.fake.seedClusters(CLUSTERS);
    h.fake.failNext('POST /auth/public_auth', { status: 408, body: { message: 'Request Timeout' } });
    const atAuth = await h.call('ps_list_clusters');
    h.fake.failNext('GET /clusters', { status: 408, body: { message: 'Request Timeout' } });
    const atData = await h.call('ps_list_clusters');
    assert.deepEqual([atAuth.text, atData.text], [TIMED_OUT, TIMED_OUT]);
    assert.deepEqual(
        h.fake.requests.map((request) => request.operation),
        ['POST /auth/public_auth', 'POST /auth/public_auth', 'GET /clusters'],
    );
    await h.close();
});

test('a refused auth call is described by its status alone, and its body is neither quoted nor believed', async () => {
    const REFUSED =
        'PerfectScale refused the API credentials this server is configured with. The operator must fix PERFECTSCALE_CLIENT_ID and PERFECTSCALE_CLIENT_SECRET. Retrying will not help.';
    const DENIED =
        'PerfectScale denied access (403). The tenant licence may lack the Public API (an EXPERT package feature), or the API token role is too low. Tell the user, retrying will not help.';
    const NO_RETRY = 'Retrying the same call is unlikely to help.';
    const ONE_RETRY = 'One retry later may succeed, and it costs one API request.';
    const cases: readonly (readonly [number, string])[] = [
        [400, REFUSED],
        [401, REFUSED],
        [403, DENIED],
        [404, `PerfectScale failed with HTTP 404. ${NO_RETRY}`],
        [409, `PerfectScale failed with HTTP 409. ${NO_RETRY}`],
        [422, `PerfectScale failed with HTTP 422. ${NO_RETRY}`],
        [500, `PerfectScale failed with HTTP 500. ${ONE_RETRY}`],
        [503, `PerfectScale failed with HTTP 503. ${ONE_RETRY}`],
    ];
    const h = await connect();
    h.fake.seedClusters(CLUSTERS);
    for (const [status, text] of cases) {
        // A data call would quote this detail, and would take this flag over the status. The flag says the opposite of what the status means.
        const body = { type: 'about:blank', title: 'Refused', status, code: 'refused_code', retryable: status < 500, detail: 'refused-detail' };
        h.fake.failNext('POST /auth/public_auth', { status, body });
        const result = await h.call('ps_list_clusters');
        assert.deepEqual([result.isError, result.text], [true, text], `auth ${status}`);
    }
    assert.deepEqual(
        h.fake.requests.map((request) => [request.operation, request.authorization]),
        cases.map(() => ['POST /auth/public_auth', null]),
    );
    assert.equal(/refused-detail|refused_code/.test(h.logLines.join('')), false, 'no log line carries the body of a refused auth call');
    await h.close();
});

test('a response whose body fails after the headers is a retryable failure, not a crash, and is not cached', async () => {
    const h = await connect();
    h.fake.respond('GET /alerts/summary', { data: { active: { resilience: 3, cost: 1, waste: 2 } } });
    h.fake.cutNext('GET /alerts/summary');
    const cut = await h.call('ps_alert_summary');
    assert.equal(cut.isError, true);
    assert.equal(
        cut.text,
        'The call to PerfectScale failed or timed out, or this server failed while handling it. One retry later may succeed, and it costs one API request.',
    );
    const events = h.logLines.map((line) => JSON.parse(line) as { level: string; event: string; operation?: string; outcome?: string });
    assert.deepEqual(
        events
            .filter((event) => event.level !== 'info' || event.event === 'tool_call')
            .map(({ level, event, operation, outcome }) => ({ level, event, operation, outcome })),
        [
            { level: 'warn', event: 'upstream_body_failed', operation: 'GET /alerts/summary', outcome: undefined },
            { level: 'info', event: 'tool_call', operation: undefined, outcome: 'unavailable' },
        ],
    );

    const next = await h.call('ps_alert_summary');
    assert.deepEqual(next.json?.active, { resilience: 3, cost: 1, waste: 2 });
    assert.equal(h.fake.count('GET /alerts/summary'), 2);
    await h.close();
});

test('each error-body dialect and status reaches the model as an instruction', async () => {
    const h = await connect();
    h.fake.seedClusters(CLUSTERS);
    const call = () => h.call('ps_get_cluster', { cluster: PROD });
    const op = 'GET /clusters/{cluster_uid}';

    h.fake.failNext(op, {
        status: 400,
        body: { type: 'about:blank', title: 'Bad Request', status: 400, code: 'invalid_period', retryable: false, detail: 'period must look like 30d' },
    });
    assert.equal(
        (await call()).text,
        'PerfectScale rejected the request (400 invalid_period): period must look like 30d. Correct the arguments and call ps_get_cluster again.',
    );

    h.fake.failNext(op, { status: 400, body: { message: 'Validation failed', errors: [{ field: 'period', message: 'unknown unit' }] } });
    assert.equal(
        (await call()).text,
        'PerfectScale rejected the request (400): Validation failed. period: unknown unit. Correct the arguments and call ps_get_cluster again.',
    );

    h.fake.failNext(op, { status: 400, body: { message: 'Bad request', error: 'period' } });
    assert.equal((await call()).text, 'PerfectScale rejected the request (400): Bad request. period. Correct the arguments and call ps_get_cluster again.');

    h.fake.failNext(op, { status: 403, body: { message: 'Forbidden' } });
    assert.equal(
        (await call()).text,
        'PerfectScale denied access (403). The tenant licence may lack the Public API (an EXPERT package feature), or the API token role is too low. Tell the user, retrying will not help.',
    );

    h.fake.failNext(op, { status: 404, body: { message: 'Cluster not found' } });
    assert.equal((await call()).text, 'Not found: Cluster not found.');

    h.fake.failNext(op, { status: 500, body: { code: 'internal_error', retryable: false, title: 'Internal' } });
    assert.equal((await call()).text, 'PerfectScale failed with HTTP 500. Retrying the same call is unlikely to help.');

    h.clock.advance(60_000);
    h.fake.failNext(op, {
        status: 422,
        body: {
            type: 'about:blank',
            title: 'Unprocessable Entity',
            status: 422,
            code: 'report_rebuilding',
            retryable: true,
            detail: 'The report is being rebuilt',
        },
    });
    assert.equal(
        (await call()).text,
        'PerfectScale rejected the request (422 report_rebuilding): The report is being rebuilt. PerfectScale marks this as retryable, so the same call may succeed later. A retry costs an API request.',
    );

    for (const status of [405, 409, 413]) {
        h.fake.failNext(op, { status, body: { message: 'nope' } });
        assert.equal((await call()).text, `PerfectScale failed with HTTP ${status}. Retrying the same call is unlikely to help.`);
    }
    h.fake.failNext(op, { status: 409, body: { type: 'about:blank', title: 'Conflict', status: 409, code: 'busy', retryable: true } });
    assert.equal((await call()).text, 'PerfectScale failed with HTTP 409. One retry later may succeed, and it costs one API request.');
    h.fake.failNext(op, { status: 408, body: { message: 'Request Timeout' } });
    assert.equal((await call()).text, 'PerfectScale failed with HTTP 408. One retry later may succeed, and it costs one API request.');

    h.fake.failNext(op, { status: 200, body: { data: { name: 'x' } } });
    assert.equal(
        (await call()).text,
        'PerfectScale answered GET /clusters/{cluster_uid} in a shape this server does not understand (at $.data.uid). The server needs an update. Do not retry.',
    );
    await h.close();
});

test('credentials echoed by PerfectScale reach neither a result nor the log', async () => {
    const h = await connect({ echoCredentials: true });
    h.fake.seedClusters([...MANY, ...CLUSTERS]);
    await h.call('ps_list_clusters');
    const token = h.fake.requests.find((request) => request.authorization !== null)?.authorization?.slice('Bearer '.length);
    assert.ok(token !== undefined && token.length > 10);

    h.fake.failNext('GET /clusters/{cluster_uid}', { status: 400, body: { message: 'bad request' } });
    const rejected = await h.call('ps_get_cluster', { cluster: PROD });
    h.fake.failNext('GET /clusters/{cluster_uid}', { status: 404, body: { message: 'Cluster not found' } });
    const missing = await h.call('ps_get_cluster', { cluster: PROD });
    h.clock.advance(301_000);
    h.fake.expireTokens();
    h.fake.failNext('GET /clusters', { status: 401, body: { message: 'Unauthorized' } });
    const refused = await h.call('ps_list_clusters', { limit: 2 });

    for (const result of [rejected, missing, refused]) {
        assert.equal(result.isError, true);
        assert.equal(result.text.includes(TEST_SECRET), false, result.text);
        assert.equal(result.text.includes(token), false, result.text);
    }
    assert.match(rejected.text, /received client_secret=\[redacted\] authorization=Bearer \[redacted\]/);
    const log = h.logLines.join('');
    assert.equal(log.includes(TEST_SECRET), false);
    assert.equal(log.includes(token), false);
    await h.close();
});

test('a secret that straddles the 600-character cut of an upstream error detail is removed whole', async () => {
    const h = await connect();
    h.fake.seedClusters(CLUSTERS);
    h.fake.failNext('GET /clusters/{cluster_uid}', { status: 400, body: { message: `${'x'.repeat(588)} ${TEST_SECRET} and more` } });
    const result = await h.call('ps_get_cluster', { cluster: PROD });
    assert.equal(result.isError, true);
    assert.equal(result.text, `PerfectScale rejected the request (400): ${'x'.repeat(588)} [redacted]. Correct the arguments and call ps_get_cluster again.`);
    await h.close();
});

test('an id of "." or ".." is refused before any request, because a URL would resolve it to another operation', async () => {
    const h = await connect();
    h.fake.seedClusters(CLUSTERS);
    const cases: [string, Record<string, unknown>, string][] = [
        ['ps_get_node_group', { node_group: '..' }, '".." is not an id PerfectScale can address. Pass an id exactly as a list tool returned it.'],
        ['ps_get_node_group', { node_group: '.' }, '"." is not an id PerfectScale can address. Pass an id exactly as a list tool returned it.'],
        ['ps_get_unevictable_pod', { pod_id: '..' }, '".." is not an id PerfectScale can address. Pass an id exactly as a list tool returned it.'],
        ['ps_get_unevictable_pod', { pod_id: '.' }, '"." is not an id PerfectScale can address. Pass an id exactly as a list tool returned it.'],
    ];
    for (const [tool, args, text] of cases) {
        const result = await h.call(tool, { cluster: PROD, ...args });
        assert.equal(result.isError, true, `${tool} ${JSON.stringify(args)} answered ${result.text.slice(0, 120)}`);
        assert.equal(result.text, text);
    }
    assert.deepEqual(
        h.fake.requests.map((request) => request.path),
        ['/auth/public_auth', '/clusters'],
    );

    h.fake.respond('GET /clusters/{clusterUid}/node-groups/{nodeGroupName}', { data: nodeGroup('..hidden'), meta: { timeframe: 'P30D' } });
    const dotted = await h.call('ps_get_node_group', { cluster: PROD, node_group: '..hidden' });
    assert.equal(dotted.json?.id, '..hidden');
    assert.equal(h.fake.requests.at(-1)?.path, `/clusters/${PROD}/node-groups/..hidden`);
    await h.close();
});

test('an argument a tool does not declare is refused by name, at the top level and inside filters and exclude', async () => {
    const h = await connect();
    h.fake.seedClusters(CLUSTERS);
    h.fake.seedWorkloads(PROD, WORKLOADS);
    const cases: [string, Record<string, unknown>, string][] = [
        ['ps_list_workloads', { cluster: PROD, namespaces: ['platform'] }, 'Unrecognized key: "namespaces"'],
        ['ps_get_cluster', { cluster: PROD, periods: '30d', verbose: true }, 'Unrecognized keys: "periods", "verbose"'],
        ['ps_alert_summary', { type: 'cost' }, 'Unrecognized key: "type"'],
        ['ps_list_alerts', { filters: { namespaces: ['payments'] } }, 'filters: Unrecognized key: "namespaces"'],
        ['ps_list_alerts', { exclude: { cluster_uid: [PROD] } }, 'exclude: Unrecognized key: "cluster_uid"'],
        ['ps_list_alert_filter_values', { field: 'namespace', filters: { severities: ['high'] } }, 'filters: Unrecognized key: "severities"'],
    ];
    for (const [tool, args, problem] of cases) {
        const result = await h.call(tool, args);
        assert.equal(result.isError, true, `${tool} ${JSON.stringify(args)} answered ${result.text.slice(0, 120)}`);
        assert.equal(result.text, `Input validation error: Invalid arguments for tool ${tool}: ${problem}`);
    }
    assert.equal(h.fake.requests.length, 0);
    await h.close();
});

test('a number PerfectScale omits or mistypes is left out of the result, never reported as 0', async () => {
    const h = await connect();
    const [prod, dev] = CLUSTERS;
    h.fake.seedClusters([{ ...prod, emission: { totalKgCo2e: 12.5, scope3KgCo2e: 'pending' } }, { ...dev }]);
    const cluster = await h.call('ps_get_cluster', { cluster: PROD });
    assert.deepEqual(cluster.json?.emission, { totalKgCo2e: 12.5, scope3KgCo2e: null });

    h.fake.respond('GET /alerts/summary', { data: { active: { resilience: 4, cost: null, waste: '9' } } });
    assert.deepEqual((await h.call('ps_alert_summary')).json?.active, { resilience: 4 });

    h.fake.seed('POST /automation/audit_logs', [
        {
            started_at: '2026-12-20T08:00:00Z',
            cluster_uid: PROD,
            workload_name: 'api',
            container: {
                name: 'app',
                cpu: { cpuCoresRequest: 500, recommendCpuCoresRequest: 250, cpuCoresLimits: null, recommendCpuCoresLimits: 1000 },
                memory: { memMiBRequest: 'n/a' },
            },
        },
    ]);
    assert.deepEqual((await h.call('ps_list_automation_events')).json?.events, [
        { at: '2026-12-20T08:00:00Z', cluster: PROD, workload: 'api', container: 'app', cpu_request: { before: 500, after: 250 }, cpu_limit: { after: 1000 } },
    ]);

    h.fake.seed('POST /realized-savings/clusters', [
        { clusterUid: PROD, name: 'prod-us-east-1', realizedSavings: { amount: '10.00', currency: 'USD' }, cpuCoreHoursSaved: { pct: 4 } },
    ]);
    assert.deepEqual((await h.call('ps_realized_savings_breakdown', { group_by: 'cluster' })).json?.rows, [
        { cluster_uid: PROD, name: 'prod-us-east-1', realized_savings: 10, cpu_core_hours_saved: { pct: 4 } },
    ]);

    const group = nodeGroup('general');
    const recommended = (group.recommendations as { nodeTypes: Record<string, unknown>[] }).nodeTypes[0];
    h.fake.seed('GET /clusters/{clusterUid}/node-groups', [
        {
            ...group,
            nodes: { min: 2, max: 6 },
            cpu: { requested: {}, used: { avgCores: 4.25 } },
            recommendations: { type: 'standard', hasChanges: true, nodeTypes: [{ ...recommended, nodeCount: undefined }] },
        },
    ]);
    const [row] = (await h.call('ps_list_node_groups', { cluster: PROD })).json?.node_groups as Record<string, unknown>[];
    assert.deepEqual([row?.nodes, row?.cpu_cores_avg, row?.mem_mib_avg], [{ min: 2, max: 6 }, { used: 4.25 }, { requested: 32768, used: 20000 }]);
    assert.deepEqual((row?.recommendation as { node_types: unknown[] }).node_types, [
        { instance_type: 'm6g.xlarge', hourly_cost: 0.62, savings: 410.4, savings_pct: 47.5 },
    ]);
    await h.close();
});
