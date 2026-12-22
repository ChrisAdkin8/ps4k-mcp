import assert from 'node:assert/strict';
import { test } from 'node:test';

import { groupWorkloads, matchWorkloads, rankWorkloads, totalWorkloads } from '../src/domains/workloads.reduce.js';
import { parseSnapshot } from '../src/domains/workloads.wire.js';
import { CLUSTERS, DEV, PROD, workload, WORKLOADS } from './fixtures.js';
import { connect, type Harness } from './harness.js';

const META = { as_of: '2026-12-21T10:42:07Z', api_budget: { remaining: 7, resets_in_s: 60 } };
const CLUSTER = { uid: PROD, name: 'prod-us-east-1' };
const EPHEMERAL = { cost_30d: 5000, note: 'Short-lived pods collapsed into one row, left out of rows and totals. expand_ephemeral true lists them.' };
const CHECKOUT_ROW = {
    id: 'payments-Deployment-checkout-api',
    namespace: 'payments',
    name: 'checkout-api',
    type: 'Deployment',
    replicas: 6,
    cost_30d: 2210.4,
    wasted_30d: 1304.2,
    potential_savings_30d: 1190,
    risk: ['CpuThrottling:2'],
    waste: ['OverProvisionedMemRequest:3'],
    automation: 'NotEnabled',
    policy: 'balanced',
};

async function seeded(): Promise<Harness> {
    const h = await connect();
    h.fake.seedClusters(CLUSTERS);
    h.fake.seedWorkloads(PROD, WORKLOADS);
    return h;
}

function ids(result: { json: Record<string, unknown> | undefined }): string[] {
    return (result.json?.workloads as { id: string }[]).map((row) => row.id);
}

test('ps_list_workloads ranks by waste and reports totals over every match', async () => {
    const h = await seeded();
    const result = await h.call('ps_list_workloads', { cluster: 'prod-us-east-1', namespace: ['payments'], limit: 2 });
    const { next_cursor: cursor, ...rest } = result.json ?? {};
    assert.equal(typeof cursor, 'string');
    assert.deepEqual(rest, {
        cluster: CLUSTER,
        period: '30d',
        sort: 'wasted_cost desc',
        cluster_workloads: 5,
        ephemeral: EPHEMERAL,
        malformed_rows_skipped: 1,
        totals: { cost_30d: 6265.15, wasted_30d: 2227.8, potential_savings_30d: 1838.2 },
        total: 3,
        workloads: [
            CHECKOUT_ROW,
            {
                id: 'payments-StatefulSet-ledger-db',
                namespace: 'payments',
                name: 'ledger-db',
                type: 'StatefulSet',
                replicas: 3,
                cost_30d: 3904.75,
                wasted_30d: 911.6,
                potential_savings_30d: 640.2,
                waste: ['OverProvisionedCpuRequest:2'],
                automation: 'Active',
                policy: 'extraHeadroom',
            },
        ],
        returned: 2,
        meta: META,
    });
    assert.deepEqual(h.fake.sent('GET /clusters/{cluster_uid}/workloads'), [{ path: `/clusters/${PROD}/workloads`, query: { period: '30d' }, body: null }]);

    const next = await h.call('ps_list_workloads', { cluster: 'prod-us-east-1', namespace: ['payments'], limit: 2, cursor });
    assert.deepEqual(ids(next), ['payments-Deployment-fraud-worker']);
    assert.equal(next.json?.next_cursor, undefined);
    await h.close();
});

test('listing, summarizing and opening a workload costs one workloads request', async () => {
    const h = await seeded();
    await h.call('ps_list_workloads', { cluster: 'prod-us-east-1', limit: 2 });
    await h.call('ps_summarize_workloads', { cluster: 'prod-us-east-1' });
    const detail = await h.call('ps_get_workload', { cluster: 'prod-us-east-1', workload_id: 'payments-Deployment-checkout-api' });
    assert.deepEqual(detail.json, {
        cluster: CLUSTER,
        period: '30d',
        workload: {
            id: 'payments-Deployment-checkout-api',
            namespace: 'payments',
            name: 'checkout-api',
            type: 'Deployment',
            replicas: { avg: 6, max: 7 },
            running_minutes: 43200,
            policy: 'balanced',
            automation: 'NotEnabled',
            muted: false,
            cost: { past_30d: { total: 2210.4, wasted: 1304.2, per_hour: 3.07 }, next_30d: { potential_savings: 1190, cost_increase: 0 } },
            indicators: ['CpuThrottling:risk:2', 'OverProvisionedMemRequest:waste:3'],
            containers: [
                {
                    name: 'app',
                    indicators: ['CpuThrottling:risk:2', 'OverProvisionedMemRequest:waste:3'],
                    cpu_request_cores: { now: 0.5, rec: 0.9 },
                    cpu_limit_cores: { now: 1, rec: 1 },
                    mem_request_mib: { now: 4096, rec: 1280 },
                    mem_limit_mib: { now: 4096, rec: 1280 },
                    cpu_cores_used: { p90: 0.31, p95: 0.4, p100: 0.9 },
                    mem_mib_used: { p90: 300, p95: 320, p100: 410 },
                },
            ],
            labels: { label_app: 'checkout-api', label_team: 'payments' },
        },
        meta: META,
    });
    assert.equal(h.fake.count('POST /auth/public_auth'), 1);
    assert.equal(h.fake.count('GET /clusters'), 1);
    assert.equal(h.fake.count('GET /clusters/{cluster_uid}/workloads'), 1);
    await h.close();
});

