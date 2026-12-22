import assert from 'node:assert/strict';
import { test } from 'node:test';

import { CLUSTERS, DEV, PROD } from './fixtures.js';
import { connect } from './harness.js';

const RULE_ID = '5f0c2d9e-3a41-4b7f-9c0e-2d4b8a71e5aa';

function alert(i: number): Record<string, unknown> {
    return {
        id: `00000000-0000-4000-8000-00000000000${i}`,
        tenant_id: 't',
        cluster_uid: PROD,
        workload_id: 'payments-Deployment-api',
        workload_name: 'api',
        workload_type: 'Deployment',
        container_id: 'app',
        namespace: 'payments',
        status: 'active',
        alert_type: 'resilience',
        acknowledge: { user_id: 'u1', user_name: 'Dana', updated_at: '2026-12-20T00:00:00Z' },
        indicator: 'OOM',
        alert_config: RULE_ID,
        metadata: {},
        last_seen: '2026-12-21T09:00:00Z',
        created_at: `2026-12-1${i}T00:00:00Z`,
        updated_at: '2026-12-21T09:00:00Z',
        workload_automation_status_v2: 'NotEnabled',
        notify_status: 'success',
        routed_channels: [],
        alert_severity_level: 'high',
    };
}

test('ps_list_alerts maps model filter names to wire names, resolves clusters and pages with a total', async () => {
    const h = await connect();
    h.fake.seedClusters(CLUSTERS);
    h.fake.seed('POST /alerts', [alert(1), alert(2), alert(3)]);
    const args = {
        filters: { severity: ['high'], cluster: ['prod-us-east-1', DEV], automation_status: ['NotEnabled'], acknowledged: true },
        exclude: { namespace: ['kube-system'], status: ['resolved'] },
        sort_by: 'last_seen',
        limit: 2,
    };
    const first = await h.call('ps_list_alerts', args);
    assert.equal(first.isError, false, first.text);
    assert.equal(first.json?.total, 3);
    assert.equal(first.json?.sort, 'last_seen desc');
    assert.deepEqual((first.json?.alerts as unknown[])[0], {
        id: '00000000-0000-4000-8000-000000000001',
        type: 'resilience',
        severity: 'high',
        status: 'active',
        indicator: 'OOM',
        cluster_uid: PROD,
        namespace: 'payments',
        workload: 'Deployment/api',
        container: 'app',
        acknowledged_by: 'Dana',
        created_at: '2026-12-11T00:00:00Z',
        last_seen: '2026-12-21T09:00:00Z',
        rule_id: RULE_ID,
    });
    const second = await h.call('ps_list_alerts', { ...args, cursor: first.json?.next_cursor });
    assert.deepEqual(
        (second.json?.alerts as { id: string }[]).map((row) => row.id),
        ['00000000-0000-4000-8000-000000000003'],
    );

    const body = {
        excluded_filters: { namespace: ['kube-system'], status: ['resolved'] },
        filters: { acknowledged: true, alert_severity_level: ['high'], cluster_uid: [PROD, DEV], workload_automation_status_v2: ['NotEnabled'] },
        page_size: 2,
        sort: { by: 'last_seen', direction: 'desc' },
    };
    assert.deepEqual(
        h.fake.sent('POST /alerts').map((request) => request.body),
        [body, { ...body, page_token: 'off-2' }],
    );
    await h.close();
});

