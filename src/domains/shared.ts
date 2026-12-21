/**
 * Rules that more than one domain uses: how a cluster, a sort order and a period are asked for,
 * how an indicator is read from the wire, and how a workload is named to the model. Resolving a
 * cluster reference needs the cluster list, so that lives in clusters.ts.
 */
import * as z from 'zod/v4';

/** One cluster that a tool needs. `resolveCluster` turns it into a UID. */
export const clusterArg = z.string().min(1).describe('Cluster name or UID. ps_list_clusters shows both.');

/** One cluster as an optional scope. `resolveCluster` turns it into a UID. */
export function optionalClusterArg(when: string) {
    return z.string().optional().describe(`Cluster name or UID. ${when}`);
}

/** Clusters as an optional filter. `resolveClusters` turns them into UIDs. */
export function clustersArg(maxItems?: number) {
    const list = z.array(z.string());
    return (maxItems === undefined ? list : list.max(maxItems)).optional().describe('Cluster names or UIDs.');
}

export const order = z.enum(['asc', 'desc']);
export type Order = z.output<typeof order>;

/** Every period word a tool takes. The model uses the same words everywhere. */
export const PERIOD_WORDS = ['1h', '4h', '12h', '1d', '3d', '7d', '14d', '28d', '30d', '45d'] as const;
export type PeriodWord = (typeof PERIOD_WORDS)[number];

/**
 * The words the workloads endpoint documents for its period, sent as they are. It takes neither
 * 28d nor 45d. The cluster endpoint documents no values and answers 500 to one it does not
 * support, so `ps_get_cluster` takes these words too.
 */
export const WORKLOAD_PERIODS = ['1h', '4h', '12h', '1d', '3d', '7d', '14d', '30d'] as const satisfies readonly PeriodWord[];

/**
 * InfraFit wants ISO 8601 durations, so the model never sees `P2W`. `satisfies` fails the build
 * when a word has no duration or the map has a word the list lacks.
 */
export const ISO_PERIOD = {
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

/**
 * An indicator as PerfectScale sends it. The documented fragments name its severity
 * `severityLevel` on workloads and `severity` on automation events, so both names are read and
 * `prefer` names the one that wins when both are sent. A severity absent under both names is
 * `null`, never 0, which is a real value meaning "no issue".
 */
export function indicatorSchema(prefer: 'severityLevel' | 'severity') {
    return z
        .looseObject({
            name: z.string(),
            type: z.string().catch('none'),
            severityLevel: z.number().optional().catch(undefined),
            severity: z.number().optional().catch(undefined),
        })
        .transform(({ name, type, severityLevel, severity }) => ({
            name,
            type,
            severity: (prefer === 'severityLevel' ? (severityLevel ?? severity) : (severity ?? severityLevel)) ?? null,
        }));
}

export type Indicator = z.output<ReturnType<typeof indicatorSchema>>;

/** `Deployment/api`, or whichever of the two parts PerfectScale sent. */
export function workloadLabel(type: string | null | undefined, name: string | null | undefined): string {
    return [type, name].filter(Boolean).join('/');
}
