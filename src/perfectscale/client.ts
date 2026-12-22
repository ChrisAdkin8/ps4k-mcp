/**
 * The PerfectScale client. The deep module of this server.
 *
 * Public surface: `read`, `readPage`, `write`, `forCall`, `budget`.
 * Hidden behind it: the access-token lifecycle, the per-minute request budget, the response
 * cache and in-flight de-duplication, URL and body construction for three paging dialects,
 * timeouts, the three error-body dialects, and registering every token with the redactor.
 *
 * One instance exists per process. `createApp` builds it once, outside the per-request MCP
 * factory, because the token, the cache and the budget must outlive a request. All three belong
 * to the PerfectScale credential, so sharing them between MCP sessions is the correct scope.
 */
import * as z from 'zod/v4';

import { type Policy, Secret, type Upstream } from '../config.js';
import { fail, failureFromUpstream, type StatusMeanings, ToolError } from '../failure.js';
import type { Logger, Redactor } from '../log.js';
import type { Page, PageRequest } from '../paging.js';
import {
    type AnyEndpoint,
    type AnyPagedEndpoint,
    type AnyReadEndpoint,
    type AnyWriteEndpoint,
    dataOf,
    type ExtraOf,
    type InputOf,
    type ItemOf,
    operationOf,
    type OutputOf,
    read,
    shape,
    type UpstreamPage,
    WireMismatch,
} from './endpoint.js';
import { admit, type Budget, type BudgetView, initialBudget, observe, parseRateHeaders, type RateHeaders, viewBudget } from './rate.js';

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
    /**
     * Execute a write endpoint. Never cached. Sent again only after a 401 or a 429, which mean
     * PerfectScale refused it without acting on it. Clears the whole read cache once the request
     * was sent, whatever the outcome.
     */
    write<E extends AnyWriteEndpoint>(endpoint: E, input: InputOf<E>): Promise<OutputOf<E>>;
}

/** The client as one tool call uses it. */
export interface PsCall extends PsWriter {
    /** Requests this call has put on the wire so far, auth included. A request that another call started and this one only waited for is not counted. */
    requestsSent(): number;
}

/** What one tool call may still wait, when it must end, and what it has sent. */
interface CallState {
    /** Every wait of the call for the rate budget ends by this time. */
    readonly waitUntilMs: number;
    /** The call ends by this time, waits and requests together. A request still open then is cut off. */
    readonly deadlineMs: number;
    sent: number;
}

/**
 * A failure of a request that another call started, which this call should not inherit: that call
 * stopped at its own wait limit or its own deadline, and this call may have time left. The other
 * call may have sent the request first, for example when PerfectScale answered it 429 and the
 * retry did not fit, so trying again can cost one request. Only one joiner sends it: the first to
 * try again starts a new shared request, and the others join that one.
 */
function isOwnersLimit(error: unknown): boolean {
    return error instanceof ToolError && (error.failure.kind === 'rate_limited' || error.failure.kind === 'timed_out');
}

export interface PerfectScaleDeps {
    readonly upstream: Upstream;
    readonly policy: Policy;
    readonly fetch: typeof fetch;
    readonly clock: Clock;
    readonly log: Logger;
    readonly redactor: Redactor;
}

/** A request is not sent, and a rate wait does not end, later than this before the call's deadline. */
const SEND_RESERVE_MS = 5_000;

/** A token is replaced this long before upstream says it expires. */
const TOKEN_MARGIN_MS = 30_000;

/**
 * Only this module calls it, so it is not among the domains' endpoints. It carries the client
 * secret and no access token. A 400 means the credentials, as a 401 does on every endpoint.
 * Nothing it sends is an argument of the tool call, so the two statuses that blame an argument
 * are plain failures here.
 */
const authEndpoint = read({
    method: 'POST',
    path: '/auth/public_auth',
    bearer: false,
    body: shape<{ client_id: string; client_secret: string }>(),
    statuses: {
        400: () => ({ kind: 'credentials_rejected' }),
        404: () => ({ kind: 'unavailable', status: 404, retryable: false }),
        422: () => ({ kind: 'unavailable', status: 422, retryable: false }),
    },
    parse: dataOf(z.looseObject({ access_token: z.string().min(1), expires_in: z.number().positive().catch(3600) })),
});

