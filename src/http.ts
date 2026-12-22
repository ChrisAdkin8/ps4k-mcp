/**
 * Streamable HTTP transport. `createHttpHandler` is a plain `Request -> Response` function, so
 * the Host check, the bearer gate and the MCP endpoint are tested in process with no socket.
 * `listen` is the only code that opens one.
 *
 * The SDK handler verifies nothing by itself, so up to three checks run in front of it, in order:
 * Host header and Origin header (loopback binds only, against DNS rebinding), then the bearer token.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';

import { toNodeHandler } from '@modelcontextprotocol/node';
import {
    type AuthInfo,
    createMcpHandler,
    hostHeaderValidationResponse,
    localhostAllowedHostnames,
    localhostAllowedOrigins,
    type McpServerFactory,
    OAuthError,
    OAuthErrorCode,
    type OAuthTokenVerifier,
    originValidationResponse,
    requireBearerAuth,
} from '@modelcontextprotocol/server';

import { bearerTokenOf, type HttpExposure, type Secret } from './config.js';
import { type Logger, sdkLogger } from './log.js';

export interface HttpHandler {
    fetch(request: Request): Promise<Response>;
    close(): Promise<void>;
}

/**
 * Verifier for the one static token the operator configured. Plugging in JWT verification
 * later means replacing this function and nothing else, because the gate around it is the SDK's.
 */
export function staticTokenVerifier(expected: Secret): OAuthTokenVerifier {
    const digest = (value: string): Buffer => createHash('sha256').update(value).digest();
    const expectedDigest = digest(expected.reveal());
    return {
        verifyAccessToken(token) {
            if (!timingSafeEqual(digest(token), expectedDigest)) return Promise.reject(new OAuthError(OAuthErrorCode.InvalidToken, 'Invalid token'));
            // The SDK gate rejects a token without expiresAt and compares it with the wall clock, so it is real time and never an injected clock.
            // The real token is not copied, so it cannot travel further.
            return Promise.resolve({ token: '[static]', clientId: 'operator', scopes: [], expiresAt: Math.floor(Date.now() / 1000) + 3600 });
        },
    };
}

type Gate = (request: Request) => Promise<AuthInfo | Response>;

/** A caller that this server did not authenticate: on loopback without a token, or authenticated by the declared proxy. */
const LOOPBACK_CALLER: AuthInfo = { token: '', clientId: 'loopback', scopes: [] };
const PROXY_CALLER: AuthInfo = { token: '', clientId: 'proxy', scopes: [] };

/**
 * `/healthz` says the process serves HTTP. `/readyz` also says whether tool calls can work: it
 * answers 503 once PerfectScale has refused the configured credentials. Neither sends a request
 * upstream, because each would cost one of the few requests a minute.
 */
export function createHttpHandler(exposure: HttpExposure, factory: McpServerFactory, deps: { log: Logger; ready: () => boolean }): HttpHandler {
    const mcp = createMcpHandler(factory, {
        // No tool emits progress, so a single JSON body is always enough and proxies need no SSE support.
        responseMode: 'json',
        logger: sdkLogger(deps.log),
        onerror: (error) => deps.log('error', 'mcp_handler_error', { name: error.name }),
    });

    const token = bearerTokenOf(exposure);
    const unchecked = exposure.kind === 'loopback' ? LOOPBACK_CALLER : PROXY_CALLER;
    const gate: Gate = token === null ? () => Promise.resolve(unchecked) : requireBearerAuth({ verifier: staticTokenVerifier(token) });
    const loopback = exposure.kind === 'loopback';
    const allowedHosts = localhostAllowedHostnames();
    const allowedOrigins = localhostAllowedOrigins();

    return {
        async fetch(request) {
            const path = new URL(request.url).pathname;
            if (path === '/healthz') return new Response('ok');
            if (path === '/readyz') {
                return deps.ready() ? new Response('ok') : new Response('PerfectScale refused the configured credentials', { status: 503 });
            }
            if (path !== '/mcp') return new Response('Not found', { status: 404 });

            if (loopback) {
                const rejected = hostHeaderValidationResponse(request, allowedHosts) ?? originValidationResponse(request, allowedOrigins);
                if (rejected) return rejected;
            }
            const auth = await gate(request);
            if (auth instanceof Response) return auth;
            return mcp.fetch(request, { authInfo: auth });
        },
        close: () => mcp.close(),
    };
}

export interface Listening {
    readonly port: number;
    close(): Promise<void>;
}

export function listen(exposure: HttpExposure, handler: HttpHandler, log: Logger): Promise<Listening> {
    const handle = toNodeHandler(handler);
    const server = createServer((request, response) => void handle(request, response));
    return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(exposure.port, exposure.host, () => {
            server.off('error', reject);
            const address = server.address();
            const port = typeof address === 'object' && address !== null ? address.port : exposure.port;
            const auth = exposure.kind === 'loopback' ? (exposure.token === null ? 'none' : 'token') : exposure.auth.kind;
            log('info', 'http_listening', { host: exposure.host, port, auth });
            if (exposure.kind === 'network' && exposure.auth.kind === 'proxy') {
                log('warn', 'http_unauthenticated', {
                    message:
                        'No bearer token is checked. PS4K_MCP_HTTP_BEHIND_PROXY=true states that a proxy in front of this server authenticates every caller.',
                });
            }
            resolve({
                port,
                async close() {
                    const closed = new Promise<void>((done) => server.close(() => done()));
                    await handler.close();
                    server.closeAllConnections();
                    await closed;
                },
            });
        });
    });
}