test('filters narrow the rows and the totals together', async () => {
    const h = await seeded();
    const call = (args: Record<string, unknown>) => h.call('ps_list_workloads', { cluster: PROD, ...args });
    assert.deepEqual(ids(await call({ issue: 'risk' })), [
        'payments-Deployment-checkout-api',
        'payments-Deployment-fraud-worker',
        'platform-Deployment-metrics',
    ]);
    assert.deepEqual(ids(await call({ issue: 'risk', min_severity: 2 })), ['payments-Deployment-checkout-api', 'payments-Deployment-fraud-worker']);
    assert.deepEqual(ids(await call({ indicator: ['OOM', 'OverProvisionedCpuRequest'] })), [
        'payments-StatefulSet-ledger-db',
        'payments-Deployment-fraud-worker',
    ]);
    assert.deepEqual(ids(await call({ automation: ['Active'] })), ['payments-StatefulSet-ledger-db']);
    assert.deepEqual(ids(await call({ labels: { team: 'payments' }, type: ['statefulset'] })), ['payments-StatefulSet-ledger-db']);
    const named = await call({ name_contains: 'INGRESS' });
    assert.deepEqual(ids(named), ['platform-DaemonSet-ingress']);
    assert.deepEqual(named.json?.totals, { cost_30d: 800, wasted_30d: 400, potential_savings_30d: 350 });
    const none = await call({ namespace: ['nowhere'] });
    assert.deepEqual([none.json?.total, none.json?.returned, none.json?.workloads], [0, 0, []]);
    assert.equal(h.fake.count('GET /clusters/{cluster_uid}/workloads'), 1);
    await h.close();
});

test('sort_by and order rank the rows, and the recommendations view adds the changed containers', async () => {
    const h = await seeded();
    const call = (args: Record<string, unknown>) => h.call('ps_list_workloads', { cluster: PROD, ...args });
    assert.deepEqual(ids(await call({ sort_by: 'total_cost', limit: 2 })), ['payments-StatefulSet-ledger-db', 'payments-Deployment-checkout-api']);
    assert.deepEqual(ids(await call({ sort_by: 'total_cost', order: 'asc', limit: 2 })), ['payments-Deployment-fraud-worker', 'platform-Deployment-metrics']);
    assert.deepEqual(ids(await call({ sort_by: 'name', limit: 2 })), ['payments-Deployment-checkout-api', 'payments-Deployment-fraud-worker']);
    assert.deepEqual(ids(await call({ sort_by: 'risk', limit: 3 })), [
        'payments-Deployment-fraud-worker',
        'payments-Deployment-checkout-api',
        'platform-Deployment-metrics',
    ]);
    assert.deepEqual(ids(await call({ sort_by: 'cost_increase', limit: 1 })), ['platform-DaemonSet-ingress']);

    const view = await call({ view: 'recommendations', limit: 2 });
    assert.deepEqual(view.json?.workloads, [
        {
            ...CHECKOUT_ROW,
            containers: [
                {
                    name: 'app',
                    cpu_request_cores: { now: 0.5, rec: 0.9 },
                    cpu_limit_cores: { now: 1, rec: 1 },
                    mem_request_mib: { now: 4096, rec: 1280 },
                    mem_limit_mib: { now: 4096, rec: 1280 },
                },
            ],
        },
        {
            id: 'payments-StatefulSet-ledger-db',
            namespace: 'payments',
            name: 'ledger-db',
            type: 'StatefulSet',
            replicas: 3,
            cost_30d: 3904.75,
            wasted_30d: 911.6,
            potential_savings_30d: 640.2,
            waste: ['OverProvisionedCpuRequest:2'],
            automation: 'Active',
            policy: 'extraHeadroom',
        },
    ]);
    await h.close();
});

