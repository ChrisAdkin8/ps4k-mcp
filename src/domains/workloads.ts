/**
 * Workloads. The API returns every workload of a cluster in one unpaged response, megabytes on
 * a large cluster, with no server-side filter. This module is the reduction the API lacks.
 *
 * The response is parsed once into a `WorkloadSnapshot` and cached by the client per
 * (cluster, period, expandEphemeral). All three tools read the same snapshot, so listing,
 * summarizing and then opening one workload costs a single API request.
 *
 * Everything after the fetch is a pure function of the snapshot and the arguments.
 */
import * as z from 'zod/v4';

import { fail } from '../failure.js';
import { compact, type JsonObject, round } from '../json.js';
import { paginate } from '../paging.js';
import type { Fetched, PsReader } from '../perfectscale/client.js';
import { lenientArray, measurement, parseWire, read, shape, type UpstreamResponse, WireMismatch } from '../perfectscale/endpoint.js';
import { listTool, readTool, record, rows, type Tool } from '../tooling/tool.js';
import { clusterArg, type ClusterRef, resolveCluster } from './clusters.js';

const PERIODS = ['1h', '4h', '12h', '1d', '3d', '7d', '14d', '30d'] as const;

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

/*
 * Wire schemas. This file owns its own `indicator` shape. The documented fragments name the
 * severity `severityLevel` here and `severity` elsewhere, so both are read. A severity that is
 * absent under both names is `null`, never 0, which is a real value meaning "no issue".
 */

const indicatorSchema = z
    .looseObject({
        name: z.string(),
        type: z.string().catch('none'),
        severityLevel: z.number().optional().catch(undefined),
        severity: z.number().optional().catch(undefined),
    })
    .transform(({ name, type, severityLevel, severity }) => ({ name, type, severity: severityLevel ?? severity ?? null }));

export type Indicator = z.output<typeof indicatorSchema>;

const indicatorsSchema = lenientArray(indicatorSchema)
    .transform(({ items }) => items)
    .catch([]);

const resourcesSchema = z
    .looseObject({ cpuRequestCores: measurement, cpuLimitCores: measurement, memoryRequestMiB: measurement, memoryLimitMiB: measurement })
    .catch({ cpuRequestCores: null, cpuLimitCores: null, memoryRequestMiB: null, memoryLimitMiB: null });

const percentilesSchema = z.looseObject({ p90: measurement, p95: measurement, p100: measurement }).catch({ p90: null, p95: null, p100: null });

const containerSchema = z.looseObject({
    name: z.string(),
    indicators: indicatorsSchema,
    resources: z
        .looseObject({ current: resourcesSchema, recommended: resourcesSchema })
        .catch({ current: resourcesSchema.parse({}), recommended: resourcesSchema.parse({}) }),
    usage: z.looseObject({ cpuCores: percentilesSchema, memoryMiB: percentilesSchema }).catch({ cpuCores: percentilesSchema.parse({}), memoryMiB: percentilesSchema.parse({}) }),
});

export type Container = z.output<typeof containerSchema>;

/**
 * The current docs send `containers` as an array. The 2024 spec and its captured example send an
 * object keyed by container name, so both are read, and a keyed entry without a `name` takes its key.
 */
const containersSchema = z
    .union([
        z.array(z.unknown()),
        z
            .record(z.string(), z.unknown())
            .transform((byName) =>
                Object.entries(byName).map(([key, entry]) =>
                    typeof entry === 'object' && entry !== null && !('name' in entry && typeof entry.name === 'string') ? { ...entry, name: key } : entry,
                ),
            ),
    ])
    .pipe(lenientArray(containerSchema))
    .transform(({ items }) => items)
    .catch([]);

const pastCostSchema = z.looseObject({ totalCost: measurement, wastedCost: measurement, costPerHour: measurement }).optional().catch(undefined);

const nextCostSchema = z.looseObject({ costIncrease: measurement, potentialSavings: measurement }).optional().catch(undefined);

