/**
 * Automation audit log. Snake-case, body-paged. The API's default page is 1000 entries, which
 * no context window wants, so this tool always sends its own small page size.
 */
import * as z from 'zod/v4';

import { compact, type JsonObject } from '../json.js';
import { measurement, paged, pageOf, shape, SNAKE_BODY } from '../perfectscale/endpoint.js';
import { listTool, rows, type Tool } from '../tooling/tool.js';
import { scopeClusters, unresolvedClusters } from './clusters.js';

/**
 * This file's own indicator shape (`severity`). The workloads file has a different one
 * (`severityLevel`). A severity absent under both names is `null`, never 0.
 */
const indicatorSchema = z
    .looseObject({ name: z.string(), type: z.string().catch(''), severity: z.number().optional().catch(undefined), severityLevel: z.number().optional().catch(undefined) })
    .transform(({ name, type, severity, severityLevel }) => ({ name, type, severity: severity ?? severityLevel ?? null }));

const numbers = z.record(z.string(), measurement).catch({});

const entrySchema = z.looseObject({
    started_at: z.string(),
    cluster_name: z.string().catch(''),
    cluster_uid: z.string().catch(''),
    namespace: z.string().catch(''),
    workload_name: z.string().catch(''),
    workload_type: z.string().catch(''),
    executed: z.string().catch(''),
    state: z.string().catch(''),
    container: z
        .looseObject({ name: z.string().catch(''), cpu: numbers, memory: numbers })
        .catch({ name: '', cpu: {}, memory: {} }),
    workload_indicators: z.array(indicatorSchema).catch([]),
});

export const endpoints = {
    auditLogs: paged({
        method: 'POST',
        path: '/automation/audit_logs',
        dialect: SNAKE_BODY,
        maxPageSize: 5000,
        body: shape<{ from?: string; to?: string; cluster_uids?: readonly string[]; namespaces?: readonly string[] }>(),
        parse: pageOf(entrySchema),
    }),
};

/**
 * When, where, which workload and container, what was executed, its state, and the CPU and
 * memory request and limit before and after. Pure.
 */
export function eventRow(entry: z.output<typeof entrySchema>): JsonObject {
    const { cpu, memory } = entry.container;
    const change = (before: number | null | undefined, after: number | null | undefined): JsonObject | undefined =>
        before == null && after == null ? undefined : { before, after };
    return compact({
        at: entry.started_at,
        cluster: entry.cluster_name || entry.cluster_uid,
        namespace: entry.namespace,
        workload: entry.workload_type ? `${entry.workload_type}/${entry.workload_name}` : entry.workload_name,
        container: entry.container.name,
        executed: entry.executed,
        state: entry.state,
        cpu_request: change(cpu.cpuCoresRequest, cpu.recommendCpuCoresRequest),
        cpu_limit: change(cpu.cpuCoresLimits, cpu.recommendCpuCoresLimits),
        mem_request_mib: change(memory.memMiBRequest, memory.recommendMemMiBRequest),
        mem_limit_mib: change(memory.memMiBLimits, memory.recommendMemMiBLimits),
        addressed: entry.workload_indicators.map((indicator) => (indicator.severity === null ? indicator.name : `${indicator.name}:${indicator.severity}`)),
    });
}

const listEvents = listTool({
    name: 'ps_list_automation_events',
    title: 'List automation events',
    description:
        'Audit log of what PerfectScale automation did (in-place resizes, evictions, pod recreation) in the last 30 days, with the resource change of each action.',
    filters: z.object({
        from: z.iso.datetime().optional().describe('Start, ISO 8601 in UTC, for example 2026-12-01T00:00:00Z. At most 30 days back.'),
        to: z.iso.datetime().optional().describe('End, ISO 8601 in UTC. Default now.'),
        cluster: z.array(z.string()).optional().describe('Cluster names or UIDs.'),
        namespace: z.array(z.string()).optional(),
    }),
    limit: { default: 50, max: 500 },
    async run(args, page, { ps }) {
        const clusters = args.cluster === undefined ? undefined : await scopeClusters(ps, args.cluster);
        const fetched = await ps.readPage(
            endpoints.auditLogs,
            {
                body: {
                    from: args.from,
                    to: args.to,
                    cluster_uids: clusters?.map((cluster) => cluster.uid),
                    namespaces: args.namespace,
                },
            },
            page,
        );
        return rows({ head: { from: args.from, to: args.to, ...unresolvedClusters(clusters ?? []) }, key: 'events', fetched, row: eventRow });
    },
});

export const tools: readonly Tool[] = [listEvents];
