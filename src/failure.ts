/**
 * Every way a tool call can fail, as one closed union, and the one function that turns a
 * failure into the text the model reads. Pure.
 *
 * The model recovers only from what the text tells it, so each kind maps to a sentence that
 * says whether to retry, what to change, or who has to act. Upstream bodies are never forwarded
 * raw. Only `detail` strings from the documented error shapes are quoted, and they are scrubbed
 * before they are cut, because a cut through a secret leaves a part the redactor cannot match.
 */
import { DEFAULT_LIMIT } from './perfectscale/rate.js';

export type Failure =
    /** The auth endpoint refused the configured credentials, or a fresh token was refused. */
    | { readonly kind: 'credentials_rejected' }
    /** 403. On a read: licence lacks the Public API or the role is too low. On a write: the token is Read Only. */
    | { readonly kind: 'forbidden'; readonly effect: 'read' | 'write' }
    /** 404 from upstream, or a lookup this server did itself (cluster name, workload id). */
    | { readonly kind: 'not_found'; readonly what: string; readonly hint: string | null }
    /**
     * 400 or 422. `detail` is upstream's own explanation, for example the range to resend on
     * `partial_month_range`. `retryable` is the flag of an RFC 9457 problem body, `null` without one.
     */
    | { readonly kind: 'rejected'; readonly status: number; readonly code: string | null; readonly detail: string; readonly retryable: boolean | null }
    /**
     * This server refused to send: its budget is spent and the window is further away than the call
     * may wait. `limit` is the per-minute limit of that budget.
     */
    | { readonly kind: 'rate_limited'; readonly retryInSeconds: number; readonly limit: number }
    /** PerfectScale answered 429. A request was sent and refused. */
    | { readonly kind: 'throttled'; readonly retryInSeconds: number }
    /** 202 on the unevictable endpoints: the snapshot exists and is still being processed. */
    | { readonly kind: 'not_ready'; readonly what: string }
    /** 422 on the unevictable endpoints: the snapshot exists and its processing failed. Not an argument problem. */
    | { readonly kind: 'not_processed'; readonly what: string; readonly code: string | null; readonly detail: string; readonly retryable: boolean | null }
    /** A redirect. It is never followed, because the address it names is not the configured API and would receive the credentials. */
    | { readonly kind: 'redirected'; readonly status: number }
    /** 5xx, a network error, a timeout, or a response that broke off after its headers. `status` is `null` when no complete response arrived. */
    | { readonly kind: 'unavailable'; readonly status: number | null; readonly retryable: boolean }
    /**
     * The tool call reached PS4K_MCP_CALL_TIMEOUT_SECONDS. `sent` says whether the request it was on
     * had left this server, so the text never claims that nothing happened when something may have.
     */
    | { readonly kind: 'timed_out'; readonly sent: boolean; readonly effect: 'read' | 'write' }
    /** A 2xx body this server could not parse. `where` is a JSON path, never payload content. */
    | { readonly kind: 'unexpected_response'; readonly operation: string; readonly where: string }
    /** Arguments that are well-typed but cannot work together, or a cursor from another query. */
    | { readonly kind: 'usage'; readonly message: string };

/** The only error type tool code throws on purpose. Anything else reaching the tool wrapper is a bug and is reported generically. */
export class ToolError extends Error {
    readonly failure: Failure;

    constructor(failure: Failure) {
        super(failure.kind);
        this.name = 'ToolError';
        this.failure = failure;
    }
}

export function fail(failure: Failure): never {
    throw new ToolError(failure);
}

/** What was read from an error body. `detail` is scrubbed and cut to length. */
export interface ErrorBody {
    readonly code: string | null;
    readonly detail: string | null;
    readonly retryable: boolean | null;
}

/**
 * What a status means on one endpoint, where that is not what `failureFromUpstream` says of every
 * endpoint. Keyed by status. A 2xx status listed here is a failure too.
 */
export type StatusMeanings = Readonly<Record<number, (body: ErrorBody) => Failure>>;

/** An answer the HTTP layer hands over as a failure. `body` is parsed JSON, or `null` when it was not JSON. */
export interface UpstreamError {
    readonly effect: 'read' | 'write';
    readonly status: number;
    readonly body: unknown;
    /** Seconds until the request budget admits a request again. A 429 reports them. */
    readonly retryAfterSeconds: number;
    /** What the endpoint that answered declares about its statuses. */
    readonly statuses?: StatusMeanings;
}

