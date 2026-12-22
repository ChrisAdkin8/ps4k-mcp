import assert from 'node:assert/strict';
import { test } from 'node:test';

import { resolveRange, scopeOf } from '../src/domains/savings.js';
import { ToolError } from '../src/failure.js';
import { CLUSTERS, DEV, nodeGroup, PROD } from './fixtures.js';
import { connect } from './harness.js';

const usd = (amount: string | number) => ({ amount, currency: 'USD' });
const SUMMARY = {
    totalCost: usd('1200.50'),
    baselineCost: usd(1500),
    realizedSavings: usd('299.50'),
    realizedSavingsPct: 19.966,
    automatedCost: usd('800'),
    notAutomatedCost: usd('400.50'),
    resiliencyIssuesAddressed: 12,
};

function row(i: number): Record<string, unknown> {
    return {
        clusterUid: PROD,
        name: `cluster-${i}`,
        pricingSource: 'cloud_provider',
        transmissionStatus: 'in_progress',
        upgradeStatus: 'none',
        totalCost: usd(`${100 * i}.00`),
        realizedSavings: usd(`${10 * i}.5`),
        realizedSavingsPct: 10.5,
        cpuCoreHoursSaved: { absolute: 12.345, pct: 4 },
        memoryGbHoursSaved: { absolute: 40, pct: 6 },
    };
}

test('a summary without dates covers the last 30 days including today, for the whole tenant', async () => {
    const h = await connect();
    h.fake.respond('POST /realized-savings/summary', { data: SUMMARY });
    const result = await h.call('ps_realized_savings_summary');
    assert.deepEqual(result.json, {
        scope: { level: 'tenant' },
        range: { start_date: '2026-11-22', end_date: '2026-12-22' },
        total_cost: 1200.5,
        baseline_cost: 1500,
        realized_savings: 299.5,
        realized_savings_pct: 19.97,
        automated_cost: 800,
        not_automated_cost: 400.5,
        resiliency_issues_addressed: 12,
        meta: { as_of: '2026-12-21T10:42:07Z', api_budget: { remaining: 8, resets_in_s: 60 } },
    });
    assert.deepEqual(h.fake.sent('POST /realized-savings/summary'), [
        { path: '/realized-savings/summary', query: {}, body: { endDate: '2026-12-22', startDate: '2026-11-22' } },
    ]);
    await h.close();
});

test('cluster, namespace and workload narrow the summary to the matching endpoint', async () => {
    const h = await connect();
    h.fake.seedClusters(CLUSTERS);
    for (const level of ['clusters', 'namespaces', 'workloads']) h.fake.respond(`POST /realized-savings/${level}/summary`, { data: SUMMARY });
    const range = { start_date: '2026-09-01', end_date: '2026-10-01' };
    const cluster = await h.call('ps_realized_savings_summary', { ...range, cluster: 'dev' });
    assert.deepEqual(cluster.json?.scope, { level: 'cluster', cluster: { uid: DEV, name: 'dev' } });
    await h.call('ps_realized_savings_summary', { ...range, cluster: PROD, namespace: 'payments' });
    await h.call('ps_realized_savings_summary', { ...range, cluster: PROD, namespace: 'payments', workload_id: 'payments-Deployment-api' });
    const dates = { endDate: '2026-10-01', startDate: '2026-09-01' };
    assert.deepEqual(h.fake.sent('POST /realized-savings/clusters/summary')[0]?.body, { ...dates, clusterUid: DEV });
    assert.deepEqual(h.fake.sent('POST /realized-savings/namespaces/summary')[0]?.body, { ...dates, clusterUid: PROD, namespace: 'payments' });
    assert.deepEqual(h.fake.sent('POST /realized-savings/workloads/summary')[0]?.body, {
        ...dates,
        clusterUid: PROD,
        namespace: 'payments',
        workloadId: 'payments-Deployment-api',
    });
    await h.close();
});