/**
 * The aggregate "Collapsed Ephemeral Pods" row carries empty strings where real workloads carry
 * enum values, so every enum-like field is a plain string here. Cost windows and the mute expiry
 * appear under more than one name across the documented versions, and all are read.
 */
const workloadSchema = z
    .looseObject({
        id: z.string(),
        name: z.string(),
        type: z.string().catch(''),
        namespace: z.string().catch(''),
        runningMinutes: measurement,
        replicasCounts: z.looseObject({ avgCount: measurement, maxCount: measurement }).catch({ avgCount: null, maxCount: null }),
        optimizationPolicy: z.string().catch(''),
        automationStatus: z.string().catch(''),
        muteStatus: z
            .looseObject({
                isMuted: z.boolean().catch(false),
                expires: z.string().nullish().catch(null),
                muteExpiry: z.string().nullish().catch(null),
            })
            .catch({ isMuted: false, expires: null, muteExpiry: null }),
        costAnalysis: z
            .looseObject({
                past30Days: pastCostSchema,
                pastPeriod: pastCostSchema,
                next30Days: nextCostSchema,
                nextPeriod: nextCostSchema,
                projected30Days: nextCostSchema,
            })
            .catch({}),
        workloadLabels: z.record(z.string(), z.string()).catch({}),
        indicators: indicatorsSchema,
        containers: containersSchema,
    })
    .transform((wire) => {
        const past = wire.costAnalysis.past30Days ?? wire.costAnalysis.pastPeriod;
        const next = wire.costAnalysis.next30Days ?? wire.costAnalysis.nextPeriod ?? wire.costAnalysis.projected30Days;
        return {
            id: wire.id,
            name: wire.name,
            type: wire.type,
            namespace: wire.namespace,
            runningMinutes: wire.runningMinutes,
            replicas: { avg: wire.replicasCounts.avgCount, max: wire.replicasCounts.maxCount },
            policy: wire.optimizationPolicy,
            automation: wire.automationStatus,
            muted: wire.muteStatus.isMuted,
            muteExpires: wire.muteStatus.expires ?? wire.muteStatus.muteExpiry ?? null,
            cost: {
                total: past?.totalCost ?? null,
                wasted: past?.wastedCost ?? null,
                perHour: past?.costPerHour ?? null,
                potentialSavings: next?.potentialSavings ?? null,
                costIncrease: next?.costIncrease ?? null,
            },
            labels: wire.workloadLabels,
            indicators: mergeIndicators(wire.indicators, wire.containers),
            containers: wire.containers,
        };
    });

export type Workload = z.output<typeof workloadSchema>;

/** Workload-level and container-level indicators by name, at the highest severity seen. A known severity wins over an unknown one. */
function mergeIndicators(own: readonly Indicator[], containers: readonly Container[]): readonly Indicator[] {
    const byName = new Map<string, Indicator>();
    for (const indicator of [...own, ...containers.flatMap((container) => container.indicators)]) {
        const known = byName.get(indicator.name);
        if (known === undefined || (indicator.severity ?? -1) > (known.severity ?? -1)) byName.set(indicator.name, indicator);
    }
    return [...byName.values()];
}

const EPHEMERAL_NAMESPACE = 'EphemeralPods';

function isCollapsedEphemeral(workload: Workload): boolean {
    return workload.namespace === EPHEMERAL_NAMESPACE && workload.type === '-';
}

/** One parsed workloads response. `byId` serves `ps_get_workload`. `list` serves filter, rank and group. */
export interface WorkloadSnapshot {
    readonly list: readonly Workload[];
    readonly byId: ReadonlyMap<string, Workload>;
    /** The aggregate "Collapsed Ephemeral Pods" row, kept out of `list`: it has no recommendations and can top a cost sort. */
    readonly ephemeral: Workload | null;
    /** Rows that did not parse and were left out, so one malformed workload cannot fail the whole snapshot. */
    readonly malformed: number;
}

const snapshotSchema = z.looseObject({ data: lenientArray(workloadSchema) });