test('ps_summarize_workloads groups by namespace, indicator and label', async () => {
    const h = await seeded();
    const byNamespace = await h.call('ps_summarize_workloads', { cluster: 'prod-us-east-1' });
    assert.deepEqual(byNamespace.json, {
        cluster: CLUSTER,
        period: '30d',
        group_by: 'namespace',
        sort: 'wasted_cost desc',
        cluster_workloads: 5,
        ephemeral: EPHEMERAL,
        malformed_rows_skipped: 1,
        matched_workloads: 5,
        totals: { cost_30d: 7365.15, wasted_30d: 2627.8, potential_savings_30d: 2188.2 },
        total: 2,
        groups: [
            { key: 'payments', workloads: 3, at_risk: 2, wasteful: 2, totals: { cost_30d: 6265.15, wasted_30d: 2227.8, potential_savings_30d: 1838.2 } },
            { key: 'platform', workloads: 2, at_risk: 1, wasteful: 0, totals: { cost_30d: 1100, wasted_30d: 400, potential_savings_30d: 350 } },
        ],
        returned: 2,
        meta: META,
    });

    const byIndicator = await h.call('ps_summarize_workloads', { cluster: PROD, group_by: 'indicator', sort_by: 'name' });
    assert.deepEqual(
        (byIndicator.json?.groups as { key: string; workloads: number }[]).map((group) => [group.key, group.workloads]),
        [
            ['(none)', 1],
            ['CpuThrottling', 2],
            ['OOM', 1],
            ['OverProvisionedCpuRequest', 1],
            ['OverProvisionedMemRequest', 1],
        ],
    );
    const byLabel = await h.call('ps_summarize_workloads', { cluster: PROD, group_by: 'label:team', namespace: ['payments'] });
    assert.deepEqual(
        (byLabel.json?.groups as { key: string; workloads: number }[]).map((group) => [group.key, group.workloads]),
        [
            ['payments', 2],
            ['risk', 1],
        ],
    );
    const invalid = await h.call('ps_summarize_workloads', { cluster: PROD, group_by: 'owner' });
    assert.equal(invalid.isError, true);
    assert.match(invalid.text, /^Input validation error/);
    await h.close();
});

test('a label key matches as Kubernetes spells it or as PerfectScale stores it, and a key no workload carries is refused', async () => {
    const h = await seeded();
    h.fake.seedWorkloads(DEV, [
        workload({
            namespace: 'a',
            name: 'many-labels',
            labels: Object.fromEntries(Array.from({ length: 45 }, (_, i) => [`label_k${String(i).padStart(2, '0')}`, 'v'])),
        }),
    ]);
    const list = (args: Record<string, unknown>) => h.call('ps_list_workloads', { cluster: PROD, ...args });
    const groups = async (args: Record<string, unknown>) =>
        ((await h.call('ps_summarize_workloads', { cluster: PROD, ...args })).json?.groups as { key: string; workloads: number }[]).map((group) => [
            group.key,
            group.workloads,
        ]);

    const payments = ['payments-Deployment-checkout-api', 'payments-StatefulSet-ledger-db'];
    assert.deepEqual(ids(await list({ labels: { team: 'payments' } })), payments);
    assert.deepEqual(ids(await list({ labels: { label_team: 'payments' } })), payments);
    assert.deepEqual(ids(await list({ labels: { 'app.kubernetes.io/name': 'ingress' } })), ['platform-DaemonSet-ingress']);
    assert.deepEqual(await groups({ group_by: 'label:app.kubernetes.io/name' }), [
        ['(none)', 4],
        ['ingress', 1],
    ]);
    assert.deepEqual(await groups({ group_by: 'label:label_team', sort_by: 'name' }), [
        ['(none)', 1],
        ['payments', 2],
        ['platform', 1],
        ['risk', 1],
    ]);

    const noValue = await list({ labels: { team: 'nobody' } });
    assert.deepEqual([noValue.isError, noValue.json?.total, noValue.json?.workloads], [false, 0, []]);

    const known =
        'Label keys in use: label_app, label_app_kubernetes_io_name, label_team. Pass a key as listed, or as Kubernetes spells it (app.kubernetes.io/name for label_app_kubernetes_io_name).';
    const refused: [string, Record<string, unknown>, string][] = [
        ['ps_list_workloads', { labels: { tier: 'gold' } }, `No workload in this cluster carries the label key "tier". ${known}`],
        [
            'ps_list_workloads',
            { labels: { team: 'payments', tier: 'gold', 'cost-center': '7' } },
            `No workload in this cluster carries the label keys "tier", "cost-center". ${known}`,
        ],
        ['ps_summarize_workloads', { group_by: 'label:tier' }, `No workload in this cluster carries the label key "tier". ${known}`],
        ['ps_summarize_workloads', { group_by: 'label:constructor' }, `No workload in this cluster carries the label key "constructor". ${known}`],
        ['ps_summarize_workloads', { labels: { tier: 'gold' } }, `No workload in this cluster carries the label key "tier". ${known}`],
    ];
    for (const [tool, args, text] of refused) {
        const result = await h.call(tool, { cluster: PROD, ...args });
        assert.equal(result.isError, true, `${tool} ${JSON.stringify(args)} answered ${result.text.slice(0, 160)}`);
        assert.equal(result.text, text);
    }

    const capped = await h.call('ps_list_workloads', { cluster: DEV, labels: { tier: 'gold' } });
    assert.equal(
        capped.text,
        `No workload in this cluster carries the label key "tier". Label keys in use: ${Array.from({ length: 40 }, (_, i) => `label_k${String(i).padStart(2, '0')}`).join(', ')}, and 5 more. Pass a key as listed, or as Kubernetes spells it (app.kubernetes.io/name for label_app_kubernetes_io_name).`,
    );

    h.fake.seedWorkloads(DEV, [workload({ namespace: 'a', name: 'unlabelled' })]);
    const unlabelled = await h.call('ps_summarize_workloads', { cluster: DEV, period: '7d', group_by: 'label:team' });
    assert.equal(unlabelled.text, 'No workload in this cluster carries the label key "team". No workload in it carries any label.');
    await h.close();
});

