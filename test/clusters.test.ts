import assert from 'node:assert/strict';
import { test } from 'node:test';

import { CLUSTERS, DEV, PROD } from './fixtures.js';
import { connect, type Harness } from './harness.js';

async function withClusters(options?: Parameters<typeof connect>[0]): Promise<Harness> {
    const h = await connect(options);
    h.fake.seedClusters(CLUSTERS);
    return h;
}

test('ps_list_clusters returns compact rows sorted by name', async () => {
    const h = await withClusters();
    const result = await h.call('ps_list_clusters');
    assert.deepEqual(result.json, {
        total: 2,
        clusters: [
            { uid: DEV, name: 'dev', cloud: 'gcp', last_data_at: '2026-12-21T09:00:00Z' },
            { uid: PROD, name: 'prod-us-east-1', cloud: 'aws', region: 'us-east-1', last_data_at: '2026-12-21T10:00:00Z' },
        ],
        returned: 2,
        meta: { as_of: '2026-12-21T10:42:07Z', api_budget: { remaining: 8, resets_in_s: 60 } },
    });
    assert.deepEqual(h.fake.sent('GET /clusters'), [{ path: '/clusters', query: {}, body: null }]);

    const filtered = await h.call('ps_list_clusters', { name_contains: 'PROD' });
    assert.deepEqual(
        (filtered.json?.clusters as { name: string }[]).map((row) => row.name),
        ['prod-us-east-1'],
    );
    assert.equal(h.fake.count('GET /clusters'), 1);
    await h.close();
});

test('ps_get_cluster resolves a name through the cached list and sends the period', async () => {
    const h = await withClusters();
    const result = await h.call('ps_get_cluster', { cluster: 'Prod-US-East-1', period: '7d' });
    assert.deepEqual(result.json, {
        cluster: {
            uid: PROD,
            name: 'prod-us-east-1',
            cloud: 'aws',
            region: 'us-east-1',
            created_at: '2025-01-01T00:00:00Z',
            last_data_at: '2026-12-21T10:00:00Z',
        },
        period: '7d',
        emission: {},
        meta: { as_of: '2026-12-21T10:42:07Z', api_budget: { remaining: 7, resets_in_s: 60 } },
    });
    assert.deepEqual(h.fake.sent('GET /clusters/{cluster_uid}'), [{ path: `/clusters/${PROD}`, query: { period: '7d' }, body: null }]);

    await h.call('ps_get_cluster', { cluster: PROD });
    assert.equal(h.fake.count('GET /clusters'), 1, 'the UID resolves from the same cached list');
    await h.close();
});

test('ps_get_cluster takes the period words the workloads tools take, and refuses any other word before a request', async () => {
    const h = await withClusters();
    const { tools } = await h.client.listTools();
    const periods = (name: string) => (tools.find((tool) => tool.name === name)?.inputSchema.properties as Record<string, { enum?: string[] }>).period?.enum;
    assert.deepEqual(periods('ps_get_cluster'), ['1h', '4h', '12h', '1d', '3d', '7d', '14d', '30d']);
    assert.deepEqual(periods('ps_get_cluster'), periods('ps_list_workloads'));
    assert.deepEqual(
        (tools.find((tool) => tool.name === 'ps_get_cluster')?.inputSchema as { required?: string[] }).required,
        ['cluster'],
        'period stays optional',
    );

    const refused = await h.call('ps_get_cluster', { cluster: PROD, period: '45d' });
    assert.equal(
        refused.text,
        'Input validation error: Invalid arguments for tool ps_get_cluster: period: Invalid option: expected one of "1h"|"4h"|"12h"|"1d"|"3d"|"7d"|"14d"|"30d"',
    );
    assert.equal(h.fake.requests.length, 0);
    await h.close();
});

