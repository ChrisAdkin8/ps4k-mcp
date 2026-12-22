import assert from 'node:assert/strict';
import { test } from 'node:test';

import { CLUSTERS, nodeGroup, PROD } from './fixtures.js';
import { connect } from './harness.js';

const OP = 'GET /clusters/{clusterUid}/node-groups';

test('ps_list_node_groups projects compact rows and translates the period', async () => {
    const h = await connect();
    h.fake.seedClusters(CLUSTERS);
    h.fake.seed(OP, [nodeGroup('general'), nodeGroup('karp', 'karpenter')], { timeframe: 'P1W', pricingSource: 'cloud_provider' });
    const result = await h.call('ps_list_node_groups', {
        cluster: 'prod-us-east-1',
        period: '7d',
        has_recommendations: true,
        autoscaler: 'karpenter',
        recommendation_limit: 2,
    });
    assert.deepEqual(result.json, {
        cluster: { uid: PROD, name: 'prod-us-east-1' },
        period: '7d',
        timeframe: 'P1W',
        pricing_source: 'cloud_provider',
        node_groups: [
            {
                id: 'general',
                autoscaler: 'cluster_autoscaler',
                nodes: { min: 2, max: 6, avg: 3.46 },
                cost_hourly: 1.2,
                cost_period: 864,
                idle_cost_period: 300.5,
                cpu_cores_avg: { requested: 12, used: 4.25 },
                mem_mib_avg: { requested: 32768, used: 20000 },
                recommendation: {
                    type: 'standard',
                    has_changes: true,
                    node_types: [{ instance_type: 'm6g.xlarge', nodes: 4, hourly_cost: 0.62, savings: 410.4, savings_pct: 47.5 }],
                },
            },
            {
                id: 'karp',
                autoscaler: 'karpenter',
                nodes: { min: 2, max: 6, avg: 3.46 },
                cost_hourly: 1.2,
                cost_period: 864,
                idle_cost_period: 300.5,
                cpu_cores_avg: { requested: 12, used: 4.25 },
                mem_mib_avg: { requested: 32768, used: 20000 },
                recommendation: { type: 'karpenter', has_changes: true, changes: ['Allow spot capacity'] },
            },
        ],
        returned: 2,
        meta: { as_of: '2026-12-21T10:42:07Z', api_budget: { remaining: 7, resets_in_s: 60 } },
    });
    assert.deepEqual(h.fake.sent(OP), [
        {
            path: `/clusters/${PROD}/node-groups`,
            query: { autoscalerType: 'karpenter', hasRecommendations: 'true', pageSize: '20', period: 'P1W', recommendationLimit: '2' },
            body: null,
        },
    ]);
    await h.close();
});

test('walking next_cursor over a query-paged list returns every group once', async () => {
    const h = await connect();
    h.fake.seedClusters(CLUSTERS);
    const names = ['a', 'b', 'c', 'd', 'e'];
    h.fake.seed(
        OP,
        names.map((name) => nodeGroup(name)),
        { timeframe: 'P30D' },
    );
    const seen: string[] = [];
    let cursor: unknown;
    do {
        const page = await h.call('ps_list_node_groups', { cluster: PROD, limit: 2, ...(cursor === undefined ? {} : { cursor }) });
        seen.push(...(page.json?.node_groups as { id: string }[]).map((row) => row.id));
        cursor = page.json?.next_cursor;
    } while (cursor !== undefined);
    assert.deepEqual(seen, names);
    assert.deepEqual(
        h.fake.sent(OP).map((request) => request.query),
        [{ pageSize: '2' }, { pageSize: '2', pageToken: 'off-2' }, { pageSize: '2', pageToken: 'off-4' }],
    );
    await h.close();
});

