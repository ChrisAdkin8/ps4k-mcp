/**
 * An endpoint is data: method, path template, the types of its query and body, how it pages,
 * and how its response is parsed. Domain files declare endpoints with `read`, `paged` and
 * `write`. The client executes them. Nothing else builds a URL or reads a response.
 *
 * Four decisions are encoded here so a domain file cannot get them wrong.
 * - `effect` is part of the type. `PsReader.read` accepts only `'read'` endpoints.
 * - Path parameters are derived from the path string, so a missing or misspelled one fails the build.
 * - The paging dialect is a value. Tools never name `page_size` or `pageToken`.
 * - `${method} ${path}` is the operation's identity. The coverage test compares it with
 *   `spec/operations.json`, so there is no second list of operations to keep in sync.
 */
import * as z from 'zod/v4';

import type { StatusMeanings } from '../failure.js';

/** A non-error response as the HTTP layer hands it over. `body` is parsed JSON, or `null` when there was none. */
export interface UpstreamResponse {
    readonly status: number;
    readonly body: unknown;
}

type ParamNames<Path extends string> = Path extends `${string}{${infer Name}}${infer Rest}` ? Name | ParamNames<Rest> : never;

/** `'/clusters/{clusterUid}/node-groups/{nodeGroupName}'` gives `{ clusterUid: string; nodeGroupName: string }`. The client percent-encodes each value. */
export type PathParams<Path extends string> = { readonly [Name in ParamNames<Path>]: string };

declare const TYPE: unique symbol;

/** Carries a TypeScript type through an object literal. Has no runtime content. */
export interface TypeOf<T> {
    readonly [TYPE]?: T;
}

/** `query: shape<{ period?: string }>()` declares what the endpoint accepts. Outbound values are built by typed code and not validated at run time. */
export function shape<T>(): TypeOf<T> {
    return {};
}

/** The three ways the API carries page size and page token. */
export const SNAKE_BODY = { carrier: 'body', size: 'page_size', token: 'page_token' } as const;
export const CAMEL_QUERY = { carrier: 'query', size: 'pageSize', token: 'pageToken' } as const;
export const CAMEL_BODY = { carrier: 'body', size: 'pageSize', token: 'pageToken' } as const;
export type PagingDialect = typeof SNAKE_BODY | typeof CAMEL_QUERY | typeof CAMEL_BODY;

/** One upstream page after parsing. Every dialect reduces to this. */
export interface UpstreamPage<Item, Extra> {
    readonly items: readonly Item[];
    readonly next: string | null;
    /** Only the alerts list reports a total. */
    readonly total: number | null;
    /** The rest of `meta` that a tool wants to show, for example the unevictable snapshot summary. */
    readonly extra: Extra;
}

interface EndpointBase<Path extends string, Query, Body> {
    readonly method: 'GET' | 'POST' | 'DELETE';
    readonly path: Path;
    /** Type-level only. Never set. */
    readonly types?: { readonly query: Query; readonly body: Body };
    /** What a status means on this endpoint, where that is not what it means on every endpoint. The client applies it. */
    readonly statuses?: StatusMeanings;
    /**
     * `false` for a request that carries the credentials themselves. The client sends it without
     * an access token, and never reads the body of its refusal, which may echo them.
     */
    readonly bearer?: false;
}

export interface ReadEndpoint<Path extends string, Query, Body, Out> extends EndpointBase<Path, Query, Body> {
    readonly effect: 'read';
    readonly paging: null;
    readonly parse: (response: UpstreamResponse) => Out;
}

export interface PagedEndpoint<Path extends string, Query, Body, Item, Extra> extends EndpointBase<Path, Query, Body> {
    readonly effect: 'read';
    readonly paging: PagingDialect;
    readonly maxPageSize: number;
    readonly parse: (response: UpstreamResponse) => UpstreamPage<Item, Extra>;
}

export interface WriteEndpoint<Path extends string, Query, Body, Out> extends EndpointBase<Path, Query, Body> {
    readonly effect: 'write';
    readonly paging: null;
    readonly parse: (response: UpstreamResponse) => Out;
}

