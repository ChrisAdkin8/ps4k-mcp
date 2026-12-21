/**
 * Workloads. The API returns every workload of a cluster in one unpaged response, megabytes on
 * a large cluster, with no server-side filter. This module is the reduction the API lacks.
 *
 * The response is parsed once into a `WorkloadSnapshot` and cached by the client per
 * (cluster, period, expandEphemeral). All three tools read the same snapshot, so listing,
 * summarizing and then opening one workload costs a single API request.
 *
 * Everything after the fetch is a pure function of the snapshot and the arguments. This file
 * holds the endpoint, the arguments and the tools. The response schema and the parse are in
 * workloads.wire.ts, and the reductions are in workloads.reduce.ts.
 */
import * as z from 'zod/v4';

import { fail } from '../failure.js';
import type { Fetched, PsReader } from '../perfectscale/client.js';
import { read, shape } from '../perfectscale/endpoint.js';
import { listTool, readTool, record, rows, type Tool, unpaged } from '../tooling/tool.js';
import { type ClusterRef, resolveCluster } from './clusters.js';
import { clusterArg, order, type Order, type PeriodWord } from './shared.js';
import {
    type GroupBy,
    groupWorkloads,
    matchWorkloads,
    METRICS,
    missingFigures,
    rankWorkloads,
    recommendationRow,
    requireLabelKeys,
    snapshotHead,
    summaryRow,
    totalWorkloads,
    workloadDetail,
    type WorkloadMetric,
} from './workloads.reduce.js';
import { parseSnapshot, type WorkloadSnapshot } from './workloads.wire.js';

/** The workloads endpoint takes the period words themselves, and not 28d or 45d. */
const PERIODS = ['1h', '4h', '12h', '1d', '3d', '7d', '14d', '30d'] as const satisfies readonly PeriodWord[];

const INDICATORS = [
    'OOM',
    'CpuThrottling',
    'CpuRequestNotSet',
    'MemRequestNotSet',
    'MemLimitNotSet',
    'UnderProvisionedMemRequest',
    'UnderProvisionedMemLimit',
    'UnderProvisionedCpuRequest',
    'UnderProvisionedCpuLimit',
    'OverProvisionedCpuRequest',
    'OverProvisionedMemRequest',
    'RestartsObserved',
    'OverProvisionedWorkload',
    'MemoryRequestNotWithinRestrictions',
] as const;

const AUTOMATION = [
    'Active',
    'DisabledByUser',
    'MixedLimitReached',
    'NotEnabled',
    'NotSupported',
    'SystemLimitReached',
    'UserLimitReached',
] as const;

export const endpoints = {
    listWorkloads: read({
        method: 'GET',
        path: '/clusters/{cluster_uid}/workloads',
        query: shape<{ period: (typeof PERIODS)[number]; expandEphemeralWorkloads?: true }>(),
        parse: parseSnapshot,
    }),
};

/* Arguments the model sees. The reductions take these types directly, so there is no second filter type to keep in step. */

const scopeArgs = {
    cluster: clusterArg,
    period: z.enum(PERIODS).default('30d').describe('Window usage, indicators and recommendations are calculated over.'),
    expand_ephemeral: z
        .boolean()
        .optional()
        .describe('Large clusters fold short-lived pods into one row named "Collapsed Ephemeral Pods". true lists them individually.'),
};

const filterArgs = {
    namespace: z.array(z.string()).optional().describe('Keep workloads in any of these namespaces.'),
    name_contains: z.string().optional().describe('Keep workloads whose name contains this text, ignoring case.'),
    type: z.array(z.string()).optional().describe('Workload kinds, for example Deployment, StatefulSet, DaemonSet.'),
    issue: z.enum(['risk', 'waste']).optional().describe('Keep workloads with at least one indicator of this kind.'),
    min_severity: z
        .number()
        .int()
        .min(1)
        .max(3)
        .default(1)
        .describe('Lowest indicator severity that counts for issue and indicator. 1 low, 3 critical. An indicator sent without a severity counts at 1 only.'),
    indicator: z.array(z.enum(INDICATORS)).optional().describe('Keep workloads showing any of these indicators.'),
    automation: z.array(z.enum(AUTOMATION)).optional().describe('Keep workloads in any of these automation states.'),
    labels: z.record(z.string(), z.string()).optional().describe('Keep workloads carrying all of these Kubernetes labels.'),
};

