/**
 * The wire side of the workloads domain: the response schema, and the parse into a
 * `WorkloadSnapshot` that the client caches and every workloads tool reads.
 */
import * as z from 'zod/v4';

import { lenientArray, measurement, parseWire, type UpstreamResponse, WireMismatch } from '../perfectscale/endpoint.js';
import { type Indicator, indicatorSchema } from './shared.js';

/** The workloads fragments name an indicator's severity `severityLevel`. */
const indicatorsSchema = lenientArray(indicatorSchema('severityLevel'))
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
