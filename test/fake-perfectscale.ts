/**
 * An in-memory PerfectScale. It is a `fetch` function, so it plugs into `AppDeps.fetch` and the
 * whole server runs against it with no socket and no credentials.
 *
 * It behaves like the real API where the server's correctness depends on it: token issue and
 * expiry, the 10 requests per minute window with its headers and its 429, the three paging
 * dialects, and the unevictable `202` through `failNext`.
 *
 * Its rate-limiting gateway can also disagree with the client. `windowAnchorMs` gives it windows
 * of its own, `rateHeaders` chooses what it says about them, and `holdNext` keeps answers back so
 * that requests stay in flight.
 *
 * It also enforces `spec/operations.json`. A request whose `METHOD path`, query parameter or body
 * key the vendored spec does not declare is recorded in `violations`, and the harness fails the
 * test that sent it. Every behaviour test is therefore also a contract test on names.
 */
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';

import type { Clock } from '../src/perfectscale/client.js';

export interface RecordedRequest {
    readonly method: string;
    /** `METHOD template` from the spec, for example `GET /clusters/{cluster_uid}/workloads`. `null` when undeclared. */
    readonly operation: string | null;
    /** Path below the base URL, for example `/clusters/abc/workloads`. */
    readonly path: string;
    readonly query: Readonly<Record<string, string>>;
    readonly body: unknown;
    readonly authorization: string | null;
}

export interface FakeCredentials {
    readonly clientId: string;
    readonly clientSecret: string;
}

export interface FakeFault {
    readonly status: number;
    readonly body: unknown;
    readonly headers?: Readonly<Record<string, string>>;
}

/**
 * What the gateway says about its rate window.
 * - `epoch`: `RateLimit-Limit`, `RateLimit-Remaining`, and `RateLimit-Reset` as UTC epoch seconds, which is what the docs describe.
 * - `delta`: the same headers, with `RateLimit-Reset` as the seconds left in the window, which is what the IETF draft and Kong send.
 * - `count`: only `X-RateLimit-Limit-Minute` and `X-RateLimit-Remaining-Minute`, so the client never learns when the window ends.
 * - `none`: no rate header at all, and a 429 without `Retry-After`.
 */
export type FakeRateHeaders = 'epoch' | 'delta' | 'count' | 'none';

type BodyKeys = Readonly<Record<string, Readonly<Record<string, null>> | null>>;

interface SpecOperation {
    readonly method: string;
    readonly path: string;
    readonly query: readonly string[];
    readonly body: BodyKeys | null;
}

export const SPEC = JSON.parse(readFileSync(new URL('../spec/operations.json', import.meta.url), 'utf8')) as {
    readonly baseUrl: string;
    readonly operations: readonly SpecOperation[];
};

const BASE_PATH = '/public/v1';
const WINDOW_MS = 60_000;

function matchOperation(method: string, path: string): SpecOperation | null {
    const segments = path.split('/');
    return (
        SPEC.operations.find((operation) => {
            if (operation.method !== method) return false;
            const template = operation.path.split('/');
            return template.length === segments.length && template.every((part, i) => (/^\{.+\}$/.test(part) ? segments[i] !== '' : part === segments[i]));
        }) ?? null
    );
}

function paramsOf(template: string, path: string): Record<string, string> {
    const names = template.split('/');
    const values = path.split('/');
    return Object.fromEntries(
        names.flatMap((part, i) => {
            const name = /^\{(.+)\}$/.exec(part)?.[1];
            return name === undefined ? [] : [[name, decodeURIComponent(values[i] ?? '')]];
        }),
    );
}

type Dialect = { readonly carrier: 'query' | 'body'; readonly size: string; readonly token: string; readonly total: boolean } | null;

function dialectOf(operation: SpecOperation): Dialect {
    if (operation.query.includes('pageSize')) return { carrier: 'query', size: 'pageSize', token: 'pageToken', total: false };
    if (operation.body && 'page_size' in operation.body) return { carrier: 'body', size: 'page_size', token: 'page_token', total: true };
    if (operation.body && 'pageSize' in operation.body) return { carrier: 'body', size: 'pageSize', token: 'pageToken', total: false };
    return null;
}

