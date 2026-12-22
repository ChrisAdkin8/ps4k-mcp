/**
 * Logging and redaction. All diagnostics go to stderr as JSON lines, because stdout is the
 * protocol channel in stdio mode. A structural test fails if any file in `src/` writes to stdout.
 */
import type { SdkLogger } from '@modelcontextprotocol/server';

import type { Secret } from './config.js';
import type { JsonValue } from './json.js';

/**
 * Last line of defence behind the `Secret` type. Knows every secret value the process holds
 * (client secret, HTTP token, each access token as it is issued) and removes them from any text.
 * Applied to every log line and to every tool result, so an upstream body that echoes a
 * credential still cannot leak it.
 */
export interface Redactor {
    readonly add: (secret: Secret) => void;
    /** Forget a secret that was added and can no longer do harm, so the needles do not grow with every access token. */
    readonly remove: (secret: Secret) => void;
    /** A function property, not a method, so it can be passed around on its own. */
    readonly scrub: (text: string) => string;
}

/** The value as it is, inside a JSON string (where quotes and backslashes are escaped), and percent-encoded. */
function needlesOf(secret: Secret): readonly string[] {
    const raw = secret.reveal();
    return raw === '' ? [] : [raw, JSON.stringify(raw).slice(1, -1), encodeURIComponent(raw)];
}

export function createRedactor(initial: readonly Secret[]): Redactor {
    // Counted, so that removing one of two secrets with the same value keeps the other one redacted.
    const needles = new Map<string, number>();
    const add = (secret: Secret): void => {
        for (const needle of needlesOf(secret)) needles.set(needle, (needles.get(needle) ?? 0) + 1);
    };
    for (const secret of initial) add(secret);
    return {
        add,
        remove(secret) {
            for (const needle of needlesOf(secret)) {
                const held = needles.get(needle) ?? 0;
                if (held <= 1) needles.delete(needle);
                else needles.set(needle, held - 1);
            }
        },
        scrub(text) {
            let out = text;
            for (const needle of needles.keys()) out = out.split(needle).join('[redacted]');
            return out;
        },
    };
}

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

/** Fields are plain JSON. Headers and request or response bodies are never passed here. */
export type Logger = (level: LogLevel, event: string, fields?: Readonly<Record<string, JsonValue>>) => void;

/** Longest string field of a log line. */
const MAX_FIELD_CHARS = 2000;

/**
 * `write` is `process.stderr.write` in production and an array push in tests.
 * A string field is scrubbed before it is cut to length, because a cut through a secret leaves a
 * part the redactor cannot match. The finished line is scrubbed again for everything else.
 */
export function createLogger(write: (line: string) => void, redactor: Redactor): Logger {
    return (level, event, fields) => {
        const bounded = Object.fromEntries(
            Object.entries(fields ?? {}).map(([key, value]) => [key, typeof value === 'string' ? redactor.scrub(value).slice(0, MAX_FIELD_CHARS) : value]),
        );
        const line = JSON.stringify({ time: new Date().toISOString(), level, event, ...bounded });
        write(`${redactor.scrub(line)}\n`);
    };
}

function describeArgs(args: readonly unknown[]): string {
    return args
        .map((arg) => {
            if (arg instanceof Error) return `${arg.name}: ${arg.message}`;
            if (typeof arg === 'string') return arg;
            try {
                return JSON.stringify(arg) ?? String(arg);
            } catch {
                return String(arg);
            }
        })
        .join(' ');
}

/** Routes the SDK's own diagnostics through the same sink, so they also stay off stdout and scrubbed. */
export function sdkLogger(log: Logger): SdkLogger {
    return {
        debug: (...args) => log('debug', 'sdk', { message: describeArgs(args) }),
        warn: (...args) => log('warn', 'sdk', { message: describeArgs(args) }),
    };
}