test('half a range, a backwards range, or a scope without its parent fails before any request', async () => {
    const h = await connect();
    const cases: [Record<string, unknown>, string][] = [
        [{ start_date: '2026-09-01' }, 'Pass start_date and end_date together, or neither for the last 30 days.'],
        [{ start_date: '2026-09-01', end_date: '2026-09-01' }, 'end_date 2026-09-01 must be after start_date 2026-09-01. end_date is exclusive.'],
        [{ namespace: 'payments' }, 'namespace and workload_id need cluster. Add cluster, or drop them for the whole tenant.'],
        [{ cluster: PROD, workload_id: 'x' }, 'workload_id needs namespace. Add the namespace of that workload.'],
    ];
    for (const [args, text] of cases) {
        const result = await h.call('ps_realized_savings_summary', args);
        assert.equal(result.isError, true);
        assert.equal(result.text, text);
    }
    assert.equal(h.fake.requests.length, 0);
    await h.close();
});

test('a 422 partial_month_range passes upstream detail through with the next step', async () => {
    const h = await connect();
    h.fake.failNext('POST /realized-savings/summary', {
        status: 422,
        body: {
            type: 'about:blank',
            title: 'Unprocessable Entity',
            status: 422,
            code: 'partial_month_range',
            retryable: false,
            detail: 'Data older than 6 months is kept per calendar month, so a range that starts before 2026-06-21 must start on the 1st of a month and end on the 1st of a month or in the current month. Use startDate 2026-04-01 and endDate 2026-12-01 instead.',
        },
    });
    const result = await h.call('ps_realized_savings_summary', { start_date: '2026-04-10', end_date: '2026-12-01' });
    assert.equal(result.isError, true);
    assert.equal(
        result.text,
        'PerfectScale rejected the request (422 partial_month_range): Data older than 6 months is kept per calendar month, so a range that starts before 2026-06-21 must start on the 1st of a month and end on the 1st of a month or in the current month. Use startDate 2026-04-01 and endDate 2026-12-01 instead. Call ps_realized_savings_summary again with start_date and end_date set to that range.',
    );
    await h.close();
});

test('the breakdown per cluster pages the camelCase body dialect and maps sort and filters', async () => {
    const h = await connect();
    h.fake.seedClusters(CLUSTERS);
    h.fake.seed('POST /realized-savings/clusters', [row(1), row(2), row(3)]);
    const args = { group_by: 'cluster', only: ['dev', PROD], pricing_source: ['doit'], sort_by: 'total_cost', order: 'asc', limit: 2 };
    const first = await h.call('ps_realized_savings_breakdown', args);
    assert.deepEqual(first.json?.group_by, 'cluster');
    assert.deepEqual(first.json?.range, { start_date: '2026-11-22', end_date: '2026-12-22' });
    assert.equal(first.json?.sort, 'total_cost asc');
    assert.deepEqual((first.json?.rows as unknown[])[0], {
        cluster_uid: PROD,
        name: 'cluster-1',
        pricing_source: 'cloud_provider',
        total_cost: 100,
        realized_savings: 10.5,
        realized_savings_pct: 10.5,
        cpu_core_hours_saved: { saved: 12.35, pct: 4 },
        memory_gb_hours_saved: { saved: 40, pct: 6 },
    });
    const second = await h.call('ps_realized_savings_breakdown', { ...args, cursor: first.json?.next_cursor });
    assert.deepEqual(
        (second.json?.rows as { name: string }[]).map((r) => r.name),
        ['cluster-3'],
    );
    const body = {
        endDate: '2026-12-22',
        filter: { clusterIds: [DEV, PROD], pricingSource: ['doit'] },
        pageSize: 2,
        sortBy: 'totalCost',
        sortOrder: 'asc',
        startDate: '2026-11-22',
    };
    assert.deepEqual(
        h.fake.sent('POST /realized-savings/clusters').map((request) => request.body),
        [body, { ...body, pageToken: 'off-2' }],
    );
    await h.close();
});

