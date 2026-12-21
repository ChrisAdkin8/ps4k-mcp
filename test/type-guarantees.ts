/**
 * Compile-time guarantees, checked by `npm run typecheck`. Each `@ts-expect-error` line must
 * fail to compile. If one starts compiling, tsc reports the directive as unused and the build
 * fails, so the guarantee cannot be lost silently.
 */
import * as z from 'zod/v4';

import { endpoints as clusters } from '../src/domains/clusters.js';
import { endpoints as nodeGroups } from '../src/domains/node-groups.js';
import { endpoints as savings } from '../src/domains/savings.js';
import type { PsReader, PsWriter } from '../src/perfectscale/client.js';
import { FIRST } from '../src/paging.js';
import { readTool, record } from '../src/tooling/tool.js';

declare const reader: PsReader;
declare const writer: PsWriter;

export async function guarantees(): Promise<void> {
    // A reader cannot execute a write endpoint.
    // @ts-expect-error deleteCluster has effect 'write'
    await reader.read(clusters.deleteCluster, { path: { cluster_uid: 'x' } });

    // A reader has no write method at all.
    // @ts-expect-error write exists only on PsWriter
    await reader.write(clusters.deleteCluster, { path: { cluster_uid: 'x' } });

    // Path parameters come from the path string.
    // @ts-expect-error nodeGroupName is missing
    await reader.read(nodeGroups.getNodeGroup, { path: { clusterUid: 'x' } });
    // @ts-expect-error the parameter is cluster_uid on this older endpoint, not clusterUid
    await reader.read(clusters.getCluster, { path: { clusterUid: 'x' } });

    // A declared body is required and typed.
    // @ts-expect-error clusterUid is missing from the body
    await reader.read(savings.clusterSummary, { body: { startDate: '2026-09-01', endDate: '2026-10-01' } });

    // A paged endpoint is read through readPage, which is where limit and cursor are applied.
    // @ts-expect-error clustersTable is paged
    await reader.read(savings.clustersTable, { body: { startDate: '2026-09-01', endDate: '2026-10-01' } });

    // Tool names carry the prefix.
    readTool({
        // @ts-expect-error missing the ps_ prefix
        name: 'list_things',
        title: 'x',
        description: 'x',
        input: z.object({}),
        run: async () => record({}, { identity: [] }),
    });

    // A read tool's environment cannot write.
    readTool({
        name: 'ps_example',
        title: 'x',
        description: 'x',
        input: z.object({}),
        run: async (_args, { ps }) => {
            // @ts-expect-error ps is a PsReader here
            await ps.write(clusters.deleteCluster, { path: { cluster_uid: 'x' } });
            return record({}, { identity: [] });
        },
    });

    // The positive cases, so the errors above are not caused by something unrelated.
    await writer.write(clusters.deleteCluster, { path: { cluster_uid: 'x' } });
    const detail = await reader.read(nodeGroups.getNodeGroup, { path: { clusterUid: 'x', nodeGroupName: 'y' }, query: { period: 'P1W' } });
    const id: string = detail.value.data.id;
    const page = await reader.readPage(savings.clustersTable, { body: { startDate: '2026-09-01', endDate: '2026-10-01' } }, { limit: 25, at: FIRST });
    const firstUid: string | undefined = page.value.items[0]?.clusterUid;
    void id;
    void firstUid;
}
