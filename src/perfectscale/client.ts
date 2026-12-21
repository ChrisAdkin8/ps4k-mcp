/**
 * The PerfectScale client. The deep module of this server.
 *
 * Public surface: `read`, `readPage`, `write`, `budget`.
 * Hidden behind it: the access-token lifecycle, the 10 requests per minute budget, the response
 * cache and in-flight de-duplication, URL and body construction for three paging dialects,
 * timeouts, the three error-body dialects, and registering every token with the redactor.
 *
 * One instance exists per process. `createApp` builds it once, outside the per-request MCP
 * factory, because the token, the cache and the budget must outlive a request. All three belong
 * to the PerfectScale credential, so sharing them between MCP sessions is the correct scope.
 */
import * as z from 'zod/v4';

import { type Policy, Secret, type Upstream } from '../config.js';
import { fail, failureFromUpstream } from '../failure.js';
import type { Logger, Redactor } from '../log.js';
import type { Page, PageRequest } from '../paging.js';
import {
    type AnyEndpoint,
    type AnyPagedEndpoint,
    type AnyReadEndpoint,
    type AnyWriteEndpoint,
    type ExtraOf,
    type InputOf,
    type ItemOf,
    operationOf,
    type OutputOf,
    parseWire,
    type UpstreamPage,
    type UpstreamResponse,
    WireMismatch,
} from './endpoint.js';
import { admit, type Budget, type BudgetView, initialBudget, observe, parseRateHeaders, viewBudget } from './rate.js';

/** Time is injected so tests run the rate window, token expiry and cache expiry without waiting. */
export interface Clock {
    now(): number;
    sleep(ms: number): Promise<void>;
}

export interface Fetched<T> {
    readonly value: T;
    /** When the upstream response this value was parsed from arrived. Older than "now" on a cache hit. */
    readonly fetchedAtMs: number;
}

export type PageOf<E> = Page<ItemOf<E>> & { readonly extra: ExtraOf<E> };

/** What a read tool is given. It cannot execute a write endpoint. */
export interface PsReader {
    /** Execute a read endpoint. Served from cache within the TTL. */
    read<E extends AnyReadEndpoint>(endpoint: E, input: InputOf<E>): Promise<Fetched<OutputOf<E>>>;

    /**
     * Execute a paged read endpoint for the position in `page`.
     * Sends `page.limit` (clamped to the endpoint's maximum) as the upstream page size and
     * `page.at.token` as the upstream page token, then drops the first `page.at.offset` items.
     * The same upstream page is a cache hit, which is what makes a mid-page resume free.
     */
    readPage<E extends AnyPagedEndpoint>(endpoint: E, input: InputOf<E>, page: PageRequest): Promise<Fetched<PageOf<E>>>;
}

/** What a destructive tool is given. */
export interface PsWriter extends PsReader {
    /** Execute a write endpoint. Never cached, never retried after it was sent. Clears the whole read cache once the request was sent, whatever the outcome. */
    write<E extends AnyWriteEndpoint>(endpoint: E, input: InputOf<E>): Promise<OutputOf<E>>;
}

export interface PerfectScaleDeps {
    readonly upstream: Upstream;
    readonly policy: Policy;
    readonly fetch: typeof fetch;
    readonly clock: Clock;
    readonly log: Logger;
    readonly redactor: Redactor;
}

/** The one operation that is not an `Endpoint`, because only this module calls it. The coverage test adds it to the endpoint set. */
export const AUTH_OPERATION = 'POST /auth/public_auth';
const AUTH_PATH = '/auth/public_auth';

/** A token is replaced this long before upstream says it expires. */
const TOKEN_MARGIN_MS = 30_000;

const tokenSchema = z.looseObject({ access_token: z.string().min(1), expires_in: z.number().positive().catch(3600) });