test('a cursor from a default date range is refused once the UTC day has changed, and the dates of its result keep it valid', async () => {
    const h = await connect();
    h.fake.seedClusters(CLUSTERS);
    h.fake.seed('POST /realized-savings/clusters', [row(1), row(2), row(3)]);
    const args = { group_by: 'cluster', limit: 2 };
    const names = (result: { json: Record<string, unknown> | undefined }) => (result.json?.rows as { name: string }[]).map((r) => r.name);
    const first = await h.call('ps_realized_savings_breakdown', args);
    assert.deepEqual(first.json?.range, { start_date: '2026-11-22', end_date: '2026-12-22' });
    const cursor = first.json?.next_cursor;
    assert.deepEqual(names(await h.call('ps_realized_savings_breakdown', { ...args, cursor })), ['cluster-3']);
    assert.equal(h.fake.count('POST /realized-savings/clusters'), 2);

    h.clock.advance(14 * 3_600_000);
    const nextDay = await h.call('ps_realized_savings_breakdown', { ...args, cursor });
    assert.equal(nextDay.isError, true, `answered ${nextDay.text.slice(0, 200)}`);
    assert.equal(
        nextDay.text,
        'This cursor does not belong to these arguments. Pass next_cursor with every other argument exactly as in the call that returned it, or drop cursor to start from the first page. A cursor from a call without start_date and end_date also stops working when the default date range moves at midnight UTC, unless the call passes the range its result showed.',
    );
    assert.equal(h.fake.count('POST /realized-savings/clusters'), 2, 'the refused call sent nothing');

    const pinned = await h.call('ps_realized_savings_breakdown', { ...args, start_date: '2026-11-22', end_date: '2026-12-22', cursor });
    assert.deepEqual(names(pinned), ['cluster-3']);
    assert.deepEqual(h.fake.sent('POST /realized-savings/clusters').at(-1)?.body, {
        endDate: '2026-12-22',
        pageSize: 2,
        pageToken: 'off-2',
        sortBy: 'realizedSavings',
        sortOrder: 'desc',
        startDate: '2026-11-22',
    });
    await h.close();
});

test('a cursor refused under explicit dates is not blamed on a default date range, and one refused under the default range still is', async () => {
    const STALE =
        'This cursor does not belong to these arguments. Pass next_cursor with every other argument exactly as in the call that returned it, or drop cursor to start from the first page.';
    const MOVED =
        'A cursor from a call without start_date and end_date also stops working when the default date range moves at midnight UTC, unless the call passes the range its result showed.';
    const h = await connect();
    h.fake.seed('POST /realized-savings/clusters', [row(1), row(2), row(3)]);

    const dated = { group_by: 'cluster', start_date: '2026-11-01', end_date: '2026-12-01' };
    const first = await h.call('ps_realized_savings_breakdown', { ...dated, limit: 2 });
    const replayed = await h.call('ps_realized_savings_breakdown', { ...dated, limit: 3, cursor: first.json?.next_cursor });
    assert.deepEqual([replayed.isError, replayed.text], [true, STALE]);

    const undated = await h.call('ps_realized_savings_breakdown', { group_by: 'cluster', limit: 2 });
    const again = await h.call('ps_realized_savings_breakdown', { group_by: 'cluster', limit: 3, cursor: undated.json?.next_cursor });
    assert.deepEqual([again.isError, again.text], [true, `${STALE} ${MOVED}`]);
    assert.equal(h.fake.count('POST /realized-savings/clusters'), 2, 'neither refused call sent a request');
    await h.close();
});

test('the breakdown per workload needs cluster and namespace, and names map to the level', async () => {
    const h = await connect();
    h.fake.seedClusters(CLUSTERS);
    h.fake.seed('POST /realized-savings/workloads', []);
    h.fake.seed('POST /realized-savings/namespaces', []);
    const missing = await h.call('ps_realized_savings_breakdown', { group_by: 'workload', cluster: PROD });
    assert.equal(missing.text, 'group_by workload needs cluster and namespace.');
    const misplaced = await h.call('ps_realized_savings_breakdown', { group_by: 'cluster', workload_type: ['job'] });
    assert.equal(misplaced.text, 'workload_type applies only with group_by workload. Drop it, or change group_by.');
    assert.equal(h.fake.requests.length, 0);

    await h.call('ps_realized_savings_breakdown', {
        group_by: 'workload',
        cluster: PROD,
        namespace: 'payments',
        only: ['api'],
        workload_type: ['deployment'],
        sort_by: 'name',
    });
    assert.deepEqual(h.fake.sent('POST /realized-savings/workloads')[0]?.body, {
        clusterUid: PROD,
        endDate: '2026-12-22',
        filter: { name: ['api'], type: ['deployment'] },
        namespace: 'payments',
        pageSize: 25,
        sortBy: 'name',
        sortOrder: 'desc',
        startDate: '2026-11-22',
    });
    await h.call('ps_realized_savings_breakdown', { group_by: 'namespace', cluster: PROD, sort_by: 'name', order: 'asc' });
    assert.deepEqual(h.fake.sent('POST /realized-savings/namespaces')[0]?.body, {
        clusterUid: PROD,
        endDate: '2026-12-22',
        pageSize: 25,
        sortBy: 'namespace',
        sortOrder: 'asc',
        startDate: '2026-11-22',
    });
    await h.close();
});

