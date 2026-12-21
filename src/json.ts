/** JSON as the model receives it. Tool outputs are built from these, so nothing unserializable can reach a result. */
export type JsonValue = string | number | boolean | null | readonly JsonValue[] | JsonObject;

export interface JsonObject {
    readonly [key: string]: JsonValue | undefined;
}

function isAbsent(value: JsonValue | undefined): value is null | undefined {
    return value === undefined || value === null;
}

function isEmpty(value: JsonValue | undefined): boolean {
    if (isAbsent(value) || value === '') return true;
    if (Array.isArray(value)) return value.length === 0;
    if (typeof value === 'object') return Object.keys(value).length === 0;
    return false;
}

function prune(value: JsonObject, drop: (value: JsonValue | undefined) => boolean): JsonObject {
    const inside = (nested: JsonValue): JsonValue => {
        if (Array.isArray(nested)) return nested.map(inside);
        if (nested !== null && typeof nested === 'object') return prune(nested as JsonObject, drop);
        return nested;
    };
    const out: Record<string, JsonValue> = {};
    for (const [key, raw] of Object.entries(value)) {
        if (raw === undefined) continue;
        const next = inside(raw);
        if (!drop(next)) out[key] = next;
    }
    return out;
}

/**
 * Drop `undefined` and `null`, recursively. `record` and `rows` apply this to what the server
 * builds, so a value that is not there costs the model no tokens. An empty string, array or
 * object is data and stays. A document passed through from PerfectScale never goes through here.
 */
export function dropAbsent(value: JsonObject): JsonObject {
    return prune(value, isAbsent);
}

/**
 * Drop empty strings, empty arrays and empty objects as well, recursively. A builder calls this
 * on purpose, for a row whose fields are empty only when there is nothing to say. A value that
 * is data when empty, such as a facet value or a group key, must not go through here.
 */
export function compact(value: JsonObject): JsonObject {
    return prune(value, isEmpty);
}

/** Round money and other derived figures so rows do not carry float noise. A missing figure stays missing. */
export function round(value: number, digits?: number): number;
export function round(value: number | null, digits?: number): number | null;
export function round(value: number | null, digits = 2): number | null {
    if (value === null) return null;
    const factor = 10 ** digits;
    return Math.round(value * factor) / factor;
}
