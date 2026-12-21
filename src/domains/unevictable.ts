/**
 * Unevictable pods. Camel-case, query-paged, served from a snapshot that can still be
 * processing (`202`), and filtered through a small expression language that this module
 * writes so the model does not have to.
 */
import * as z from 'zod/v4';

import { fail, ToolError } from '../failure.js';
import { compact, type JsonObject, type JsonValue } from '../json.js';
import { bodyOf, CAMEL_QUERY, money, paged, pageOf, read, shape, type UpstreamResponse } from '../perfectscale/endpoint.js';
import { listTool, readTool, record, rows, type Tool } from '../tooling/tool.js';
import { clusterArg, resolveCluster } from './clusters.js';

const REASONS = [
    'opt_out_annotation',
    'pod_disruption_budget',
    'strict_affinity',
    'strict_anti_affinity',
    'topology_locked',
    'taints_not_tolerated',
    'local_node_storage',
    'static_mirror_pod',
] as const;

/** One row of `/unevictable-pods`. Only what the compact row shows is read. */
const podRowSchema = z.looseObject({
    id: z.string(),
    name: z.string(),
    namespace: z.string().catch(''),
    workload: z.looseObject({ name: z.string().nullish().catch(null), type: z.string().catch('') }).catch({ name: null, type: '' }),
    reasons: z.array(z.looseObject({ reason: z.string().catch(''), reasonCode: z.string().nullish().catch(null) })).catch([]),
    spec: z.looseObject({ nodeGroup: z.string().nullish().catch(null) }).nullish().catch(null),
    blockedNodeCount: z.number().nullish().catch(null),
    blockedCostHourly: money.nullish().catch(null),
    mute: z.boolean().catch(false),
});

const snapshotMetaSchema = z.looseObject({
    snapshotTime: z.string().nullish().catch(null),
    summary: z.record(z.string(), z.union([z.number(), z.string()])).nullish().catch(null),
});

const mutedWorkloadSchema = z.looseObject({
    id: z.string(),
    namespace: z.string().nullish().catch(null),
    workloadName: z.string().nullish().catch(null),
    note: z.string().nullish().catch(null),
    createdBy: z.string().catch(''),
    createTime: z.string().catch(''),
});

/** A `202` means the snapshot exists and is still being processed. It is reported as kind `not_ready`, and the client does not cache it. */
function whenReady<Out>(parse: (response: UpstreamResponse) => Out): (response: UpstreamResponse) => Out {
    return (response) => (response.status === 202 ? fail({ kind: 'not_ready', what: 'unevictable-pods snapshot' }) : parse(response));
}

/**
 * On the pod endpoints a 422 means the snapshot exists and its processing failed. The docs give
 * it no other meaning there, and bad parameters are a 400, so it is not an argument problem.
 */
async function orNotProcessed<T>(reading: Promise<T>): Promise<T> {
    try {
        return await reading;
    } catch (error) {
        if (error instanceof ToolError && error.failure.kind === 'rejected' && error.failure.status === 422) {
            const { code, detail, retryable } = error.failure;
            fail({ kind: 'not_processed', what: 'unevictable-pods snapshot', code, detail, retryable });
        }
        throw error;
    }
}

type Mute = 'exclude' | 'include' | 'only';

export const endpoints = {
    listPods: paged({
        method: 'GET',
        path: '/clusters/{clusterUid}/unevictable-pods',
        dialect: CAMEL_QUERY,
        query: shape<{ filter?: string; mute?: Mute; sortBy?: 'blockedCostHourly'; sortOrder?: 'asc' | 'desc' }>(),
        parse: whenReady(pageOf(podRowSchema, snapshotMetaSchema)),
    }),
    getPod: read({
        method: 'GET',
        path: '/clusters/{clusterUid}/unevictable-pods/{podUid}',
        parse: whenReady(bodyOf(z.looseObject({ id: z.string(), name: z.string() }))),
    }),
    mutedWorkloads: paged({
        method: 'GET',
        path: '/clusters/{clusterUid}/unevictable-muted-workloads',
        dialect: CAMEL_QUERY,
        parse: pageOf(mutedWorkloadSchema),
    }),
};

/**
 * Operations the server deliberately does not expose, each with its reason. The coverage test
 * accepts an operation that is either an endpoint or listed here, and nothing else.
 */
export const notExposed = {
    'GET /clusters/{clusterUid}/unevictable-report':
        'Same pods as unevictable-pods with fewer filter keys (no reasonCode). ps_list_unevictable_pods reads unevictable-pods and projects compact rows.',
} as const;

export interface UnevictableFilter {
    readonly namespace?: readonly string[] | undefined;
    readonly reason?: readonly string[] | undefined;
    readonly node_group?: readonly string[] | undefined;
    readonly min_blocked_cost_hourly?: number | undefined;
    readonly labels?: Readonly<Record<string, string>> | undefined;
}

const RESERVED = /[|,:]/;

function clause(key: string, values: readonly string[], argument: string): string {
    for (const value of [key, ...values]) {
        if (RESERVED.test(value)) {
            return fail({
                kind: 'usage',
                message: `${argument} value ${JSON.stringify(value)} contains | , or :, which the PerfectScale filter syntax cannot express. Drop that value and filter the rows yourself.`,
            });
        }
    }
    return `${key}:${values.join(',')}`;
}