export class FakePerfectScale {
    /** Every request received, in order, including auth and rejected ones. Tests assert on this to prove what was and was not sent. */
    readonly requests: RecordedRequest[] = [];
    /** Requests the vendored spec does not allow. The harness fails the test when this is not empty. */
    readonly violations: string[] = [];

    readonly #clock: Clock;
    readonly #credentials: FakeCredentials;
    readonly #limit: number;
    readonly #tokenTtlSeconds: number;
    readonly #echoCredentials: boolean;
    readonly #tokens = new Map<string, number>();
    readonly #faults = new Map<string, FakeFault[]>();
    readonly #cuts = new Map<string, number>();
    readonly #rateHeaderMode: FakeRateHeaders;
    readonly #windowAnchorMs: number | null;
    readonly #held: (() => void)[] = [];
    #holdNext = 0;
    readonly #collections = new Map<string, { rows: readonly unknown[]; meta: Readonly<Record<string, unknown>> }>();
    readonly #responses = new Map<string, unknown>();
    readonly #workloads = new Map<string, readonly unknown[]>();
    readonly #expandedWorkloads = new Map<string, readonly unknown[]>();
    #clusters: Record<string, unknown>[] = [];
    #windowStart: number | null = null;
    #windowCount = 0;

    constructor(options: {
        readonly clock: Clock;
        readonly credentials: FakeCredentials;
        readonly limitPerMinute?: number;
        readonly tokenTtlSeconds?: number;
        /** Put the client secret and the Authorization header the fake received into every error body. */
        readonly echoCredentials?: boolean;
        /** Default `epoch`. */
        readonly rateHeaders?: FakeRateHeaders;
        /**
         * A clock time at which one of the gateway's 60 s windows starts. Its windows then follow
         * the clock and not the client. Without it the first window starts at the first request,
         * which is also where the client starts its own.
         */
        readonly windowAnchorMs?: number;
    }) {
        this.#clock = options.clock;
        this.#credentials = options.credentials;
        this.#limit = options.limitPerMinute ?? 10;
        this.#tokenTtlSeconds = options.tokenTtlSeconds ?? 3600;
        this.#echoCredentials = options.echoCredentials ?? false;
        this.#rateHeaderMode = options.rateHeaders ?? 'epoch';
        this.#windowAnchorMs = options.windowAnchorMs ?? null;
    }

