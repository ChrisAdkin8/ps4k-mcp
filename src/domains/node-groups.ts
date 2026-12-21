/**
 * InfraFit node groups. Camel-case, query-paged. A node group item is large (node types,
 * labels, and for Karpenter two full NodePool documents), so the list projects a compact row
 * and the get tool returns the whole thing.
 */
import * as z from 'zod/v4';

import { type JsonObject, type JsonValue, round } from '../json.js';
import { bodyOf, CAMEL_QUERY, money, paged, pageOf, read, shape } from '../perfectscale/endpoint.js';
import { listTool, readTool, record, rows, type Tool } from '../tooling/tool.js';
import { clusterArg, resolveCluster } from './clusters.js';

/**
 * The model uses the same period words as the workloads tools. InfraFit wants ISO 8601
 * durations, so the translation lives here and the model never sees `P2W`.
 */
const PERIOD_WORDS = ['1h', '4h', '12h', '1d', '3d', '7d', '14d', '28d', '30d', '45d'] as const;
type PeriodWord = (typeof PERIOD_WORDS)[number];

/** `satisfies` fails the build when a word has no ISO duration or the map has a word the enum lacks. */
const ISO_PERIOD = {
    '1h': 'PT1H',
    '4h': 'PT4H',
    '12h': 'PT12H',
    '1d': 'P1D',
    '3d': 'P3D',
    '7d': 'P1W',
    '14d': 'P2W',
    '28d': 'P4W',
    '30d': 'P30D',
    '45d': 'P45D',
} as const satisfies Record<PeriodWord, string>;

type IsoPeriod = (typeof ISO_PERIOD)[PeriodWord];

const AUTOSCALERS = ['karpenter', 'cluster_autoscaler', 'unknown'] as const;

const amount = money.nullish().catch(null);

const statsSchema = (unit: 'Cores' | 'MiB') =>
    z
        .looseObject({
            requested: z.looseObject({ [`avg${unit}`]: z.number().catch(0), [`p95${unit}`]: z.number().catch(0) }).catch({}),
            used: z.looseObject({ [`avg${unit}`]: z.number().catch(0), [`p95${unit}`]: z.number().catch(0) }).catch({}),
        })
        .catch({ requested: {}, used: {} });

const recommendedTypeSchema = z.looseObject({
    instanceType: z.string().catch(''),
    nodeCount: z.number().catch(0),
    hourlyCost: amount,
    estimatedSavings: amount,
    estimatedSavingsPct: z.number().nullish().catch(null),
});

/**
 * Only the fields the compact row computes on are typed. The detail tool returns the rest as
 * received. `recommendations` is a standard or a Karpenter variant, told apart by `type`.
 */
const nodeGroupSchema = z.looseObject({
    id: z.string(),
    autoscalerType: z.string().catch('unknown'),
    nodes: z.looseObject({ min: z.number().catch(0), max: z.number().catch(0), avg: z.number().catch(0) }).nullish().catch(null),
    cost: z
        .looseObject({ hourly: amount, timeframe: amount, idle: z.looseObject({ total: amount }).nullish().catch(null) })
        .nullish()
        .catch(null),
    cpu: statsSchema('Cores'),
    mem: statsSchema('MiB'),
    recommendations: z
        .looseObject({
            type: z.string().catch(''),
            hasChanges: z.boolean().catch(false),
            nodeTypes: z.array(recommendedTypeSchema).catch([]),
            changes: z.array(z.looseObject({ title: z.string().catch('') })).catch([]),
        })
        .catch({ type: '', hasChanges: false, nodeTypes: [], changes: [] }),
});

const metaSchema = z.looseObject({ timeframe: z.string().optional().catch(undefined), pricingSource: z.string().optional().catch(undefined) });

type NodeGroup = z.output<typeof nodeGroupSchema>;

export const endpoints = {
    listNodeGroups: paged({
        method: 'GET',
        path: '/clusters/{clusterUid}/node-groups',
        dialect: CAMEL_QUERY,
        query: shape<{
            period?: IsoPeriod;
            recommendationLimit?: number;
            hasRecommendations?: boolean;
            includeMuted?: boolean;
            autoscalerType?: (typeof AUTOSCALERS)[number];
        }>(),
        parse: pageOf(nodeGroupSchema, metaSchema),
    }),
    getNodeGroup: read({
        method: 'GET',
        path: '/clusters/{clusterUid}/node-groups/{nodeGroupName}',
        query: shape<{ period?: IsoPeriod; recommendationLimit?: number }>(),
        parse: bodyOf(z.looseObject({ data: z.looseObject({ id: z.string() }), meta: metaSchema.nullish().catch(null) })),
    }),
};