/**
 * The cost fields every documented response shape carries. One that is missing on every workload
 * of a snapshot was renamed or dropped upstream. That fails the response, because totals over
 * nothing would describe a cluster that costs and wastes $0.
 *
 * `potentialSavings` is not here. The older documented shape has no such field, so its absence
 * on every workload is reported through `missing` like any other absent figure.
 */
const REQUIRED_COSTS = [
    ['total', '$.data[*].costAnalysis.past30Days.totalCost'],
    ['wasted', '$.data[*].costAnalysis.past30Days.wastedCost'],
] as const;

/** Reported when no indicator of a snapshot has a severity, which is the sign that upstream renamed the field. */
const SEVERITY_PATH = '$.data[*].indicators[*].severityLevel';

export function parseSnapshot(response: UpstreamResponse): WorkloadSnapshot {
    const { items, dropped } = parseWire(snapshotSchema, response.body).data;
    const list: Workload[] = [];
    const byId = new Map<string, Workload>();
    let ephemeral: Workload | null = null;
    for (const workload of items) {
        if (isCollapsedEphemeral(workload)) {
            ephemeral = workload;
            continue;
        }
        list.push(workload);
        byId.set(workload.id, workload);
    }
    for (const [field, where] of REQUIRED_COSTS) {
        if (list.length > 0 && list.every((workload) => workload.cost[field] === null)) throw new WireMismatch(where);
    }
    const indicators = list.flatMap((workload) => workload.indicators);
    if (indicators.length > 0 && indicators.every((indicator) => indicator.severity === null)) throw new WireMismatch(SEVERITY_PATH);
    return { list, byId, ephemeral, malformed: dropped };
}

export const endpoints = {
    listWorkloads: read({
        method: 'GET',
        path: '/clusters/{cluster_uid}/workloads',
        query: shape<{ period: (typeof PERIODS)[number]; expandEphemeralWorkloads?: true }>(),
        parse: parseSnapshot,
    }),
};

/* Arguments the model sees. The pure functions below take these types directly, so there is no second filter type to keep in step. */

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

const METRICS = ['wasted_cost', 'potential_savings', 'total_cost', 'cost_increase', 'risk', 'name'] as const;

const rankArgs = {
    sort_by: z
        .enum(METRICS)
        .default('wasted_cost')
        .describe('Money metrics are 30-day figures. risk ranks by the highest risk severity, then by cost.'),
    order: z.enum(['asc', 'desc']).optional().describe('Default desc, or asc when sort_by is name.'),
};

const workloadFilter = z.object(filterArgs);
export type WorkloadFilter = z.output<typeof workloadFilter>;
export type WorkloadMetric = (typeof METRICS)[number];
export type Order = 'asc' | 'desc';

export type GroupBy =
    | { readonly by: 'namespace' | 'type' | 'automation' | 'indicator' }
    | { readonly by: 'label'; readonly key: string };

export interface WorkloadTotals {
    readonly [key: string]: number;
    readonly cost_30d: number;
    readonly wasted_30d: number;
    readonly potential_savings_30d: number;
}

export interface WorkloadGroup {
    readonly key: string;
    readonly workloads: number;
    readonly at_risk: number;
    readonly wasteful: number;
    readonly totals: WorkloadTotals;
    readonly missing: JsonObject | undefined;
}

/* Pure reductions. Unit-tested directly against fixture snapshots. */

/**
 * The stored keys a requested label key can name. PerfectScale stores Kubernetes label
 * `app.kubernetes.io/name` under `label_app_kubernetes_io_name`, so a key matches as written
 * or in that form.
 */
function labelKeyForms(key: string): readonly string[] {
    return [key, `label_${key.replace(/[^A-Za-z0-9_]/g, '_')}`];
}

function labelValue(workload: Workload, key: string): string | undefined {
    const stored = labelKeyForms(key).find((form) => Object.hasOwn(workload.labels, form));
    return stored === undefined ? undefined : workload.labels[stored];
}