/**
 * Write the API's filter expression. Clauses `key[:op]:value` are joined by `|`, and the values
 * of one clause by `,`. Returns `undefined` when nothing is filtered. A value containing `|`,
 * `,` or `:` cannot be expressed and fails with kind `usage`. Pure.
 *
 *   { namespace: ['payments'], min_blocked_cost_hourly: 10 }  ->  'namespace:payments|blockedCostHourly:gte:10'
 */
export function filterExpression(filter: UnevictableFilter): string | undefined {
    const clauses: string[] = [];
    if (filter.namespace?.length) clauses.push(clause('namespace', filter.namespace, 'namespace'));
    if (filter.reason?.length) clauses.push(clause('reasonCode', filter.reason, 'reason'));
    if (filter.node_group?.length) clauses.push(clause('nodeGroup', filter.node_group, 'node_group'));
    if (filter.min_blocked_cost_hourly !== undefined) clauses.push(`blockedCostHourly:gte:${filter.min_blocked_cost_hourly}`);
    for (const [key, value] of Object.entries(filter.labels ?? {})) clauses.push(clause(`labels.${key}`, [value], 'labels'));
    return clauses.length === 0 ? undefined : clauses.join('|');
}

/** Pod, namespace, owning workload, node group, reason codes, blocked cost per hour, blocked nodes, muted. Pure. */
export function podRow(row: z.output<typeof podRowSchema>): JsonObject {
    return compact({
        id: row.id,
        name: row.name,
        namespace: row.namespace,
        workload: row.workload.name ? `${row.workload.type}/${row.workload.name}` : row.workload.type,
        node_group: row.spec?.nodeGroup,
        reasons: row.reasons.map((reason) => reason.reasonCode ?? reason.reason),
        blocked_cost_hourly: row.blockedCostHourly,
        blocked_nodes: row.blockedNodeCount,
        muted: row.mute ? true : undefined,
    });
}

const listPods = listTool({
    name: 'ps_list_unevictable_pods',
    title: 'List unevictable pods',
    description:
        'Pods that block node scale-down in a cluster. One row per pod with its reasons and the hourly cost it blocks, highest cost first.',
    filters: z.object({
        cluster: clusterArg,
        namespace: z.array(z.string()).optional(),
        reason: z.array(z.enum(REASONS)).optional().describe('Keep pods blocked for any of these reasons.'),
        node_group: z.array(z.string()).optional(),
        min_blocked_cost_hourly: z.number().min(0).optional().describe('Keep pods blocking at least this much per hour.'),
        labels: z.record(z.string(), z.string()).optional().describe('Keep pods carrying all of these labels.'),
        muted: z.enum(['exclude', 'include', 'only']).default('exclude').describe('How to treat pods whose finding was muted.'),
        order: z.enum(['asc', 'desc']).default('desc').describe('Direction of the blocked-cost sort.'),
    }),
    limit: { default: 25, max: 200 },
    async run(args, page, { ps }) {
        const filter = filterExpression(args);
        const cluster = await resolveCluster(ps, args.cluster);
        const fetched = await orNotProcessed(
            ps.readPage(
                endpoints.listPods,
                { path: { clusterUid: cluster.uid }, query: { filter, mute: args.muted, sortBy: 'blockedCostHourly', sortOrder: args.order } },
                page,
            ),
        );
        const { extra } = fetched.value;
        return rows({
            head: { cluster, snapshot_time: extra.snapshotTime, summary: extra.summary ?? undefined },
            key: 'pods',
            fetched,
            row: podRow,
        });
    },
});

const getPod = readTool({
    name: 'ps_get_unevictable_pod',
    title: 'Get unevictable pod',
    description: 'One unevictable pod in full: every reason with its remediation, the nodes it blocks, and its scheduling spec.',
    input: z.object({
        cluster: clusterArg,
        pod_id: z.string().min(1).describe('The id of a row from ps_list_unevictable_pods.'),
    }),
    async run(args, { ps }) {
        const cluster = await resolveCluster(ps, args.cluster);
        const fetched = await orNotProcessed(ps.read(endpoints.getPod, { path: { clusterUid: cluster.uid, podUid: args.pod_id } }));
        // The shed list names what the model needs least. Reasons and remediation are not on it, so they go only when the pod is still too large without those keys.
        return record(
            { cluster },
            {
                from: fetched,
                shed: ['annotations', 'siblingPodNames', 'spec', 'labels'],
                received: fetched.value as unknown as Record<string, JsonValue>,
                identity: ['cluster', 'id', 'name', 'namespace'],
            },
        );
    },
});

const listMutes = listTool({
    name: 'ps_list_unevictable_mutes',
    title: 'List muted unevictable workloads',
    description: 'Workloads whose unevictable findings are muted in a cluster, with who muted them and the note.',
    filters: z.object({ cluster: clusterArg }),
    limit: { default: 50, max: 200 },
    async run(args, page, { ps }) {
        const cluster = await resolveCluster(ps, args.cluster);
        const fetched = await ps.readPage(endpoints.mutedWorkloads, { path: { clusterUid: cluster.uid } }, page);
        return rows({
            head: { cluster },
            key: 'muted_workloads',
            fetched,
            row: (muted) =>
                compact({
                    workload_id: muted.id,
                    namespace: muted.namespace,
                    workload: muted.workloadName,
                    note: muted.note,
                    muted_by: muted.createdBy,
                    muted_at: muted.createTime,
                }),
        });
    },
});

export const tools: readonly Tool[] = [listPods, getPod, listMutes];