test('a cost figure PerfectScale omits or mistypes is left out, ranks last in both directions, and is counted under missing', async () => {
    const h = await connect();
    h.fake.seedClusters(CLUSTERS);
    const partial = workload({ namespace: 'shop', name: 'c' });
    const [container] = partial.containers as Record<string, Record<string, Record<string, unknown>>>[];
    h.fake.seedWorkloads(PROD, [
        workload({ namespace: 'shop', name: 'a', cost: 100, wasted: 50, savings: 30 }),
        workload({ namespace: 'shop', name: 'b', cost: 200, wasted: 20, savings: 10 }),
        {
            ...partial,
            runningMinutes: 'n/a',
            replicasCounts: { maxCount: 3 },
            costAnalysis: { past30Days: { totalCost: 300, wastedCost: 'n/a', costPerHour: 0.42 }, next30Days: { costIncrease: 0, potentialSavings: 5 } },
            containers: [
                {
                    ...container,
                    resources: { current: container?.resources?.current, recommended: { cpuRequestCores: 0.5, cpuLimitCores: 1, memoryRequestMiB: 512 } },
                    usage: { cpuCores: { p90: 0.31, p95: 0.4, p100: null }, memoryMiB: container?.usage?.memoryMiB },
                },
            ],
        },
        { ...workload({ namespace: 'batch', name: 'd' }), costAnalysis: {} },
    ]);
    const base = { namespace: 'shop', type: 'Deployment', automation: 'NotEnabled', policy: 'balanced' };
    const rowA = { id: 'shop-Deployment-a', ...base, name: 'a', replicas: 2, cost_30d: 100, wasted_30d: 50, potential_savings_30d: 30 };
    const rowB = { id: 'shop-Deployment-b', ...base, name: 'b', replicas: 2, cost_30d: 200, wasted_30d: 20, potential_savings_30d: 10 };
    const rowC = { id: 'shop-Deployment-c', ...base, name: 'c', cost_30d: 300, potential_savings_30d: 5 };
    const rowD = { id: 'batch-Deployment-d', ...base, namespace: 'batch', name: 'd', replicas: 2 };
    const totals = { cost_30d: 600, wasted_30d: 70, potential_savings_30d: 45 };
    const missing = { cost_30d: 1, wasted_30d: 2, potential_savings_30d: 1, cost_increase_30d: 1 };

    const descending = await h.call('ps_list_workloads', { cluster: PROD });
    assert.deepEqual(descending.json?.workloads, [rowA, rowB, rowD, rowC]);
    assert.deepEqual(descending.json?.totals, totals);
    assert.deepEqual(descending.json?.missing, missing);
    const ascending = await h.call('ps_list_workloads', { cluster: PROD, order: 'asc' });
    assert.deepEqual(ascending.json?.workloads, [rowB, rowA, rowD, rowC]);
    assert.deepEqual(ids(await h.call('ps_list_workloads', { cluster: PROD, sort_by: 'total_cost', order: 'asc' })), [
        'shop-Deployment-a',
        'shop-Deployment-b',
        'shop-Deployment-c',
        'batch-Deployment-d',
    ]);
    assert.deepEqual(ids(await h.call('ps_list_workloads', { cluster: PROD, sort_by: 'risk', order: 'asc' })), [
        'shop-Deployment-a',
        'shop-Deployment-b',
        'shop-Deployment-c',
        'batch-Deployment-d',
    ]);
    const complete = await h.call('ps_list_workloads', { cluster: PROD, name_contains: 'a' });
    assert.deepEqual([complete.json?.total, complete.json?.missing], [1, undefined]);

    const grouped = await h.call('ps_summarize_workloads', { cluster: PROD });
    assert.deepEqual(grouped.json?.groups, [
        { key: 'shop', workloads: 3, at_risk: 0, wasteful: 0, totals, missing: { wasted_30d: 1 } },
        {
            key: 'batch',
            workloads: 1,
            at_risk: 0,
            wasteful: 0,
            totals: { cost_30d: 0, wasted_30d: 0, potential_savings_30d: 0 },
            missing: { cost_30d: 1, wasted_30d: 1, potential_savings_30d: 1, cost_increase_30d: 1 },
        },
    ]);
    assert.deepEqual([grouped.json?.totals, grouped.json?.missing], [totals, missing]);

    const detail = (await h.call('ps_get_workload', { cluster: PROD, workload_id: 'shop-Deployment-c' })).json?.workload as Record<string, unknown>;
    assert.deepEqual(detail.cost, { past_30d: { total: 300, per_hour: 0.42 }, next_30d: { potential_savings: 5, cost_increase: 0 } });
    assert.deepEqual([detail.replicas, detail.running_minutes], [{ max: 3 }, undefined]);
    const [shown] = detail.containers as Record<string, unknown>[];
    assert.deepEqual([shown?.mem_request_mib, shown?.mem_limit_mib], [{ now: 512, rec: 512 }, { now: 512 }]);
    assert.deepEqual(shown?.cpu_cores_used, { p90: 0.31, p95: 0.4 });
    await h.close();
});