test('a UID of any shape resolves from the cluster list, and an unknown one is refused before any detail request', async () => {
    const h = await withClusters();
    const byUid = await h.call('ps_get_cluster', { cluster: PROD });
    assert.deepEqual(byUid.json?.cluster, {
        uid: PROD,
        name: 'prod-us-east-1',
        cloud: 'aws',
        region: 'us-east-1',
        created_at: '2025-01-01T00:00:00Z',
        last_data_at: '2026-12-21T10:00:00Z',
    });
    assert.deepEqual(h.fake.sent('GET /clusters/{cluster_uid}'), [{ path: `/clusters/${PROD}`, query: {}, body: null }]);

    const unknown = await h.call('ps_get_cluster', { cluster: '99999999-9999-4999-8999-999999999999' });
    assert.equal(
        unknown.text,
        `Not found: PerfectScale has no cluster with name or UID "99999999-9999-4999-8999-999999999999". Known clusters: prod-us-east-1 (${PROD}), dev (${DEV}).`,
    );
    assert.equal(h.fake.count('GET /clusters/{cluster_uid}'), 1);
    assert.equal(h.fake.count('GET /clusters'), 1);
    await h.close();
});

test('an unknown cluster name lists the known ones, and a shared name asks for a UID', async () => {
    const h = await connect();
    h.fake.seedClusters([...CLUSTERS, { id: '3', uid: '11111111-2222-4333-8444-555555555555', name: 'dev' }]);
    const missing = await h.call('ps_get_cluster', { cluster: 'staging' });
    assert.equal(missing.isError, true);
    assert.equal(
        missing.text,
        `Not found: PerfectScale has no cluster with name or UID "staging". Known clusters: prod-us-east-1 (${PROD}), dev (${DEV}), dev (11111111-2222-4333-8444-555555555555).`,
    );
    const shared = await h.call('ps_get_cluster', { cluster: 'dev' });
    assert.equal(shared.text, `2 clusters are named dev. Pass one of these UIDs as cluster: ${DEV}, 11111111-2222-4333-8444-555555555555.`);
    assert.equal(h.fake.count('GET /clusters/{cluster_uid}'), 0);
    await h.close();
});

test('ps_delete_cluster does not exist unless the operator allowed it', async () => {
    const h = await withClusters();
    const { tools } = await h.client.listTools();
    assert.equal(
        tools.some((tool) => tool.name === 'ps_delete_cluster'),
        false,
    );
    assert.equal(
        tools.every((tool) => tool.annotations?.readOnlyHint === true),
        true,
    );

    await assert.rejects(h.call('ps_delete_cluster', { cluster_uid: PROD, confirm_name: 'prod-us-east-1' }), /Tool ps_delete_cluster not found/);
    assert.equal(h.fake.count('DELETE /clusters/{cluster_uid}'), 0);
    await h.close();
});

test('with delete allowed, a wrong name refuses, the right one deletes, and a second delete reports not found', async () => {
    const h = await withClusters({ allowDestructive: true });
    const { tools } = await h.client.listTools();
    const tool = tools.find((candidate) => candidate.name === 'ps_delete_cluster');
    assert.deepEqual(tool?.annotations, { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true });

    const wrong = await h.call('ps_delete_cluster', { cluster_uid: PROD, confirm_name: 'prod' });
    assert.equal(wrong.isError, true);
    assert.equal(wrong.text, `Cluster ${PROD} is named prod-us-east-1, not prod. Nothing was deleted.`);
    assert.equal(h.fake.count('DELETE /clusters/{cluster_uid}'), 0);

    const done = await h.call('ps_delete_cluster', { cluster_uid: PROD, confirm_name: 'prod-us-east-1' });
    assert.deepEqual(done.json?.deleted, { uid: PROD, name: 'prod-us-east-1' });
    assert.deepEqual(h.fake.sent('DELETE /clusters/{cluster_uid}'), [{ path: `/clusters/${PROD}`, query: {}, body: null }]);

    const again = await h.call('ps_delete_cluster', { cluster_uid: PROD, confirm_name: 'prod-us-east-1' });
    assert.equal(again.text, `Not found: PerfectScale has no cluster with UID ${PROD}. It was already removed, or never existed. Nothing was deleted.`);
    assert.equal(h.fake.count('DELETE /clusters/{cluster_uid}'), 1);
    assert.equal(h.fake.count('GET /clusters'), 2, 'the delete cleared the cached cluster list');

    const remaining = await h.call('ps_list_clusters');
    assert.deepEqual(
        (remaining.json?.clusters as { name: string }[]).map((row) => row.name),
        ['dev'],
    );
    await h.close();
});