test('an argument that has no effect at the group_by level is refused before any request, not ignored', async () => {
    const h = await connect();
    h.fake.seedClusters(CLUSTERS);
    const cases: [Record<string, unknown>, string][] = [
        [
            { group_by: 'cluster', cluster: 'dev' },
            'cluster applies only with group_by namespace or workload. Drop it, or change group_by. To keep certain clusters, list them in only.',
        ],
        [{ group_by: 'cluster', namespace: 'payments' }, 'namespace applies only with group_by workload. Drop it, or change group_by.'],
        [
            { group_by: 'namespace', cluster: PROD, namespace: 'payments' },
            'namespace applies only with group_by workload. Drop it, or change group_by. To keep certain namespaces, list them in only.',
        ],
        [{ group_by: 'namespace', cluster: PROD, pricing_source: ['doit'] }, 'pricing_source applies only with group_by cluster. Drop it, or change group_by.'],
        [{ group_by: 'namespace', cluster: PROD, workload_type: ['job'] }, 'workload_type applies only with group_by workload. Drop it, or change group_by.'],
        [
            { group_by: 'workload', cluster: PROD, namespace: 'payments', pricing_source: ['doit'] },
            'pricing_source applies only with group_by cluster. Drop it, or change group_by.',
        ],
        [{ group_by: 'namespace' }, 'group_by namespace needs cluster.'],
        [{ group_by: 'workload', namespace: 'payments' }, 'group_by workload needs cluster and namespace.'],
    ];
    for (const [args, text] of cases) {
        const result = await h.call('ps_realized_savings_breakdown', args);
        assert.equal(result.isError, true, `${JSON.stringify(args)} answered ${result.text.slice(0, 160)}`);
        assert.equal(result.text, text);
    }
    assert.equal(h.fake.requests.length, 0);

    const { tools } = await h.client.listTools();
    const properties = tools.find((tool) => tool.name === 'ps_realized_savings_breakdown')?.inputSchema.properties as Record<string, { description?: string }>;
    assert.deepEqual(
        ['group_by', 'cluster', 'namespace', 'pricing_source', 'workload_type'].map((name) => properties[name]?.description),
        [
            'namespace needs cluster. workload needs cluster and namespace.',
            'Cluster name or UID. Only with group_by namespace or workload.',
            'Only with group_by workload.',
            'Only with group_by cluster.',
            'Only with group_by workload.',
        ],
    );
    await h.close();
});