test('total or wasted cost missing from every workload is upstream drift, and potential savings missing from every workload is counted under missing', async () => {
    const h = await connect();
    h.fake.seedClusters(CLUSTERS);
    const lacking = (window: 'past30Days' | 'next30Days', field: string, names = ['a', 'b']) =>
        names.map((name) => {
            const row = workload({ namespace: 'shop', name });
            const { pastPeriod: _past, nextPeriod: _next, ...cost } = row.costAnalysis as Record<string, Record<string, number>>;
            const { [field]: _dropped, ...rest } = cost[window] ?? {};
            return { ...row, costAnalysis: { ...cost, [window]: rest } };
        });
    const drift = (where: string) =>
        `PerfectScale answered GET /clusters/{cluster_uid}/workloads in a shape this server does not understand (at ${where}). The server needs an update. Do not retry.`;
    const cases: [ReturnType<typeof lacking>, string][] = [
        [lacking('past30Days', 'totalCost'), '$.data[*].costAnalysis.past30Days.totalCost'],
        [lacking('past30Days', 'wastedCost'), '$.data[*].costAnalysis.past30Days.wastedCost'],
    ];
    for (const [workloads, where] of cases) {
        h.fake.seedWorkloads(PROD, workloads);
        for (const tool of ['ps_list_workloads', 'ps_summarize_workloads']) {
            const result = await h.call(tool, { cluster: PROD });
            assert.equal(result.isError, true, `${tool} answered ${result.text.slice(0, 200)}`);
            assert.equal(result.text, drift(where));
        }
    }

    // The older documented response shape has no potentialSavings at all, so its absence everywhere is not drift.
    h.fake.seedWorkloads(PROD, lacking('next30Days', 'potentialSavings'));
    const withoutSavings = await h.call('ps_list_workloads', { cluster: PROD });
    assert.equal(withoutSavings.isError, false, withoutSavings.text);
    const row = { namespace: 'shop', type: 'Deployment', replicas: 2, cost_30d: 100, wasted_30d: 10, automation: 'NotEnabled', policy: 'balanced' };
    assert.deepEqual(withoutSavings.json?.workloads, [
        { id: 'shop-Deployment-a', ...row, name: 'a' },
        { id: 'shop-Deployment-b', ...row, name: 'b' },
    ]);
    assert.deepEqual(
        [withoutSavings.json?.totals, withoutSavings.json?.missing],
        [{ cost_30d: 200, wasted_30d: 20, potential_savings_30d: 0 }, { potential_savings_30d: 2 }],
    );
    const groupedWithoutSavings = await h.call('ps_summarize_workloads', { cluster: PROD });
    assert.deepEqual(groupedWithoutSavings.json?.groups, [
        {
            key: 'shop',
            workloads: 2,
            at_risk: 0,
            wasteful: 0,
            totals: { cost_30d: 200, wasted_30d: 20, potential_savings_30d: 0 },
            missing: { potential_savings_30d: 2 },
        },
    ]);

    h.clock.advance(300_000);
    h.fake.seedWorkloads(PROD, [...lacking('next30Days', 'costIncrease'), ...lacking('past30Days', 'costPerHour', ['c', 'd'])]);
    const tolerated = await h.call('ps_list_workloads', { cluster: PROD });
    assert.deepEqual([tolerated.isError, tolerated.json?.total, tolerated.json?.missing], [false, 4, { cost_increase_30d: 2 }]);

    h.fake.seedWorkloads(DEV, []);
    const empty = await h.call('ps_list_workloads', { cluster: DEV });
    assert.deepEqual([empty.isError, empty.json?.total, empty.json?.totals], [false, 0, { cost_30d: 0, wasted_30d: 0, potential_savings_30d: 0 }]);
    await h.close();
});

/** The same workload with `severityLevel` removed from every indicator, at the workload and the container level. */
function withoutSeverity(row: Record<string, unknown>): Record<string, unknown> {
    const strip = (list: unknown) => (list as Record<string, unknown>[]).map(({ severityLevel: _dropped, ...rest }) => rest);
    const containers = (row.containers as Record<string, unknown>[]).map((container) => ({ ...container, indicators: strip(container.indicators) }));
    return { ...row, indicators: strip(row.indicators), containers };
}

