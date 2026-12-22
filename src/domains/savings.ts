/**
 * Realized savings. Seven endpoints answer one question, "what did automation save", at four
 * scopes and in two views. They fold into two tools: a summary of one scope, and a breakdown
 * of a scope into its children.
 */
import * as z from 'zod/v4';

import { fail } from '../failure.js';
import { compact, type JsonObject, round } from '../json.js';
import { CAMEL_BODY, dataOf, measurement, money, paged, pageOf, read, shape } from '../perfectscale/endpoint.js';
import { listTool, readTool, record, rows, type Tool } from '../tooling/tool.js';
import { findClusters, resolveCluster } from './clusters.js';
import { optionalClusterArg, order, type Order } from './shared.js';

const optionalMoney = money.nullish().catch(null);
const hoursSchema = z.looseObject({ absolute: measurement, pct: measurement }).nullish().catch(null);

const summarySchema = z.looseObject({
    totalCost: money,
    baselineCost: money,
    realizedSavings: money,
    realizedSavingsPct: measurement,
    automatedCost: optionalMoney,
    notAutomatedCost: optionalMoney,
    resiliencyIssuesAddressed: z.number().nullish().catch(null),
    cpuCoreHoursSaved: hoursSchema,
    memoryGbHoursSaved: hoursSchema,
});

const rowSchema = z.looseObject({
    clusterUid: z.string().catch(''),
    name: z.string().nullish().catch(null),
    namespace: z.string().nullish().catch(null),
    id: z.string().nullish().catch(null),
    type: z.string().nullish().catch(null),
    pricingSource: z.string().nullish().catch(null),
    totalCost: optionalMoney,
    realizedSavings: optionalMoney,
    realizedSavingsPct: measurement,
    cpuCoreHoursSaved: hoursSchema,
    memoryGbHoursSaved: hoursSchema,
});

type SavingsRow = z.output<typeof rowSchema>;

interface Range {
    readonly startDate: string;
    readonly endDate: string;
}

type Sort<Field extends string> = { readonly sortBy?: Field; readonly sortOrder?: Order };
type Metric = 'totalCost' | 'realizedSavings' | 'realizedSavingsPct' | 'cpuCoreHoursSaved' | 'memoryGbHoursSaved';

export const endpoints = {
    tenantSummary: read({ method: 'POST', path: '/realized-savings/summary', body: shape<Range>(), parse: dataOf(summarySchema) }),
    clusterSummary: read({
        method: 'POST',
        path: '/realized-savings/clusters/summary',
        body: shape<Range & { clusterUid: string }>(),
        parse: dataOf(summarySchema),
    }),
    namespaceSummary: read({
        method: 'POST',
        path: '/realized-savings/namespaces/summary',
        body: shape<Range & { clusterUid: string; namespace: string }>(),
        parse: dataOf(summarySchema),
    }),
    workloadSummary: read({
        method: 'POST',
        path: '/realized-savings/workloads/summary',
        body: shape<Range & { clusterUid: string; namespace: string; workloadId: string }>(),
        parse: dataOf(summarySchema),
    }),
    clustersTable: paged({
        method: 'POST',
        path: '/realized-savings/clusters',
        dialect: CAMEL_BODY,
        body: shape<Range & Sort<Metric | 'name'> & { filter?: { clusterIds?: readonly string[]; pricingSource?: readonly string[] } }>(),
        parse: pageOf(rowSchema),
    }),
    namespacesTable: paged({
        method: 'POST',
        path: '/realized-savings/namespaces',
        dialect: CAMEL_BODY,
        body: shape<Range & Sort<Metric | 'namespace'> & { clusterUid: string; filter?: { namespace?: readonly string[] } }>(),
        parse: pageOf(rowSchema),
    }),
    workloadsTable: paged({
        method: 'POST',
        path: '/realized-savings/workloads',
        dialect: CAMEL_BODY,
        body: shape<
            Range & Sort<Metric | 'name'> & { clusterUid: string; namespace: string; filter?: { name?: readonly string[]; type?: readonly string[] } }
        >(),
        parse: pageOf(rowSchema),
    }),
};

/**
 * What a summary describes. Built from the optional `cluster`, `namespace` and `workload_id`
 * arguments. A namespace without a cluster, or a workload without a namespace, is not a scope
 * and cannot be constructed.
 */
type SavingsScope =
    | { readonly level: 'tenant' }
    | { readonly level: 'cluster'; readonly clusterUid: string }
    | { readonly level: 'namespace'; readonly clusterUid: string; readonly namespace: string }
    | { readonly level: 'workload'; readonly clusterUid: string; readonly namespace: string; readonly workloadId: string };