    /** Pass as `AppDeps.fetch`. */
    readonly fetch: typeof fetch = async (input, init) => {
        const response = this.#answer(input, init);
        const operation = this.requests.at(-1)?.operation ?? null;
        if (this.#holdNext > 0) {
            this.#holdNext -= 1;
            await new Promise<void>((resolve) => this.#held.push(resolve));
        }
        const cuts = operation === null ? 0 : (this.#cuts.get(operation) ?? 0);
        if (operation === null || cuts === 0) return response;
        this.#cuts.set(operation, cuts - 1);
        const bytes = new Uint8Array(await response.arrayBuffer());
        const body = new ReadableStream<Uint8Array>({
            start(controller) {
                if (bytes.length > 1) controller.enqueue(bytes.slice(0, Math.floor(bytes.length / 2)));
            },
            pull(controller) {
                controller.error(new TypeError('terminated'));
            },
        });
        return new Response(body, { status: response.status, headers: response.headers });
    };

    /** Counts the request against the gateway's window and builds the answer at once, as a gateway does on arrival. */
    #answer(input: Parameters<typeof fetch>[0], init: Parameters<typeof fetch>[1]): Response {
        const url = new URL(input instanceof Request ? input.url : String(input));
        const method = (init?.method ?? 'GET').toUpperCase();
        const headers = new Headers(init?.headers);
        const path = url.pathname.startsWith(BASE_PATH) ? url.pathname.slice(BASE_PATH.length) : url.pathname;
        const body: unknown = typeof init?.body === 'string' ? JSON.parse(init.body) : null;
        const query = Object.fromEntries(url.searchParams);
        const authorization = headers.get('authorization');
        const operation = matchOperation(method, path);
        const key = operation === null ? null : `${operation.method} ${operation.path}`;
        this.requests.push({ method, operation: key, path, query, body, authorization });

        if (operation === null || key === null) {
            this.violations.push(`undeclared operation ${method} ${path}`);
            return this.#json(404, { message: 'no route' });
        }
        this.#checkContract(key, operation, query, body);

        const now = this.#clock.now();
        const windowStart =
            this.#windowAnchorMs !== null
                ? this.#windowAnchorMs + Math.floor((now - this.#windowAnchorMs) / WINDOW_MS) * WINDOW_MS
                : this.#windowStart === null || now >= this.#windowStart + WINDOW_MS
                  ? now
                  : this.#windowStart;
        if (windowStart !== this.#windowStart) {
            this.#windowStart = windowStart;
            this.#windowCount = 0;
        }
        this.#windowCount += 1;
        if (this.#windowCount > this.#limit) {
            const retryAfter = Math.ceil((windowStart + WINDOW_MS - now) / 1000);
            return this.#json(429, { message: 'API rate limit exceeded' }, this.#rateHeaderMode === 'none' ? {} : { 'Retry-After': String(retryAfter) });
        }

        if (key === 'POST /auth/public_auth') {
            const refusal = this.#faults.get(key)?.shift();
            if (refusal !== undefined) return this.#fault(refusal, authorization);
            const sent = (body ?? {}) as { client_id?: unknown; client_secret?: unknown };
            if (sent.client_id !== this.#credentials.clientId || sent.client_secret !== this.#credentials.clientSecret) {
                return this.#error(401, { message: 'Invalid credentials' }, authorization);
            }
            const token = `at-${randomBytes(12).toString('hex')}`;
            this.#tokens.set(token, now + this.#tokenTtlSeconds * 1000);
            return this.#json(200, { data: { access_token: token, expires_in: this.#tokenTtlSeconds } });
        }

        const bearer = authorization?.startsWith('Bearer ') ? authorization.slice('Bearer '.length) : null;
        const expiresAt = bearer === null ? undefined : this.#tokens.get(bearer);
        if (expiresAt === undefined || now >= expiresAt) return this.#error(401, { message: 'Unauthorized' }, authorization);

        const fault = this.#faults.get(key)?.shift();
        if (fault !== undefined) return this.#fault(fault, authorization);
        return this.#route(key, operation, paramsOf(operation.path, path), query, body, authorization);
    }

    /** Seed data. Rows are plain wire-shaped objects. */
    seedClusters(clusters: readonly Record<string, unknown>[]): void {
        this.#clusters = clusters.map((cluster) => ({ ...cluster }));
    }

    /** `expanded` is what the cluster answers with `expandEphemeralWorkloads=true`. Without it that answer is `workloads` too. */
    seedWorkloads(clusterUid: string, workloads: readonly unknown[], expanded?: readonly unknown[]): void {
        this.#workloads.set(clusterUid, workloads);
        if (expanded === undefined) this.#expandedWorkloads.delete(clusterUid);
        else this.#expandedWorkloads.set(clusterUid, expanded);
    }

    /** Seed any paged or unpaged collection by operation key, for example `'POST /alerts'`. */
    seed(operation: string, rows: readonly unknown[], meta: Readonly<Record<string, unknown>> = {}): void {
        this.#collections.set(operation, { rows, meta });
    }

    /** A fixed 200 body for an operation that returns one object, for example `'GET /alerts/summary'`. */
    respond(operation: string, body: unknown): void {
        this.#responses.set(operation, body);
    }

    /** The next request to `operation` gets this response instead of data. `'POST /auth/public_auth'` takes one too, in place of a token. */
    failNext(operation: string, fault: FakeFault): void {
        this.#faults.set(operation, [...(this.#faults.get(operation) ?? []), fault]);
    }

    /** Keep the next `count` answers back until `release`. Each is built when its request arrives, so its headers describe that moment. */
    holdNext(count: number): void {
        this.#holdNext += count;
    }

    /** Deliver held answers, oldest first. All of them without a `count`. */
    release(count = this.#held.length): void {
        for (const deliver of this.#held.splice(0, count)) deliver();
    }

    /** The next response to `operation` arrives with its headers and then loses the connection, so reading its body fails. */
    cutNext(operation: string): void {
        this.#cuts.set(operation, (this.#cuts.get(operation) ?? 0) + 1);
    }

    /** Invalidate every issued token, as if it expired early. The next data request gets a 401. */
    expireTokens(): void {
        this.#tokens.clear();
    }

    /** Requests received for one operation key, for example `'GET /clusters/{cluster_uid}/workloads'`. */
    count(operation: string): number {
        return this.requests.filter((request) => request.operation === operation).length;
    }

    /** Requests received for one operation key, without the auth header, for literal assertions. */
    sent(operation: string): { readonly path: string; readonly query: Readonly<Record<string, string>>; readonly body: unknown }[] {
        return this.requests.filter((request) => request.operation === operation).map(({ path, query, body }) => ({ path, query, body }));
    }

    #checkContract(key: string, operation: SpecOperation, query: Readonly<Record<string, string>>, body: unknown): void {
        for (const name of Object.keys(query)) {
            if (!operation.query.includes(name)) this.violations.push(`${key}: undeclared query parameter ${name}`);
        }
        if (body === null) return;
        if (operation.body === null) {
            this.violations.push(`${key}: body sent to an operation without one`);
            return;
        }
        for (const [name, value] of Object.entries(body as Record<string, unknown>)) {
            if (!(name in operation.body)) {
                this.violations.push(`${key}: undeclared body key ${name}`);
                continue;
            }
            const nested = operation.body[name];
            if (nested && value !== null && typeof value === 'object' && !Array.isArray(value)) {
                for (const inner of Object.keys(value)) {
                    if (!(inner in nested)) this.violations.push(`${key}: undeclared body key ${name}.${inner}`);
                }
            }
        }
    }

    #route(
        key: string,
        operation: SpecOperation,
        params: Readonly<Record<string, string>>,
        query: Readonly<Record<string, string>>,
        body: unknown,
        authorization: string | null,
    ): Response {
        switch (key) {
            case 'GET /clusters':
                return this.#json(200, { data: this.#clusters });
            case 'GET /clusters/{cluster_uid}': {
                const cluster = this.#clusters.find((candidate) => candidate.uid === params.cluster_uid);
                if (cluster === undefined) return this.#error(404, { message: 'Cluster not found' }, authorization);
                return this.#json(200, { data: { emission: {}, ...cluster } });
            }
            case 'DELETE /clusters/{cluster_uid}': {
                const before = this.#clusters.length;
                this.#clusters = this.#clusters.filter((candidate) => candidate.uid !== params.cluster_uid);
                if (this.#clusters.length === before) return this.#error(404, { message: 'Cluster not found' }, authorization);
                return new Response(null, { status: 200, headers: this.#rateHeaders() });
            }
            case 'GET /clusters/{cluster_uid}/workloads': {
                const uid = params.cluster_uid ?? '';
                const workloads = (query.expandEphemeralWorkloads === 'true' ? this.#expandedWorkloads.get(uid) : undefined) ?? this.#workloads.get(uid);
                if (workloads === undefined) return this.#error(404, { message: 'Cluster not found' }, authorization);
                return this.#json(200, { meta: { count: workloads.length }, data: workloads });
            }
        }
        if (this.#responses.has(key)) return this.#json(200, this.#responses.get(key));
        const collection = this.#collections.get(key);
        if (collection === undefined) return this.#error(404, { message: `nothing seeded for ${key}` }, authorization);

        const dialect = dialectOf(operation);
        if (dialect === null) return this.#json(200, { data: collection.rows, meta: collection.meta });
        const carrier: Record<string, unknown> = dialect.carrier === 'query' ? query : ((body ?? {}) as Record<string, unknown>);
        const size = Number(carrier[dialect.size] ?? 50) || 50;
        const tokenText = carrier[dialect.token];
        const offset = typeof tokenText === 'string' ? Number(tokenText.replace(/^off-/, '')) : 0;
        const rows = collection.rows.slice(offset, offset + size);
        const end = offset + rows.length;
        const pagination = {
            next: end < collection.rows.length ? `off-${end}` : null,
            prev: offset > 0 ? `off-${Math.max(0, offset - size)}` : null,
            [dialect.size]: size,
            ...(dialect.total ? { total: collection.rows.length } : {}),
        };
        return this.#json(200, { data: rows, meta: { ...collection.meta, pagination } });
    }

    #rateHeaders(): Record<string, string> {
        const now = this.#clock.now();
        const resetAtMs = (this.#windowStart ?? now) + WINDOW_MS;
        const limit = String(this.#limit);
        const remaining = String(Math.max(0, this.#limit - this.#windowCount));
        switch (this.#rateHeaderMode) {
            case 'epoch':
                return { 'RateLimit-Limit': limit, 'RateLimit-Remaining': remaining, 'RateLimit-Reset': String(Math.ceil(resetAtMs / 1000)) };
            case 'delta':
                return { 'RateLimit-Limit': limit, 'RateLimit-Remaining': remaining, 'RateLimit-Reset': String(Math.ceil((resetAtMs - now) / 1000)) };
            case 'count':
                return { 'X-RateLimit-Limit-Minute': limit, 'X-RateLimit-Remaining-Minute': remaining };
            case 'none':
                return {};
        }
    }

    #fault(fault: FakeFault, authorization: string | null): Response {
        return fault.status >= 400 ? this.#error(fault.status, fault.body, authorization, fault.headers) : this.#json(fault.status, fault.body, fault.headers);
    }

    #json(status: number, body: unknown, headers: Readonly<Record<string, string>> = {}): Response {
        return new Response(body === undefined ? null : JSON.stringify(body), {
            status,
            headers: { 'content-type': 'application/json', ...this.#rateHeaders(), ...headers },
        });
    }

    #error(status: number, body: unknown, authorization: string | null, headers: Readonly<Record<string, string>> = {}): Response {
        if (!this.#echoCredentials || body === null || typeof body !== 'object') return this.#json(status, body, headers);
        const echo = `received client_secret=${this.#credentials.clientSecret} authorization=${authorization ?? 'none'}`;
        const fields = body as Record<string, unknown>;
        return this.#json(status, { ...fields, message: `${typeof fields.message === 'string' ? fields.message : ''} ${echo}`, detail: echo }, headers);
    }
}

/** A clock tests advance by hand. `sleep` advances it at once, so waits cost no wall time and are recorded. */
export interface TestClock extends Clock {
    advance(ms: number): void;
    readonly sleeps: readonly number[];
}

export function createTestClock(startMs = Date.parse('2026-12-21T10:42:07Z')): TestClock {
    let now = startMs;
    const sleeps: number[] = [];
    return {
        now: () => now,
        async sleep(ms) {
            sleeps.push(ms);
            now += ms;
        },
        advance(ms) {
            now += ms;
        },
        sleeps,
    };
}

/** Serve the fake on a local socket, for tests that run the built server as a child process. */
export async function serveFake(fake: FakePerfectScale): Promise<{ readonly baseUrl: string; close(): Promise<void> }> {
    const server = createServer((request, response) => {
        const chunks: Buffer[] = [];
        request.on('data', (chunk: Buffer) => chunks.push(chunk));
        request.on('end', () => {
            const body = chunks.length === 0 ? undefined : Buffer.concat(chunks).toString('utf8');
            const headers = Object.fromEntries(Object.entries(request.headers).flatMap(([name, value]) => (typeof value === 'string' ? [[name, value]] : [])));
            void fake
                .fetch(`http://${request.headers.host}${request.url}`, { method: request.method ?? 'GET', headers, ...(body === undefined ? {} : { body }) })
                .then(async (answer) => {
                    response.writeHead(answer.status, Object.fromEntries(answer.headers));
                    response.end(Buffer.from(await answer.arrayBuffer()));
                });
        });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    const port = typeof address === 'object' && address !== null ? address.port : 0;
    return {
        baseUrl: `http://127.0.0.1:${port}${BASE_PATH}`,
        close: () =>
            new Promise((resolve) => {
                server.closeAllConnections();
                server.close(() => resolve());
            }),
    };
}