test('the clusters table takes a deleted cluster as a filter, and every other savings scope refuses a cluster the live list does not name', async () => {
    const h = await connect();
    h.fake.seedClusters(CLUSTERS);
    const gone = '6f1c2d9e-3a41-4b7f-9c0e-2d4b8a71e5f3';
    const range = { start_date: '2026-09-01', end_date: '2026-10-01' };
    const dates = { endDate: '2026-10-01', startDate: '2026-09-01' };
    const paging = { pageSize: 25, sortBy: 'realizedSavings', sortOrder: 'desc' };

    h.fake.seed('POST /realized-savings/clusters', [{ clusterUid: gone, name: gone, realizedSavings: usd('10.00'), realizedSavingsPct: 2 }]);
    const clusters = await h.call('ps_realized_savings_breakdown', { ...range, group_by: 'cluster', only: [gone, 'dev'] });
    assert.equal(clusters.isError, false, clusters.text);
    assert.deepEqual(clusters.json?.rows, [{ cluster_uid: gone, name: gone, realized_savings: 10, realized_savings_pct: 2 }]);
    assert.deepEqual(clusters.json?.unresolved_clusters, [gone]);
    const live = await h.call('ps_realized_savings_breakdown', { ...range, group_by: 'cluster', only: ['dev'] });
    assert.equal(live.json?.unresolved_clusters, undefined);
    assert.deepEqual(
        h.fake.sent('POST /realized-savings/clusters').map((request) => request.body),
        [
            { ...dates, ...paging, filter: { clusterIds: [gone, DEV] } },
            { ...dates, ...paging, filter: { clusterIds: [DEV] } },
        ],
    );

    const unknown = (ref: string) =>
        `Not found: PerfectScale has no cluster with name or UID "${ref}". Known clusters: prod-us-east-1 (${PROD}), dev (${DEV}).`;
    const refused: readonly (readonly [tool: string, args: Record<string, unknown>, ref: string])[] = [
        ['ps_realized_savings_breakdown', { group_by: 'namespace', cluster: gone }, gone],
        ['ps_realized_savings_breakdown', { group_by: 'workload', cluster: 'prod-us-east1', namespace: 'payments' }, 'prod-us-east1'],
        ['ps_realized_savings_summary', { cluster: gone }, gone],
        ['ps_realized_savings_summary', { cluster: 'prod-us-east1', namespace: 'payments' }, 'prod-us-east1'],
        ['ps_realized_savings_summary', { cluster: gone, namespace: 'payments', workload_id: 'w1' }, gone],
    ];
    for (const [tool, args, ref] of refused) {
        const result = await h.call(tool, { ...range, ...args });
        assert.deepEqual([result.isError, result.text], [true, unknown(ref)], `${tool} ${JSON.stringify(args)}`);
    }
    assert.deepEqual(
        h.fake.requests.map((request) => request.operation).filter((operation) => operation !== 'POST /realized-savings/clusters'),
        ['POST /auth/public_auth', 'GET /clusters'],
        'a refused call sent nothing, and the cluster list was read once',
    );
    await h.close();
});

test('the breakdown tool tells the model where a deleted cluster appears and what unresolved_clusters means', async () => {
    const h = await connect();
    const { tools } = await h.client.listTools();
    const breakdown = tools.find((tool) => tool.name === 'ps_realized_savings_breakdown');
    assert.equal(
        breakdown?.description,
        'Realized savings per cluster, per namespace of a cluster, or per workload of a namespace, sorted. Use it to find where automation saved the most. A deleted cluster appears only with group_by cluster, where its name is its UID.',
    );
    assert.equal(
        (breakdown?.inputSchema.properties as Record<string, { description?: string }>).only?.description,
        'Keep only these rows: cluster names or UIDs, namespaces, or workload names, matching group_by. With group_by cluster, a reference that names no live cluster is sent as a UID, which matches a deleted cluster or nothing, and the result lists it under unresolved_clusters.',
    );
    await h.close();
});

test('money in a currency other than USD is refused, and money without a currency is read', async () => {
    const h = await connect();
    h.fake.seedClusters(CLUSTERS);
    const refused = (operation: string) =>
        `PerfectScale answered ${operation} in a shape this server does not understand (at $..currency). The server needs an update. Do not retry.`;

    h.fake.respond('POST /realized-savings/summary', { data: { ...SUMMARY, totalCost: { amount: '1200.50', currency: 'EUR' } } });
    const required = await h.call('ps_realized_savings_summary', { start_date: '2026-09-01', end_date: '2026-10-01' });
    assert.equal(required.isError, true, required.text);
    assert.equal(required.text, refused('POST /realized-savings/summary'));

    h.fake.respond('POST /realized-savings/summary', { data: { ...SUMMARY, automatedCost: { amount: '800', currency: 'GBP' } } });
    const optional = await h.call('ps_realized_savings_summary', { start_date: '2026-10-01', end_date: '2026-11-01' });
    assert.equal(optional.isError, true, optional.text);
    assert.equal(optional.text, refused('POST /realized-savings/summary'));

    h.fake.seed('GET /clusters/{clusterUid}/node-groups', [{ ...nodeGroup('general'), cost: { hourly: { amount: '1.20', currency: 'EUR' } } }]);
    const nested = await h.call('ps_list_node_groups', { cluster: PROD });
    assert.equal(nested.isError, true, nested.text);
    assert.equal(nested.text, refused('GET /clusters/{clusterUid}/node-groups'));

    h.fake.respond('POST /realized-savings/summary', {
        data: { ...SUMMARY, totalCost: { amount: '1200.50' }, automatedCost: { amount: 800, currency: null } },
    });
    const bare = await h.call('ps_realized_savings_summary', { start_date: '2026-11-01', end_date: '2026-12-01' });
    assert.deepEqual([bare.json?.total_cost, bare.json?.automated_cost], [1200.5, 800]);
    await h.close();
});