test('an indicator sent without a severity is listed by name alone, counts only at min_severity 1, ranks last by risk, and is counted under missing', async () => {
    const h = await connect();
    h.fake.seedClusters(CLUSTERS);
    h.fake.seedWorkloads(PROD, [
        workload({ namespace: 'shop', name: 'a', indicators: [['OOM', 'risk', 3]] }),
        withoutSeverity(
            workload({
                namespace: 'shop',
                name: 'b',
                indicators: [
                    ['OOM', 'risk', 3],
                    ['OverProvisionedCpuRequest', 'waste', 2],
                ],
            }),
        ),
        { ...workload({ namespace: 'shop', name: 'c', indicators: [['OOM', 'risk', 2]] }), indicators: [{ name: 'OOM', type: 'risk' }] },
        workload({ namespace: 'shop', name: 'd' }),
    ]);
    const list = (args: Record<string, unknown>) => h.call('ps_list_workloads', { cluster: PROD, ...args });
    const base = { namespace: 'shop', type: 'Deployment', replicas: 2, cost_30d: 100, wasted_30d: 10, potential_savings_30d: 5 };
    const tail = { automation: 'NotEnabled', policy: 'balanced' };

    const byName = await list({ sort_by: 'name' });
    assert.deepEqual(byName.json?.workloads, [
        { id: 'shop-Deployment-a', ...base, name: 'a', risk: ['OOM:3'], ...tail },
        { id: 'shop-Deployment-b', ...base, name: 'b', risk: ['OOM'], waste: ['OverProvisionedCpuRequest'], ...tail },
        { id: 'shop-Deployment-c', ...base, name: 'c', risk: ['OOM:2'], ...tail },
        { id: 'shop-Deployment-d', ...base, name: 'd', ...tail },
    ]);
    assert.deepEqual(byName.json?.missing, { indicator_severity: 1 });

    assert.deepEqual(ids(await list({ issue: 'risk', sort_by: 'name' })), ['shop-Deployment-a', 'shop-Deployment-b', 'shop-Deployment-c']);
    assert.deepEqual(ids(await list({ issue: 'risk', min_severity: 2, sort_by: 'name' })), ['shop-Deployment-a', 'shop-Deployment-c']);
    assert.deepEqual(ids(await list({ indicator: ['OverProvisionedCpuRequest'] })), ['shop-Deployment-b']);
    assert.deepEqual(ids(await list({ indicator: ['OverProvisionedCpuRequest'], min_severity: 2 })), []);
    const strict = await list({ issue: 'risk', min_severity: 2 });
    assert.equal(strict.json?.missing, undefined);

    assert.deepEqual(ids(await list({ sort_by: 'risk' })), ['shop-Deployment-a', 'shop-Deployment-c', 'shop-Deployment-d', 'shop-Deployment-b']);
    assert.deepEqual(ids(await list({ sort_by: 'risk', order: 'asc' })), ['shop-Deployment-d', 'shop-Deployment-c', 'shop-Deployment-a', 'shop-Deployment-b']);

    const byIndicator = await h.call('ps_summarize_workloads', { cluster: PROD, group_by: 'indicator', sort_by: 'name' });
    assert.deepEqual(
        (byIndicator.json?.groups as { key: string; workloads: number; missing?: unknown }[]).map((group) => [group.key, group.workloads, group.missing]),
        [
            ['(none)', 1, undefined],
            ['OOM', 3, { indicator_severity: 1 }],
            ['OverProvisionedCpuRequest', 1, { indicator_severity: 1 }],
        ],
    );
    const byNamespace = await h.call('ps_summarize_workloads', { cluster: PROD });
    assert.deepEqual(byNamespace.json?.groups, [
        {
            key: 'shop',
            workloads: 4,
            at_risk: 3,
            wasteful: 1,
            totals: { cost_30d: 400, wasted_30d: 40, potential_savings_30d: 20 },
            missing: { indicator_severity: 1 },
        },
    ]);

    const detail = (await h.call('ps_get_workload', { cluster: PROD, workload_id: 'shop-Deployment-b' })).json?.workload as Record<string, unknown>;
    assert.deepEqual(detail.indicators, ['OOM:risk', 'OverProvisionedCpuRequest:waste']);
    assert.deepEqual((detail.containers as { indicators: unknown }[])[0]?.indicators, ['OOM:risk', 'OverProvisionedCpuRequest:waste']);
    await h.close();
});

test('a severity missing from every indicator of a snapshot is reported as upstream drift', async () => {
    const h = await connect();
    h.fake.seedClusters(CLUSTERS);
    h.fake.seedWorkloads(PROD, [
        withoutSeverity(workload({ namespace: 'shop', name: 'a', indicators: [['OOM', 'risk', 3]] })),
        withoutSeverity(workload({ namespace: 'shop', name: 'b', indicators: [['OverProvisionedCpuRequest', 'waste', 2]] })),
        workload({ namespace: 'shop', name: 'c' }),
    ]);
    for (const tool of ['ps_list_workloads', 'ps_summarize_workloads']) {
        const result = await h.call(tool, { cluster: PROD });
        assert.equal(result.isError, true, `${tool} answered ${result.text.slice(0, 200)}`);
        assert.equal(
            result.text,
            'PerfectScale answered GET /clusters/{cluster_uid}/workloads in a shape this server does not understand (at $.data[*].indicators[*].severityLevel). The server needs an update. Do not retry.',
        );
    }

    h.fake.seedWorkloads(DEV, [workload({ namespace: 'shop', name: 'c' })]);
    const none = await h.call('ps_list_workloads', { cluster: DEV });
    assert.deepEqual([none.isError, none.json?.total, none.json?.missing], [false, 1, undefined]);
    await h.close();
});

