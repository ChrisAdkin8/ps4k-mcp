import assert from 'node:assert/strict';
import { test } from 'node:test';

import { filterExpression } from '../src/domains/unevictable.js';
import { ToolError } from '../src/failure.js';
import { CLUSTERS, PROD } from './fixtures.js';
import { connect } from './harness.js';

const PODS = 'GET /clusters/{clusterUid}/unevictable-pods';
const POD = 'GET /clusters/{clusterUid}/unevictable-pods/{podUid}';

function pod(id: string, cost: string, reasonCode: string | null): Record<string, unknown> {
    return {
        id,
        name: `pod-${id}`,
        namespace: 'payments',
        workload: { id: `payments-Deployment-${id}`, name: `api-${id}`, type: 'Deployment' },
        reasons: [{ reason: 'PDB Violation', reasonCode, details: 'minAvailable equals replicas' }],
        phase: 'Running',
        startTime: '2026-12-01T00:00:00Z',
        annotations: { big: 'x'.repeat(100) },
        spec: { node: 'ip-1', nodeGroup: 'general', priority: 0 },
        blockedNodeCount: 1,
        blockedNodes: ['ip-1'],
        blockedCostHourly: { amount: cost, currency: 'USD' },
        mute: false,
    };
}

test('ps_list_unevictable_pods reads /unevictable-pods with a written filter and projects compact rows', async () => {
    const h = await connect();
    h.fake.seedClusters(CLUSTERS);
    h.fake.seed(PODS, [pod('p1', '0.4210', 'pod_disruption_budget'), pod('p2', '0.10', null)], {
        snapshotTime: '2026-12-21T09:00:00Z',
        algorithmVersion: 'v3',
        summary: { totalPods: 400, unevictablePods: 2, mute: 0, totalNodes: 20 },
    });
    const result = await h.call('ps_list_unevictable_pods', {
        cluster: 'prod-us-east-1',
        namespace: ['payments', 'ledger'],
        reason: ['pod_disruption_budget'],
        node_group: ['general'],
        min_blocked_cost_hourly: 0.05,
        labels: { 'app.kubernetes.io/team': 'core' },
    });
    assert.deepEqual(result.json, {
        cluster: { uid: PROD, name: 'prod-us-east-1' },
        snapshot_time: '2026-12-21T09:00:00Z',
        summary: { totalPods: 400, unevictablePods: 2, mute: 0, totalNodes: 20 },
        pods: [
            {
                id: 'p1',
                name: 'pod-p1',
                namespace: 'payments',
                workload: 'Deployment/api-p1',
                node_group: 'general',
                reasons: ['pod_disruption_budget'],
                blocked_cost_hourly: 0.421,
                blocked_nodes: 1,
            },
            {
                id: 'p2',
                name: 'pod-p2',
                namespace: 'payments',
                workload: 'Deployment/api-p2',
                node_group: 'general',
                reasons: ['PDB Violation'],
                blocked_cost_hourly: 0.1,
                blocked_nodes: 1,
            },
        ],
        returned: 2,
        meta: { as_of: '2026-12-21T10:42:07Z', api_budget: { remaining: 7, resets_in_s: 60 } },
    });
    assert.deepEqual(h.fake.sent(PODS), [
        {
            path: `/clusters/${PROD}/unevictable-pods`,
            query: {
                filter: 'namespace:payments,ledger|reasonCode:pod_disruption_budget|nodeGroup:general|blockedCostHourly:gte:0.05|labels.app.kubernetes.io/team:core',
                mute: 'exclude',
                pageSize: '25',
                sortBy: 'blockedCostHourly',
                sortOrder: 'desc',
            },
            body: null,
        },
    ]);
    await h.close();
});

test('a filter value the syntax cannot express fails before any request', async () => {
    const h = await connect();
    const result = await h.call('ps_list_unevictable_pods', { cluster: PROD, namespace: ['a,b'] });
    assert.equal(result.isError, true);
    assert.equal(
        result.text,
        'namespace value "a,b" contains | , or :, which the PerfectScale filter syntax cannot express. Drop that value and filter the rows yourself.',
    );
    assert.equal(h.fake.requests.length, 0);
    await h.close();
});

