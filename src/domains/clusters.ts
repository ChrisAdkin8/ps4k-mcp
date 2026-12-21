/**
 * Clusters. The list, one cluster's detail and the gated delete. Also the rule every other
 * domain relies on, that a `cluster` argument is a name or a UID. It is resolved here.
 */
import * as z from 'zod/v4';

import { fail } from '../failure.js';
import type { JsonObject } from '../json.js';
import type { PsReader } from '../perfectscale/client.js';
import { dataOf, lenientArray, measurement, noBody, read, shape, write } from '../perfectscale/endpoint.js';
import { destructiveTool, listTool, readTool, record, rows, type Tool, unpaged } from '../tooling/tool.js';
import { clusterArg } from './shared.js';

const clusterSchema = z.looseObject({
    uid: z.string(),
    name: z.string(),
    cloud: z.string().nullish(),
    region: z.string().nullish(),
    createdAt: z.string().nullish(),
    lastTransmittedAt: z.string().nullish(),
});

const clusterDetailSchema = clusterSchema.extend({
    emission: z.record(z.string(), measurement).optional().catch(undefined),
});

type Cluster = z.output<typeof clusterSchema>;

export const endpoints = {
    /** A cluster row without a UID cannot be addressed, so it is dropped instead of failing the list. */
    listClusters: read({ method: 'GET', path: '/clusters', parse: dataOf(lenientArray(clusterSchema).transform(({ items }) => items)) }),
    getCluster: read({
        method: 'GET',
        path: '/clusters/{cluster_uid}',
        query: shape<{ period?: string }>(),
        parse: dataOf(clusterDetailSchema),
    }),
    deleteCluster: write({ method: 'DELETE', path: '/clusters/{cluster_uid}', parse: noBody }),
};

/** Echoed at the top of every cluster-scoped result, so the model sees which cluster a name resolved to. */
export type ClusterRef = { readonly uid: string; readonly name: string };

function knownClusters(clusters: readonly Cluster[]): string {
    const shown = clusters.slice(0, 20).map((cluster) => `${cluster.name} (${cluster.uid})`);
    return shown.length === 0 ? 'PerfectScale lists no clusters for this token.' : `Known clusters: ${shown.join(', ')}.`;
}

/** A UID matches exactly. Every tool, the delete included, finds a cluster by UID through this. */
function clusterByUid(clusters: readonly Cluster[], uid: string): Cluster | undefined {
    return clusters.find((cluster) => cluster.uid === uid);
}

/**
 * A UID match wins over a name match. UIDs have no documented shape (the docs' example is
 * `stable-us-1-simulator`), so only the list can tell a UID from a name. `null` when the list
 * knows the reference neither as a UID nor as a name.
 */
function findCluster(clusters: readonly Cluster[], ref: string): ClusterRef | null {
    const byUid = clusterByUid(clusters, ref);
    if (byUid !== undefined) return { uid: byUid.uid, name: byUid.name };
    const exact = clusters.filter((cluster) => cluster.name === ref);
    const matches = exact.length > 0 ? exact : clusters.filter((cluster) => cluster.name.toLowerCase() === ref.toLowerCase());
    const [only, ...others] = matches;
    if (only === undefined) return null;
    if (others.length > 0) {
        return fail({
            kind: 'usage',
            message: `${matches.length} clusters are named ${ref}. Pass one of these UIDs as cluster: ${matches.map((cluster) => cluster.uid).join(', ')}.`,
        });
    }
    return { uid: only.uid, name: only.name };
}

/**
 * For a tool that addresses the cluster in the URL path. The reference must be a live cluster,
 * so a misspelled name is refused here with the known clusters, before any request.
 */
export async function resolveCluster(ps: PsReader, ref: string): Promise<ClusterRef> {
    const { value } = await ps.read(endpoints.listClusters, {});
    return findCluster(value, ref) ?? fail({ kind: 'not_found', what: `PerfectScale has no cluster with name or UID "${ref}"`, hint: knownClusters(value) });
}

/** A cluster reference in a request body: the live cluster it names, or the reference itself as a UID when the list does not know it. */
export type ScopedCluster = ClusterRef | { readonly uid: string; readonly name?: undefined };

/**
 * For a tool that sends the cluster as a filter or scope in a request body. A reference the
 * live list does not know is sent unchanged as a UID and PerfectScale answers for it, because
 * realized savings still reports clusters that were deleted and are no longer listed.
 */
export async function scopeCluster(ps: PsReader, ref: string): Promise<ScopedCluster> {
    const { value } = await ps.read(endpoints.listClusters, {});
    return findCluster(value, ref) ?? { uid: ref };
}