/** Fails with kind `usage` and names the missing parent argument. Pure. */
export function scopeOf(args: {
    readonly clusterUid?: string | undefined;
    readonly namespace?: string | undefined;
    readonly workload_id?: string | undefined;
}): SavingsScope {
    const { clusterUid, namespace, workload_id: workloadId } = args;
    if (clusterUid === undefined) {
        if (namespace !== undefined || workloadId !== undefined)
            return fail({ kind: 'usage', message: 'namespace and workload_id need cluster. Add cluster, or drop them for the whole tenant.' });
        return { level: 'tenant' };
    }
    if (namespace === undefined) {
        if (workloadId !== undefined) return fail({ kind: 'usage', message: 'workload_id needs namespace. Add the namespace of that workload.' });
        return { level: 'cluster', clusterUid };
    }
    if (workloadId === undefined) return { level: 'namespace', clusterUid, namespace };
    return { level: 'workload', clusterUid, namespace, workloadId };
}

const DAY_MS = 86_400_000;
const DEFAULT_DAYS = 30;

function isoDay(ms: number): string {
    return new Date(ms).toISOString().slice(0, 10);
}

/**
 * The date range to send. Both dates or neither. Without them it is the last 30 days with today
 * included, because `end_date` is exclusive. Every other date rule is upstream's: its 422 names
 * the exact range to resend, and a local copy of the rule could block a valid call. Pure.
 */
export function resolveRange(args: { readonly start_date?: string | undefined; readonly end_date?: string | undefined }, nowMs: number): Range {
    const { start_date: start, end_date: end } = args;
    if (start === undefined && end === undefined) {
        const tomorrow = Date.parse(isoDay(nowMs)) + DAY_MS;
        return { startDate: isoDay(tomorrow - DEFAULT_DAYS * DAY_MS), endDate: isoDay(tomorrow) };
    }
    if (start === undefined || end === undefined) {
        return fail({ kind: 'usage', message: 'Pass start_date and end_date together, or neither for the last 30 days.' });
    }
    if (end <= start) return fail({ kind: 'usage', message: `end_date ${end} must be after start_date ${start}. end_date is exclusive.` });
    return { startDate: start, endDate: end };
}

/** Money as a number, hours saved as `{ saved, pct }`, snake_case keys. Pure. */
function savingsRow(row: SavingsRow): JsonObject {
    const hours = (value: SavingsRow['cpuCoreHoursSaved']): JsonObject | undefined =>
        value == null ? undefined : { saved: round(value.absolute), pct: value.pct };
    return compact({
        cluster_uid: row.clusterUid,
        name: row.name,
        namespace: row.namespace,
        id: row.id,
        type: row.type,
        pricing_source: row.pricingSource,
        total_cost: row.totalCost,
        realized_savings: row.realizedSavings,
        realized_savings_pct: round(row.realizedSavingsPct),
        cpu_core_hours_saved: hours(row.cpuCoreHoursSaved),
        memory_gb_hours_saved: hours(row.memoryGbHoursSaved),
    });
}

const rangeArgs = {
    start_date: z.iso.date().optional().describe('First day, inclusive, YYYY-MM-DD in UTC. Give with end_date, or omit both for the last 30 days.'),
    end_date: z.iso
        .date()
        .optional()
        .describe(
            'Day after the last day (exclusive). September 2026 is 2026-09-01 to 2026-10-01. At most 13 months back. A start more than 6 months back must be the 1st of a month.',
        ),
};

function rangeHead(range: Range): JsonObject {
    return { start_date: range.startDate, end_date: range.endDate };
}

const SORT_FIELD = {
    realized_savings: 'realizedSavings',
    realized_savings_pct: 'realizedSavingsPct',
    total_cost: 'totalCost',
    cpu_core_hours_saved: 'cpuCoreHoursSaved',
    memory_gb_hours_saved: 'memoryGbHoursSaved',
} as const satisfies Record<Exclude<(typeof SORTS)[number], 'name'>, Metric>;

const SORTS = ['realized_savings', 'realized_savings_pct', 'total_cost', 'cpu_core_hours_saved', 'memory_gb_hours_saved', 'name'] as const;

/**
 * What each breakdown level does with the arguments that depend on the level. A level needs some
 * and takes others as optional filters. Any other has no effect there and is refused, because a
 * silently ignored `cluster` or `namespace` returns unfiltered rows as if they were the answer.
 * `only` works at every level and is not listed.
 */
const LEVELS = {
    cluster: { needs: [], takes: ['pricing_source'] },
    namespace: { needs: ['cluster'], takes: [] },
    workload: { needs: ['cluster', 'namespace'], takes: ['workload_type'] },
} as const;

