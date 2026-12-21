/**
 * What a tool is. Domain files build tools with `readTool`, `listTool` and `destructiveTool`
 * and return a `RecordOutput` or a `ListOutput`. They never touch the MCP SDK, cursors, the
 * size budget, error text or redaction. `app.ts` supplies all of that around `invoke`.
 */
import type { ToolAnnotations } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';

import { dropAbsent, type JsonObject } from '../json.js';
import { type Page, type PageAnchor, type PageRequest, paginate } from '../paging.js';
import type { Fetched, PsReader, PsWriter } from '../perfectscale/client.js';

/** The prefix keeps names unambiguous in hosts that do not namespace tools by server. */
export type ToolName = `ps_${string}`;

/** `'destructive'` tools are registered only when the operator set PS4K_MCP_ALLOW_DELETE. */
export type Access = 'read' | 'destructive';

export interface ReadEnv {
    readonly ps: PsReader;
    readonly now: () => number;
}

export interface WriteEnv {
    readonly ps: PsWriter;
    readonly now: () => number;
}

/** One object, for the `ps_get_*` tools and the summaries. */
export interface RecordOutput {
    readonly kind: 'record';
    readonly body: JsonObject;
    /**
     * Top-level keys of `body` the renderer drops first, in this order, when the result exceeds
     * the size budget. After them it drops the largest remaining keys. Dropped keys are named in
     * the result under `omitted`.
     */
    readonly shed: readonly string[];
    /**
     * Keys that say which record this is. The renderer never drops them. A dotted key such as
     * `workload.id` names a key one level down. It keeps `workload`, and the other keys of
     * `workload` can then be dropped one by one.
     */
    readonly identity: readonly string[];
    readonly asOfMs: number | null;
}

/** Rows plus the position they came from. The renderer decides how many rows fit and derives `next_cursor`. */
export interface ListOutput {
    readonly kind: 'list';
    /** Context printed before the rows: the resolved cluster, the period, totals over everything that matched. */
    readonly head: JsonObject;
    /** Name of the row array in the result, for example `workloads`. */
    readonly key: string;
    readonly rows: readonly JsonObject[];
    readonly total: number | null;
    readonly at: PageAnchor;
    readonly after: PageAnchor | null;
    readonly asOfMs: number | null;
}

export type ToolOutput = RecordOutput | ListOutput;

interface ToolMeta {
    readonly name: ToolName;
    readonly title: string;
    /** First sentence is the one-liner in the README table. */
    readonly description: string;
    readonly access: Access;
    /** The schema the model sees. For list tools it already includes `limit` and `cursor`. */
    readonly input: z.ZodObject;
    /** Built by the constructors from `access` and what a destructive tool declares, so a hint cannot disagree with what the tool is allowed to do. */
    readonly annotations: ToolAnnotations;
}

/** `args` were validated against `input` by the SDK before `invoke` runs. */
export type Tool =
    | (ToolMeta & {
          readonly kind: 'record';
          readonly invoke: (args: Readonly<Record<string, unknown>>, env: WriteEnv) => Promise<RecordOutput>;
      })
    | (ToolMeta & {
          readonly kind: 'list';
          readonly access: 'read';
          /** The arguments with every clock-dependent default filled in. The cursor fingerprint covers the result, and `invoke` receives it. */
          readonly resolve: (args: Readonly<Record<string, unknown>>, nowMs: number) => Readonly<Record<string, unknown>>;
          readonly invoke: (args: Readonly<Record<string, unknown>>, page: PageRequest, env: ReadEnv) => Promise<ListOutput>;
      });

interface ToolSpec<Input extends z.ZodObject> {
    readonly name: ToolName;
    readonly title: string;
    readonly description: string;
    readonly input: Input;
}

/**
 * `schema` with every object in it refusing keys it does not name. A misspelled argument is
 * then an input error that names the key, where a plain `z.object` would drop it and answer
 * with unfiltered data. `z.record` is a free-form map and stays open.
 *
 * Every constructor below passes its input through here, so a tool cannot opt out.
 * Each clone keeps the original as its parent, which is where zod finds the `.describe()` text.
 */
function closed<S extends z.core.$ZodType>(schema: S): S {
    if (schema instanceof z.ZodObject) {
        const shape = Object.fromEntries(Object.entries(schema.def.shape).map(([key, value]) => [key, closed(value)]));
        return schema.clone({ ...schema.def, shape, catchall: z.never() }, { parent: true });
    }
    if (schema instanceof z.ZodArray) return schema.clone({ ...schema.def, element: closed(schema.def.element) }, { parent: true });
    if (schema instanceof z.ZodOptional) return schema.clone({ ...schema.def, innerType: closed(schema.def.innerType) }, { parent: true });
    if (schema instanceof z.ZodDefault) return schema.clone({ ...schema.def, innerType: closed(schema.def.innerType) }, { parent: true });
    return schema;
}