test('a budget alert row carries the budget name, level, threshold and current value from its metadata', async () => {
    const h = await connect();
    const budget = {
        ...alert(1),
        alert_type: 'cost',
        indicator: null,
        workload_name: '',
        workload_type: '',
        container_id: '',
        namespace: '',
        acknowledge: null,
        metadata: {
            name: 'Prod monthly budget',
            level: 'cluster',
            threshold: 1000,
            current_value: 1250.5,
            period: { granularity: 'month' },
            targets: [{ cluster_uid: PROD }],
        },
    };
    const unknownShape = {
        ...budget,
        id: '00000000-0000-4000-8000-000000000009',
        metadata: { name: 7, threshold: { amount: 500, percentage: null }, current_value: '80%' },
    };
    h.fake.seed('POST /alerts', [budget, alert(2), unknownShape]);
    const result = await h.call('ps_list_alerts', { sort_by: 'current_value' });
    assert.deepEqual(result.json?.alerts, [
        {
            id: '00000000-0000-4000-8000-000000000001',
            type: 'cost',
            severity: 'high',
            status: 'active',
            cluster_uid: PROD,
            budget: { name: 'Prod monthly budget', level: 'cluster', threshold: 1000, current_value: 1250.5 },
            created_at: '2026-12-11T00:00:00Z',
            last_seen: '2026-12-21T09:00:00Z',
            rule_id: RULE_ID,
        },
        {
            id: '00000000-0000-4000-8000-000000000002',
            type: 'resilience',
            severity: 'high',
            status: 'active',
            indicator: 'OOM',
            cluster_uid: PROD,
            namespace: 'payments',
            workload: 'Deployment/api',
            container: 'app',
            acknowledged_by: 'Dana',
            created_at: '2026-12-12T00:00:00Z',
            last_seen: '2026-12-21T09:00:00Z',
            rule_id: RULE_ID,
        },
        {
            id: '00000000-0000-4000-8000-000000000009',
            type: 'cost',
            severity: 'high',
            status: 'active',
            cluster_uid: PROD,
            budget: { threshold: { amount: 500 }, current_value: '80%' },
            created_at: '2026-12-11T00:00:00Z',
            last_seen: '2026-12-21T09:00:00Z',
            rule_id: RULE_ID,
        },
    ]);
    await h.close();
});

test('alert filters refuse a cluster the live list does not name, in filters, in exclude and for filter values, and send nothing', async () => {
    const h = await connect();
    h.fake.seedClusters(CLUSTERS);
    h.fake.seed('POST /alerts', [alert(1)]);
    h.fake.respond('POST /alerts/facets', { data: { namespace: ['payments'] } });
    const unknown = (ref: string) =>
        `Not found: PerfectScale has no cluster with name or UID "${ref}". Known clusters: prod-us-east-1 (${PROD}), dev (${DEV}).`;
    const refused: readonly (readonly [tool: string, args: Record<string, unknown>, ref: string])[] = [
        ['ps_list_alerts', { filters: { cluster: ['prod-us-east1', 'dev'] } }, 'prod-us-east1'],
        ['ps_list_alerts', { exclude: { cluster: [PROD, 'retired-uid'] } }, 'retired-uid'],
        [
            'ps_list_alert_filter_values',
            { field: 'namespace', filters: { cluster: ['6f1c2d9e-3a41-4b7f-9c0e-2d4b8a71e5f3'] } },
            '6f1c2d9e-3a41-4b7f-9c0e-2d4b8a71e5f3',
        ],
    ];
    for (const [tool, args, ref] of refused) {
        const result = await h.call(tool, args);
        assert.deepEqual([result.isError, result.text], [true, unknown(ref)], `${tool} ${JSON.stringify(args)}`);
    }
    assert.deepEqual([h.fake.count('POST /alerts'), h.fake.count('POST /alerts/facets')], [0, 0]);

    const excluded = await h.call('ps_list_alerts', { exclude: { cluster: ['dev'] } });
    assert.equal(excluded.json?.total, 1);
    const values = await h.call('ps_list_alert_filter_values', { field: 'namespace', filters: { cluster: ['dev'] } });
    assert.deepEqual(values.json?.values, [{ value: 'payments' }]);
    assert.deepEqual(h.fake.sent('POST /alerts')[0]?.body, {
        page_size: 25,
        sort: { by: 'created_at', direction: 'desc' },
        excluded_filters: { cluster_uid: [DEV] },
    });
    assert.deepEqual(h.fake.sent('POST /alerts/facets')[0]?.body, { selected: { cluster_uid: [DEV] } });
    await h.close();
});

test('a field in both filters and exclude fails before any request', async () => {
    const h = await connect();
    const result = await h.call('ps_list_alerts', { filters: { namespace: ['a'] }, exclude: { namespace: ['b'] } });
    assert.equal(result.text, 'namespace appears in both filters and exclude. Keep each field in one of them.');
    assert.equal(h.fake.requests.length, 0);
    await h.close();
});

test('ps_alert_summary counts active alerts by type', async () => {
    const h = await connect();
    h.fake.respond('GET /alerts/summary', { data: { active: { resilience: 4, cost: 2, waste: 9 } } });
    const result = await h.call('ps_alert_summary');
    assert.deepEqual(result.json, {
        active: { resilience: 4, cost: 2, waste: 9 },
        meta: { as_of: '2026-12-21T10:42:07Z', api_budget: { remaining: 8, resets_in_s: 60 } },
    });
    h.clock.advance(300_000);
    h.fake.respond('GET /alerts/summary', { data: { active: {} } });
    assert.deepEqual((await h.call('ps_alert_summary')).json?.active, {});
    await h.close();
});