test('a money amount sent as a string counts only when it is a plain decimal, and is otherwise missing, never 0', async () => {
    const h = await connect();
    const range = { start_date: '2026-09-01', end_date: '2026-10-01' };
    h.fake.seed('POST /realized-savings/clusters', [
        { clusterUid: PROD, name: 'blank', totalCost: usd(''), realizedSavings: usd(' '), realizedSavingsPct: 1 },
        { clusterUid: PROD, name: 'other notations', totalCost: usd('0x10'), realizedSavings: usd('1e3'), realizedSavingsPct: 2 },
        { clusterUid: PROD, name: 'not a number', totalCost: usd('1,200.50'), realizedSavings: usd('12.5 USD'), realizedSavingsPct: 3 },
        { clusterUid: PROD, name: 'plain decimals', totalCost: usd('1200.50'), realizedSavings: usd('-7'), realizedSavingsPct: 4 },
        { clusterUid: PROD, name: 'numbers', totalCost: usd(0), realizedSavings: usd(3.25), realizedSavingsPct: 5 },
    ]);
    const table = await h.call('ps_realized_savings_breakdown', { ...range, group_by: 'cluster' });
    assert.deepEqual(table.json?.rows, [
        { cluster_uid: PROD, name: 'blank', realized_savings_pct: 1 },
        { cluster_uid: PROD, name: 'other notations', realized_savings_pct: 2 },
        { cluster_uid: PROD, name: 'not a number', realized_savings_pct: 3 },
        { cluster_uid: PROD, name: 'plain decimals', total_cost: 1200.5, realized_savings: -7, realized_savings_pct: 4 },
        { cluster_uid: PROD, name: 'numbers', total_cost: 0, realized_savings: 3.25, realized_savings_pct: 5 },
    ]);

    h.fake.respond('POST /realized-savings/summary', { data: { ...SUMMARY, automatedCost: usd('') } });
    const optional = await h.call('ps_realized_savings_summary', range);
    assert.deepEqual([optional.json?.total_cost, optional.json?.automated_cost, optional.json?.not_automated_cost], [1200.5, undefined, 400.5]);

    h.fake.respond('POST /realized-savings/summary', { data: { ...SUMMARY, realizedSavings: usd('') } });
    const required = await h.call('ps_realized_savings_summary', { start_date: '2026-10-01', end_date: '2026-11-01' });
    assert.equal(
        required.text,
        'PerfectScale answered POST /realized-savings/summary in a shape this server does not understand (at $.data.realizedSavings.amount). The server needs an update. Do not retry.',
        'a summary without its realized savings fails as it does when the field is absent',
    );
    await h.close();
});

test('resolveRange and scopeOf are pure rules', () => {
    assert.deepEqual(resolveRange({}, Date.parse('2026-03-01T23:59:00Z')), { startDate: '2026-01-31', endDate: '2026-03-02' });
    assert.deepEqual(resolveRange({ start_date: '2026-01-01', end_date: '2026-02-01' }, 0), { startDate: '2026-01-01', endDate: '2026-02-01' });
    assert.deepEqual(scopeOf({ clusterUid: 'c', namespace: 'n' }), { level: 'namespace', clusterUid: 'c', namespace: 'n' });
    assert.throws(
        () => scopeOf({ workload_id: 'w' }),
        (error: unknown) => error instanceof ToolError && error.failure.kind === 'usage',
    );
});