const MAX_LABEL_KEYS_SHOWN = 40;

/**
 * Fails with kind `usage` when a requested label key is on no workload of the snapshot, so a
 * misspelled key is not answered with an empty result that reads as "nothing matches".
 */
function requireLabelKeys(list: readonly Workload[], keys: readonly string[]): void {
    if (keys.length === 0) return;
    const present = new Set(list.flatMap((workload) => Object.keys(workload.labels)));
    const missing = keys.filter((key) => !labelKeyForms(key).some((form) => present.has(form)));
    if (missing.length === 0) return;
    const known = [...present].sort();
    const more = known.length - MAX_LABEL_KEYS_SHOWN;
    const head = `No workload in this cluster carries the label key${missing.length === 1 ? '' : 's'} ${missing.map((key) => JSON.stringify(key)).join(', ')}.`;
    const hint =
        known.length === 0
            ? 'No workload in it carries any label.'
            : `Label keys in use: ${known.slice(0, MAX_LABEL_KEYS_SHOWN).join(', ')}${more > 0 ? `, and ${more} more` : ''}. ` +
              'Pass a key as listed, or as Kubernetes spells it (app.kubernetes.io/name for label_app_kubernetes_io_name).';
    fail({ kind: 'usage', message: `${head} ${hint}` });
}

/**
 * Whether an indicator counts at `minSeverity`. Severity 0 means "no issue" and never counts. An
 * unknown severity counts at 1, where every listed issue counts, and not above, where it cannot
 * be shown to reach the level asked for.
 */
function reaches(indicator: Indicator, minSeverity: number): boolean {
    return indicator.severity === null ? minSeverity <= 1 : indicator.severity >= minSeverity;
}

function hasIssue(workload: Workload, type: string, minSeverity: number): boolean {
    return workload.indicators.some((indicator) => indicator.type === type && reaches(indicator, minSeverity));
}

/** The highest known severity of `type`, 0 without such an indicator, and `null` when every one of them lacks a severity. */
function maxSeverity(workload: Workload, type: string): number | null {
    const severities = workload.indicators.filter((indicator) => indicator.type === type).map((indicator) => indicator.severity);
    const known = severities.filter((severity) => severity !== null);
    return known.length === 0 && severities.length > 0 ? null : Math.max(0, ...known);
}

export function matchWorkloads(list: readonly Workload[], filter: WorkloadFilter): readonly Workload[] {
    const namespaces = filter.namespace === undefined ? null : new Set(filter.namespace);
    const types = filter.type === undefined ? null : new Set(filter.type.map((type) => type.toLowerCase()));
    const indicators = filter.indicator === undefined ? null : new Set<string>(filter.indicator);
    const automation = filter.automation === undefined ? null : new Set<string>(filter.automation);
    const needle = filter.name_contains?.toLowerCase();
    const labels = Object.entries(filter.labels ?? {});
    return list.filter(
        (workload) =>
            (namespaces === null || namespaces.has(workload.namespace)) &&
            (types === null || types.has(workload.type.toLowerCase())) &&
            (needle === undefined || workload.name.toLowerCase().includes(needle)) &&
            (filter.issue === undefined || hasIssue(workload, filter.issue, filter.min_severity)) &&
            (indicators === null || workload.indicators.some((indicator) => indicators.has(indicator.name) && reaches(indicator, filter.min_severity))) &&
            (automation === null || automation.has(workload.automation)) &&
            labels.every(([key, value]) => labelValue(workload, key) === value),
    );
}

type MoneyMetric = Exclude<WorkloadMetric, 'name' | 'risk'>;

function metricOf(workload: Workload, metric: MoneyMetric): number | null {
    switch (metric) {
        case 'wasted_cost':
            return workload.cost.wasted;
        case 'potential_savings':
            return workload.cost.potentialSavings;
        case 'total_cost':
            return workload.cost.total;
        case 'cost_increase':
            return workload.cost.costIncrease;
    }
}

