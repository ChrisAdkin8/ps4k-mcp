/**
 * The one list of tools and the one list of endpoints. Everything that needs "all tools"
 * (registration, the README table) reads `allTools`. Everything that needs "all operations"
 * (the coverage test) reads `allEndpoints` and `notExposed`.
 *
 * A test globs `src/domains/*.ts` and fails if a domain file is missing from `domains`. The test
 * states which other files may sit next to the domains.
 */
import type { Config } from '../config.js';
import type { AnyEndpoint } from '../perfectscale/endpoint.js';
import type { Tool } from '../tooling/tool.js';
import * as alerts from './alerts.js';
import * as automation from './automation.js';
import * as clusters from './clusters.js';
import * as nodeGroups from './node-groups.js';
import * as savings from './savings.js';
import * as unevictable from './unevictable.js';
import * as workloads from './workloads.js';

interface Domain {
    readonly tools: readonly Tool[];
    readonly endpoints: Readonly<Record<string, AnyEndpoint>>;
    /** Operations of this part of the API the server deliberately does not expose, each with its reason. */
    readonly notExposed?: Readonly<Record<string, string>>;
}

/** Order is the order of `tools/list` and of the README table. */
const domains: readonly Domain[] = [clusters, workloads, nodeGroups, unevictable, automation, savings, alerts];

export const allTools: readonly Tool[] = domains.flatMap((domain) => domain.tools);

export const allEndpoints: readonly AnyEndpoint[] = domains.flatMap((domain) => Object.values(domain.endpoints));

/** Operation key to the reason it has no endpoint. */
export const notExposed: Readonly<Record<string, string>> = Object.fromEntries(domains.flatMap((domain) => Object.entries(domain.notExposed ?? {})));

/**
 * The tools this process registers. The single place the destructive gate is applied:
 * a destructive tool that is not selected here is absent from `tools/list` and cannot be called.
 */
export function selectTools(tools: readonly Tool[], config: Pick<Config, 'allowDestructive'>): readonly Tool[] {
    return tools.filter((tool) => tool.access === 'read' || config.allowDestructive);
}
