/**
 * Alerts and alert rules. Snake-case, body-paged, and the only list that reports a total.
 */
import * as z from 'zod/v4';

import { fail, ToolError } from '../failure.js';
import { compact, type JsonObject, type JsonValue } from '../json.js';
import { paginate } from '../paging.js';
import type { PsReader } from '../perfectscale/client.js';
import { dataOf, measurement, paged, pageOf, read, shape, SNAKE_BODY } from '../perfectscale/endpoint.js';
import { listTool, readTool, record, rows, type Tool } from '../tooling/tool.js';
import { type ScopedCluster, scopeClusters, unresolvedClusters } from './clusters.js';

/**
 * Filter fields as the model names them. The argument schema and the `field` enum of
 * `ps_list_alert_filter_values` are built from this tuple.
 */
const FILTER_FIELDS = [
    'alert_type',
    'status',
    'severity',
    'cluster',
    'namespace',
    'workload_name',
    'workload_type',
    'container_id',
    'indicator',
    'name',
    'level',
    'granularity',
    'label',
    'acknowledged_by',
    'automation_status',
    'channel_name',
] as const;

type FilterField = (typeof FILTER_FIELDS)[number];

/** Wire name of each field. `satisfies` fails the build when a field is added to one list and not the other. */
const WIRE_FIELD = {
    alert_type: 'alert_type',
    status: 'status',
    severity: 'alert_severity_level',
    cluster: 'cluster_uid',
    namespace: 'namespace',
    workload_name: 'workload_name',
    workload_type: 'workload_type',
    container_id: 'container_id',
    indicator: 'indicator',
    name: 'name',
    level: 'level',
    granularity: 'granularity',
    label: 'label',
    acknowledged_by: 'acknowledged_by',
    automation_status: 'workload_automation_status_v2',
    channel_name: 'channel_name',
} as const satisfies Record<FilterField, string>;

type WireField = (typeof WIRE_FIELD)[FilterField];
type WireFilterSet = { readonly [Field in WireField]?: readonly string[] } & { readonly acknowledged?: boolean };

const SORT_FIELDS = [
    'created_at',
    'last_seen',
    'alert_severity_level',
    'status',
    'alert_type',
    'indicator',
    'name',
    'namespace',
    'workload_name',
    'workload_type',
    'container_id',
    'cluster_uid',
    'cluster_name',
    'acknowledged_by',
    'granularity',
    'level',
    'current_value',
    'threshold',
] as const;

/**
 * The budget fields of a cost or waste alert. The docs type `metadata` as a bare object and name
 * its fields only through the filter and sort fields, so each is read on its own, and the
 * threshold and current value are passed on in whatever JSON form they arrive.
 */
const budgetSchema = z
    .looseObject({
        name: z.string().optional().catch(undefined),
        level: z.string().optional().catch(undefined),
        threshold: z.json().optional().catch(undefined),
        current_value: z.json().optional().catch(undefined),
    })
    .optional()
    .catch(undefined);

const alertSchema = z.looseObject({
    id: z.string(),
    cluster_uid: z.string().catch(''),
    namespace: z.string().catch(''),
    workload_name: z.string().catch(''),
    workload_type: z.string().catch(''),
    container_id: z.string().catch(''),
    status: z.string().catch(''),
    alert_type: z.string().catch(''),
    alert_severity_level: z.string().catch(''),
    indicator: z.string().catch(''),
    alert_config: z.string().nullish(),
    metadata: budgetSchema,
    acknowledge: z.looseObject({ user_name: z.string().catch('') }).nullish(),
    created_at: z.string().catch(''),
    last_seen: z.string().catch(''),
});

const ruleInfoSchema = z.looseObject({
    id: z.string(),
    name: z.string(),
    level: z.string().catch(''),
    scope: z.string().catch(''),
    granularity: z.string().catch(''),
    threshold_amount: z.number().nullish().catch(null),
    threshold_percentage: z.number().nullish().catch(null),
    created_at: z.string().catch(''),
    created_by: z.string().catch(''),
});