function compareBy<T>(primary: (a: T, b: T) => number, order: Order, tieBreak: (a: T, b: T) => number): (a: T, b: T) => number {
    const sign = order === 'asc' ? 1 : -1;
    return (a, b) => sign * primary(a, b) || tieBreak(a, b);
}

const byId = (a: Workload, b: Workload): number => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** Compares two figures in the direction of `sign`. A missing figure ranks last in both directions. */
function compareFigures(a: number | null, b: number | null, sign: 1 | -1): number {
    if (a === null || b === null) return a === b ? 0 : a === null ? 1 : -1;
    return sign * (a - b);
}

/** Stable. Ties break on `id`, so offset cursors stay valid for as long as the snapshot is cached. */
export function rankWorkloads(list: readonly Workload[], metric: WorkloadMetric, order: Order | undefined): readonly Workload[] {
    const sign = (order ?? (metric === 'name' ? 'asc' : 'desc')) === 'asc' ? 1 : -1;
    const primary =
        metric === 'name'
            ? (a: Workload, b: Workload) => sign * a.name.localeCompare(b.name)
            : metric === 'risk'
              ? (a: Workload, b: Workload) => compareFigures(maxSeverity(a, 'risk'), maxSeverity(b, 'risk'), sign) || compareFigures(a.cost.total, b.cost.total, sign)
              : (a: Workload, b: Workload) => compareFigures(metricOf(a, metric), metricOf(b, metric), sign);
    return [...list].sort((a, b) => primary(a, b) || byId(a, b));
}

function sumOf(list: readonly Workload[], metric: MoneyMetric): number {
    return list.reduce((sum, workload) => sum + (metricOf(workload, metric) ?? 0), 0);
}

/** Sums of the figures that are present. `missingFigures` says how many were not. */
export function totalWorkloads(list: readonly Workload[]): WorkloadTotals {
    return {
        cost_30d: round(sumOf(list, 'total_cost')),
        wasted_30d: round(sumOf(list, 'wasted_cost')),
        potential_savings_30d: round(sumOf(list, 'potential_savings')),
    };
}

/**
 * How many workloads of `list` lack each money figure, keyed as rows and totals name it, and how
 * many carry an indicator without a severity. `undefined` when every figure is present, so
 * complete data adds nothing to a result.
 */
function missingFigures(list: readonly Workload[]): JsonObject | undefined {
    const lacking = (metric: MoneyMetric): number | undefined => list.filter((workload) => metricOf(workload, metric) === null).length || undefined;
    const missing = {
        cost_30d: lacking('total_cost'),
        wasted_30d: lacking('wasted_cost'),
        potential_savings_30d: lacking('potential_savings'),
        cost_increase_30d: lacking('cost_increase'),
        indicator_severity: list.filter((workload) => workload.indicators.some((indicator) => indicator.severity === null)).length || undefined,
    };
    return Object.values(missing).some((count) => count !== undefined) ? missing : undefined;
}

/** `namespace`, `type`, `automation`, `indicator`, or `label:<key>`. Anything else fails with kind `usage`. */
export function parseGroupBy(text: string): GroupBy {
    if (text === 'namespace' || text === 'type' || text === 'automation' || text === 'indicator') return { by: text };
    if (text.startsWith('label:') && text.length > 'label:'.length) return { by: 'label', key: text.slice('label:'.length) };
    return fail({ kind: 'usage', message: `group_by must be namespace, type, automation, indicator or label:<key>, not ${text}.` });
}

const NONE = '(none)';

function groupKeys(workload: Workload, groupBy: GroupBy): readonly string[] {
    switch (groupBy.by) {
        case 'namespace':
            return [workload.namespace];
        case 'type':
            return [workload.type];
        case 'automation':
            return [workload.automation || NONE];
        case 'indicator': {
            const names = workload.indicators.filter((indicator) => reaches(indicator, 1)).map((indicator) => indicator.name);
            return names.length === 0 ? [NONE] : names;
        }
        case 'label':
            return [labelValue(workload, groupBy.key) ?? NONE];
    }
}

