/**
 * Live smoke test: `npm run test:live`. It starts dist/main.js over stdio and calls every read tool
 * against the real PerfectScale API. The other tests use a fake, so they cannot notice that the
 * fake and the server share a wrong idea of what the API sends. This one can.
 *
 * The file name has no `.test.ts` ending, so `npm test` leaves it out. It checks the shape of each
 * result and no exact figure, because the data changes. It never enables the delete tool.
 *
 * A run makes about 17 requests, more than one rate window may allow, so it can pause for up to a minute.
 */
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';

import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import * as z from 'zod/v4';

import { allTools } from '../src/domains/index.js';

const MAIN = new URL('../dist/main.js', import.meta.url).pathname;

/** A whole rate window, so that a call waits for the next one instead of failing. */
const MAX_WAIT_SECONDS = 60;
const CALL_TIMEOUT_SECONDS = 90;

const meta = z.looseObject({ as_of: z.iso.datetime(), api_budget: z.looseObject({}) });
const result = <S extends z.ZodRawShape>(shape: S) => z.looseObject({ ...shape, meta });
const id = z.string().min(1);
const clusterHead = z.looseObject({ uid: id, name: z.string() });

function requiredEnv(name: string): string {
    const value = process.env[name]?.trim() ?? '';
    assert.ok(value !== '', `${name} is required. Export the ID and secret of a Read Only PerfectScale token.`);
    return value;
}