test('a delete matches the UID as every other tool does, so a UID in other letter case deletes nothing', async () => {
    const h = await withClusters({ allowDestructive: true });
    const upper = await h.call('ps_get_cluster', { cluster: PROD.toUpperCase() });
    assert.equal(upper.isError, true, 'a read tool does not match a UID in other letter case either');

    const result = await h.call('ps_delete_cluster', { cluster_uid: PROD.toUpperCase(), confirm_name: 'prod-us-east-1' });
    assert.equal(
        result.text,
        `Not found: PerfectScale has no cluster with UID ${PROD.toUpperCase()}. It was already removed, or never existed. Nothing was deleted.`,
    );
    assert.equal(h.fake.count('DELETE /clusters/{cluster_uid}'), 0);
    await h.close();
});

test('a delete that was sent clears the cached cluster list even when its answer is lost or is an error', async () => {
    const h = await withClusters({ allowDestructive: true });
    await h.call('ps_list_clusters');

    h.fake.failNext('DELETE /clusters/{cluster_uid}', { status: 503, body: { message: 'upstream unavailable' } });
    const failed = await h.call('ps_delete_cluster', { cluster_uid: DEV, confirm_name: 'dev' });
    assert.equal(failed.text, 'PerfectScale failed with HTTP 503. One retry later may succeed, and it costs one API request.');
    const afterError = await h.call('ps_list_clusters');
    assert.deepEqual(
        (afterError.json?.clusters as { name: string }[]).map((row) => row.name),
        ['dev', 'prod-us-east-1'],
    );
    assert.equal(h.fake.count('GET /clusters'), 2, 'the failed delete cleared the cached cluster list');

    h.fake.cutNext('DELETE /clusters/{cluster_uid}');
    const lost = await h.call('ps_delete_cluster', { cluster_uid: DEV, confirm_name: 'dev' });
    assert.equal(
        lost.text,
        'The call to PerfectScale failed or timed out, or this server failed while handling it. One retry later may succeed, and it costs one API request.',
    );
    const afterLoss = await h.call('ps_list_clusters');
    assert.deepEqual(
        (afterLoss.json?.clusters as { name: string }[]).map((row) => row.name),
        ['prod-us-east-1'],
    );
    assert.equal(h.fake.count('GET /clusters'), 3, 'the delete whose answer was lost cleared the cached cluster list');
    assert.equal(h.fake.count('DELETE /clusters/{cluster_uid}'), 2);
    await h.close();
});

test('a delete over stdio is audited with its arguments and the stdio caller, before it runs and with its outcome, and a refused one too', async () => {
    const h = await withClusters({ allowDestructive: true });
    await h.call('ps_delete_cluster', { cluster_uid: PROD, confirm_name: 'prod' });
    const events = h.logLines.map((line) => JSON.parse(line) as Record<string, unknown>).filter((event) => event.tool === 'ps_delete_cluster');
    const args = JSON.stringify({ cluster_uid: PROD, confirm_name: 'prod' });
    assert.deepEqual(
        events.map((event) => [event.event, event.level, event.outcome, event.caller, event.args]),
        [
            ['destructive_call', 'warn', undefined, 'stdio', args],
            ['tool_call', 'warn', 'usage', 'stdio', args],
        ],
    );
    const read = h.logLines
        .map((line) => JSON.parse(line) as Record<string, unknown>)
        .filter((event) => event.event === 'tool_call' && event.args !== undefined && event.tool !== 'ps_delete_cluster');
    assert.deepEqual(read, [], 'a read tool logs no arguments');
    await h.close();
});