type Level = keyof typeof LEVELS;
const LEVEL_ARGS = ['cluster', 'namespace', 'pricing_source', 'workload_type'] as const;
type LevelArg = (typeof LEVEL_ARGS)[number];
type Needed<L extends Level> = { readonly [Name in (typeof LEVELS)[L]['needs'][number]]: string };

function uses(level: Level, name: LevelArg): boolean {
    const { needs, takes }: { readonly needs: readonly LevelArg[]; readonly takes: readonly LevelArg[] } = LEVELS[level];
    return needs.includes(name) || takes.includes(name);
}

/** `namespace or workload` for `cluster`. */
function levelsUsing(name: LevelArg): string {
    return (Object.keys(LEVELS) as Level[]).filter((level) => uses(level, name)).join(' or ');
}

/**
 * The arguments `level` needs, as the table says. Fails with kind `usage` when one is missing,
 * or when an argument is given that has no effect at this level. Pure.
 */
function levelArgs<L extends Level>(level: L, args: { readonly [Name in LevelArg]?: unknown }): Needed<L> {
    const needs: readonly LevelArg[] = LEVELS[level].needs;
    if (needs.some((name) => args[name] === undefined)) fail({ kind: 'usage', message: `group_by ${level} needs ${needs.join(' and ')}.` });
    for (const name of LEVEL_ARGS) {
        if (args[name] === undefined || uses(level, name)) continue;
        const own = name === level ? ` To keep certain ${name}s, list them in only.` : '';
        fail({ kind: 'usage', message: `${name} applies only with group_by ${levelsUsing(name)}. Drop it, or change group_by.${own}` });
    }
    return Object.fromEntries(needs.map((name) => [name, args[name]])) as Needed<L>;
}

const summary = readTool({
    name: 'ps_realized_savings_summary',
    title: 'Realized savings summary',
    description:
        'Cost that PerfectScale automation saved over a date range, for the whole tenant or narrowed to a cluster, namespace or workload. Counts automated changes only. Amounts are USD.',
    input: z.object({
        ...rangeArgs,
        cluster: optionalClusterArg('Omit for the whole tenant.'),
        namespace: z.string().optional().describe('Needs cluster.'),
        workload_id: z.string().optional().describe('Needs cluster and namespace. Use an id from ps_realized_savings_breakdown with group_by workload.'),
    }),
    async run(args, { ps, now }) {
        const range = resolveRange(args, now());
        const requested = scopeOf({ clusterUid: args.cluster, namespace: args.namespace, workload_id: args.workload_id });
        const cluster = requested.level === 'tenant' ? undefined : await resolveCluster(ps, requested.clusterUid);
        const scope: SavingsScope = requested.level === 'tenant' || cluster === undefined ? requested : { ...requested, clusterUid: cluster.uid };
        const fetched = await (() => {
            switch (scope.level) {
                case 'tenant':
                    return ps.read(endpoints.tenantSummary, { body: range });
                case 'cluster':
                    return ps.read(endpoints.clusterSummary, { body: { ...range, clusterUid: scope.clusterUid } });
                case 'namespace':
                    return ps.read(endpoints.namespaceSummary, { body: { ...range, clusterUid: scope.clusterUid, namespace: scope.namespace } });
                case 'workload':
                    return ps.read(endpoints.workloadSummary, {
                        body: { ...range, clusterUid: scope.clusterUid, namespace: scope.namespace, workloadId: scope.workloadId },
                    });
            }
        })();
        const summary = fetched.value;
        const hours = (value: (typeof summary)['cpuCoreHoursSaved']): JsonObject | undefined =>
            value == null ? undefined : { saved: round(value.absolute), pct: value.pct };
        return record(
            {
                scope: { level: scope.level, cluster, namespace: args.namespace, workload_id: args.workload_id },
                range: rangeHead(range),
                total_cost: summary.totalCost,
                baseline_cost: summary.baselineCost,
                realized_savings: summary.realizedSavings,
                realized_savings_pct: round(summary.realizedSavingsPct),
                automated_cost: summary.automatedCost,
                not_automated_cost: summary.notAutomatedCost,
                resiliency_issues_addressed: summary.resiliencyIssuesAddressed,
                cpu_core_hours_saved: hours(summary.cpuCoreHoursSaved),
                memory_gb_hours_saved: hours(summary.memoryGbHoursSaved),
            },
            { from: fetched, identity: ['scope', 'range'] },
        );
    },
});