const READ_ONLY: ToolAnnotations = { readOnlyHint: true, openWorldHint: true };

/** A tool that returns one object and only reads. */
export function readTool<Input extends z.ZodObject>(
    spec: ToolSpec<Input> & { readonly run: (args: z.output<Input>, env: ReadEnv) => Promise<RecordOutput> },
): Tool {
    return {
        kind: 'record',
        name: spec.name,
        title: spec.title,
        description: spec.description,
        access: 'read',
        input: closed(spec.input),
        annotations: READ_ONLY,
        invoke: (args, env) => spec.run(args as z.output<Input>, { ps: env.ps, now: env.now }),
    };
}

/**
 * A tool that returns rows. `limit` and `cursor` are added to `filters` here, so every list
 * tool spells and documents them identically and no tool can forget them.
 */
export function listTool<Filters extends z.ZodObject>(spec: {
    readonly name: ToolName;
    readonly title: string;
    readonly description: string;
    readonly filters: Filters;
    readonly limit: { readonly default: number; readonly max: number };
    /**
     * Fills in arguments whose default depends on the clock, such as a date range that ends
     * today. A cursor then belongs to the resolved arguments, so it cannot continue a list
     * under a default that has moved on since.
     */
    readonly resolve?: (args: z.output<Filters>, nowMs: number) => z.output<Filters>;
    readonly run: (args: z.output<Filters>, page: PageRequest, env: ReadEnv) => Promise<ListOutput>;
}): Tool {
    const { default: fallback, max } = spec.limit;
    const input = closed(
        spec.filters.extend({
            limit: z.number().int().min(1).max(max).default(fallback).describe(`Rows to return. Default ${fallback}, max ${max}.`),
            cursor: z.string().optional().describe('next_cursor from the previous result. Keep every other argument unchanged.'),
        }),
    );
    return {
        kind: 'list',
        name: spec.name,
        title: spec.title,
        description: spec.description,
        access: 'read',
        input,
        annotations: READ_ONLY,
        resolve: (args, nowMs) => spec.resolve?.(args as z.output<Filters>, nowMs) ?? args,
        invoke: (args, page, env) => spec.run(args as z.output<Filters>, page, env),
    };
}

/** The only constructor that hands out a `PsWriter`. */
export function destructiveTool<Input extends z.ZodObject>(
    spec: ToolSpec<Input> & {
        /** Whether a repeat of a call with the same arguments leaves PerfectScale as the first call left it. */
        readonly idempotent: boolean;
        readonly run: (args: z.output<Input>, env: WriteEnv) => Promise<RecordOutput>;
    },
): Tool {
    return {
        kind: 'record',
        name: spec.name,
        title: spec.title,
        description: spec.description,
        access: 'destructive',
        input: closed(spec.input),
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: spec.idempotent, openWorldHint: true },
        invoke: (args, env) => spec.run(args as z.output<Input>, env),
    };
}

/**
 * Build a `RecordOutput`. `body` is what the server builds, and loses its `undefined` and `null`
 * values. `received` is a document from PerfectScale: its keys follow `body` and reach the
 * model with every key and value as received, because a `null` there can carry meaning.
 * `identity` is required, so every record tool states which keys the size budget must not drop.
 */
export function record(
    body: JsonObject,
    options: {
        readonly identity: readonly string[];
        readonly from?: Fetched<unknown>;
        readonly shed?: readonly string[];
        readonly received?: JsonObject;
    },
): RecordOutput {
    return {
        kind: 'record',
        body: { ...dropAbsent(body), ...options.received },
        shed: options.shed ?? [],
        identity: options.identity,
        asOfMs: options.from?.fetchedAtMs ?? null,
    };
}

/** The rows of an endpoint the API does not page, paged here, with the fetch time of the response they came from. */
export function unpaged<T>(items: readonly T[], page: PageRequest, from: Fetched<unknown>): Fetched<Page<T>> {
    return { value: paginate(items, page), fetchedAtMs: from.fetchedAtMs };
}

/** Build a `ListOutput` from a fetched page: project each item, carry total, anchors and fetch time. */
export function rows<T>(spec: {
    readonly head: JsonObject;
    readonly key: string;
    readonly fetched: Fetched<Page<T>>;
    readonly row: (item: T) => JsonObject;
}): ListOutput {
    const { value, fetchedAtMs } = spec.fetched;
    return {
        kind: 'list',
        head: dropAbsent(spec.head),
        key: spec.key,
        rows: value.items.map((item) => dropAbsent(spec.row(item))),
        total: value.total,
        at: value.at,
        after: value.after,
        asOfMs: fetchedAtMs,
    };
}