const MISSING_FIGURES =
    'A figure PerfectScale did not send is left out, never shown as 0. The result then carries missing, the number of matched workloads without each figure. Totals leave those out and they rank last. missing.indicator_severity counts the matched workloads with an indicator sent without a severity.';

const LABEL_KEY_FORMS =
    'A label key is accepted as Kubernetes spells it (team, app.kubernetes.io/name) or as PerfectScale stores it and ps_get_workload shows it (label_team, label_app_kubernetes_io_name). A key that no workload carries is refused with the keys in use.';

const rankArgs = {
    sort_by: z
        .enum(METRICS)
        .default('wasted_cost')
        .describe('Money metrics are 30-day figures. risk ranks by the highest risk severity, then by cost.'),
    order: order.optional().describe('Default desc, or asc when sort_by is name.'),
};

const workloadFilter = z.object(filterArgs);
export type WorkloadFilter = z.output<typeof workloadFilter>;

interface LoadedSnapshot {
    readonly cluster: ClusterRef;
    readonly fetched: Fetched<WorkloadSnapshot>;
}

/**
 * The one call all three tools share: resolve the cluster, read the (cached) snapshot.
 * `expandEphemeralWorkloads` is sent only when true, so `expand_ephemeral: false` and an omitted
 * one are the same request and share one snapshot.
 */
async function loadSnapshot(
    ps: PsReader,
    args: { readonly cluster: string; readonly period: (typeof PERIODS)[number]; readonly expand_ephemeral?: boolean | undefined },
): Promise<LoadedSnapshot> {
    const cluster = await resolveCluster(ps, args.cluster);
    const fetched = await ps.read(endpoints.listWorkloads, {
        path: { cluster_uid: cluster.uid },
        query: { period: args.period, expandEphemeralWorkloads: args.expand_ephemeral === true ? true : undefined },
    });
    return { cluster, fetched };
}

function sortLabel(metric: WorkloadMetric, order: Order | undefined): string {
    return `${metric} ${order ?? (metric === 'name' ? 'asc' : 'desc')}`;
}

const listWorkloads = listTool({
    name: 'ps_list_workloads',
    title: 'List workloads',
    description:
        `Workloads of one cluster ranked by waste, cost or risk, with filters. Returns compact rows and totals for everything that matched, so the totals are complete even when the rows are paged. Indicators read Name:severity, 1 low to 3 critical, or Name alone when PerfectScale sent no severity. ${MISSING_FIGURES} ${LABEL_KEY_FORMS}`,
    filters: z.object({
        ...scopeArgs,
        ...filterArgs,
        ...rankArgs,
        view: z
            .enum(['summary', 'recommendations'])
            .default('summary')
            .describe('recommendations adds current and recommended CPU and memory per container.'),
    }),
    limit: { default: 20, max: 100 },
    async run(args, page, { ps }) {
        const { cluster, fetched } = await loadSnapshot(ps, args);
        const snapshot = fetched.value;
        requireLabelKeys(snapshot.list, Object.keys(args.labels ?? {}));
        const matched = matchWorkloads(snapshot.list, args);
        const ranked = rankWorkloads(matched, args.sort_by, args.order);
        return rows({
            head: {
                cluster,
                period: args.period,
                sort: sortLabel(args.sort_by, args.order),
                ...snapshotHead(snapshot),
                totals: totalWorkloads(matched),
                missing: missingFigures(matched),
            },
            key: 'workloads',
            fetched: unpaged(ranked, page, fetched),
            row: args.view === 'summary' ? summaryRow : recommendationRow,
        });
    },
});

