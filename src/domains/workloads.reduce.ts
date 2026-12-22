/**
 * The pure reductions of the workloads domain: filter, rank, total and group a snapshot's
 * workloads, and project them into the rows the model reads. Unit-tested directly against
 * fixture snapshots.
 */
import { fail } from '../failure.js';
import { compact, type JsonObject, round } from '../json.js';
import type { Indicator, Order } from './shared.js';
import type { WorkloadFilter } from './workloads.js';
import type { Container, Workload, WorkloadSnapshot } from './workloads.wire.js';

export const METRICS = ['wasted_cost', 'potential_savings', 'total_cost', 'cost_increase', 'risk', 'name'] as const;

export type WorkloadMetric = (typeof METRICS)[number];

export type GroupBy = { readonly by: 'namespace' | 'type' | 'automation' | 'indicator' } | { readonly by: 'label'; readonly key: string };

type WorkloadTotals = { readonly cost_30d: number; readonly wasted_30d: number; readonly potential_savings_30d: number };

type WorkloadGroup = {
    readonly key: string;
    readonly workloads: number;
    readonly at_risk: number;
    readonly wasteful: number;
    readonly totals: WorkloadTotals;
    readonly missing: JsonObject | undefined;
};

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
export function requireLabelKeys(list: readonly Workload[], keys: readonly string[]): void {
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
              ? (a: Workload, b: Workload) =>
                    compareFigures(maxSeverity(a, 'risk'), maxSeverity(b, 'risk'), sign) || compareFigures(a.cost.total, b.cost.total, sign)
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
export function missingFigures(list: readonly Workload[]): JsonObject | undefined {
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
export function groupWorkloads(list: readonly Workload[], groupBy: GroupBy, metric: WorkloadMetric, order: Order | undefined): readonly WorkloadGroup[] {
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
    return groups
        .sort(compareBy(primary, direction, (a, b) => (a.group.key < b.group.key ? -1 : a.group.key > b.group.key ? 1 : 0)))
        .map((entry) => entry.group);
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

/** Context printed before the rows of both list tools. */
export function snapshotHead(snapshot: WorkloadSnapshot): JsonObject {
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