test('a snapshot still processing (202) says so and is not cached', async () => {
    const h = await connect();
    h.fake.seedClusters(CLUSTERS);
    h.fake.seed(PODS, [pod('p1', '1', 'strict_affinity')]);
    h.fake.failNext(PODS, { status: 202, body: { status: 'processing' } });
    const pending = await h.call('ps_list_unevictable_pods', { cluster: PROD });
    assert.equal(pending.isError, true);
    assert.equal(
        pending.text,
        'PerfectScale is still processing the unevictable-pods snapshot. Try again in about a minute. Each retry costs one API request.',
    );
    const ready = await h.call('ps_list_unevictable_pods', { cluster: PROD });
    assert.equal(ready.json?.returned, 1);
    assert.equal(h.fake.count(PODS), 2);
    await h.close();
});

test('a snapshot that failed processing (422) is not blamed on the arguments, and the retry advice follows the problem body', async () => {
    const h = await connect();
    h.fake.seedClusters(CLUSTERS);
    h.fake.seed(PODS, [pod('p1', '1', 'strict_affinity')]);
    h.fake.respond(POD, pod('p1', '1', 'strict_affinity'));
    const problem = {
        type: 'about:blank',
        title: 'Unprocessable Entity',
        status: 422,
        code: 'snapshot_processing_failed',
        detail: 'snapshot processing failed',
    };
    const head = 'PerfectScale could not process the unevictable-pods snapshot (422 snapshot_processing_failed): snapshot processing failed.';

    h.fake.failNext(PODS, { status: 422, body: { ...problem, retryable: false } });
    const failed = await h.call('ps_list_unevictable_pods', { cluster: PROD });
    assert.equal(failed.isError, true);
    assert.equal(failed.text, `${head} The arguments are not the cause, and retrying the same call is unlikely to help.`);

    h.fake.failNext(PODS, { status: 422, body: { ...problem, retryable: true } });
    const retryable = await h.call('ps_list_unevictable_pods', { cluster: PROD });
    assert.equal(retryable.text, `${head} PerfectScale marks this as retryable, so the same call may succeed later. A retry costs an API request.`);

    h.fake.failNext(POD, { status: 422, body: { message: 'processing failed' } });
    const plain = await h.call('ps_get_unevictable_pod', { cluster: PROD, pod_id: 'p1' });
    assert.equal(
        plain.text,
        'PerfectScale could not process the unevictable-pods snapshot (422): processing failed. The arguments are not the cause. PerfectScale did not say whether a retry can help.',
    );

    h.fake.failNext(PODS, {
        status: 400,
        body: {
            type: 'about:blank',
            title: 'Bad Request',
            status: 400,
            code: 'filter_key_not_supported',
            retryable: false,
            detail: 'filter key reasonCode is not supported',
        },
    });
    const invalid = await h.call('ps_list_unevictable_pods', { cluster: PROD });
    assert.equal(
        invalid.text,
        'PerfectScale rejected the request (400 filter_key_not_supported): filter key reasonCode is not supported. Correct the arguments and call ps_list_unevictable_pods again.',
    );

    const ready = await h.call('ps_list_unevictable_pods', { cluster: PROD });
    assert.equal(ready.json?.returned, 1);
    assert.equal(h.fake.count(PODS), 4);
    await h.close();
});

test('ps_get_unevictable_pod returns the pod as received, with its nulls and empty values', async () => {
    const h = await connect();
    h.fake.seedClusters(CLUSTERS);
    const detail = {
        ...pod('p1', '0.42', 'pod_disruption_budget'),
        reasons: [{ reason: 'PDB Violation', reasonCode: 'pod_disruption_budget', details: '', remediation: null }],
        siblingPodNames: [],
        labels: {},
        spec: { node: 'ip-1', nodeGroup: 'general', priority: 0, tolerations: [], affinity: null, nodeSelector: {} },
        mutedBy: null,
    };
    h.fake.respond(POD, detail);
    const result = await h.call('ps_get_unevictable_pod', { cluster: PROD, pod_id: 'p1' });
    const { meta, ...body } = result.json ?? {};
    assert.deepEqual(body, { cluster: { uid: PROD, name: 'prod-us-east-1' }, ...detail });
    assert.deepEqual(meta, { as_of: '2026-12-21T10:42:07Z', api_budget: { remaining: 7, resets_in_s: 60 } });
    assert.deepEqual(h.fake.sent(POD), [{ path: `/clusters/${PROD}/unevictable-pods/p1`, query: {}, body: null }]);
    await h.close();
});