/**
 * One pass over the list. A workload with several indicators counts once in each indicator
 * group, and a workload without the label lands in the group "(none)".
 */
export function groupWorkloads(
    list: readonly Workload[],
    groupBy: GroupBy,
    metric: WorkloadMetric,
    order: Order | undefined,
): readonly WorkloadGroup[] {
    const members = new Map<string, Workload[]>();
    for (const workload of list) {
        for (const key of groupKeys(workload, groupBy)) {
            const group = members.get(key);
            if (group === undefined) members.set(key, [workload]);
            else group.push(workload);
        }
    }
    const groups = [...members].map(([key, workloads]) => ({
        group: {
            key,
            workloads: workloads.length,
            at_risk: workloads.filter((workload) => hasIssue(workload, 'risk', 1)).length,
            wasteful: workloads.filter((workload) => hasIssue(workload, 'waste', 1)).length,
            totals: totalWorkloads(workloads),
            missing: missingFigures(workloads),
        },
        costIncrease: sumOf(workloads, 'cost_increase'),
    }));
    type Ranked = (typeof groups)[number];
    const value = (entry: Ranked): number => {
        switch (metric) {
            case 'wasted_cost':
                return entry.group.totals.wasted_30d;
            case 'potential_savings':
                return entry.group.totals.potential_savings_30d;
            case 'total_cost':
                return entry.group.totals.cost_30d;
            case 'cost_increase':
                return entry.costIncrease;
            case 'risk':
                return entry.group.at_risk;
            case 'name':
                return 0;
        }
    };
    const direction = order ?? (metric === 'name' ? 'asc' : 'desc');
    const primary = metric === 'name' ? (a: Ranked, b: Ranked) => a.group.key.localeCompare(b.group.key) : (a: Ranked, b: Ranked) => value(a) - value(b);
    return groups.sort(compareBy(primary, direction, (a, b) => (a.group.key < b.group.key ? -1 : a.group.key > b.group.key ? 1 : 0))).map((entry) => entry.group);
}

/** `Name:severity`, or the name alone when PerfectScale sent no severity. */
function issueList(workload: Workload, type: string): readonly string[] {
    return workload.indicators
        .filter((indicator) => indicator.type === type && reaches(indicator, 1))
        .map((indicator) => (indicator.severity === null ? indicator.name : `${indicator.name}:${indicator.severity}`));
}

/** The default row: identity, replicas, three 30-day money figures, indicators as `Name:severity`, automation, policy. About 60 tokens. */
export function summaryRow(workload: Workload): JsonObject {
    return compact({
        id: workload.id,
        namespace: workload.namespace,
        name: workload.name,
        type: workload.type,
        replicas: workload.replicas.avg,
        cost_30d: round(workload.cost.total),
        wasted_30d: round(workload.cost.wasted),
        potential_savings_30d: round(workload.cost.potentialSavings),
        risk: issueList(workload, 'risk'),
        waste: issueList(workload, 'waste'),
        automation: workload.automation,
        policy: workload.policy,
        muted: workload.muted ? true : undefined,
    });
}

function pair(now: number | null, rec: number | null): JsonObject {
    return { now: round(now, 3), rec: round(rec, 3) };
}

function resourceChanges(container: Container): JsonObject {
    const { current, recommended } = container.resources;
    return {
        cpu_request_cores: pair(current.cpuRequestCores, recommended.cpuRequestCores),
        cpu_limit_cores: pair(current.cpuLimitCores, recommended.cpuLimitCores),
        mem_request_mib: pair(current.memoryRequestMiB, recommended.memoryRequestMiB),
        mem_limit_mib: pair(current.memoryLimitMiB, recommended.memoryLimitMiB),
    };
}

function differs(container: Container): boolean {
    const { current, recommended } = container.resources;
    return (
        current.cpuRequestCores !== recommended.cpuRequestCores ||
        current.cpuLimitCores !== recommended.cpuLimitCores ||
        current.memoryRequestMiB !== recommended.memoryRequestMiB ||
        current.memoryLimitMiB !== recommended.memoryLimitMiB
    );
}