const breakdown = listTool({
    name: 'ps_realized_savings_breakdown',
    title: 'Realized savings breakdown',
    description:
        'Realized savings per cluster, per namespace of a cluster, or per workload of a namespace, sorted. Use it to find where automation saved the most. A deleted cluster appears only with group_by cluster, where its name is its UID.',
    filters: z.object({
        ...rangeArgs,
        group_by: z.enum(['cluster', 'namespace', 'workload']).describe(
            (Object.keys(LEVELS) as Level[])
                .filter((level) => LEVELS[level].needs.length > 0)
                .map((level) => `${level} needs ${LEVELS[level].needs.join(' and ')}.`)
                .join(' '),
        ),
        cluster: optionalClusterArg(`Only with group_by ${levelsUsing('cluster')}.`),
        namespace: z
            .string()
            .optional()
            .describe(`Only with group_by ${levelsUsing('namespace')}.`),
        only: z
            .array(z.string())
            .optional()
            .describe(
                'Keep only these rows: cluster names or UIDs, namespaces, or workload names, matching group_by. With group_by cluster, a reference that names no live cluster is sent as a UID, which matches a deleted cluster or nothing, and the result lists it under unresolved_clusters.',
            ),
        pricing_source: z
            .array(z.enum(['doit', 'cloud_provider', 'shelf', 'custom', 'unknown']))
            .optional()
            .describe(`Only with group_by ${levelsUsing('pricing_source')}.`),
        workload_type: z
            .array(z.enum(['deployment', 'stateful_set', 'daemon_set', 'cron_job', 'job', 'rollout', 'scaled_job', 'unknown']))
            .optional()
            .describe(`Only with group_by ${levelsUsing('workload_type')}.`),
        sort_by: z.enum(SORTS).default('realized_savings'),
        order: order.default('desc'),
    }),
    limit: { default: 25, max: 200 },
    clockDefaults: {
        resolve(args, nowMs) {
            const range = resolveRange(args, nowMs);
            return { ...args, start_date: range.startDate, end_date: range.endDate };
        },
        cursorNote:
            'A cursor from a call without start_date and end_date also stops working when the default date range moves at midnight UTC, unless the call passes the range its result showed.',
    },
    async run(args, page, { ps, now }) {
        const range = resolveRange(args, now());
        const sortOrder = args.order;
        const metric = args.sort_by === 'name' ? null : SORT_FIELD[args.sort_by];
        const head = { group_by: args.group_by, range: rangeHead(range), sort: `${args.sort_by} ${args.order}` };

        switch (args.group_by) {
            case 'cluster': {
                levelArgs('cluster', args);
                // This table still reports deleted clusters, which the live list no longer names. So a reference the list does not know is sent as a UID.
                const only = args.only === undefined ? undefined : await findClusters(ps, args.only);
                const filter =
                    only === undefined && args.pricing_source === undefined
                        ? undefined
                        : { clusterIds: only?.map(([ref, cluster]) => cluster?.uid ?? ref), pricingSource: args.pricing_source };
                const fetched = await ps.readPage(endpoints.clustersTable, { body: { ...range, sortBy: metric ?? 'name', sortOrder, filter } }, page);
                const unresolved = only?.filter(([, cluster]) => cluster === null).map(([ref]) => ref) ?? [];
                return rows({
                    head: { ...head, unresolved_clusters: unresolved.length === 0 ? undefined : unresolved },
                    key: 'rows',
                    fetched,
                    row: savingsRow,
                });
            }
            case 'namespace': {
                const needed = levelArgs('namespace', args);
                const cluster = await resolveCluster(ps, needed.cluster);
                const filter = args.only === undefined ? undefined : { namespace: args.only };
                const fetched = await ps.readPage(
                    endpoints.namespacesTable,
                    { body: { ...range, clusterUid: cluster.uid, sortBy: metric ?? 'namespace', sortOrder, filter } },
                    page,
                );
                return rows({ head: { ...head, cluster }, key: 'rows', fetched, row: savingsRow });
            }
            case 'workload': {
                const needed = levelArgs('workload', args);
                const cluster = await resolveCluster(ps, needed.cluster);
                const filter = args.only === undefined && args.workload_type === undefined ? undefined : { name: args.only, type: args.workload_type };
                const fetched = await ps.readPage(
                    endpoints.workloadsTable,
                    { body: { ...range, clusterUid: cluster.uid, namespace: needed.namespace, sortBy: metric ?? 'name', sortOrder, filter } },
                    page,
                );
                return rows({ head: { ...head, cluster, namespace: needed.namespace }, key: 'rows', fetched, row: savingsRow });
            }
        }
    },
});

export const tools: readonly Tool[] = [summary, breakdown];
