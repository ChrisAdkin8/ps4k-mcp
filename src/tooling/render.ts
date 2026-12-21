/**
 * Turns a tool's output or failure into the MCP result the model reads. Pure.
 *
 * A result is one text block holding one compact JSON document. There is no `outputSchema`
 * and no `structuredContent`: the size budget needs control of the exact text, a strict output
 * schema would reject harmless upstream drift, and hosts that forward both renderings would
 * charge the model twice.
 */
import type { CallToolResult } from '@modelcontextprotocol/server';

import { describeFailure, type Failure, type FailureContext } from '../failure.js';
import type { JsonObject } from '../json.js';
import { anchorAfter, encodeCursor } from '../paging.js';
import type { BudgetView } from '../perfectscale/rate.js';
import type { ToolOutput } from './tool.js';

export interface RenderEnv {
    /** PS4K_MCP_MAX_RESULT_CHARS. */
    readonly maxChars: number;
    readonly budget: BudgetView;
    /** Fingerprint of this call, for `next_cursor`. */
    readonly print: string;
    readonly scrub: (text: string) => string;
}

const TRIMMED_NOTE = 'Trimmed to fit the result size budget. Continue with next_cursor.';

function text(scrub: (text: string) => string, value: string): CallToolResult {
    return { content: [{ type: 'text', text: scrub(value) }] };
}

export function renderOutput(output: ToolOutput, env: RenderEnv): CallToolResult {
    const meta = {
        ...(output.asOfMs === null ? {} : { as_of: new Date(output.asOfMs).toISOString().replace(/\.\d{3}Z$/, 'Z') }),
        api_budget: env.budget,
    };

    if (output.kind === 'record') {
        const body: Record<string, unknown> = { ...output.body };
        const omitted: string[] = [];
        const render = (): string => JSON.stringify({ ...body, ...(omitted.length > 0 ? { omitted } : {}), meta });
        let rendered = render();
        for (const key of output.shed) {
            if (rendered.length <= env.maxChars) break;
            if (!(key in body)) continue;
            delete body[key];
            omitted.push(key);
            rendered = render();
        }
        return text(env.scrub, rendered);
    }

    const total = output.total === null ? {} : { total: output.total };
    const document = (shown: number): string => {
        const next = anchorAfter({ items: output.rows, at: output.at, after: output.after }, shown);
        return JSON.stringify({
            ...output.head,
            ...total,
            [output.key]: output.rows.slice(0, shown),
            returned: shown,
            ...(next === null ? {} : { next_cursor: encodeCursor(env.print, next) }),
            ...(shown < output.rows.length ? { note: TRIMMED_NOTE } : {}),
            meta,
        });
    };
    const overhead = JSON.stringify({ ...output.head, ...total, [output.key]: [], note: TRIMMED_NOTE, meta }).length;
    const longestCursor = Math.max(
        ...[output.at.token, output.after?.token ?? null].map((token) => encodeCursor(env.print, { token, offset: 1e9 }).length),
    );
    const cursorChars = longestCursor + ',"next_cursor":"","returned":0000'.length;
    const shown = fitRows(output.rows, overhead + cursorChars, env.maxChars);
    return text(env.scrub, document(shown));
}

export function renderFailure(failure: Failure, context: FailureContext, scrub: (text: string) => string): CallToolResult {
    return { content: [{ type: 'text', text: scrub(describeFailure(failure, context)) }], isError: true };
}

/**
 * How many leading rows fit in `maxChars` once `overheadChars` is spent. At least 1, so a single
 * oversized row is still delivered and paging always advances.
 */
export function fitRows(rows: readonly JsonObject[], overheadChars: number, maxChars: number): number {
    let used = overheadChars;
    let shown = 0;
    for (const row of rows) {
        used += JSON.stringify(row).length + 1;
        if (used > maxChars && shown > 0) break;
        shown += 1;
        if (used > maxChars) break;
    }
    return shown;
}