export type AnyReadEndpoint = ReadEndpoint<string, unknown, unknown, unknown>;
export type AnyPagedEndpoint = PagedEndpoint<string, unknown, unknown, unknown, unknown>;
export type AnyWriteEndpoint = WriteEndpoint<string, unknown, unknown, unknown>;
export type AnyEndpoint = AnyReadEndpoint | AnyPagedEndpoint | AnyWriteEndpoint;

type Part<Key extends string, T> = [T] extends [undefined] ? unknown : { readonly [K in Key]: T };

/** What a caller passes to execute an endpoint: `{ path?, query?, body? }`, each present only if the endpoint declares it. */
export type InputOf<E> =
    E extends EndpointBase<infer Path, infer Query, infer Body>
        ? ([ParamNames<Path>] extends [never] ? unknown : { readonly path: PathParams<Path> }) & Part<'query', Query> & Part<'body', Body>
        : never;

export type OutputOf<E> = E extends { readonly parse: (response: UpstreamResponse) => infer Out } ? Out : never;
export type ItemOf<E> = E extends PagedEndpoint<string, unknown, unknown, infer Item, unknown> ? Item : never;
export type ExtraOf<E> = E extends PagedEndpoint<string, unknown, unknown, unknown, infer Extra> ? Extra : never;

export function read<Path extends string, Out, Query = undefined, Body = undefined>(spec: {
    readonly method: 'GET' | 'POST';
    readonly path: Path;
    readonly query?: TypeOf<Query>;
    readonly body?: TypeOf<Body>;
    readonly statuses?: StatusMeanings;
    readonly bearer?: false;
    readonly parse: (response: UpstreamResponse) => Out;
}): ReadEndpoint<Path, Query, Body, Out> {
    return { ...spec, effect: 'read', paging: null };
}

const DEFAULT_MAX_PAGE_SIZE = 500;

export function paged<Path extends string, Item, Extra, Query = undefined, Body = undefined>(spec: {
    readonly method: 'GET' | 'POST';
    readonly path: Path;
    readonly dialect: PagingDialect;
    /** Largest page the API accepts. `readPage` clamps to it. Default 500. */
    readonly maxPageSize?: number;
    /** Declared without the size and token fields. `readPage` adds them where the dialect says. */
    readonly query?: TypeOf<Query>;
    readonly body?: TypeOf<Body>;
    readonly statuses?: StatusMeanings;
    readonly parse: (response: UpstreamResponse) => UpstreamPage<Item, Extra>;
}): PagedEndpoint<Path, Query, Body, Item, Extra> {
    return { ...spec, effect: 'read', paging: spec.dialect, maxPageSize: spec.maxPageSize ?? DEFAULT_MAX_PAGE_SIZE };
}

export function write<Path extends string, Out, Query = undefined, Body = undefined>(spec: {
    readonly method: 'DELETE' | 'POST';
    readonly path: Path;
    readonly query?: TypeOf<Query>;
    readonly body?: TypeOf<Body>;
    readonly statuses?: StatusMeanings;
    readonly parse: (response: UpstreamResponse) => Out;
}): WriteEndpoint<Path, Query, Body, Out> {
    return { ...spec, effect: 'write', paging: null };
}

/** `'GET /clusters/{cluster_uid}'`. The key the coverage test and log lines use. */
export function operationOf(endpoint: Pick<AnyEndpoint, 'method' | 'path'>): string {
    return `${endpoint.method} ${endpoint.path}`;
}

/*
 * Response parsers. Each validates only what the server reads and fails with kind
 * `unexpected_response` (JSON path, no payload) when the body does not fit.
 * Schemas are lenient on purpose: `z.looseObject`, `.nullish()`, `.catch()`. The vendored
 * OpenAPI fragments disagree with each other, so a strict schema would turn a harmless
 * upstream change into a failed tool call.
 */

/**
 * Thrown by a parser when a 2xx body does not fit. The client turns it into kind
 * `unexpected_response` with the operation name, which a parser does not know.
 */
export class WireMismatch extends Error {
    readonly where: string;

    constructor(where: string) {
        super(`unexpected response at ${where}`);
        this.name = 'WireMismatch';
        this.where = where;
    }
}

function pathOf(path: readonly PropertyKey[]): string {
    return path.reduce<string>((out, key) => (typeof key === 'number' ? `${out}[${key}]` : `${out}.${String(key)}`), '$');
}