test('every read tool answers from the real PerfectScale API', async (t) => {
    const clientId = requiredEnv('PERFECTSCALE_CLIENT_ID');
    const secret = requiredEnv('PERFECTSCALE_CLIENT_SECRET');
    const baseUrl = process.env.PERFECTSCALE_BASE_URL;

    // Only these variables reach the server, so a PS4K_MCP_ALLOW_DELETE in the shell does not.
    const transport = new StdioClientTransport({
        command: process.execPath,
        args: [MAIN],
        env: {
            PATH: process.env.PATH ?? '',
            PERFECTSCALE_CLIENT_ID: clientId,
            PERFECTSCALE_CLIENT_SECRET: secret,
            ...(baseUrl === undefined ? {} : { PERFECTSCALE_BASE_URL: baseUrl }),
            PS4K_MCP_MAX_WAIT_SECONDS: String(MAX_WAIT_SECONDS),
            PS4K_MCP_CALL_TIMEOUT_SECONDS: String(CALL_TIMEOUT_SECONDS),
        },
        stderr: 'pipe',
    });
    const output: string[] = [];
    transport.stderr?.on('data', (chunk: Buffer) => output.push(chunk.toString('utf8')));
    const client = new Client({ name: 'live-smoke', version: '1.0.0' });
    const covered = new Set<string>();

    /** Call a tool and check the shape of its result. A failure names the fields that are wrong and never prints the result. */
    async function call<S extends z.ZodType>(name: string, args: Record<string, unknown>, schema: S): Promise<z.output<S>> {
        covered.add(name);
        const answer = await client.callTool({ name, arguments: args }, { timeout: (CALL_TIMEOUT_SECONDS + 10) * 1000 });
        const text = answer.content.map((block) => (block.type === 'text' ? block.text : '')).join('');
        output.push(text);
        assert.ok(answer.isError !== true, `${name} failed: ${text.replaceAll(secret, '[secret]')}`);
        const parsed = schema.safeParse(JSON.parse(text));
        if (!parsed.success) assert.fail(`${name} answered in an unexpected shape:\n${z.prettifyError(parsed.error)}`);
        return parsed.data;
    }

    /** Skip a detail tool, and say so in the report, when the account has nothing to open. */
    function skip(context: TestContext, name: string, reason: string): void {
        covered.add(name);
        context.skip(`${name} not called: ${reason}`);
    }

    try {
        await client.connect(transport);

        const { tools } = await client.listTools();
        const advertised = tools.map((tool) => tool.name).sort();
        const readTools = allTools.filter((tool) => tool.access !== 'destructive').map((tool) => tool.name);
        assert.deepEqual(advertised, readTools.sort(), 'the server offers every read tool and no destructive one');

        // Everything below needs a cluster, so a failure here ends the run.
        const { clusters } = await call(
            'ps_list_clusters',
            { limit: 100 },
            result({ clusters: z.array(z.looseObject({ uid: id, name: z.string(), last_data_at: z.string().optional() })) }),
        );
        const [newest] = clusters.toSorted((a, b) => (b.last_data_at ?? '').localeCompare(a.last_data_at ?? ''));
        assert.ok(newest !== undefined, 'the account has no cluster to test with');
        const cluster = newest.uid;

        await t.test('ps_get_cluster', async () => {
            await call('ps_get_cluster', { cluster }, result({ cluster: clusterHead }));
        });

        await t.test('workloads', async (context) => {
            const totals = z.looseObject({ cost_30d: z.number(), wasted_30d: z.number() });
            const { workloads } = await call(
                'ps_list_workloads',
                { cluster, limit: 1 },
                result({ cluster: clusterHead, total: z.number(), totals, workloads: z.array(z.looseObject({ id, namespace: z.string(), name: z.string() })) }),
            );
            await call('ps_summarize_workloads', { cluster, limit: 1 }, result({ totals, groups: z.array(z.looseObject({ key: z.string(), totals })) }));
            const [first] = workloads;
            if (first === undefined) return skip(context, 'ps_get_workload', 'the cluster has no workload');
            const opened = await call(
                'ps_get_workload',
                { cluster, workload_id: first.id },
                result({ workload: z.looseObject({ id, containers: z.array(z.looseObject({ name: z.string() })) }) }),
            );
            assert.equal(opened.workload.id, first.id);
        });

        await t.test('node groups', async (context) => {
            const { node_groups } = await call(
                'ps_list_node_groups',
                { cluster, limit: 1 },
                result({ cluster: clusterHead, node_groups: z.array(z.looseObject({ id })) }),
            );
            const [first] = node_groups;
            if (first === undefined) return skip(context, 'ps_get_node_group', 'the cluster has no node group');
            const opened = await call('ps_get_node_group', { cluster, node_group: first.id }, result({ id }));
            assert.equal(opened.id, first.id);
        });

        await t.test('unevictable pods', async (context) => {
            await call('ps_list_unevictable_mutes', { cluster, limit: 1 }, result({ muted_workloads: z.array(z.looseObject({ workload_id: id })) }));
            const { pods } = await call(
                'ps_list_unevictable_pods',
                { cluster, limit: 1 },
                result({ cluster: clusterHead, pods: z.array(z.looseObject({ id })) }),
            );
            const [first] = pods;
            if (first === undefined) return skip(context, 'ps_get_unevictable_pod', 'the cluster has no unevictable pod');
            const opened = await call('ps_get_unevictable_pod', { cluster, pod_id: first.id }, result({ id }));
            assert.equal(opened.id, first.id);
        });

        await t.test('ps_list_automation_events', async () => {
            await call('ps_list_automation_events', { limit: 1 }, result({ events: z.array(z.looseObject({ at: z.string() })) }));
        });

        await t.test('realized savings', async () => {
            const range = z.looseObject({ start_date: z.iso.date(), end_date: z.iso.date() });
            await call('ps_realized_savings_summary', {}, result({ range, total_cost: z.number(), realized_savings: z.number() }));
            await call(
                'ps_realized_savings_breakdown',
                { group_by: 'cluster', limit: 1 },
                result({ range, rows: z.array(z.looseObject({ cluster_uid: id, realized_savings: z.number() })) }),
            );
        });

        await t.test('alerts', async () => {
            await call('ps_alert_summary', {}, result({ active: z.record(z.string(), z.number()) }));
            await call('ps_list_alerts', { limit: 1 }, result({ alerts: z.array(z.looseObject({ id, type: z.string(), status: z.string() })) }));
            await call(
                'ps_list_alert_filter_values',
                { field: 'alert_type', limit: 1 },
                result({ field: z.literal('alert_type'), values: z.array(z.looseObject({ value: z.string() })) }),
            );
        });

        await t.test('alert rules', async (context) => {
            const { rules } = await call('ps_list_alert_rules', { limit: 1 }, result({ rules: z.array(z.looseObject({ id, name: z.string() })) }));
            const [first] = rules;
            if (first === undefined) return skip(context, 'ps_get_alert_rule', 'the account has no alert rule');
            const opened = await call('ps_get_alert_rule', { rule_id: first.id }, result({ rule: z.looseObject({ name: z.string() }) }));
            assert.equal(opened.rule.name, first.name);
        });

        await t.test('this file covers every read tool', () => {
            assert.deepEqual([...covered].sort(), advertised);
        });
    } finally {
        await client.close();
        // `assert.ok` with a fixed message, because a comparison would print the output that holds the secret.
        assert.ok(!output.join('').includes(secret), 'the client secret appeared in a result or in the log');
    }
});
