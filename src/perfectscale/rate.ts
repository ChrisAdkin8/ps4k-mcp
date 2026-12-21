/**
 * The rate budget as a pure reducer. No timers, no I/O. The client owns one `Budget` value and
 * replaces it with what these functions return.
 *
 * The budget belongs to the PerfectScale credential, not to an MCP session, so one process
 * holds exactly one. Admission is decided and reserved in the same synchronous step, which is
 * what makes concurrent tool calls safe without a lock.
 */

/**
 * The gateway owns the count. This is the client's estimate of it, and it errs on the low side.
 *
 * Windows. A window lasts until `resetAtMs`. Without word from the gateway it is 60 s from its
 * first request. The gateway's windows are not aligned with that, so the budget follows the
 * `Reset` its answers name. An answer whose reset is, at the earliest, more than a second after
 * `resetAtMs` comes from a later gateway window. The budget moves to that window, takes its
 * count, and holds the late end of its reset. Any other answer belongs to the window the budget
 * holds. It can lower the count and never raises it, and it moves `resetAtMs` only into the
 * range it names, so the time an answer took never moves the reset later. `window` counts the
 * windows this budget has been through, and every request carries the number it was sent in. An
 * answer speaks for that window only. Once the budget has moved on, the count in a late answer
 * describes a window that is over and is ignored.
 *
 * Requests in flight. A request is in flight from its admission until its answer, or its failure,
 * is observed. The gateway may not have counted it yet when it wrote the answer that arrives
 * first. So admission subtracts one from `remaining`, and a count taken from the gateway
 * subtracts every request in flight. A window that opens here, without word from the gateway,
 * starts full, because the requests still in flight were sent in the window before it.
 *
 * A 429 closes the budget until the time the gateway names, or for 60 s when it names none.
 */
export interface Budget {
    readonly limit: number;
    /** Requests this process may still send before `resetAtMs`. */
    readonly remaining: number;
    readonly resetAtMs: number;
    readonly window: number;
    readonly inFlight: number;
}

export const WINDOW_MS = 60_000;
/** The documented limit per minute. The budget holds it until the gateway reports its own, and a text the model reads names it as the documented default. */
export const DEFAULT_LIMIT = 10;

export function initialBudget(nowMs: number): Budget {
    return { limit: DEFAULT_LIMIT, remaining: DEFAULT_LIMIT, resetAtMs: nowMs + WINDOW_MS, window: 0, inFlight: 0 };
}

export type Admission =
    /** Send now. `budget` already has the request subtracted, and `budget.window` is the window to report its answer with. */
    | { readonly kind: 'send'; readonly budget: Budget }
    /** Sleep `ms`, then ask again. */
    | { readonly kind: 'wait'; readonly ms: number }
    /** The window is further away than the caller may still wait. */
    | { readonly kind: 'reject'; readonly retryInSeconds: number };

/** Guards against clock skew with the gateway. */
const SKEW_MS = 250;

/**
 * Decide whether one request may go out now. `maxWaitMs` is what the caller may still wait.
 */
export function admit(budget: Budget, nowMs: number, maxWaitMs: number): Admission {
    const current =
        nowMs >= budget.resetAtMs ? { ...budget, remaining: budget.limit, resetAtMs: nowMs + WINDOW_MS, window: budget.window + 1 } : budget;
    if (current.remaining > 0) return { kind: 'send', budget: { ...current, remaining: current.remaining - 1, inFlight: current.inFlight + 1 } };
    const wait = current.resetAtMs - nowMs + SKEW_MS;
    return wait <= maxWaitMs ? { kind: 'wait', ms: wait } : { kind: 'reject', retryInSeconds: Math.ceil(wait / 1000) };
}

/**
 * When the gateway's window ends, as one answer names it. An epoch `RateLimit-Reset` names an
 * instant, so both ends are that instant. A countdown names an interval. The gateway counted it
 * when it handled the request, some time between the request leaving and the answer arriving,
 * so the interval is as wide as the answer was slow.
 */
export interface Reset {
    readonly earliestMs: number;
    readonly latestMs: number;
}

/** The rate headers of one response, already parsed. Any of them may be absent. */
export interface RateHeaders {
    readonly limit: number | null;
    readonly remaining: number | null;
    readonly reset: Reset | null;
    /** Honoured on a 429 only. */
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
 * `Retry-After`. When both families are present the lower number wins. The request left at
 * `sentAtMs` and its answer arrived at `nowMs`.
 */
export function parseRateHeaders(get: (name: string) => string | null, sentAtMs: number, nowMs: number): RateHeaders {
    const limit = lower(count(get('RateLimit-Limit')), count(get('X-RateLimit-Limit-Minute')));
    const remaining = lower(count(get('RateLimit-Remaining')), count(get('X-RateLimit-Remaining-Minute')));

    // Documented as UTC epoch seconds, but the IETF draft header of the same name carries delta seconds.
    const seconds = count(get('RateLimit-Reset'));
    const reset =
        seconds === null
            ? null
            : seconds < 1e9
              ? { earliestMs: sentAtMs + seconds * 1000, latestMs: nowMs + seconds * 1000 }
              : { earliestMs: seconds * 1000, latestMs: seconds * 1000 };

    const retryAfterText = get('Retry-After');
    let retryAfterMs: number | null = null;
    const retrySeconds = count(retryAfterText);
    if (retrySeconds !== null) {
        retryAfterMs = retrySeconds * 1000;
    } else if (retryAfterText !== null) {
        const date = Date.parse(retryAfterText);
        if (!Number.isNaN(date)) retryAfterMs = Math.max(0, date - nowMs);
    }
    return { limit, remaining, reset, retryAfterMs };
}

/** How one admitted request ended. */
export interface Arrival {
    /** `window` of the budget that admitted the request. */
    readonly window: number;
    /** The answer was a 429. */
    readonly limited: boolean;
    /** All `null` when the request failed without an answer. */
    readonly headers: RateHeaders;
}

/**
 * Fold the end of one admitted request into the budget. The gateway is the authority, and other
 * clients of the same token spend the same budget, so its numbers can be lower than the local count.
 */
export function observe(budget: Budget, arrival: Arrival, nowMs: number): Budget {
    const { headers } = arrival;
    const { reset } = headers;
    const settled = { ...budget, limit: headers.limit ?? budget.limit, inFlight: Math.max(0, budget.inFlight - 1) };
    if (arrival.limited) {
        const namedReset = reset !== null && reset.latestMs > nowMs ? reset.latestMs : nowMs + WINDOW_MS;
        const reopensAtMs = headers.retryAfterMs === null ? namedReset : nowMs + headers.retryAfterMs;
        return { ...settled, remaining: 0, resetAtMs: reopensAtMs, window: budget.window + 1 };
    }
    if (arrival.window !== budget.window || headers.remaining === null) return settled;
    const available = Math.max(0, headers.remaining - settled.inFlight);
    // A slow answer names a wide `reset`. Only its early end decides here, so slowness alone never opens a window.
    if (reset !== null && reset.earliestMs > budget.resetAtMs + 1000) {
        return { ...settled, remaining: available, resetAtMs: reset.latestMs, window: budget.window + 1 };
    }
    const resetAtMs = reset === null ? budget.resetAtMs : Math.min(Math.max(budget.resetAtMs, reset.earliestMs), reset.latestMs);
    // An answer written before a later local reservation reports a higher number, so the lower count wins.
    return { ...settled, remaining: Math.min(budget.remaining, available), resetAtMs };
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