/** Parse leniently with `schema`, or throw `WireMismatch` naming the first failing JSON path. */
export function parseWire<S extends z.ZodType>(schema: S, value: unknown): z.output<S> {
    const result = schema.safeParse(value);
    if (result.success) return result.data;
    throw new WireMismatch(pathOf(result.error.issues[0]?.path ?? []));
}

/**
 * A number the model reads as a measurement: a cost, a usage figure, a count. `null` when the
 * field is absent or is not a number. Never 0, which reads as a real value, so a field that
 * upstream renames must not turn into a silent $0.
 */
export const measurement = z.number().nullable().catch(null);

/**
 * `Money` arrives as `{ amount: "12.50", currency }` or with a numeric amount. Read as a number.
 * A string counts only when it is a plain decimal, because `Number` reads a blank string as 0
 * and `0x10` as 16. Any other string leaves the amount missing, as an absent one is.
 *
 * The server tells the model that money is USD, so any other currency fails the response. It
 * is thrown and not reported as an issue, because callers wrap an optional amount in
 * `.catch(null)`, which would turn an issue into a missing value. An absent currency is accepted.
 */
export const money = z
    .looseObject({ amount: z.union([z.number(), z.string().regex(/^-?\d+(\.\d+)?$/)]), currency: z.unknown().optional() })
    .transform(({ amount, currency }) => {
        if (currency !== undefined && currency !== null && currency !== 'USD') throw new WireMismatch('$..currency');
        return typeof amount === 'number' ? amount : Number(amount);
    })
    .pipe(z.number().refine(Number.isFinite));

/**
 * A document passed through to the model as received. Every value in it is JSON, so it reaches a
 * result without a cast. Intersect it with a `z.looseObject` of the fields the server needs.
 */
export const jsonDocument = z.record(z.string(), z.json());

/** A list whose malformed elements are dropped rather than failing the whole response. Reports how many were dropped. */
export function lenientArray<S extends z.ZodType>(item: S) {
    return z.array(z.unknown()).transform((values) => {
        const items: z.output<S>[] = [];
        let dropped = 0;
        for (const value of values) {
            const parsed = item.safeParse(value);
            if (parsed.success) items.push(parsed.data);
            else dropped += 1;
        }
        return { items, dropped };
    });
}

/** `{ data: T }`. */
export function dataOf<S extends z.ZodType>(schema: S): (response: UpstreamResponse) => z.output<S> {
    const envelope = z.looseObject({ data: schema });
    return (response) => parseWire(envelope, response.body).data as z.output<S>;
}

/** The body itself is `T`. */
export function bodyOf<S extends z.ZodType>(schema: S): (response: UpstreamResponse) => z.output<S> {
    return (response) => parseWire(schema, response.body);
}

const metaSchema = z
    .looseObject({
        pagination: z
            .looseObject({
                next: z.string().min(1).nullish().catch(null),
                total: z.number().int().nullish().catch(null),
            })
            .nullish()
            .catch(null),
    })
    .nullish()
    .transform((meta) => meta ?? { pagination: null });

/**
 * `{ data: T[], meta: { pagination: { next, total? }, ...extra } }`.
 * Reads `next` and `total` only, which every paging dialect names the same way.
 */
export function pageOf<S extends z.ZodType>(item: S): (response: UpstreamResponse) => UpstreamPage<z.output<S>, undefined>;
export function pageOf<S extends z.ZodType, X extends z.ZodType>(
    item: S,
    extra: X,
): (response: UpstreamResponse) => UpstreamPage<z.output<S>, z.output<X>>;
export function pageOf(item: z.ZodType, extra?: z.ZodType): (response: UpstreamResponse) => UpstreamPage<unknown, unknown> {
    const envelope = z.looseObject({ data: z.array(item), meta: z.unknown() });
    return (response) => {
        const { data, meta } = parseWire(envelope, response.body);
        const { pagination } = parseWire(metaSchema, meta);
        return {
            items: data,
            next: pagination?.next ?? null,
            total: pagination?.total ?? null,
            extra: extra === undefined ? undefined : parseWire(extra, meta ?? {}),
        };
    };
}

/** For responses without a body. */
export function noBody(response: UpstreamResponse): void {
    void response;
}