/** The loose runtime view of `InputOf<E>`. The generic signatures above keep callers precise. */
interface Input {
    readonly path?: Readonly<Record<string, string>>;
    readonly query?: Readonly<Record<string, unknown>>;
    readonly body?: Readonly<Record<string, unknown>>;
}

interface Outbound {
    readonly operation: string;
    readonly method: string;
    readonly url: URL;
    readonly body: string | null;
    readonly effect: 'read' | 'write';
}

interface CacheEntry {
    readonly promise: Promise<Fetched<unknown>>;
    readonly expiresAtMs: number;
}

/** One answered request: its status, its parsed body, and what a 429 said about waiting. */
interface Exchanged {
    readonly status: number;
    readonly body: unknown;
    readonly retryAfterMs: number | null;
}

type TokenState =
    | { readonly kind: 'none' }
    | { readonly kind: 'pending'; readonly promise: Promise<Secret> }
    | { readonly kind: 'ready'; readonly token: Secret; readonly expiresAtMs: number };

function sortedEntries(record: Readonly<Record<string, unknown>> | undefined): [string, unknown][] {
    return Object.entries(record ?? {})
        .filter(([, value]) => value !== undefined)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

async function readBody(response: Response): Promise<unknown> {
    const text = await response.text();
    if (text === '') return null;
    try {
        return JSON.parse(text) as unknown;
    } catch {
        return null;
    }
}

export class PerfectScale implements PsWriter {
    readonly #deps: PerfectScaleDeps;
    readonly #cache = new Map<string, CacheEntry>();
    #budget: Budget;
    #token: TokenState = { kind: 'none' };

    constructor(deps: PerfectScaleDeps) {
        this.#deps = deps;
        this.#budget = initialBudget(deps.clock.now());
    }

    read<E extends AnyReadEndpoint>(endpoint: E, input: InputOf<E>): Promise<Fetched<OutputOf<E>>> {
        return this.#cached(endpoint, input as Input) as Promise<Fetched<OutputOf<E>>>;
    }

    async readPage<E extends AnyPagedEndpoint>(endpoint: E, input: InputOf<E>, page: PageRequest): Promise<Fetched<PageOf<E>>> {
        const { paging } = endpoint;
        const size = Math.min(page.limit, endpoint.maxPageSize);
        const placed = { [paging.size]: size, [paging.token]: page.at.token ?? undefined };
        const base = input as Input;
        const withPaging: Input =
            paging.carrier === 'query' ? { ...base, query: { ...base.query, ...placed } } : { ...base, body: { ...base.body, ...placed } };
        const fetched = (await this.#cached(endpoint, withPaging)) as Fetched<UpstreamPage<ItemOf<E>, ExtraOf<E>>>;
        const upstream = fetched.value;
        const value: PageOf<E> = {
            items: upstream.items.slice(page.at.offset),
            total: upstream.total,
            at: page.at,
            after: upstream.next === null ? null : { token: upstream.next, offset: 0 },
            extra: upstream.extra,
        };
        return { value, fetchedAtMs: fetched.fetchedAtMs };
    }

    async write<E extends AnyWriteEndpoint>(endpoint: E, input: InputOf<E>): Promise<OutputOf<E>> {
        const response = await this.#send(this.#outbound(endpoint, input as Input));
        return this.#parse(endpoint, response) as OutputOf<E>;
    }

    /** Snapshot for `meta.api_budget`. */
    budget(): BudgetView {
        return viewBudget(this.#budget, this.#deps.clock.now());
    }

    #cached(endpoint: AnyReadEndpoint | AnyPagedEndpoint, input: Input): Promise<Fetched<unknown>> {
        const outbound = this.#outbound(endpoint, input);
        const key = `${outbound.method} ${outbound.url.href}#${outbound.body ?? ''}`;
        const now = this.#deps.clock.now();
        const hit = this.#cache.get(key);
        if (hit !== undefined && now < hit.expiresAtMs) {
            this.#cache.delete(key);
            this.#cache.set(key, hit);
            return hit.promise;
        }

        // Stored before it settles, so identical concurrent calls share one request.
        const promise = this.#send(outbound).then((response) => {
            if (response.status !== 200 && this.#cache.get(key)?.promise === promise) this.#cache.delete(key);
            return { value: this.#parse(endpoint, response), fetchedAtMs: this.#deps.clock.now() };
        });
        this.#cache.set(key, { promise, expiresAtMs: now + this.#deps.policy.cacheTtlMs });
        promise.catch(() => {
            if (this.#cache.get(key)?.promise === promise) this.#cache.delete(key);
        });
        for (const oldest of this.#cache.keys()) {
            if (this.#cache.size <= this.#deps.policy.cacheEntries) break;
            this.#cache.delete(oldest);
        }
        return promise;
    }

    #parse(endpoint: AnyEndpoint, response: UpstreamResponse): unknown {
        try {
            return endpoint.parse(response);
        } catch (error) {
            if (error instanceof WireMismatch) fail({ kind: 'unexpected_response', operation: operationOf(endpoint), where: error.where });
            throw error;
        }
    }

    #outbound(endpoint: AnyEndpoint, input: Input): Outbound {
        const path = endpoint.path.replace(/\{([^}]+)\}/g, (_match, name: string) => encodeURIComponent(input.path?.[name] ?? ''));
        const url = new URL(this.#deps.upstream.baseUrl.href.replace(/\/+$/, '') + path);
        for (const [name, value] of sortedEntries(input.query)) url.searchParams.set(name, String(value));
        const body = input.body === undefined ? null : JSON.stringify(Object.fromEntries(sortedEntries(input.body)));
        return { operation: operationOf(endpoint), method: endpoint.method, url, body, effect: endpoint.effect };
    }

    /** The only place a data request leaves the process. */
    async #send(outbound: Outbound): Promise<UpstreamResponse> {
        let refreshed = false;
        let waitedOn429 = false;
        for (;;) {
            const token = await this.#currentToken();
            const response = await this.#exchange(outbound, { authorization: `Bearer ${token.reveal()}` });
            if (response.status >= 200 && response.status < 300) return { status: response.status, body: response.body };
            if (response.status === 401 && !refreshed) {
                refreshed = true;
                if (this.#token.kind === 'ready' && this.#token.token === token) this.#token = { kind: 'none' };
                continue;
            }
            if (response.status === 429 && !waitedOn429 && response.retryAfterMs !== null && response.retryAfterMs <= this.#deps.policy.maxWaitMs) {
                waitedOn429 = true;
                continue;
            }
            const retryAfterSeconds = response.retryAfterMs === null ? null : Math.ceil(response.retryAfterMs / 1000);
            fail(failureFromUpstream({ effect: outbound.effect, status: response.status, body: response.body, retryAfterSeconds }));
        }
    }

    /**
     * Admit one request against the budget, then send it.
     * Admission is decided and reserved synchronously, so concurrent calls cannot both take the last slot.
     */
    async #exchange(outbound: Outbound, headers: Readonly<Record<string, string>>): Promise<Exchanged> {
        const { clock, policy, log } = this.#deps;
        for (;;) {
            const admission = admit(this.#budget, clock.now(), policy.maxWaitMs);
            if (admission.kind === 'send') {
                this.#budget = admission.budget;
                break;
            }
            if (admission.kind === 'reject') fail({ kind: 'rate_limited', retryInSeconds: admission.retryInSeconds });
            log('info', 'rate_wait', { operation: outbound.operation, ms: admission.ms });
            await clock.sleep(admission.ms);
        }
        try {
            return await this.#transmit(outbound, headers);
        } finally {
            // A write that left the process may have taken effect even when its answer is an error or never arrives.
            if (outbound.effect === 'write') this.#cache.clear();
        }
    }

    /** Put one admitted request on the wire, fold its rate headers into the budget, and read its body. */
    async #transmit(outbound: Outbound, headers: Readonly<Record<string, string>>): Promise<Exchanged> {
        const { clock, policy, log } = this.#deps;
        const started = clock.now();
        let response: Response;
        try {
            response = await this.#deps.fetch(outbound.url, {
                method: outbound.method,
                headers: { accept: 'application/json', ...(outbound.body === null ? {} : { 'content-type': 'application/json' }), ...headers },
                ...(outbound.body === null ? {} : { body: outbound.body }),
                signal: AbortSignal.timeout(policy.requestTimeoutMs),
            });
        } catch (error) {
            log('warn', 'upstream_unreachable', { operation: outbound.operation, error: error instanceof Error ? error.name : 'unknown' });
            return fail({ kind: 'unavailable', status: null, retryable: true });
        }
        const now = clock.now();
        const rate = parseRateHeaders((name) => response.headers.get(name), now);
        this.#budget = observe(this.#budget, rate, now);
        let body: unknown;
        try {
            body = await readBody(response);
        } catch (error) {
            log('warn', 'upstream_body_failed', {
                operation: outbound.operation,
                status: response.status,
                error: error instanceof Error ? error.name : 'unknown',
            });
            return fail({ kind: 'unavailable', status: null, retryable: true });
        }
        log('info', 'upstream', {
            operation: outbound.operation,
            status: response.status,
            ms: now - started,
            remaining: this.#budget.remaining,
        });
        return { status: response.status, body, retryAfterMs: rate.retryAfterMs };
    }

    /** Single flight: a burst of tool calls costs one auth request. */
    #currentToken(): Promise<Secret> {
        const state = this.#token;
        if (state.kind === 'ready' && this.#deps.clock.now() < state.expiresAtMs - TOKEN_MARGIN_MS) return Promise.resolve(state.token);
        if (state.kind === 'pending') return state.promise;
        const promise = this.#authenticate().then(
            (issued) => {
                this.#token = { kind: 'ready', ...issued };
                return issued.token;
            },
            (error: unknown) => {
                this.#token = { kind: 'none' };
                throw error;
            },
        );
        this.#token = { kind: 'pending', promise };
        return promise;
    }

    async #authenticate(): Promise<{ token: Secret; expiresAtMs: number }> {
        const { upstream } = this.#deps;
        const outbound: Outbound = {
            operation: AUTH_OPERATION,
            method: 'POST',
            url: new URL(upstream.baseUrl.href.replace(/\/+$/, '') + AUTH_PATH),
            body: JSON.stringify({ client_id: upstream.clientId, client_secret: upstream.clientSecret.reveal() }),
            effect: 'read',
        };
        let waitedOn429 = false;
        for (;;) {
            const response = await this.#exchange(outbound, {});
            if (response.status === 200) {
                let parsed: z.output<typeof tokenSchema>;
                try {
                    parsed = parseWire(tokenSchema, response.body);
                } catch (error) {
                    if (error instanceof WireMismatch) fail({ kind: 'unexpected_response', operation: AUTH_OPERATION, where: error.where });
                    throw error;
                }
                const token = new Secret(parsed.access_token);
                this.#deps.redactor.add(token);
                return { token, expiresAtMs: this.#deps.clock.now() + parsed.expires_in * 1000 };
            }
            // The body of a refused auth call is discarded unread: it may echo what was sent.
            if (response.status === 400 || response.status === 401) fail({ kind: 'credentials_rejected' });
            if (response.status === 403) fail({ kind: 'forbidden', effect: 'read' });
            if (response.status === 429 && !waitedOn429 && response.retryAfterMs !== null && response.retryAfterMs <= this.#deps.policy.maxWaitMs) {
                waitedOn429 = true;
                continue;
            }
            if (response.status === 429) fail({ kind: 'rate_limited', retryInSeconds: Math.ceil((response.retryAfterMs ?? 60_000) / 1000) });
            fail({ kind: 'unavailable', status: response.status, retryable: response.status >= 500 });
        }
    }
}