const summarizeWorkloads = listTool({
    name: 'ps_summarize_workloads',
    title: 'Summarize workloads',
    description:
        `Roll one cluster's workloads up by namespace, type, automation status, indicator or a label, with cost, waste and savings per group. Use it to find where waste or risk concentrates before listing workloads. ${MISSING_FIGURES} ${LABEL_KEY_FORMS}`,
    filters: z.object({
        ...scopeArgs,
        group_by: z
            .string()
            .regex(/^(namespace|type|automation|indicator|label:.+)$/)
            .default('namespace')
            .describe('namespace, type, automation, indicator, or label:<key> to group by the value of a Kubernetes label.')
            .transform((text): GroupBy => {
                switch (text) {
                    case 'namespace':
                    case 'type':
                    case 'automation':
                    case 'indicator':
                        return { by: text };
                    default:
                        return { by: 'label', key: text.slice('label:'.length) };
                }
            }),
        ...filterArgs,
        ...rankArgs,
    }),
    limit: { default: 20, max: 100 },
    async run(args, page, { ps }) {
        const { cluster, fetched } = await loadSnapshot(ps, args);
        const snapshot = fetched.value;
        const groupBy = args.group_by;
        requireLabelKeys(snapshot.list, [...Object.keys(args.labels ?? {}), ...(groupBy.by === 'label' ? [groupBy.key] : [])]);
        const matched = matchWorkloads(snapshot.list, args);
        const groups = groupWorkloads(matched, groupBy, args.sort_by, args.order);
        return rows({
            head: {
                cluster,
                period: args.period,
                group_by: groupBy.by === 'label' ? `label:${groupBy.key}` : groupBy.by,
                sort: sortLabel(args.sort_by, args.order),
                ...snapshotHead(snapshot),
                matched_workloads: matched.length,
                totals: totalWorkloads(matched),
                missing: missingFigures(matched),
            },
            key: 'groups',
            fetched: unpaged(groups, page, fetched),
            row: (group) => group,
        });
    },
});

const getWorkload = readTool({
    name: 'ps_get_workload',
    title: 'Get workload',
    description:
        'Everything about one workload: per-container usage percentiles, current and recommended requests and limits, indicators, labels and cost.',
    input: z.object({
        cluster: scopeArgs.cluster,
        workload_id: z.string().min(1).describe('The id of a row from ps_list_workloads.'),
        period: scopeArgs.period,
        expand_ephemeral: z.boolean().optional().describe('true opens an id that ps_list_workloads returned with expand_ephemeral true.'),
    }),
    async run(args, { ps }) {
        const { cluster, fetched } = await loadSnapshot(ps, args);
        const workload = fetched.value.byId.get(args.workload_id);
        if (workload === undefined) {
            const tail = (args.workload_id.split('-').pop() ?? args.workload_id).toLowerCase();
            const similar = [...fetched.value.byId.keys()].filter((id) => id.toLowerCase().includes(tail)).slice(0, 5);
            const hints = [
                similar.length > 0 ? `Similar ids: ${similar.join(', ')}.` : 'ps_list_workloads lists valid ids.',
                fetched.value.ephemeral === null || args.expand_ephemeral === true
                    ? ''
                    : 'Short-lived pods are collapsed in this data. An id that ps_list_workloads returned with expand_ephemeral true opens only with expand_ephemeral true.',
            ];
            return fail({
                kind: 'not_found',
                what: `cluster ${cluster.name} has no workload with id ${args.workload_id} in the ${args.period} data`,
                hint: hints.filter(Boolean).join(' '),
            });
        }
        return record(
            { cluster, period: args.period, workload: workloadDetail(workload) },
            { from: fetched, identity: ['cluster', 'period', 'workload.id', 'workload.namespace', 'workload.name', 'workload.type'] },
        );
    },
});

export const tools: readonly Tool[] = [listWorkloads, summarizeWorkloads, getWorkload];