test('an empty label value is a group key and a label of its own, not a missing one', async () => {
    const h = await connect();
    h.fake.seedClusters(CLUSTERS);
    h.fake.seedWorkloads(PROD, [
        workload({ namespace: 'shop', name: 'a', labels: { label_tier: 'gold' } }),
        workload({ namespace: 'shop', name: 'b', labels: { label_tier: '' } }),
        workload({ namespace: 'shop', name: 'c' }),
    ]);
    const grouped = await h.call('ps_summarize_workloads', { cluster: PROD, group_by: 'label:tier', sort_by: 'name' });
    assert.deepEqual(
        (grouped.json?.groups as { key?: string; workloads: number }[]).map((group) => [group.key, group.workloads]),
        [
            ['', 1],
            ['(none)', 1],
            ['gold', 1],
        ],
    );
    assert.deepEqual(ids(await h.call('ps_list_workloads', { cluster: PROD, labels: { tier: '' } })), ['shop-Deployment-b']);
    const labelled = (await h.call('ps_get_workload', { cluster: PROD, workload_id: 'shop-Deployment-b' })).json?.workload as Record<string, unknown>;
    assert.deepEqual(labelled.labels, { label_tier: '' });
    await h.close();
});

test('the collapsed ephemeral row stays out, and expand_ephemeral asks upstream for the full list', async () => {
    const h = await seeded();
    const ranked = await h.call('ps_list_workloads', { cluster: PROD, sort_by: 'total_cost', limit: 1 });
    assert.deepEqual(ids(ranked), ['payments-StatefulSet-ledger-db']);
    await h.call('ps_list_workloads', { cluster: PROD, expand_ephemeral: true, period: '7d' });
    assert.deepEqual(h.fake.sent('GET /clusters/{cluster_uid}/workloads')[1], {
        path: `/clusters/${PROD}/workloads`,
        query: { expandEphemeralWorkloads: 'true', period: '7d' },
        body: null,
    });
    await h.close();
});

test('expand_ephemeral false and an omitted expand_ephemeral share one snapshot', async () => {
    const h = await seeded();
    await h.call('ps_list_workloads', { cluster: PROD, expand_ephemeral: false });
    await h.call('ps_summarize_workloads', { cluster: PROD });
    await h.call('ps_get_workload', { cluster: PROD, workload_id: 'payments-Deployment-checkout-api' });
    await h.call('ps_get_workload', { cluster: PROD, workload_id: 'payments-Deployment-checkout-api', expand_ephemeral: false });
    assert.deepEqual(h.fake.sent('GET /clusters/{cluster_uid}/workloads'), [{ path: `/clusters/${PROD}/workloads`, query: { period: '30d' }, body: null }]);
    await h.close();
});

test('an id listed with expand_ephemeral true opens with expand_ephemeral true, from the same snapshot', async () => {
    const h = await connect();
    h.fake.seedClusters(CLUSTERS);
    const pod = workload({ namespace: 'batch', name: 'job-abc12', type: 'Pod', cost: 3, wasted: 1, savings: 0 });
    h.fake.seedWorkloads(PROD, WORKLOADS, [workload({ namespace: 'payments', name: 'checkout-api' }), pod]);

    const listed = await h.call('ps_list_workloads', { cluster: PROD, expand_ephemeral: true, sort_by: 'name' });
    assert.deepEqual(ids(listed), ['payments-Deployment-checkout-api', 'batch-Pod-job-abc12']);
    assert.equal(listed.json?.ephemeral, undefined);

    const opened = await h.call('ps_get_workload', { cluster: PROD, workload_id: 'batch-Pod-job-abc12', expand_ephemeral: true });
    assert.equal(opened.isError, false, opened.text);
    const detail = opened.json?.workload as Record<string, unknown>;
    assert.deepEqual(
        [detail.id, detail.type, detail.cost],
        ['batch-Pod-job-abc12', 'Pod', { past_30d: { total: 3, wasted: 1, per_hour: 0.0042 }, next_30d: { potential_savings: 0, cost_increase: 0 } }],
    );
    assert.deepEqual(
        h.fake.sent('GET /clusters/{cluster_uid}/workloads').map((request) => request.query),
        [{ expandEphemeralWorkloads: 'true', period: '30d' }],
    );

    const collapsed = await h.call('ps_get_workload', { cluster: PROD, workload_id: 'batch-Pod-job-abc12' });
    assert.equal(
        collapsed.text,
        'Not found: cluster prod-us-east-1 has no workload with id batch-Pod-job-abc12 in the 30d data. ps_list_workloads lists valid ids. Short-lived pods are collapsed in this data. An id that ps_list_workloads returned with expand_ephemeral true opens only with expand_ephemeral true.',
    );
    const unknown = await h.call('ps_get_workload', { cluster: PROD, workload_id: 'batch-Pod-job-zzz99', expand_ephemeral: true });
    assert.equal(
        unknown.text,
        'Not found: cluster prod-us-east-1 has no workload with id batch-Pod-job-zzz99 in the 30d data. ps_list_workloads lists valid ids.',
    );
    await h.close();
});