/** The coverage test adds it to the domains' endpoints. */
export const AUTH_OPERATION = operationOf(authEndpoint);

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
    readonly statuses: StatusMeanings;
    readonly bearer: boolean;
}

interface CacheEntry {
    readonly promise: Promise<Fetched<unknown>>;
    readonly expiresAtMs: number;
    /** The call that sent the request. */
    readonly owner: CallState;
}

/** An answer as `#transmit` hands it over. `body` is parsed JSON, or `null` when there was none. */
interface UpstreamResponse {
    readonly status: number;
    readonly body: unknown;
}

const NO_RATE_HEADERS: RateHeaders = { limit: null, remaining: null, reset: null, retryAfterMs: null };

/** The statuses `fetch` would follow. */
const REDIRECTS: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);

type TokenState =
    | { readonly kind: 'none' }
    | { readonly kind: 'pending'; readonly promise: Promise<Secret>; readonly owner: CallState }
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
    /**
     * Tokens that were replaced and have not expired. A request sent with one can still be
     * answered, and the answer can echo it, so the redactor keeps it until it has expired.
     */
    #replaced: { readonly token: Secret; readonly expiresAtMs: number }[] = [];
    /** PerfectScale refused the configured credentials, and has not accepted them since. */
    #credentialsRejected = false;

    constructor(deps: PerfectScaleDeps) {
        this.#deps = deps;
        this.#budget = initialBudget(deps.clock.now());
    }

    read<E extends AnyReadEndpoint>(endpoint: E, input: InputOf<E>): Promise<Fetched<OutputOf<E>>> {
        return this.forCall().read(endpoint, input);
    }

    readPage<E extends AnyPagedEndpoint>(endpoint: E, input: InputOf<E>, page: PageRequest): Promise<Fetched<PageOf<E>>> {
        return this.forCall().readPage(endpoint, input, page);
    }

    write<E extends AnyWriteEndpoint>(endpoint: E, input: InputOf<E>): Promise<OutputOf<E>> {
        return this.forCall().write(endpoint, input);
    }

    /**
     * The client as one tool call uses it. Every wait of that call, for the rate window or after
     * a 429, has to end within `maxWaitMs` of now. The call therefore waits at most that long in
     * total, however many requests it makes. The call as a whole, its waits and its requests
     * together, ends within `callTimeoutMs` of now.
     */
    forCall(): PsCall {
        const now = this.#deps.clock.now();
        const call: CallState = { waitUntilMs: now + this.#deps.policy.maxWaitMs, deadlineMs: now + this.#deps.policy.callTimeoutMs, sent: 0 };
        return {
            read: <E extends AnyReadEndpoint>(endpoint: E, input: InputOf<E>) => this.#cached(endpoint, input as Input, call) as Promise<Fetched<OutputOf<E>>>,
            readPage: <E extends AnyPagedEndpoint>(endpoint: E, input: InputOf<E>, page: PageRequest) => this.#readPage(endpoint, input, page, call),
            write: async <E extends AnyWriteEndpoint>(endpoint: E, input: InputOf<E>) => {
                const response = await this.#send(this.#outbound(endpoint, input as Input), call);
                return this.#parse(endpoint, response.body) as OutputOf<E>;
            },
            requestsSent: () => call.sent,
        };
    }

    /** Whether PerfectScale refused the configured credentials the last time it judged them. `false` until it has. */
    credentialsRejected(): boolean {
        return this.#credentialsRejected;
    }

    /** Snapshot for `meta.api_budget`. */
    budget(): BudgetView {
        return viewBudget(this.#budget, this.#deps.clock.now());
    }

    async #readPage<E extends AnyPagedEndpoint>(endpoint: E, input: InputOf<E>, page: PageRequest, call: CallState): Promise<Fetched<PageOf<E>>> {
        const { paging } = endpoint;
        const size = Math.min(page.limit, endpoint.maxPageSize);
        const placed = { [paging.size]: size, [paging.token]: page.at.token ?? undefined };
        const base = input as Input;
        const withPaging: Input =
            paging.carrier === 'query' ? { ...base, query: { ...base.query, ...placed } } : { ...base, body: { ...base.body, ...placed } };
        const fetched = (await this.#cached(endpoint, withPaging, call)) as Fetched<UpstreamPage<ItemOf<E>, ExtraOf<E>>>;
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

    #cached(endpoint: AnyReadEndpoint | AnyPagedEndpoint, input: Input, call: CallState): Promise<Fetched<unknown>> {
        const outbound = this.#outbound(endpoint, input);
        const key = `${outbound.method} ${outbound.url.href}#${outbound.body ?? ''}`;
        const now = this.#deps.clock.now();
        const hit = this.#cache.get(key);
        if (hit !== undefined && now < hit.expiresAtMs) {
            this.#cache.delete(key);
            this.#cache.set(key, hit);
            if (hit.owner === call) return hit.promise;
            // The entry is gone by the time a retry runs, so the call sends the request itself, or joins a newer one.
            return this.#join(hit.promise, call, () => this.#cached(endpoint, input, call));
        }

        // Stored before it settles, so identical concurrent calls share one request.
        const promise = this.#send(outbound, call).then((response) => {
            if (response.status !== 200 && this.#cache.get(key)?.promise === promise) this.#cache.delete(key);
            return { value: this.#parse(endpoint, response.body), fetchedAtMs: this.#deps.clock.now() };
        });
        this.#cache.set(key, { promise, expiresAtMs: now + this.#deps.policy.cacheTtlMs, owner: call });
        promise.catch(() => {
            if (this.#cache.get(key)?.promise === promise) this.#cache.delete(key);
        });
        for (const oldest of this.#cache.keys()) {
            if (this.#cache.size <= this.#deps.policy.cacheEntries) break;
            this.#cache.delete(oldest);
        }
        return promise;
    }

    #parse<Out>(endpoint: Pick<AnyEndpoint, 'method' | 'path'> & { readonly parse: (body: unknown) => Out }, body: unknown): Out {
        try {
            return endpoint.parse(body);
        } catch (error) {
            if (error instanceof WireMismatch) fail({ kind: 'unexpected_response', operation: operationOf(endpoint), where: error.where });
            throw error;
        }
    }

    #outbound(endpoint: AnyEndpoint, input: Input): Outbound {
        const path = endpoint.path.replace(/\{([^}]+)\}/g, (_match, name: string) => {
            const value = input.path?.[name] ?? '';
            // Percent-encoding leaves these two as they are, and a URL resolves them as directory steps, which is another operation.
            if (value === '.' || value === '..') {
                fail({
                    kind: 'usage',
                    message: `${JSON.stringify(value)} is not an id PerfectScale can address. Pass an id exactly as a list tool returned it.`,
                });
            }
            return encodeURIComponent(value);
        });
        const url = new URL(this.#deps.upstream.baseUrl.href.replace(/\/+$/, '') + path);
        for (const [name, value] of sortedEntries(input.query)) url.searchParams.set(name, String(value));
        const body = input.body === undefined ? null : JSON.stringify(Object.fromEntries(sortedEntries(input.body)));
        return {
            operation: operationOf(endpoint),
            method: endpoint.method,
            url,
            body,
            effect: endpoint.effect,
            statuses: endpoint.statuses ?? {},
            bearer: endpoint.bearer ?? true,
        };
    }

    /**
     * Send one request and return its answer: a 2xx that the endpoint does not declare as a
     * failure. A request that carries the access token is retried once with a fresh one after a
     * 401. A 429 is retried once when the budget reopens before the call's deadline. Any other
     * answer fails, with the failure that `failureFromUpstream` gives its status.
     */
    async #send(outbound: Outbound, call: CallState): Promise<UpstreamResponse> {
        let refreshed = false;
        let retriedAfter429 = false;
        for (;;) {
            const token = outbound.bearer ? await this.#currentToken(call) : null;
            const response = await this.#exchange(outbound, token === null ? {} : { authorization: `Bearer ${token.reveal()}` }, call);
            if (response.status >= 200 && response.status < 300 && outbound.statuses[response.status] === undefined) return response;
            if (response.status === 401 && token !== null && !refreshed) {
                refreshed = true;
                if (this.#token.kind === 'ready' && this.#token.token === token) {
                    this.#replaced.push(this.#token);
                    this.#token = { kind: 'none' };
                }
                continue;
            }
            if (response.status === 429 && !retriedAfter429 && this.#reopensBy(this.#waitLimit(call))) {
                retriedAfter429 = true;
                continue;
            }
            const failure = failureFromUpstream(
                {
                    effect: outbound.effect,
                    status: response.status,
                    // A request without the access token carried the credentials. Its refusal may echo them, so its body is not read.
                    body: outbound.bearer ? response.body : null,
                    retryAfterSeconds: this.budget().resets_in_s,
                    statuses: outbound.statuses,
                },
                this.#deps.redactor.scrub,
            );
            // Only the auth endpoint judges the client id and secret. A data endpoint that refuses a fresh token says nothing about them.
            if (failure.kind === 'credentials_rejected' && !outbound.bearer) this.#credentialsRejected = true;
            fail(failure);
        }
    }

    /** Time a request must still have before the deadline to be sent: 5 s, or half the call time when that is shorter. */
    #sendReserveMs(): number {
        return Math.min(SEND_RESERVE_MS, this.#deps.policy.callTimeoutMs / 2);
    }

    /** The time by which a wait of the call for the rate budget must end, so the request after it still has its reserve. */
    #waitLimit(call: CallState): number {
        return Math.min(call.waitUntilMs, call.deadlineMs - this.#sendReserveMs());
    }

    /**
     * Wait for a request that another call started, within this call's own deadline. When that call
     * stopped at its own limit, `retry` tries again on this call's account.
     */
    #join<T>(shared: Promise<T>, call: CallState, retry: () => Promise<T>): Promise<T> {
        const joined = shared.catch((error: unknown) => {
            if (isOwnersLimit(error)) return retry();
            throw error;
        });
        return this.#withinDeadline(joined, call);
    }

    /**
     * `promise`, or `timed_out` at the call's deadline, whichever comes first. The timer runs in real
     * time, as the abort signal of a request does. Nothing this call sent is cut off here: the
     * request belongs to another call, which keeps waiting for it.
     */
    #withinDeadline<T>(promise: Promise<T>, call: CallState): Promise<T> {
        const left = call.deadlineMs - this.#deps.clock.now();
        const expired = (): ToolError => new ToolError({ kind: 'timed_out', sent: false, effect: 'read' });
        if (left <= 0) return Promise.reject(expired());
        // A rejection that arrives after the deadline won the race must not go unhandled.
        promise.catch(() => undefined);
        let timer: NodeJS.Timeout | undefined;
        const deadline = new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => reject(expired()), left);
            timer.unref();
        });
        return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
    }

    /** After a 429 closed the budget: whether it admits a request again before `waitUntilMs`. */
    #reopensBy(waitUntilMs: number): boolean {
        const now = this.#deps.clock.now();
        return admit(this.#budget, now, Math.max(0, waitUntilMs - now)).kind !== 'reject';
    }

    /**
     * Admit one request against the budget, then send it.
     * Admission is decided and reserved synchronously, so concurrent calls cannot both take the last slot.
     */
    async #exchange(outbound: Outbound, headers: Readonly<Record<string, string>>, call: CallState): Promise<UpstreamResponse> {
        const { clock, log } = this.#deps;
        let window: number;
        for (;;) {
            const now = clock.now();
            // A request is sent only with time left to answer, so a call never sends a change it will almost surely abandon.
            if (call.deadlineMs - now < this.#sendReserveMs()) fail({ kind: 'timed_out', sent: false, effect: outbound.effect });
            const admission = admit(this.#budget, now, Math.max(0, this.#waitLimit(call) - now));
            if (admission.kind === 'send') {
                this.#budget = admission.budget;
                window = admission.budget.window;
                break;
            }
            if (admission.kind === 'reject') fail({ kind: 'rate_limited', retryInSeconds: admission.retryInSeconds, limit: this.#budget.limit });
            log('info', 'rate_wait', { operation: outbound.operation, ms: admission.ms });
            await clock.sleep(admission.ms);
        }
        call.sent += 1;
        try {
            return await this.#transmit(outbound, headers, window, call.deadlineMs);
        } finally {
            // A write that left the process may have taken effect even when its answer is an error or never arrives.
            if (outbound.effect === 'write') this.#cache.clear();
        }
    }

    /**
     * Put one admitted request on the wire, fold its end into the budget, and read its body. `window`
     * is the budget window that admitted it. The request, its body included, is cut off at
     * `deadlineMs`, the end of the tool call. A redirect is not followed and fails here, for the auth
     * call as for any other, because following one sends the request and its credentials elsewhere.
     */
    async #transmit(outbound: Outbound, headers: Readonly<Record<string, string>>, window: number, deadlineMs: number): Promise<UpstreamResponse> {
        const { clock, log } = this.#deps;
        const started = clock.now();
        const timedOut = (error: unknown): boolean => error instanceof Error && error.name === 'TimeoutError';
        let response: Response;
        try {
            response = await this.#deps.fetch(outbound.url, {
                method: outbound.method,
                headers: { accept: 'application/json', ...(outbound.body === null ? {} : { 'content-type': 'application/json' }), ...headers },
                ...(outbound.body === null ? {} : { body: outbound.body }),
                redirect: 'manual',
                signal: AbortSignal.timeout(Math.max(1, deadlineMs - started)),
            });
        } catch (error) {
            this.#budget = observe(this.#budget, { window, limited: false, headers: NO_RATE_HEADERS }, clock.now());
            log('warn', 'upstream_unreachable', { operation: outbound.operation, error: error instanceof Error ? error.name : 'unknown' });
            if (timedOut(error)) return fail({ kind: 'timed_out', sent: true, effect: outbound.effect });
            return fail({ kind: 'unavailable', status: null, retryable: true });
        }
        const now = clock.now();
        const rate = parseRateHeaders((name) => response.headers.get(name), started, now);
        this.#budget = observe(this.#budget, { window, limited: response.status === 429, headers: rate }, now);
        let body: unknown;
        try {
            body = await readBody(response);
        } catch (error) {
            log('warn', 'upstream_body_failed', {
                operation: outbound.operation,
                status: response.status,
                error: error instanceof Error ? error.name : 'unknown',
            });
            if (timedOut(error)) return fail({ kind: 'timed_out', sent: true, effect: outbound.effect });
            return fail({ kind: 'unavailable', status: null, retryable: true });
        }
        log('info', 'upstream', {
            operation: outbound.operation,
            status: response.status,
            ms: now - started,
            remaining: this.#budget.remaining,
        });
        if (REDIRECTS.has(response.status)) return fail({ kind: 'redirected', status: response.status });
        return { status: response.status, body };
    }

    /**
     * Single flight: a burst of tool calls costs one auth request. It runs on the account of the call
     * that starts it. A call that joined it and sees it stop at that call's wait limit tries itself.
     */
    #currentToken(call: CallState): Promise<Secret> {
        const state = this.#token;
        if (state.kind === 'ready' && this.#deps.clock.now() < state.expiresAtMs - TOKEN_MARGIN_MS) return Promise.resolve(state.token);
        if (state.kind === 'pending') {
            if (state.owner === call) return state.promise;
            // The token state is back to `none` by the time a retry runs.
            return this.#join(state.promise, call, () => this.#currentToken(call));
        }
        if (state.kind === 'ready') this.#replaced.push(state);
        const promise = this.#authenticate(call).then(
            (issued) => {
                this.#token = { kind: 'ready', ...issued };
                return issued.token;
            },
            (error: unknown) => {
                this.#token = { kind: 'none' };
                throw error;
            },
        );
        this.#token = { kind: 'pending', promise, owner: call };
        return promise;
    }

    async #authenticate(call: CallState): Promise<{ token: Secret; expiresAtMs: number }> {
        const { upstream } = this.#deps;
        const outbound = this.#outbound(authEndpoint, { body: { client_id: upstream.clientId, client_secret: upstream.clientSecret.reveal() } });
        const issued = this.#parse(authEndpoint, (await this.#send(outbound, call)).body);
        const token = new Secret(issued.access_token);
        this.#credentialsRejected = false;
        const now = this.#deps.clock.now();
        this.#deps.redactor.add(token);
        for (const old of this.#replaced) if (now >= old.expiresAtMs) this.#deps.redactor.remove(old.token);
        this.#replaced = this.#replaced.filter((old) => now < old.expiresAtMs);
        return { token, expiresAtMs: now + issued.expires_in * 1000 };
    }
}
