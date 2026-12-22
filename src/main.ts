#!/usr/bin/env node
/**
 * Process entry. The only file that touches `process`. It reads argv and the environment,
 * builds the app, and hands the factory to one transport.
 *
 *   ps4k-mcp          serve over stdio
 *   ps4k-mcp http     serve over Streamable HTTP
 */
import { serveStdio } from '@modelcontextprotocol/server/stdio';

import { createApp } from './app.js';
import { bearerTokenOf, loadConfig, type Mode } from './config.js';
import { createHttpHandler, listen } from './http.js';
import { createLogger, createRedactor } from './log.js';
import type { Clock } from './perfectscale/client.js';

/** How long a stop signal waits for open calls to finish. Docker waits 10 s before it kills. */
const SHUTDOWN_GRACE_MS = 5_000;

const systemClock: Clock = {
    now: () => Date.now(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

/** `[]` is stdio, `['http']` is HTTP. Anything else prints usage to stderr and exits 2. */
function parseMode(argv: readonly string[]): Mode {
    if (argv.length === 0) return 'stdio';
    if (argv.length === 1 && argv[0] === 'http') return 'http';
    process.stderr.write('usage: ps4k-mcp          serve MCP over stdio\n       ps4k-mcp http     serve MCP over Streamable HTTP\n');
    process.exit(2);
}

async function main(): Promise<void> {
    const mode = parseMode(process.argv.slice(2));
    const loaded = loadConfig(process.env, mode);
    if (!loaded.ok) {
        process.stderr.write(`ps4k-mcp cannot start:\n${loaded.problems.map((problem) => `  ${problem}`).join('\n')}\n`);
        process.exit(2);
    }
    const { config } = loaded;

    const redactor = createRedactor([config.upstream.clientSecret]);
    const log = createLogger((line) => process.stderr.write(line), redactor);
    const app = createApp(config, { fetch: globalThis.fetch, clock: systemClock, log, redactor });

    let close: () => Promise<void>;
    switch (config.transport.kind) {
        case 'stdio': {
            const handle = serveStdio(app.factory, { onerror: (error) => log('error', 'stdio_error', { name: error.name }) });
            close = () => handle.close();
            log('info', 'serving_stdio', { tools: app.tools.length });
            break;
        }
        case 'http': {
            const { exposure } = config.transport;
            const token = bearerTokenOf(exposure);
            if (token !== null) redactor.add(token);
            const listening = await listen(exposure, createHttpHandler(exposure, app.factory, { log, ready: app.ready }), log);
            close = () => listening.close();
            log('info', 'serving_http', { port: listening.port, tools: app.tools.length });
            break;
        }
    }

    const shutdown = (signal: string): void => {
        log('info', 'shutdown', { signal });
        // A request to PerfectScale still open can hold `close` until the call deadline, so the process stops regardless after a grace period.
        setTimeout(() => {
            log('warn', 'shutdown_forced', { after_ms: SHUTDOWN_GRACE_MS });
            process.exit(1);
        }, SHUTDOWN_GRACE_MS).unref();
        void close().finally(() => process.exit(0));
    };
    process.once('SIGINT', () => shutdown('SIGINT'));
    process.once('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((error: unknown) => {
    process.stderr.write(`ps4k-mcp stopped: ${error instanceof Error ? error.message : 'unknown error'}\n`);
    process.exit(1);
});