test('ps_list_unevictable_mutes lists who muted what', async () => {
    const h = await connect();
    h.fake.seedClusters(CLUSTERS);
    h.fake.seed('GET /clusters/{clusterUid}/unevictable-muted-workloads', [
        {
            clusterUid: PROD,
            id: 'payments-Deployment-api',
            namespace: 'payments',
            workloadName: 'api',
            note: 'PDB on purpose',
            createdBy: 'ops@example.com',
            createTime: '2026-10-01T00:00:00Z',
            updateTime: '2026-10-01T00:00:00Z',
        },
    ]);
    const result = await h.call('ps_list_unevictable_mutes', { cluster: PROD });
    assert.deepEqual(result.json?.muted_workloads, [
        {
            workload_id: 'payments-Deployment-api',
            namespace: 'payments',
            workload: 'api',
            note: 'PDB on purpose',
            muted_by: 'ops@example.com',
            muted_at: '2026-10-01T00:00:00Z',
        },
    ]);
    assert.deepEqual(h.fake.sent('GET /clusters/{clusterUid}/unevictable-muted-workloads')[0]?.query, { pageSize: '50' });
    await h.close();
});

test('one pod of a snapshot still processing (202) says so and is not cached', async () => {
    const h = await connect();
    h.fake.seedClusters(CLUSTERS);
    h.fake.respond(POD, pod('p1', '1', 'strict_affinity'));
    h.fake.failNext(POD, { status: 202, body: { status: 'processing' } });
    const pending = await h.call('ps_get_unevictable_pod', { cluster: PROD, pod_id: 'p1' });
    assert.deepEqual(
        [pending.isError, pending.text],
        [true, 'PerfectScale is still processing the unevictable-pods snapshot. Try again in about a minute. Each retry costs one API request.'],
    );
    const ready = await h.call('ps_get_unevictable_pod', { cluster: PROD, pod_id: 'p1' });
    assert.equal(ready.json?.name, 'pod-p1');
    assert.equal(h.fake.count(POD), 2);
    await h.close();
});

test('on the list of muted workloads a 422 is a rejected request and a 202 is an answer, read and not cached', async () => {
    const MUTES = 'GET /clusters/{clusterUid}/unevictable-muted-workloads';
    const muted = {
        id: 'payments-Deployment-api',
        namespace: 'payments',
        workloadName: 'api',
        createdBy: 'ops@example.com',
        createTime: '2026-10-01T00:00:00Z',
    };
    const h = await connect();
    h.fake.seedClusters(CLUSTERS);
    h.fake.seed(MUTES, [muted]);

    h.fake.failNext(MUTES, { status: 422, body: { message: 'processing failed' } });
    const rejected = await h.call('ps_list_unevictable_mutes', { cluster: PROD });
    assert.deepEqual(
        [rejected.isError, rejected.text],
        [true, 'PerfectScale rejected the request (422): processing failed. Correct the arguments and call ps_list_unevictable_mutes again.'],
    );

    h.fake.failNext(MUTES, { status: 202, body: { data: [{ ...muted, id: 'answered-with-202' }], meta: {} } });
    const accepted = await h.call('ps_list_unevictable_mutes', { cluster: PROD });
    assert.deepEqual(
        (accepted.json?.muted_workloads as { workload_id: string }[]).map((row) => row.workload_id),
        ['answered-with-202'],
    );

    const next = await h.call('ps_list_unevictable_mutes', { cluster: PROD });
    assert.deepEqual(
        (next.json?.muted_workloads as { workload_id: string }[]).map((row) => row.workload_id),
        ['payments-Deployment-api'],
    );
    assert.equal(h.fake.count(MUTES), 3);
    await h.close();
});

test('filterExpression writes the documented example and nothing for no filters', () => {
    assert.equal(filterExpression({ namespace: ['payments'], min_blocked_cost_hourly: 10 }), 'namespace:payments|blockedCostHourly:gte:10');
    assert.equal(filterExpression({}), undefined);
    assert.throws(
        () => filterExpression({ labels: { 'a:b': 'c' } }),
        (error: unknown) => error instanceof ToolError && error.failure.kind === 'usage',
    );
});

test('a pod names its workload type/name, or by whichever of the two PerfectScale sent', async () => {
    const h = await connect();
    h.fake.seedClusters(CLUSTERS);
    const owned = (id: string, workload: Record<string, unknown>) => ({ ...pod(id, '1', null), workload });
    h.fake.seed(PODS, [
        owned('p1', { name: 'api', type: 'Deployment' }),
        owned('p2', { name: 'api', type: '' }),
        owned('p3', { name: null, type: 'Deployment' }),
    ]);
    const result = await h.call('ps_list_unevictable_pods', { cluster: PROD });
    assert.deepEqual(
        (result.json?.pods as { workload: unknown }[]).map((row) => row.workload),
        ['Deployment/api', 'api', 'Deployment'],
    );
    await h.close();
});
