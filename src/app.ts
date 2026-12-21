/**
 * Composition root shared by both transports. `createApp` builds the process-wide state once
 * (the PerfectScale client with its token, cache and budget) and returns the factory the SDK
 * calls. Over stdio the factory runs once per connection. Over HTTP it runs once per request.
 * It only registers tools on a fresh `McpServer` and holds no state of its own.
 *
 * This is also the MCP boundary for tool calls. The cursor is decoded here, failures become
 * `isError` text here, and every result is scrubbed here.
 */
import { type CallToolResult, McpServer, type McpServerFactory } from '@modelcontextprotocol/server';

import type { Config, Policy } from './config.js';
import { describeCache, type FailureContext, ToolError } from './failure.js';
import { allTools, selectTools } from './domains/index.js';
import { type Logger, type Redactor, sdkLogger } from './log.js';
import { decodeCursor, fingerprint } from './paging.js';
import { type Clock, PerfectScale } from './perfectscale/client.js';
import { DEFAULT_LIMIT } from './perfectscale/rate.js';
import { renderFailure, renderOutput } from './tooling/render.js';
import type { Tool } from './tooling/tool.js';

export const SERVER_INFO = { name: 'perfectscale', version: '0.1.0' } as const;

/**
 * Sent once per session. States the three conventions and the budget, so tool descriptions do not repeat them.
 * The limit is named as the documented default, because the gateway can report another one later.
 * A repeated call is only "normally" free, because one of its responses can have left the cache
 * and a new access token costs a request. `next_cursor` costs a request when it leads to the
 * next page of a list that PerfectScale pages.
 */
export function instructionsFor(policy: Pick<Policy, 'cacheTtlMs'>): string {
    return [
        'PerfectScale for Kubernetes: cost, waste, resilience and automation data per cluster.',
        'Start with ps_list_clusters. Every cluster argument takes a cluster name or UID.',
        `PerfectScale limits API requests per minute for this whole server, and the documented default is ${DEFAULT_LIMIT}. ${describeCache(policy.cacheTtlMs / 1000)}, so repeating a call within that time is normally free. Following next_cursor can cost one request. Each result reports the remaining budget under meta.api_budget.`,
        'Prefer filters and sort_by over paging through everything. To continue a list, pass next_cursor as cursor and keep every other argument unchanged.',
        'Money is USD.',
    ].join('\n');
}

export interface AppDeps {
    /** `globalThis.fetch` in production. The fake PerfectScale in tests. */
    readonly fetch: typeof fetch;
    readonly clock: Clock;
    readonly log: Logger;
    readonly redactor: Redactor;
}

export interface App {
    /** Hand this to `serveStdio` or `createMcpHandler`. */
    readonly factory: McpServerFactory;
    /** The tools this process registers, after the destructive gate. */
    readonly tools: readonly Tool[];
}

export function createApp(config: Config, deps: AppDeps): App {
    const ps = new PerfectScale({
        upstream: config.upstream,
        policy: config.policy,
        fetch: deps.fetch,
        clock: deps.clock,
        log: deps.log,
        redactor: deps.redactor,
    });
    const tools = selectTools(allTools, config);

    const factory: McpServerFactory = () => {
        const server = new McpServer(SERVER_INFO, {
            instructions: instructionsFor(config.policy),
            // The tool list is fixed for the life of the process, so clients need no change stream.
            capabilities: { tools: { listChanged: false } },
            logger: sdkLogger(deps.log),
        });
        for (const tool of tools) {
            server.registerTool(
                tool.name,
                {
                    title: tool.title,
                    description: tool.description,
                    inputSchema: tool.input,
                    annotations: tool.annotations,
                },
                (args) => callTool(tool, args, { ps, config, deps }),
            );
        }
        return server;
    };

    return { factory, tools };
}

interface CallEnv {
    readonly ps: PerfectScale;
    readonly config: Config;
    readonly deps: AppDeps;
}

/**
 * Run one tool call. It never throws. Every outcome is a `CallToolResult`.
 */
async function callTool(tool: Tool, args: Readonly<Record<string, unknown>>, env: CallEnv): Promise<CallToolResult> {
    const { config, deps } = env;
    const ps = env.ps.forCall();
    const now = (): number => deps.clock.now();
    const started = now();
    const failureContext = (): FailureContext => ({ toolName: tool.name, cacheTtlSeconds: config.policy.cacheTtlMs / 1000, requestsSent: ps.requestsSent() });
    try {
        const resolved = tool.kind === 'list' ? tool.resolve(args, started) : args;
        const print = fingerprint(tool.name, resolved);
        const output =
            tool.kind === 'list'
                ? await tool.invoke(resolved, { limit: args.limit as number, at: decodeCursor(args.cursor as string | undefined, print, resolved !== args) }, { ps, now })
                : await tool.invoke(args, { ps, now });
        deps.log('info', 'tool_call', {
            tool: tool.name,
            outcome: 'ok',
            ms: now() - started,
            ...(output.kind === 'list' ? { rows: output.rows.length } : {}),
        });
        return renderOutput(output, { maxChars: config.policy.maxResultChars, budget: env.ps.budget(), print, scrub: deps.redactor.scrub });
    } catch (error) {
        if (error instanceof ToolError) {
            deps.log('info', 'tool_call', { tool: tool.name, outcome: error.failure.kind, ms: now() - started });
            return renderFailure(error.failure, failureContext(), deps.redactor.scrub);
        }
        // The raw message never reaches the model, because it may quote a URL or an upstream body.
        deps.log('error', 'tool_crashed', {
            tool: tool.name,
            error: error instanceof Error ? `${error.name}: ${error.message}` : 'unknown',
        });
        return renderFailure({ kind: 'unavailable', status: null, retryable: false }, failureContext(), deps.redactor.scrub);
    }
}