const MAX_DETAIL_CHARS = 600;

function text(value: unknown): string | null {
    return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

function fieldMessage(value: unknown): string | null {
    if (value === null || typeof value !== 'object') return null;
    const { field, message } = value as { field?: unknown; message?: unknown };
    const said = text(message);
    if (said === null) return null;
    const name = text(field);
    return name === null ? said : `${name}: ${said}`;
}

/**
 * Reads the three error-body dialects:
 *   RFC 9457 problem  { status, code, retryable, detail?, title }
 *   field errors      { message, error?: { field, message }, errors?: [...] }
 *   plain             { message, error?: string }
 */
function readErrorBody(body: unknown, scrub: (text: string) => string): ErrorBody {
    if (body === null || typeof body !== 'object') return { code: null, detail: null, retryable: null };
    const raw = body as Record<string, unknown>;
    const parts: string[] = [];
    const lead = text(raw.detail) ?? text(raw.message) ?? text(raw.title);
    if (lead !== null) parts.push(lead);
    const error = raw.error;
    if (typeof error === 'string' && text(error) !== null && text(error) !== lead) parts.push(error.trim());
    const fields = [fieldMessage(error), ...(Array.isArray(raw.errors) ? raw.errors.map(fieldMessage) : [])];
    for (const field of fields) if (field !== null && !parts.includes(field)) parts.push(field);
    const detail = parts.length === 0 ? null : scrub(parts.join('. ')).slice(0, MAX_DETAIL_CHARS);
    return {
        code: text(raw.code),
        detail,
        retryable: typeof raw.retryable === 'boolean' ? raw.retryable : null,
    };
}

/** A 404. `hint` is for an endpoint that can say where a valid id comes from. */
export function notFound(body: ErrorBody, hint: string | null): Failure {
    return { kind: 'not_found', what: body.detail ?? 'The requested resource does not exist', hint };
}

/**
 * The one place that turns the status of an answer into a `Failure`. A status means what the
 * endpoint declares for it, and otherwise what the table here says of every endpoint. `scrub`
 * removes secrets from the quoted detail before it is cut to length.
 */
export function failureFromUpstream(error: UpstreamError, scrub: (text: string) => string): Failure {
    const body = readErrorBody(error.body, scrub);
    const { status } = error;
    const declared = error.statuses?.[status];
    if (declared !== undefined) return declared(body);
    if (status === 401) return { kind: 'credentials_rejected' };
    if (status === 403) return { kind: 'forbidden', effect: error.effect };
    if (status === 404) return notFound(body, null);
    if (status === 400 || status === 422) return { kind: 'rejected', status, code: body.code, detail: body.detail ?? '', retryable: body.retryable };
    if (status === 429) return { kind: 'throttled', retryInSeconds: error.retryAfterSeconds };
    // Without a word from the body, a server error or a request timeout is worth one retry. Any other 4xx will answer the same again.
    return { kind: 'unavailable', status, retryable: body.retryable ?? (status >= 500 || status === 408) };
}

export interface FailureContext {
    /** Tool that failed, so the text can say "call <tool> again with ...". */
    readonly toolName: string;
    readonly cacheTtlSeconds: number;
    /** PS4K_MCP_CALL_TIMEOUT_SECONDS. */
    readonly callTimeoutSeconds: number;
    /** Requests the failed tool call had put on the wire. "Nothing was sent" is said only when this is 0. */
    readonly requestsSent: number;
}

function plural(count: number, unit: string): string {
    return `${count} ${unit}${count === 1 ? '' : 's'}`;
}

/**
 * "Responses are cached for up to 5 minutes". It is an upper bound on purpose: a response leaves
 * the cache earlier when 32 newer ones push it out, and only a 200 is cached at all.
 */
export function describeCache(cacheTtlSeconds: number): string {
    const span = cacheTtlSeconds % 60 === 0 ? plural(cacheTtlSeconds / 60, 'minute') : plural(cacheTtlSeconds, 'second');
    return `Responses are cached for up to ${span}`;
}

const RETRYABLE = 'PerfectScale marks this as retryable, so the same call may succeed later. A retry costs an API request.';

function sentence(value: string): string {
    const trimmed = value.trim();
    return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`;
}

/**
 * The text of an `isError` result. One sentence on what happened, one on what to do.
 */
export function describeFailure(failure: Failure, context: FailureContext): string {
    const stillCached = `${describeCache(context.cacheTtlSeconds)}, so repeating a call made in that time is normally still free.`;
    switch (failure.kind) {
        case 'credentials_rejected':
            return (
                'PerfectScale refused the API credentials this server is configured with. ' +
                'The operator must fix PERFECTSCALE_CLIENT_ID and PERFECTSCALE_CLIENT_SECRET. Retrying will not help.'
            );
        case 'forbidden':
            return failure.effect === 'read'
                ? 'PerfectScale denied access (403). The tenant licence may lack the Public API (an EXPERT package feature), or the API token role is too low. Tell the user, retrying will not help.'
                : 'PerfectScale denied the change (403). The API token is Read Only. The operator needs a token with a higher role. Nothing was changed.';
        case 'not_found':
            return [`Not found: ${sentence(failure.what)}`, failure.hint === null ? '' : sentence(failure.hint)].filter(Boolean).join(' ');
        case 'rejected': {
            const code = failure.code === null ? `${failure.status}` : `${failure.status} ${failure.code}`;
            const head =
                failure.detail === ''
                    ? `PerfectScale rejected the request (${code}).`
                    : `PerfectScale rejected the request (${code}): ${sentence(failure.detail)}`;
            const next =
                failure.code === 'partial_month_range'
                    ? `Call ${context.toolName} again with start_date and end_date set to that range.`
                    : failure.retryable === true
                      ? RETRYABLE
                      : `Correct the arguments and call ${context.toolName} again.`;
            return `${head} ${next}`;
        }
        case 'rate_limited': {
            const sent =
                context.requestsSent === 0
                    ? 'Nothing was sent.'
                    : `This call stopped after ${plural(context.requestsSent, 'request')}, and its next one was not sent.`;
            // The budget holds the documented limit until the gateway reports one, and a gateway that reports none can enforce another.
            const limit = failure.limit === DEFAULT_LIMIT ? `the documented default of ${failure.limit}` : `${failure.limit}`;
            return (
                `PerfectScale rate limit reached (${limit} requests per minute, shared by every tool on this server). ` +
                `The next request is possible in ${plural(failure.retryInSeconds, 'second')}. ${sent} ${stillCached}`
            );
        }
        case 'throttled':
            return (
                'PerfectScale refused a request with HTTP 429, so its rate limit is reached. ' +
                `The next request is possible in ${plural(failure.retryInSeconds, 'second')}. ${stillCached}`
            );
        case 'not_ready':
            return `PerfectScale is still processing the ${failure.what}. Try again in about a minute. Each retry costs one API request.`;
        case 'not_processed': {
            const code = failure.code === null ? '422' : `422 ${failure.code}`;
            const head = `PerfectScale could not process the ${failure.what} (${code})${failure.detail === '' ? '.' : `: ${sentence(failure.detail)}`}`;
            const next =
                failure.retryable === true
                    ? RETRYABLE
                    : failure.retryable === false
                      ? 'The arguments are not the cause, and retrying the same call is unlikely to help.'
                      : 'The arguments are not the cause. PerfectScale did not say whether a retry can help.';
            return `${head} ${next}`;
        }
        case 'redirected':
            return (
                `PerfectScale answered with a redirect (HTTP ${failure.status}), and this server does not follow redirects. ` +
                'The operator must check PERFECTSCALE_BASE_URL. Retrying will not help.'
            );
        case 'unavailable': {
            const what =
                failure.status === null
                    ? 'The call to PerfectScale failed or timed out, or this server failed while handling it.'
                    : `PerfectScale failed with HTTP ${failure.status}.`;
            const next = failure.retryable ? 'One retry later may succeed, and it costs one API request.' : 'Retrying the same call is unlikely to help.';
            return `${what} ${next}`;
        }
        case 'timed_out': {
            const what = `This call reached its time limit of ${plural(context.callTimeoutSeconds, 'second')} before PerfectScale answered.`;
            if (failure.effect === 'write' && failure.sent) {
                return `${what} The change was sent and may have taken effect. Check its result with a read tool before you try it again.`;
            }
            return `${what} One retry later may succeed, and it costs at least one API request. ${stillCached}`;
        }
        case 'unexpected_response':
            return `PerfectScale answered ${failure.operation} in a shape this server does not understand (at ${failure.where}). The server needs an update. Do not retry.`;
        case 'usage':
            return failure.message;
        default: {
            const unhandled: never = failure;
            return unhandled;
        }
    }
}