test('ps_get_node_group returns the group as received and sheds labels and node types first', async () => {
    const h = await connect({ policy: { cacheTtlMs: 300_000, maxWaitMs: 30_000, maxResultChars: 1700, callTimeoutMs: 600_000, cacheEntries: 32 } });
    h.fake.seedClusters(CLUSTERS);
    h.fake.respond('GET /clusters/{clusterUid}/node-groups/{nodeGroupName}', {
        data: nodeGroup('karp', 'karpenter'),
        meta: { timeframe: 'P30D', pricingSource: 'doit' },
    });
    const result = await h.call('ps_get_node_group', { cluster: PROD, node_group: 'karp/pool', period: '45d' });
    assert.deepEqual(result.json?.omitted, ['labels']);
    assert.ok(result.text.length <= 1700, `fits (${result.text.length})`);
    assert.deepEqual(result.json?.recommendations, {
        type: 'karpenter',
        hasChanges: true,
        currentConfig: { spec: { limits: { cpu: '100' } } },
        recommendedConfig: { spec: { limits: { cpu: '60' } } },
        changes: [
            {
                id: 'c1',
                title: 'Allow spot capacity',
                path: '/spec/requirements',
                operation: 'add',
                currentValue: null,
                recommendedValue: 'spot',
                rationale: 'cheaper',
            },
        ],
    });
    assert.deepEqual(result.json?.cost, {
        hourly: { amount: '1.20', currency: 'USD' },
        timeframe: { amount: '864.00', currency: 'USD' },
        idle: {
            total: { amount: '300.50', currency: 'USD' },
            cpu: { amount: '200.00', currency: 'USD' },
            gpu: null,
            mem: { amount: '100.50', currency: 'USD' },
        },
    });
    assert.equal(result.json?.gpu, null);
    assert.equal(result.json?.pricing_source, 'doit');
    assert.deepEqual(h.fake.sent('GET /clusters/{clusterUid}/node-groups/{nodeGroupName}'), [
        { path: `/clusters/${PROD}/node-groups/karp%2Fpool`, query: { period: 'P45D' }, body: null },
    ]);
    await h.close();
});

test('ps_get_node_group keeps every null and empty value of the document, so a change that removes a field still says so', async () => {
    const h = await connect();
    h.fake.seedClusters(CLUSTERS);
    const group = {
        ...nodeGroup('np-1', 'karpenter'),
        labels: {},
        nodeTypes: [],
        recommendations: {
            type: 'karpenter',
            hasChanges: true,
            currentConfig: { spec: { limits: { cpu: '100' } } },
            recommendedConfig: {
                spec: {
                    limits: {},
                    template: {
                        spec: {
                            taints: [],
                            requirements: [{ key: 'karpenter.sh/capacity-type', operator: 'Exists', values: [] }],
                            startupTaints: [{ key: 'x', value: '', effect: 'NoSchedule' }],
                        },
                    },
                    disruption: { consolidateAfter: null },
                },
            },
            changes: [
                {
                    id: '.spec.limits.cpu',
                    title: 'Remove CPU limit',
                    path: '.spec.limits.cpu',
                    operation: 'replace',
                    currentValue: '100',
                    recommendedValue: null,
                    rationale: '',
                },
            ],
        },
    };
    h.fake.respond('GET /clusters/{clusterUid}/node-groups/{nodeGroupName}', { data: group, meta: { timeframe: 'P30D' } });
    const result = await h.call('ps_get_node_group', { cluster: PROD, node_group: 'np-1' });
    const { cluster, period, timeframe, meta: _meta, ...document } = result.json ?? {};
    assert.deepEqual(document, group);
    assert.deepEqual([cluster, period, timeframe], [{ uid: PROD, name: 'prod-us-east-1' }, '30d', 'P30D']);
    await h.close();
});

test('a node group still over the size budget after labels and node types drops its largest remaining key, names it, and keeps the keys that identify it', async () => {
    const h = await connect({ policy: { cacheTtlMs: 300_000, maxWaitMs: 30_000, maxResultChars: 2000, callTimeoutMs: 600_000, cacheEntries: 32 } });
    h.fake.seedClusters(CLUSTERS);
    const group = nodeGroup('np-1', 'karpenter');
    const recommendations = {
        ...(group.recommendations as object),
        currentConfig: { spec: { blob: 'c'.repeat(6000) } },
        recommendedConfig: { spec: { blob: 'r'.repeat(6000) } },
    };
    h.fake.respond('GET /clusters/{clusterUid}/node-groups/{nodeGroupName}', { data: { ...group, recommendations }, meta: { timeframe: 'P30D' } });
    const result = await h.call('ps_get_node_group', { cluster: PROD, node_group: 'np-1' });
    assert.ok(result.text.length <= 2000, `fits (${result.text.length})`);
    assert.deepEqual(result.json?.omitted, ['labels', 'nodeTypes', 'recommendations']);
    assert.deepEqual([result.json?.cluster, result.json?.period, result.json?.id], [{ uid: PROD, name: 'prod-us-east-1' }, '30d', 'np-1']);
    assert.deepEqual(result.json?.cost, group.cost);
    await h.close();
});
