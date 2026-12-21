/**
 * Every way a tool call can fail, as one closed union, and the one function that turns a
 * failure into the text the model reads. Pure.
 *
 * The model recovers only from what the text tells it, so each kind maps to a sentence that
 * says whether to retry, what to change, or who has to act. Upstream bodies are never forwarded
 * raw. Only `detail` strings from the documented error shapes are quoted, and they are scrubbed
 * before they are cut, because a cut through a secret leaves a part the redactor cannot match.
 */

export type Failure =
    /** The auth endpoint refused the configured credentials, or a fresh token was refused. */
    | { readonly kind: 'credentials_rejected' }
    /** 403. On a read: licence lacks the Public API or the role is too low. On a write: the token is Read Only. */
    | { readonly kind: 'forbidden'; readonly effect: 'read' | 'write' }
    /** 404 from upstream, or a lookup this server did itself (cluster name, workload id). */
    | { readonly kind: 'not_found'; readonly what: string; readonly hint: string | null }
    /** 400 or 422. `detail` is upstream's own explanation, for example the range to resend on `partial_month_range`. */
    | { readonly kind: 'rejected'; readonly status: number; readonly code: string | null; readonly detail: string }
    /** Budget exhausted and the window is further away than the configured wait. Nothing was sent. */
    | { readonly kind: 'rate_limited'; readonly retryInSeconds: number }
    /** 202 on the unevictable endpoints: the snapshot exists and is still being processed. */
    | { readonly kind: 'not_ready'; readonly what: string }
    /** 5xx, a network error, a timeout, or a response that broke off after its headers. `status` is `null` when no complete response arrived. */
    | { readonly kind: 'unavailable'; readonly status: number | null; readonly retryable: boolean }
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

/** What the HTTP layer hands over when the status is not 2xx. `body` is parsed JSON, or `null` when it was not JSON. */
export interface UpstreamError {
    readonly effect: 'read' | 'write';
    readonly status: number;
    readonly body: unknown;
    readonly retryAfterSeconds: number | null;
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

interface ErrorBody {
    readonly code: string | null;
    readonly detail: string | null;
    readonly retryable: boolean | null;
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

/**
 * Normalize the three upstream error-body dialects into a `Failure`. `scrub` removes secrets
 * from the quoted detail before it is cut to length.
 */
export function failureFromUpstream(error: UpstreamError, scrub: (text: string) => string): Failure {
    const body = readErrorBody(error.body, scrub);
    const { status } = error;
    if (status === 401) return { kind: 'credentials_rejected' };
    if (status === 403) return { kind: 'forbidden', effect: error.effect };
    if (status === 404) return { kind: 'not_found', what: body.detail ?? 'The requested resource does not exist', hint: null };
    if (status === 400 || status === 422) return { kind: 'rejected', status, code: body.code, detail: body.detail ?? '' };
    if (status === 429) return { kind: 'rate_limited', retryInSeconds: error.retryAfterSeconds ?? 60 };
    return { kind: 'unavailable', status, retryable: body.retryable ?? true };
}

export interface FailureContext {
    /** Tool that failed, so the text can say "call <tool> again with ...". */
    readonly toolName: string;
    readonly cacheTtlSeconds: number;
}

function sentence(value: string): string {
    const trimmed = value.trim();
    return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`;
}

/**
 * The text of an `isError` result. One sentence on what happened, one on what to do.
 */
export function describeFailure(failure: Failure, context: FailureContext): string {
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
            const head = failure.detail === '' ? `PerfectScale rejected the request (${code}).` : `PerfectScale rejected the request (${code}): ${sentence(failure.detail)}`;
            const next =
                failure.code === 'partial_month_range'
                    ? `Call ${context.toolName} again with start_date and end_date set to that range.`
                    : `Correct the arguments and call ${context.toolName} again.`;
            return `${head} ${next}`;
        }
        case 'rate_limited':
            return (
                'PerfectScale rate limit reached (10 requests per minute, shared by every tool on this server). ' +
                `The next request is possible in ${failure.retryInSeconds} seconds. Nothing was sent. ` +
                `Results fetched in the last ${Math.round(context.cacheTtlSeconds / 60) || 1} minutes are cached, so repeating an earlier call or following a next_cursor is still free.`
            );
        case 'not_ready':
            return `PerfectScale is still processing the ${failure.what}. Try again in about a minute. Each retry costs one API request.`;
        case 'unavailable': {
            const what =
                failure.status === null
                    ? 'The call to PerfectScale failed or timed out, or this server failed while handling it.'
                    : `PerfectScale failed with HTTP ${failure.status}.`;
            const next = failure.retryable
                ? 'One retry later may succeed, and it costs one API request.'
                : 'Retrying the same call is unlikely to help.';
            return `${what} ${next}`;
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