export const endpoints = {
    listAlerts: paged({
        method: 'POST',
        path: '/alerts',
        dialect: SNAKE_BODY,
        maxPageSize: 1000,
        body: shape<{
            filters?: WireFilterSet;
            excluded_filters?: WireFilterSet;
            sort?: { by: (typeof SORT_FIELDS)[number]; direction: 'asc' | 'desc' };
        }>(),
        parse: pageOf(alertSchema),
    }),
    alertSummary: read({
        method: 'GET',
        path: '/alerts/summary',
        parse: dataOf(z.looseObject({ active: z.record(z.string(), measurement) })),
    }),
    alertFacets: read({
        method: 'POST',
        path: '/alerts/facets',
        body: shape<{ selected?: WireFilterSet; search?: { readonly [Field in WireField]?: string } }>(),
        parse: dataOf(z.record(z.string(), z.array(z.unknown()).catch([]))),
    }),
    listRules: read({ method: 'GET', path: '/alerts/rules', parse: dataOf(z.array(ruleInfoSchema)) }),
    getRule: read({ method: 'GET', path: '/alerts/rules/{id}', parse: dataOf(z.looseObject({ name: z.string() }).transform((rule) => rule as unknown as Record<string, JsonValue>)) }),
};

const VALUE_ENUMS: Partial<Record<FilterField, readonly [string, ...string[]]>> = {
    alert_type: ['resilience', 'cost', 'waste'],
    status: ['active', 'inactive', 'resolved'],
    severity: ['high', 'medium', 'low'],
};

/** One array of strings per filter field, plus `acknowledged`. Used for both `filters` and `exclude`. */
function filterSetArg() {
    const fields = Object.fromEntries(
        FILTER_FIELDS.map((field) => {
            const values = VALUE_ENUMS[field];
            const item = values === undefined ? z.string() : z.enum(values);
            const array = z.array(item).max(50).optional();
            return [field, field === 'cluster' ? array.describe('Cluster names or UIDs.') : array];
        }),
    ) as Record<FilterField, z.ZodOptional<z.ZodArray<z.ZodString>>>;
    return z.object({ ...fields, acknowledged: z.boolean().optional() });
}

type FilterSet = z.output<ReturnType<typeof filterSetArg>>;

/** Model-facing filter set to wire filter set. Cluster names are resolved before this is called. Pure. */
export function toWireFilters(filters: Readonly<Record<string, unknown>> | undefined): WireFilterSet | undefined {
    if (filters === undefined) return undefined;
    const wire: Record<string, unknown> = {};
    for (const field of FILTER_FIELDS) {
        const values = filters[field];
        if (Array.isArray(values) && values.length > 0) wire[WIRE_FIELD[field]] = values;
    }
    if (typeof filters.acknowledged === 'boolean') wire.acknowledged = filters.acknowledged;
    return Object.keys(wire).length === 0 ? undefined : (wire as WireFilterSet);
}

/** Replace cluster names in a filter set by UIDs. One cluster-list read at most. `clusters` is what the references matched, for the result head. */
async function withClusterUids(
    ps: PsReader,
    filters: FilterSet | undefined,
): Promise<{ readonly filters: FilterSet | undefined; readonly clusters: readonly ScopedCluster[] }> {
    if (filters?.cluster === undefined) return { filters, clusters: [] };
    const clusters = await scopeClusters(ps, filters.cluster);
    return { filters: { ...filters, cluster: clusters.map((cluster) => cluster.uid) }, clusters };
}

/** Identity, where it fired, severity, status, indicator, the budget of a budget alert, who acknowledged it, first and last seen. Pure. */
export function alertRow(alert: z.output<typeof alertSchema>): JsonObject {
    const { name, level, threshold, current_value } = alert.metadata ?? {};
    return compact({
        id: alert.id,
        type: alert.alert_type,
        severity: alert.alert_severity_level,
        status: alert.status,
        indicator: alert.indicator,
        cluster_uid: alert.cluster_uid,
        namespace: alert.namespace,
        workload: alert.workload_type ? `${alert.workload_type}/${alert.workload_name}` : alert.workload_name,
        container: alert.container_id,
        budget: { name, level, threshold, current_value },
        acknowledged_by: alert.acknowledge?.user_name,
        created_at: alert.created_at,
        last_seen: alert.last_seen,
        rule_id: alert.alert_config,
    });
}

