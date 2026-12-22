import assert from 'node:assert/strict';
import { test } from 'node:test';

import { CLUSTERS, DEV, PROD } from './fixtures.js';
import { connect } from './harness.js';

const OP = 'POST /automation/audit_logs';

function entry(i: number): Record<string, unknown> {
    return {
        started_at: `2026-12-2${i}T08:00:00Z`,
        cluster_name: 'prod-us-east-1',
        cluster_uid: PROD,
        workload_id: 'payments-Deployment-api',
        workload_name: 'api',
        workload_type: 'Deployment',
        namespace: 'payments',
        labels: null,
        container: {
            name: 'app',
            cpu: {
                cpuCoresRequest: 500,
                recommendCpuCoresRequest: 250,
                cpuCoresLimits: 1000,
                recommendCpuCoresLimits: 1000,
                cpuRequestImpact: -250,
                cpuLimitImpact: 0,
                cpuRequestChangePercent: -50,
                cpuLimitChangePercent: 0,
                cpuRequestChangeAbsolute: -250,
                cpuLimitChangeAbsolute: 0,
            },
            memory: {
                memMiBRequest: 1024,
                recommendMemMiBRequest: 768,
                memMiBLimits: 2048,
                recommendMemMiBLimits: 2048,
                memMiBRequestImpact: -256,
                memMiBLimitImpact: 0,
                memRequestChangePercent: -25,
                memLimitChangePercent: 0,
                memMiBRequestChangeAbsolute: -256,
                memMiBLimitChangeAbsolute: 0,
            },
        },
        executed: 'inplace-resize',
        workload_indicators: [{ name: 'OverProvisionedCpuRequest', type: 'waste', severity: 2 }],
        state: 'completed',
    };
}

test('ps_list_automation_events resolves cluster names, pages the snake_case body dialect and projects each action', async () => {
    const h = await connect();
    h.fake.seedClusters(CLUSTERS);
    h.fake.seed(OP, [entry(0), entry(1), entry(2)]);
    const args = { cluster: ['prod-us-east-1', DEV], namespace: ['payments'], from: '2026-12-01T00:00:00Z', limit: 2 };
    const first = await h.call('ps_list_automation_events', args);
    assert.deepEqual((first.json?.events as unknown[])[0], {
        at: '2026-12-20T08:00:00Z',
        cluster: 'prod-us-east-1',
        namespace: 'payments',
        workload: 'Deployment/api',
        container: 'app',
        executed: 'inplace-resize',
        state: 'completed',
        cpu_request: { before: 500, after: 250 },
        cpu_limit: { before: 1000, after: 1000 },
        mem_request_mib: { before: 1024, after: 768 },
        mem_limit_mib: { before: 2048, after: 2048 },
        addressed: ['OverProvisionedCpuRequest:2'],
    });
    assert.equal(first.json?.total, 3);
    assert.equal(first.json?.from, '2026-12-01T00:00:00Z');

    const second = await h.call('ps_list_automation_events', { ...args, cursor: first.json?.next_cursor });
    assert.deepEqual(
        (second.json?.events as { at: string }[]).map((event) => event.at),
        ['2026-12-22T08:00:00Z'],
    );
    assert.equal(second.json?.next_cursor, undefined);

    const body = { cluster_uids: [PROD, DEV], from: '2026-12-01T00:00:00Z', namespaces: ['payments'], page_size: 2 };
    assert.deepEqual(h.fake.sent(OP), [
        { path: '/automation/audit_logs', query: {}, body },
        { path: '/automation/audit_logs', query: {}, body: { ...body, page_token: 'off-2' } },
    ]);
    await h.close();
});

test('an addressed indicator sent without a severity is listed by name alone', async () => {
    const h = await connect();
    h.fake.seed(OP, [
        {
            ...entry(0),
            workload_indicators: [
                { name: 'OverProvisionedCpuRequest', type: 'waste' },
                { name: 'OOM', type: 'risk', severity: 3 },
            ],
        },
    ]);
    const result = await h.call('ps_list_automation_events');
    assert.deepEqual((result.json?.events as { addressed: unknown }[])[0]?.addressed, ['OverProvisionedCpuRequest', 'OOM:3']);
    await h.close();
});

test('a cluster the live list does not name is refused with the known clusters, and so is a name that two clusters share', async () => {
    const h = await connect();
    const twin = '11111111-2222-4333-8444-555555555555';
    h.fake.seedClusters([...CLUSTERS, { id: '3', uid: twin, name: 'dev' }]);
    h.fake.seed(OP, [entry(0)]);
    const misspelled = await h.call('ps_list_automation_events', { cluster: ['prod-us-east1', 'prod-us-east-1'] });
    assert.deepEqual(
        [misspelled.isError, misspelled.text],
        [
            true,
            `Not found: PerfectScale has no cluster with name or UID "prod-us-east1". Known clusters: prod-us-east-1 (${PROD}), dev (${DEV}), dev (${twin}).`,
        ],
    );
    const shared = await h.call('ps_list_automation_events', { cluster: ['dev'] });
    assert.equal(shared.text, `2 clusters are named dev. Pass one of these UIDs as cluster: ${DEV}, ${twin}.`);
    assert.equal(h.fake.count(OP), 0);

    const live = await h.call('ps_list_automation_events', { cluster: ['prod-us-east-1', twin] });
    assert.equal(live.json?.returned, 1);
    assert.deepEqual(h.fake.sent(OP), [{ path: '/automation/audit_logs', query: {}, body: { cluster_uids: [PROD, twin], page_size: 50 } }]);
    await h.close();
});

test('an event names its workload type/name, or by whichever of the two PerfectScale sent', async () => {
    const h = await connect();
    h.fake.seed(OP, [entry(0), { ...entry(1), workload_name: '' }, { ...entry(2), workload_type: '' }]);
    const result = await h.call('ps_list_automation_events');
    assert.deepEqual(
        (result.json?.events as { workload: unknown }[]).map((event) => event.workload),
        ['Deployment/api', 'Deployment', 'api'],
    );
    await h.close();
});
