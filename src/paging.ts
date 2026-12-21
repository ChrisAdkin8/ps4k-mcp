/**
 * One pagination model for every list tool. Pure.
 *
 * The API has three dialects (snake_case tokens in a body, camelCase tokens in a query or a body,
 * and no paging at all). The model sees one: `limit` and `cursor` in, `next_cursor` out.
 *
 * A position in a list is an anchor. It is the upstream page token that fetches the page, plus
 * an offset into that page. Unpaged endpoints use a `null` token and the offset alone. The
 * offset is what lets the renderer drop rows that do not fit the size budget and still resume
 * exactly after the last row shown, without skipping the rest of the upstream page.
 */
import { createHash } from 'node:crypto';

import { fail } from './failure.js';

export interface PageAnchor {
    /** Upstream page token, passed back verbatim. `null` is the first upstream page. */
    readonly token: string | null;
    /** Rows of that upstream page already delivered. */
    readonly offset: number;
}

export const FIRST: PageAnchor = { token: null, offset: 0 };

/** What a list tool is asked for, after the cursor string has been decoded at the MCP boundary. */
export interface PageRequest {
    readonly limit: number;
    readonly at: PageAnchor;
}

export interface Page<T> {
    /** Candidate rows for this response, starting at `at`. At most `limit`. */
    readonly items: readonly T[];
    /** Rows matching the query across all pages, when the source knows it. */
    readonly total: number | null;
    /** Anchor of `items[0]`. */
    readonly at: PageAnchor;
    /** Anchor of the row after the last item, or `null` at the end of the list. */
    readonly after: PageAnchor | null;
}

/** Page through an in-memory list. Used for endpoints the API does not page: clusters, workloads, alert rules, facet values. */
export function paginate<T>(all: readonly T[], request: PageRequest): Page<T> {
    const { offset } = request.at;
    const items = all.slice(offset, offset + request.limit);
    const end = offset + items.length;
    return {
        items,
        total: all.length,
        at: { token: null, offset },
        after: end < all.length ? { token: null, offset: end } : null,
    };
}

/** Where the list continues when only the first `shown` items were delivered. */
export function anchorAfter(page: Pick<Page<unknown>, 'items' | 'at' | 'after'>, shown: number): PageAnchor | null {
    return shown >= page.items.length ? page.after : { token: page.at.token, offset: page.at.offset + shown };
}

export type Cursor = string & { readonly __brand: 'Cursor' };

function canonical(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(canonical);
    if (value !== null && typeof value === 'object') {
        return Object.fromEntries(
            Object.keys(value)
                .sort()
                .filter((key) => (value as Record<string, unknown>)[key] !== undefined)
                .map((key) => [key, canonical((value as Record<string, unknown>)[key])]),
        );
    }
    return value;
}

/**
 * Identity of one logical query. It is a hash of the tool name and every argument except
 * `cursor`, in canonical order. The caller passes the arguments after a list tool's `resolve`
 * has filled in the defaults that depend on the clock. A cursor carries it, so a cursor replayed
 * with different filters, sort or limit, or under a default date range that has moved on, is
 * rejected with an instruction instead of returning a page of some other list.
 */
export function fingerprint(toolName: string, args: Readonly<Record<string, unknown>>): string {
    const { cursor: _cursor, ...rest } = args;
    return createHash('sha256')
        .update(JSON.stringify([toolName, canonical(rest)]))
        .digest('base64url')
        .slice(0, 12);
}

/** base64url of `{ q: fingerprint, t?: token, o: offset }`. */
export function encodeCursor(print: string, anchor: PageAnchor): Cursor {
    const payload = anchor.token === null ? { q: print, o: anchor.offset } : { q: print, t: anchor.token, o: anchor.offset };
    return Buffer.from(JSON.stringify(payload)).toString('base64url') as Cursor;
}

const STALE_CURSOR =
    'This cursor does not belong to these arguments. Pass next_cursor with every other argument exactly as in the call that returned it, or drop cursor to start from the first page.';

/** Added for a tool whose `resolve` fills in a date range that ends today, the only clock-dependent default there is. */
const MOVED_DEFAULT =
    'A cursor from a call without start_date and end_date also stops working when the default date range moves at midnight UTC, unless the call passes the range its result showed.';

/**
 * `undefined` decodes to `FIRST`. A malformed cursor, or one whose fingerprint differs from
 * `print`, fails with kind `usage` and text that tells the model to drop `cursor` or restore
 * the original arguments. `clockDefaults` says the tool filled in a default that depends on the
 * clock, so the text also names that way for a cursor to expire.
 */
export function decodeCursor(cursor: string | undefined, print: string, clockDefaults = false): PageAnchor {
    const stale = clockDefaults ? `${STALE_CURSOR} ${MOVED_DEFAULT}` : STALE_CURSOR;
    if (cursor === undefined || cursor === '') return FIRST;
    let payload: unknown;
    try {
        payload = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    } catch {
        return fail({ kind: 'usage', message: stale });
    }
    const { q, t, o } = (payload ?? {}) as { q?: unknown; t?: unknown; o?: unknown };
    const validToken = t === undefined || typeof t === 'string';
    if (q !== print || !validToken || typeof o !== 'number' || !Number.isInteger(o) || o < 0) {
        return fail({ kind: 'usage', message: stale });
    }
    return { token: typeof t === 'string' ? t : null, offset: o };
}