const listAlerts = listTool({
    name: 'ps_list_alerts',
    title: 'List alerts',
    description:
        'Resilience, cost and waste alerts with filters and sorting. Returns the total number of matches, so limit 1 is a cheap count. Resilience alerts older than 30 days are not kept. For a budget alert, budget holds the name, level, threshold and current value that PerfectScale sent.',
    filters: z.object({
        filters: filterSetArg().optional().describe('Keep alerts matching every listed field. Within a field any value matches.'),
        exclude: filterSetArg().optional().describe('Drop alerts matching these. A field cannot appear in both filters and exclude.'),
        sort_by: z.enum(SORT_FIELDS).default('created_at'),
        order: z.enum(['asc', 'desc']).default('desc'),
    }),
    limit: { default: 25, max: 200 },
    async run(args, page, { ps }) {
        const included = args.filters as FilterSet | undefined;
        const excluded = args.exclude as FilterSet | undefined;
        const both = [...FILTER_FIELDS, 'acknowledged' as const].filter((field) => included?.[field] !== undefined && excluded?.[field] !== undefined);
        if (both.length > 0) {
            return fail({ kind: 'usage', message: `${both.join(', ')} appears in both filters and exclude. Keep each field in one of them.` });
        }
        const kept = await withClusterUids(ps, included);
        const dropped = await withClusterUids(ps, excluded);
        const fetched = await ps.readPage(
            endpoints.listAlerts,
            {
                body: {
                    filters: toWireFilters(kept.filters),
                    excluded_filters: toWireFilters(dropped.filters),
                    sort: { by: args.sort_by, direction: args.order },
                },
            },
            page,
        );
        return rows({
            head: { sort: `${args.sort_by} ${args.order}`, ...unresolvedClusters([...kept.clusters, ...dropped.clusters]) },
            key: 'alerts',
            fetched,
            row: alertRow,
        });
    },
});

const alertSummary = readTool({
    name: 'ps_alert_summary',
    title: 'Alert summary',
    description: 'Number of active alerts by type: resilience, cost and waste.',
    input: z.object({}),
    async run(_args, { ps }) {
        const fetched = await ps.read(endpoints.alertSummary, {});
        return record({ active: fetched.value.active }, { from: fetched, identity: [] });
    },
});

const listFilterValues = listTool({
    name: 'ps_list_alert_filter_values',
    title: 'List alert filter values',
    description:
        'Distinct values present in alerts for one filter field, for example which namespaces or indicators currently have alerts.',
    filters: z.object({
        field: z.enum(FILTER_FIELDS).describe('The filter field to list values for.'),
        search: z.string().max(200).optional().describe('Keep values containing this text.'),
        filters: filterSetArg().optional().describe('Count only alerts matching these filters.'),
    }),
    limit: { default: 50, max: 500 },
    async run(args, page, { ps }) {
        const wireField = WIRE_FIELD[args.field];
        const selected = await withClusterUids(ps, args.filters as FilterSet | undefined);
        const fetched = await ps.read(endpoints.alertFacets, {
            body: {
                selected: toWireFilters(selected.filters),
                search: args.search === undefined ? undefined : { [wireField]: args.search },
            },
        });
        const values = (fetched.value[wireField] ?? []).filter((value): value is string | number | boolean => ['string', 'number', 'boolean'].includes(typeof value));
        return rows({
            head: { field: args.field, ...unresolvedClusters(selected.clusters) },
            key: 'values',
            fetched: { value: paginate(values, page), fetchedAtMs: fetched.fetchedAtMs },
            row: (value) => ({ value }),
        });
    },
});

const listRules = listTool({
    name: 'ps_list_alert_rules',
    title: 'List alert rules',
    description: 'Alert rules of the tenant: name, level, scope, granularity and thresholds.',
    filters: z.object({}),
    limit: { default: 50, max: 200 },
    async run(_args, page, { ps }) {
        const fetched = await ps.read(endpoints.listRules, {});
        return rows({
            head: {},
            key: 'rules',
            fetched: { value: paginate(fetched.value, page), fetchedAtMs: fetched.fetchedAtMs },
            row: (rule) =>
                compact({
                    id: rule.id,
                    name: rule.name,
                    level: rule.level,
                    scope: rule.scope,
                    granularity: rule.granularity,
                    threshold_amount: rule.threshold_amount,
                    threshold_percentage: rule.threshold_percentage,
                    created_by: rule.created_by,
                    created_at: rule.created_at,
                }),
        });
    },
});

const getRule = readTool({
    name: 'ps_get_alert_rule',
    title: 'Get alert rule',
    description: 'Full configuration of one alert rule: targets, period, threshold and notification channels.',
    input: z.object({ rule_id: z.guid().describe('The id of a row from ps_list_alert_rules.') }),
    async run(args, { ps }) {
        const fetched = await ps.read(endpoints.getRule, { path: { id: args.rule_id } }).catch((error: unknown) => {
            if (error instanceof ToolError && error.failure.kind === 'not_found') fail({ ...error.failure, hint: 'Pass an id from ps_list_alert_rules.' });
            throw error;
        });
        return record({}, { from: fetched, received: { rule: fetched.value }, identity: ['rule.id', 'rule.name'] });
    },
});

export const tools: readonly Tool[] = [listAlerts, alertSummary, listFilterValues, listRules, getRule];