test('ps_list_alert_filter_values reads one facet with a search on its wire field', async () => {
    const h = await connect();
    h.fake.respond('POST /alerts/facets', { data: { namespace: ['', 'payments', 'platform'], alert_severity_level: ['high'] } });
    const result = await h.call('ps_list_alert_filter_values', { field: 'namespace', search: 'p', filters: { severity: ['high'] }, limit: 2 });
    assert.deepEqual(result.json?.values, [{ value: '' }, { value: 'payments' }]);
    assert.equal(result.json?.total, 3);
    assert.deepEqual(h.fake.sent('POST /alerts/facets')[0]?.body, { search: { namespace: 'p' }, selected: { alert_severity_level: ['high'] } });
    await h.close();
});

test('alert rules list compactly and one rule reads in full', async () => {
    const h = await connect();
    h.fake.seed('GET /alerts/rules', [
        {
            id: RULE_ID,
            name: 'Prod OOM',
            level: 'cluster',
            scope: 'resilience',
            granularity: 'day',
            created_at: '2026-01-01T00:00:00Z',
            created_by: 'ops@example.com',
        },
    ]);
    const rule = {
        id: RULE_ID,
        name: 'Prod OOM',
        description: '',
        level: 'cluster',
        scope: 'resilience',
        period: { granularity: 'day' },
        targets: [{ cluster_uid: PROD, namespaces: [] }],
        threshold: { amount: null, percentage: 10 },
        channels: {},
    };
    h.fake.respond('GET /alerts/rules/{id}', { data: rule });
    const list = await h.call('ps_list_alert_rules');
    assert.deepEqual(list.json?.rules, [
        {
            id: RULE_ID,
            name: 'Prod OOM',
            level: 'cluster',
            scope: 'resilience',
            granularity: 'day',
            created_by: 'ops@example.com',
            created_at: '2026-01-01T00:00:00Z',
        },
    ]);
    const one = await h.call('ps_get_alert_rule', { rule_id: RULE_ID });
    assert.deepEqual(one.json?.rule, rule);
    assert.deepEqual(h.fake.sent('GET /alerts/rules/{id}'), [{ path: `/alerts/rules/${RULE_ID}`, query: {}, body: null }]);
    await h.close();
});

test('an alert rule over the size budget drops its largest keys, names them, and keeps its id and name', async () => {
    const h = await connect({ policy: { cacheTtlMs: 300_000, maxWaitMs: 30_000, maxResultChars: 2000, callTimeoutMs: 600_000, cacheEntries: 32 } });
    const rule = {
        id: RULE_ID,
        name: 'Prod budget',
        level: 'cluster',
        scope: 'cost',
        targets: Array.from({ length: 200 }, (_, i) => ({ cluster_uid: `c${i}`, namespace: 'n'.repeat(30) })),
        period: { granularity: 'month' },
        threshold: { amount: 1000, percentage: null },
        notifications: {},
    };
    h.fake.respond('GET /alerts/rules/{id}', { data: rule });
    const result = await h.call('ps_get_alert_rule', { rule_id: RULE_ID });
    assert.ok(result.text.length <= 2000, `fits (${result.text.length})`);
    const { targets: _dropped, ...kept } = rule;
    assert.deepEqual([result.json?.rule, result.json?.omitted], [kept, ['rule.targets']]);
    await h.close();
});

test('any 8-4-4-4-12 hex rule id reaches PerfectScale, and its 404 is explained', async () => {
    const h = await connect();
    const id = '22222222-2222-2222-2222-222222222222';
    h.fake.failNext('GET /alerts/rules/{id}', { status: 404, body: { message: 'Alert rule not found' } });
    const missing = await h.call('ps_get_alert_rule', { rule_id: id });
    assert.equal(missing.text, 'Not found: Alert rule not found. Pass an id from ps_list_alert_rules.');
    assert.deepEqual(h.fake.sent('GET /alerts/rules/{id}'), [{ path: `/alerts/rules/${id}`, query: {}, body: null }]);
    await h.close();
});