/** `scopeCluster` for several references. One cluster-list read. */
export async function scopeClusters(ps: PsReader, refs: readonly string[]): Promise<readonly ScopedCluster[]> {
    const { value } = await ps.read(endpoints.listClusters, {});
    return refs.map((ref) => findCluster(value, ref) ?? { uid: ref });
}

/** Spread into a result head. Tells the model which references matched no live cluster and were sent as UIDs. */
export function unresolvedClusters(scoped: readonly ScopedCluster[]): JsonObject {
    const unresolved = scoped.filter((cluster) => cluster.name === undefined).map((cluster) => cluster.uid);
    return unresolved.length === 0 ? {} : { unresolved_clusters: unresolved };
}

const listClusters = listTool({
    name: 'ps_list_clusters',
    title: 'List clusters',
    description:
        'List the Kubernetes clusters PerfectScale monitors, with UID, name, cloud, region and last data time. Start here. Every other tool takes a cluster name or UID.',
    filters: z.object({
        name_contains: z.string().optional().describe('Keep clusters whose name contains this text, ignoring case.'),
    }),
    limit: { default: 100, max: 500 },
    async run(args, page, { ps }) {
        const fetched = await ps.read(endpoints.listClusters, {});
        const needle = args.name_contains?.toLowerCase();
        const matched = fetched.value
            .filter((cluster) => needle === undefined || cluster.name.toLowerCase().includes(needle))
            .sort((a, b) => a.name.localeCompare(b.name) || a.uid.localeCompare(b.uid));
        return rows({
            head: {},
            key: 'clusters',
            fetched: unpaged(matched, page, fetched),
            row: (cluster) => ({
                uid: cluster.uid,
                name: cluster.name,
                cloud: cluster.cloud,
                region: cluster.region,
                last_data_at: cluster.lastTransmittedAt,
            }),
        });
    },
});

const getCluster = readTool({
    name: 'ps_get_cluster',
    title: 'Get cluster',
    description: "One cluster's details and its carbon emission figures.",
    input: z.object({
        cluster: clusterArg,
        period: z.string().optional().describe('Window for the carbon emission figures, for example 30d.'),
    }),
    async run(args, { ps }) {
        const cluster = await resolveCluster(ps, args.cluster);
        const fetched = await ps.read(endpoints.getCluster, {
            path: { cluster_uid: cluster.uid },
            query: { period: args.period },
        });
        const detail = fetched.value;
        return record(
            {
                cluster: {
                    uid: detail.uid,
                    name: detail.name,
                    cloud: detail.cloud,
                    region: detail.region,
                    created_at: detail.createdAt,
                    last_data_at: detail.lastTransmittedAt,
                },
                period: args.period,
            },
            { from: fetched, received: { emission: detail.emission }, identity: ['cluster', 'period'] },
        );
    },
});

const deleteCluster = destructiveTool({
    name: 'ps_delete_cluster',
    title: 'Delete cluster from PerfectScale',
    description:
        'Remove a cluster from PerfectScale. The Kubernetes cluster itself is untouched. This cannot be undone, and the cluster stops appearing in every other tool.',
    input: z.object({
        cluster_uid: z.string().min(1).describe('UID of the cluster, as ps_list_clusters shows it. Names are not accepted here.'),
        confirm_name: z.string().min(1).describe('The exact current name of that cluster, as ps_list_clusters shows it.'),
    }),
    // A repeat finds no cluster with that UID and deletes nothing, so it changes nothing the first call did not.
    idempotent: true,
    async run(args, { ps }) {
        const { value } = await ps.read(endpoints.listClusters, {});
        const cluster = clusterByUid(value, args.cluster_uid);
        if (cluster === undefined) {
            return fail({
                kind: 'not_found',
                what: `PerfectScale has no cluster with UID ${args.cluster_uid}`,
                hint: 'It was already removed, or never existed. Nothing was deleted.',
            });
        }
        if (cluster.name !== args.confirm_name) {
            return fail({
                kind: 'usage',
                message: `Cluster ${cluster.uid} is named ${cluster.name}, not ${args.confirm_name}. Nothing was deleted.`,
            });
        }
        await ps.write(endpoints.deleteCluster, { path: { cluster_uid: cluster.uid } });
        return record({ deleted: { uid: cluster.uid, name: cluster.name } }, { identity: ['deleted'] });
    },
});

export const tools: readonly Tool[] = [listClusters, getCluster, deleteCluster];
