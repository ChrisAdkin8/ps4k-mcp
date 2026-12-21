/**
 * The rate budget as a pure reducer. No timers, no I/O. The client owns one `Budget` value and
 * replaces it with what these functions return.
 *
 * The budget belongs to the PerfectScale credential, not to an MCP session, so one process
 * holds exactly one. Admission is decided and reserved in the same synchronous step, which is
 * what makes concurrent tool calls safe without a lock.
 */

export interface Budget {
    readonly limit: number;
    /** Requests this process may still send before `resetAtMs`, with in-flight requests already subtracted. */
    readonly remaining: number;
    readonly resetAtMs: number;
}

export const WINDOW_MS = 60_000;
export const DEFAULT_LIMIT = 10;

export function initialBudget(nowMs: number): Budget {
    return { limit: DEFAULT_LIMIT, remaining: DEFAULT_LIMIT, resetAtMs: nowMs + WINDOW_MS };
}

export type Admission =
    /** Send now. `budget` already has the request subtracted. */
    | { readonly kind: 'send'; readonly budget: Budget }
    /** Sleep `ms`, then ask again. */
    | { readonly kind: 'wait'; readonly ms: number }
    /** The window is further away than the caller is willing to wait. */
    | { readonly kind: 'reject'; readonly retryInSeconds: number };

/** Guards against clock skew with the gateway. */
const SKEW_MS = 250;

/**
 * Decide whether one request may go out now.
 */
export function admit(budget: Budget, nowMs: number, maxWaitMs: number): Admission {
    const current = nowMs >= budget.resetAtMs ? { limit: budget.limit, remaining: budget.limit, resetAtMs: nowMs + WINDOW_MS } : budget;
    if (current.remaining > 0) return { kind: 'send', budget: { ...current, remaining: current.remaining - 1 } };
    const wait = current.resetAtMs - nowMs + SKEW_MS;
    return wait <= maxWaitMs ? { kind: 'wait', ms: wait } : { kind: 'reject', retryInSeconds: Math.ceil(wait / 1000) };
}

/** The rate headers of one response, already parsed. Any of them may be absent. */
export interface RateHeaders {
    readonly limit: number | null;
    readonly remaining: number | null;
    readonly resetAtMs: number | null;
    /** Present on 429. */
    readonly retryAfterMs: number | null;
}

function count(text: string | null): number | null {
    if (text === null || !/^\s*\d+\s*$/.test(text)) return null;
    return Number(text);
}

function lower(a: number | null, b: number | null): number | null {
    if (a === null) return b;
    if (b === null) return a;
    return Math.min(a, b);
}

/**
 * Read both header families: `RateLimit-Limit`, `RateLimit-Remaining`, `RateLimit-Reset` on newer
 * endpoints, `X-RateLimit-Limit-Minute` and `X-RateLimit-Remaining-Minute` on older ones, and
 * `Retry-After`. When both families are present the lower number wins.
 */
export function parseRateHeaders(get: (name: string) => string | null, nowMs: number): RateHeaders {
    const limit = lower(count(get('RateLimit-Limit')), count(get('X-RateLimit-Limit-Minute')));
    const remaining = lower(count(get('RateLimit-Remaining')), count(get('X-RateLimit-Remaining-Minute')));

    // Documented as UTC epoch seconds, but the IETF draft header of the same name carries delta seconds.
    const reset = count(get('RateLimit-Reset'));
    const resetAtMs = reset === null ? null : reset < 1e9 ? nowMs + reset * 1000 : reset * 1000;

    const retryAfterText = get('Retry-After');
    let retryAfterMs: number | null = null;
    const retrySeconds = count(retryAfterText);
    if (retrySeconds !== null) {
        retryAfterMs = retrySeconds * 1000;
    } else if (retryAfterText !== null) {
        const date = Date.parse(retryAfterText);
        if (!Number.isNaN(date)) retryAfterMs = Math.max(0, date - nowMs);
    }
    return { limit, remaining, resetAtMs, retryAfterMs };
}

/**
 * Fold a response's headers into the budget. The gateway is the authority, and other clients
 * of the same token spend the same budget, so its numbers can be lower than the local count.
 */
export function observe(budget: Budget, headers: RateHeaders, nowMs: number): Budget {
    const limit = headers.limit ?? budget.limit;
    if (headers.retryAfterMs !== null) return { limit, remaining: 0, resetAtMs: nowMs + headers.retryAfterMs };
    if (headers.remaining === null) return { ...budget, limit };
    if (headers.resetAtMs !== null && headers.resetAtMs > budget.resetAtMs + 1000) {
        return { limit, remaining: headers.remaining, resetAtMs: headers.resetAtMs };
    }
    // A response sent before a later local reservation reports a higher number, so the lower count wins.
    return { limit, remaining: Math.min(budget.remaining, headers.remaining), resetAtMs: headers.resetAtMs ?? budget.resetAtMs };
}

/** What every tool result reports under `meta.api_budget`. */
export interface BudgetView {
    readonly remaining: number;
    readonly resets_in_s: number;
}

export function viewBudget(budget: Budget, nowMs: number): BudgetView {
    if (nowMs >= budget.resetAtMs) return { remaining: budget.limit, resets_in_s: 0 };
    return { remaining: budget.remaining, resets_in_s: Math.ceil((budget.resetAtMs - nowMs) / 1000) };
}