/**
 * Compact row: id, autoscaler, node counts, hourly and idle cost, CPU and memory used against
 * requested, and the recommendation reduced to its headline (recommended types with savings,
 * or the titles of the Karpenter changes). Drops labels, the node type inventory and both
 * NodePool documents. Pure.
 */
export function nodeGroupRow(group: NodeGroup): JsonObject {
    const { recommendations: rec } = group;
    const usage = (stats: { requested: Record<string, number>; used: Record<string, number> }, key: string): JsonObject => ({
        requested: round(stats.requested[key] ?? 0, 3),
        used: round(stats.used[key] ?? 0, 3),
    });
    return {
        id: group.id,
        autoscaler: group.autoscalerType,
        nodes: group.nodes == null ? undefined : { min: group.nodes.min, max: group.nodes.max, avg: round(group.nodes.avg) },
        cost_hourly: group.cost?.hourly ?? undefined,
        cost_period: group.cost?.timeframe ?? undefined,
        idle_cost_period: group.cost?.idle?.total ?? undefined,
        cpu_cores_avg: usage(group.cpu, 'avgCores'),
        mem_mib_avg: usage(group.mem, 'avgMiB'),
        recommendation: {
            type: rec.type,
            has_changes: rec.hasChanges,
            node_types: rec.nodeTypes.map((type) => ({
                instance_type: type.instanceType,
                nodes: type.nodeCount,
                hourly_cost: type.hourlyCost,
                savings: type.estimatedSavings,
                savings_pct: type.estimatedSavingsPct,
            })),
            changes: rec.changes.map((change) => change.title),
        },
    };
}

const periodArg = z.enum(PERIOD_WORDS).optional().describe('Window for utilization and idle cost. Default 30d. Savings always use 30 days.');
const recommendationLimitArg = z.number().int().min(1).max(20).optional().describe('Recommended node types per group. Default 3.');

const listNodeGroups = listTool({
    name: 'ps_list_node_groups',
    title: 'List node groups',
    description:
        'InfraFit node groups of a cluster with utilization, cost and a compact view of the node-type or Karpenter recommendations.',
    filters: z.object({
        cluster: clusterArg,
        period: periodArg,
        has_recommendations: z.boolean().optional().describe('true keeps groups with actionable recommendations, false keeps the rest.'),
        autoscaler: z.enum(AUTOSCALERS).optional(),
        include_muted: z.boolean().optional().describe('Include muted recommendations.'),
        recommendation_limit: recommendationLimitArg,
    }),
    limit: { default: 20, max: 100 },
    async run(args, page, { ps }) {
        const cluster = await resolveCluster(ps, args.cluster);
        const fetched = await ps.readPage(
            endpoints.listNodeGroups,
            {
                path: { clusterUid: cluster.uid },
                query: {
                    period: args.period === undefined ? undefined : ISO_PERIOD[args.period],
                    recommendationLimit: args.recommendation_limit,
                    hasRecommendations: args.has_recommendations,
                    includeMuted: args.include_muted,
                    autoscalerType: args.autoscaler,
                },
            },
            page,
        );
        const { extra } = fetched.value;
        return rows({
            head: { cluster, period: args.period ?? '30d', timeframe: extra.timeframe, pricing_source: extra.pricingSource },
            key: 'node_groups',
            fetched,
            row: nodeGroupRow,
        });
    },
});

const getNodeGroup = readTool({
    name: 'ps_get_node_group',
    title: 'Get node group',
    description:
        'One node group in full, including recommended node types or the Karpenter change list and patched NodePool.',
    input: z.object({
        cluster: clusterArg,
        node_group: z.string().min(1).describe('The id of a row from ps_list_node_groups.'),
        period: periodArg,
        recommendation_limit: recommendationLimitArg,
    }),
    async run(args, { ps }) {
        const cluster = await resolveCluster(ps, args.cluster);
        const fetched = await ps.read(endpoints.getNodeGroup, {
            path: { clusterUid: cluster.uid, nodeGroupName: args.node_group },
            query: {
                period: args.period === undefined ? undefined : ISO_PERIOD[args.period],
                recommendationLimit: args.recommendation_limit,
            },
        });
        const { data, meta } = fetched.value;
        // The detail is returned as received, so the model sees every field PerfectScale sent.
        const detail = data as unknown as Record<string, JsonValue>;
        return record(
            { cluster, period: args.period ?? '30d', timeframe: meta?.timeframe, pricing_source: meta?.pricingSource, ...detail },
            { from: fetched, shed: ['labels', 'nodeTypes'] },
        );
    },
});

export const tools: readonly Tool[] = [listNodeGroups, getNodeGroup];