test('a workload over the size budget drops its largest keys, names them, and keeps the keys that identify it', async () => {
    const h = await connect({ policy: { cacheTtlMs: 300_000, maxWaitMs: 30_000, maxResultChars: 600, callTimeoutMs: 600_000, cacheEntries: 32 } });
    h.fake.seedClusters(CLUSTERS);
    h.fake.seedWorkloads(PROD, WORKLOADS);
    const result = await h.call('ps_get_workload', { cluster: PROD, workload_id: 'payments-Deployment-checkout-api' });
    assert.ok(result.text.length <= 600, `fits (${result.text.length})`);
    assert.deepEqual(result.json, {
        cluster: CLUSTER,
        period: '30d',
        workload: {
            id: 'payments-Deployment-checkout-api',
            namespace: 'payments',
            name: 'checkout-api',
            type: 'Deployment',
            replicas: { avg: 6, max: 7 },
            running_minutes: 43200,
            policy: 'balanced',
            automation: 'NotEnabled',
            muted: false,
            indicators: ['CpuThrottling:risk:2', 'OverProvisionedMemRequest:waste:3'],
            labels: { label_app: 'checkout-api', label_team: 'payments' },
        },
        omitted: ['workload.containers', 'workload.cost'],
        meta: META,
    });
    await h.close();
});

test('an unknown workload id suggests similar ids', async () => {
    const h = await seeded();
    const result = await h.call('ps_get_workload', { cluster: PROD, workload_id: 'payments-Deployment-ledger' });
    assert.equal(result.isError, true);
    assert.equal(
        result.text,
        `Not found: cluster prod-us-east-1 has no workload with id payments-Deployment-ledger in the 30d data. Similar ids: payments-StatefulSet-ledger-db. Short-lived pods are collapsed in this data. An id that ps_list_workloads returned with expand_ephemeral true opens only with expand_ephemeral true.`,
    );
    await h.close();
});

test('the snapshot reads every documented field variant', () => {
    const variant = {
        ...workload({ namespace: 'a', name: 'old', cost: 50 }),
        indicators: [{ name: 'OOM', type: 'risk', severity: 3 }],
        muteStatus: { isMuted: true, muteExpiry: '2027-01-01T00:00:00Z' },
        costAnalysis: { pastPeriod: { totalCost: 50, wastedCost: 5, costPerHour: 0.07 }, projected30Days: { costIncrease: 1, potentialSavings: 4 } },
        containers: 'garbage',
    };
    const snapshot = parseSnapshot({ meta: { count: 1 }, data: [variant] });
    const [parsed] = snapshot.list;
    assert.deepEqual(parsed?.indicators, [{ name: 'OOM', type: 'risk', severity: 3 }]);
    assert.equal(parsed?.muted, true);
    assert.equal(parsed?.muteExpires, '2027-01-01T00:00:00Z');
    assert.deepEqual(parsed?.cost, { total: 50, wasted: 5, perHour: 0.07, potentialSavings: 4, costIncrease: 1 });
    assert.deepEqual(parsed?.containers, []);

    const byName = parseSnapshot({
        data: [{ ...variant, containers: { 'from-key': { indicators: [] }, keyed: { name: 'own-name', indicators: [] }, junk: 7 } }],
    });
    assert.deepEqual(
        byName.list[0]?.containers.map((container) => container.name),
        ['from-key', 'own-name'],
    );
});

test('the pure reductions rank stably, total and group', () => {
    const { list } = parseSnapshot({
        data: [
            workload({ namespace: 'a', name: 'b', wasted: 5 }),
            workload({ namespace: 'a', name: 'a', wasted: 5 }),
            workload({ namespace: 'b', name: 'c', wasted: 9 }),
        ],
    });
    assert.deepEqual(
        rankWorkloads(list, 'wasted_cost', undefined).map((w) => w.id),
        ['b-Deployment-c', 'a-Deployment-a', 'a-Deployment-b'],
    );
    assert.deepEqual(totalWorkloads(matchWorkloads(list, { namespace: ['a'], min_severity: 1 })), { cost_30d: 200, wasted_30d: 10, potential_savings_30d: 10 });
    assert.deepEqual(
        groupWorkloads(list, { by: 'namespace' }, 'name', undefined).map((group) => group.key),
        ['a', 'b'],
    );
});

test('grouping 100,000 workloads into one group takes time in proportion to their number', () => {
    const [one] = parseSnapshot({ data: [workload({ namespace: 'default', name: 'w', cost: 2, wasted: 1, savings: 1 })] }).list;
    assert.ok(one !== undefined);
    const many = Array.from({ length: 100_000 }, () => one);
    const started = performance.now();
    const groups = groupWorkloads(many, { by: 'namespace' }, 'wasted_cost', undefined);
    const elapsed = performance.now() - started;
    assert.deepEqual(groups, [
        {
            key: 'default',
            workloads: 100_000,
            at_risk: 0,
            wasteful: 0,
            totals: { cost_30d: 200_000, wasted_30d: 100_000, potential_savings_30d: 100_000 },
            missing: undefined,
        },
    ]);
    assert.ok(elapsed < 1_000, `grouping took ${elapsed.toFixed(0)} ms, where a pass that copies the group for every workload takes several seconds`);
});
