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
    add(secret: Secret): void;
    scrub(text: string): string;
}

export function createRedactor(initial: readonly Secret[]): Redactor {
    const needles = new Set<string>();
    const add = (secret: Secret): void => {
        const raw = secret.reveal();
        if (raw === '') return;
        needles.add(raw);
        // The same value inside a JSON string, where quotes and backslashes are escaped.
        needles.add(JSON.stringify(raw).slice(1, -1));
        needles.add(encodeURIComponent(raw));
    };
    for (const secret of initial) add(secret);
    return {
        add,
        scrub(text) {
            let out = text;
            for (const needle of needles) out = out.split(needle).join('[redacted]');
            return out;
        },
    };
}

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

/** Fields are plain JSON. Headers and request or response bodies are never passed here. */
export type Logger = (level: LogLevel, event: string, fields?: Readonly<Record<string, JsonValue>>) => void;

/** `write` is `process.stderr.write` in production and an array push in tests. */
export function createLogger(write: (line: string) => void, redactor: Redactor): Logger {
    return (level, event, fields) => {
        const line = JSON.stringify({ time: new Date().toISOString(), level, event, ...fields });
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
        .join(' ')
        .slice(0, 2000);
}

/** Routes the SDK's own diagnostics through the same sink, so they also stay off stdout and scrubbed. */
export function sdkLogger(log: Logger): SdkLogger {
    return {
        debug: (...args) => log('debug', 'sdk', { message: describeArgs(args) }),
        warn: (...args) => log('warn', 'sdk', { message: describeArgs(args) }),
    };
}
