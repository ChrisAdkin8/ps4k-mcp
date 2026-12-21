/** JSON as the model receives it. Tool outputs are built from these, so nothing unserializable can reach a result. */
export type JsonValue = string | number | boolean | null | readonly JsonValue[] | JsonObject;

export interface JsonObject {
    readonly [key: string]: JsonValue | undefined;
}

function isEmpty(value: JsonValue | undefined): boolean {
    if (value === undefined || value === null || value === '') return true;
    if (Array.isArray(value)) return value.length === 0;
    if (typeof value === 'object') return Object.keys(value).length === 0;
    return false;
}

function compactValue(value: JsonValue): JsonValue {
    if (Array.isArray(value)) return value.map(compactValue);
    if (value !== null && typeof value === 'object') return compact(value as JsonObject);
    return value;
}

/**
 * Drop `undefined`, `null`, empty strings, empty arrays and empty objects, recursively.
 * Every row and record passes through this, so absent data costs the model no tokens.
 */
export function compact(value: JsonObject): JsonObject {
    const out: Record<string, JsonValue> = {};
    for (const [key, raw] of Object.entries(value)) {
        if (raw === undefined) continue;
        const next = compactValue(raw);
        if (!isEmpty(next)) out[key] = next;
    }
    return out;
}

/** Round money and other derived figures so rows do not carry float noise. A missing figure stays missing. */
export function round(value: number, digits?: number): number;
export function round(value: number | null, digits?: number): number | null;
export function round(value: number | null, digits = 2): number | null {
    if (value === null) return null;
    const factor = 10 ** digits;
    return Math.round(value * factor) / factor;
}