/** `summaryRow` plus, per container, current and recommended requests and limits. Only containers where they differ. */
export function recommendationRow(workload: Workload): JsonObject {
    return compact({
        ...summaryRow(workload),
        containers: workload.containers.filter(differs).map((container) => ({ name: container.name, ...resourceChanges(container) })),
    });
}

function indicatorText(indicator: Indicator): string {
    return indicator.severity === null ? `${indicator.name}:${indicator.type}` : `${indicator.name}:${indicator.type}:${indicator.severity}`;
}

/** Everything, for `ps_get_workload`: containers with usage percentiles, both cost windows, and the labels exactly as received. */
export function workloadDetail(workload: Workload): JsonObject {
    const percentiles = (value: Container['usage']['cpuCores']): JsonObject => ({
        p90: round(value.p90, 3),
        p95: round(value.p95, 3),
        p100: round(value.p100, 3),
    });
    const described = compact({
        id: workload.id,
        namespace: workload.namespace,
        name: workload.name,
        type: workload.type,
        replicas: workload.replicas,
        running_minutes: workload.runningMinutes,
        policy: workload.policy,
        automation: workload.automation,
        muted: workload.muted,
        mute_expires: workload.muteExpires,
        cost: {
            past_30d: { total: round(workload.cost.total), wasted: round(workload.cost.wasted), per_hour: round(workload.cost.perHour, 4) },
            next_30d: { potential_savings: round(workload.cost.potentialSavings), cost_increase: round(workload.cost.costIncrease) },
        },
        indicators: workload.indicators.map(indicatorText),
        containers: workload.containers.map((container) => ({
            name: container.name,
            indicators: container.indicators.map(indicatorText),
            ...resourceChanges(container),
            cpu_cores_used: percentiles(container.usage.cpuCores),
            mem_mib_used: percentiles(container.usage.memoryMiB),
        })),
    });
    return { ...described, labels: workload.labels };
}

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

/** Context printed before the rows of both list tools. */
function snapshotHead(snapshot: WorkloadSnapshot): JsonObject {
    return {
        cluster_workloads: snapshot.list.length,
        ephemeral:
            snapshot.ephemeral === null
                ? undefined
                : {
                      cost_30d: round(snapshot.ephemeral.cost.total),
                      note: 'Short-lived pods collapsed into one row, left out of rows and totals. expand_ephemeral true lists them.',
                  },
        malformed_rows_skipped: snapshot.malformed === 0 ? undefined : snapshot.malformed,
    };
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
            fetched: { value: paginate(ranked, page), fetchedAtMs: fetched.fetchedAtMs },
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
            .describe('namespace, type, automation, indicator, or label:<key> to group by the value of a Kubernetes label.'),
        ...filterArgs,
        ...rankArgs,
    }),
    limit: { default: 20, max: 100 },
    async run(args, page, { ps }) {
        const { cluster, fetched } = await loadSnapshot(ps, args);
        const snapshot = fetched.value;
        const groupBy = parseGroupBy(args.group_by);
        requireLabelKeys(snapshot.list, [...Object.keys(args.labels ?? {}), ...(groupBy.by === 'label' ? [groupBy.key] : [])]);
        const matched = matchWorkloads(snapshot.list, args);
        const groups = groupWorkloads(matched, groupBy, args.sort_by, args.order);
        return rows({
            head: {
                cluster,
                period: args.period,
                group_by: args.group_by,
                sort: sortLabel(args.sort_by, args.order),
                ...snapshotHead(snapshot),
                matched_workloads: matched.length,
                totals: totalWorkloads(matched),
                missing: missingFigures(matched),
            },
            key: 'groups',
            fetched: { value: paginate(groups, page), fetchedAtMs: fetched.fetchedAtMs },
            row: (group) => ({ ...group, totals: { ...group.totals } }),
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
