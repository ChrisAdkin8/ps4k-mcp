/**
 * Configuration boundary. The only module that interprets environment variables.
 * Everything downstream receives a parsed `Config` and never re-validates it.
 */

/**
 * A value that must never be printed. String conversion, JSON and `util.inspect`
 * all yield "[redacted]". Only the code that puts the value on the wire calls `reveal()`.
 */
export class Secret {
    readonly #value: string;

    constructor(value: string) {
        this.#value = value;
    }

    reveal(): string {
        return this.#value;
    }

    toString(): string {
        return '[redacted]';
    }

    toJSON(): string {
        return '[redacted]';
    }

    [Symbol.for('nodejs.util.inspect.custom')](): string {
        return '[redacted]';
    }
}

export type Mode = 'stdio' | 'http';

interface EnvVar {
    /** Modes in which the variable is read. A variable outside its mode is ignored, not rejected. */
    readonly modes: readonly Mode[];
    /** Shown in the README table. `null` means required. */
    readonly default: string | null;
    readonly doc: string;
}

/**
 * Every environment variable the server reads. `loadConfig` reads only these names,
 * and the README configuration table is generated from this object.
 */
export const ENV = {
    PERFECTSCALE_CLIENT_ID: { modes: ['stdio', 'http'], default: null, doc: 'API token ID.' },
    PERFECTSCALE_CLIENT_SECRET: { modes: ['stdio', 'http'], default: null, doc: 'API token secret. Never logged or returned.' },
    PERFECTSCALE_BASE_URL: {
        modes: ['stdio', 'http'],
        default: 'https://api.app.perfectscale.io/public/v1',
        doc: 'Set for a self-hosted edition. Must be `https`, or `http` to a loopback host only, with no query string, fragment or user name and password. The server follows no redirect from it.',
    },
    PS4K_MCP_ALLOW_DELETE: {
        modes: ['stdio', 'http'],
        default: 'false',
        doc: '`true` registers `ps_delete_cluster`. The token then needs a role above Read Only.',
    },
    PS4K_MCP_CACHE_TTL_SECONDS: { modes: ['stdio', 'http'], default: '300', doc: 'How long a fetched result is reused.' },
    PS4K_MCP_MAX_WAIT_SECONDS: {
        modes: ['stdio', 'http'],
        default: '30',
        doc: 'Longest one tool call waits for the rate limit, in total. A call that would wait longer fails with the reset time.',
    },
    PS4K_MCP_CALL_TIMEOUT_SECONDS: {
        modes: ['stdio', 'http'],
        default: '50',
        doc: 'Longest one tool call runs, in total: rate limit waits, requests and retries together. A call that reaches it fails and says so. Keep it below the tool timeout of your MCP client, which is often 60 seconds.',
    },
    PS4K_MCP_MAX_RESULT_CHARS: { modes: ['stdio', 'http'], default: '24000', doc: 'Size budget of one tool result.' },
    PS4K_MCP_HTTP_HOST: { modes: ['http'], default: '127.0.0.1', doc: 'Bind address in `http` mode.' },
    PS4K_MCP_HTTP_PORT: { modes: ['http'], default: '3000', doc: 'Port in `http` mode.' },
    PORT: { modes: ['http'], default: '', doc: 'Port in `http` mode when `PS4K_MCP_HTTP_PORT` is unset. Cloud Run sets it.' },
    PS4K_MCP_HTTP_TOKEN: {
        modes: ['http'],
        default: '',
        doc: 'Bearer token MCP clients must send. At least 16 visible ASCII characters, with no space and no comma. Required on a non-loopback host unless `PS4K_MCP_HTTP_BEHIND_PROXY=true`.',
    },
    PS4K_MCP_HTTP_BEHIND_PROXY: {
        modes: ['http'],
        default: 'false',
        doc: '`true` lets a non-loopback host start without a token, for platforms whose proxy authenticates callers and owns the `Authorization` header (for example Cloud Run with IAM). It cannot be combined with `PS4K_MCP_HTTP_TOKEN`.',
    },
} as const satisfies Record<string, EnvVar>;

export type EnvName = keyof typeof ENV;

export interface Upstream {
    readonly baseUrl: URL;
    readonly clientId: string;
    readonly clientSecret: Secret;
}

export interface Policy {
    readonly cacheTtlMs: number;
    /** Longest one tool call sleeps for rate budget in total before failing fast. */
    readonly maxWaitMs: number;
    readonly maxResultChars: number;
    /** Longest one tool call runs in total, waits and requests together. Every request of the call is cut off when it is reached. */
    readonly callTimeoutMs: number;
    readonly cacheEntries: number;
}

/**
 * How the HTTP endpoint is exposed. A network bind carries either a token or the operator's
 * statement that a proxy in front of it authenticates callers, so "reachable from the network
 * and unauthenticated by accident" is not a state the server can be in.
 */
export type HttpExposure =
    | { readonly kind: 'loopback'; readonly host: string; readonly port: number; readonly token: Secret | null }
    | {
          readonly kind: 'network';
          readonly host: string;
          readonly port: number;
          readonly auth: { readonly kind: 'token'; readonly token: Secret } | { readonly kind: 'proxy' };
      };

/** The bearer token callers must present, or `null` when this server does not check one. */
export function bearerTokenOf(exposure: HttpExposure): Secret | null {
    if (exposure.kind === 'loopback') return exposure.token;
    return exposure.auth.kind === 'token' ? exposure.auth.token : null;
}

export type Transport = { readonly kind: 'stdio' } | { readonly kind: 'http'; readonly exposure: HttpExposure };

export interface Config {
    readonly upstream: Upstream;
    /** False unless the operator opted in. Destructive tools are not registered when false. */
    readonly allowDestructive: boolean;
    readonly policy: Policy;
    readonly transport: Transport;
}

export type ConfigResult =
    | { readonly ok: true; readonly config: Config }
    /** Every problem at once, phrased for the operator. A problem names the variable and never its value. */
    | { readonly ok: false; readonly problems: readonly string[] };

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost']);

/** The SDK takes the token up to the first space of the `Authorization` header, and a token with a comma never matched either, so both would lock every caller out. */
const HTTP_TOKEN = /^[\x21-\x2b\x2d-\x7e]{16,}$/;

/** Fixed, not configurable. */
const CACHE_ENTRIES = 32;

/**
 * Parse the environment for one mode. Pure. It does not touch `process`, so tests pass a plain object.
 */
export function loadConfig(env: Readonly<Record<string, string | undefined>>, mode: Mode): ConfigResult {
    const problems: string[] = [];
    const isSet = (name: EnvName): boolean => (env[name]?.trim() ?? '') !== '';
    const value = (name: EnvName): string => (isSet(name) ? (env[name]?.trim() ?? '') : (ENV[name].default ?? ''));
    const required = (name: EnvName): string => {
        const raw = value(name);
        if (raw === '') problems.push(`${name} is required.`);
        return raw;
    };
    const flag = (name: EnvName): boolean => {
        const raw = value(name);
        if (raw !== 'true' && raw !== 'false') problems.push(`${name} must be true or false.`);
        return raw === 'true';
    };
    const integer = (name: EnvName, max = Number.MAX_SAFE_INTEGER): number => {
        const raw = value(name);
        const parsed = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
        if (!(parsed >= 1 && parsed <= max)) problems.push(`${name} must be a whole number from 1 to ${max}.`);
        return parsed;
    };

    const clientId = required('PERFECTSCALE_CLIENT_ID');
    const clientSecret = required('PERFECTSCALE_CLIENT_SECRET');
    const baseUrlText = value('PERFECTSCALE_BASE_URL').replace(/\/+$/, '');
    const baseUrl = URL.canParse(baseUrlText) ? new URL(baseUrlText) : null;
    const loopbackHttp = baseUrl?.protocol === 'http:' && LOOPBACK_HOSTS.has(baseUrl.hostname.replace(/^\[|\]$/g, ''));
    if (baseUrl?.protocol !== 'https:' && !loopbackHttp) {
        problems.push('PERFECTSCALE_BASE_URL must be an https URL. Plain http is accepted only for a loopback host.');
    }
    // The client appends each path to this URL as text, so anything after the path would end up inside every request URL.
    if (baseUrl !== null && (/[?#]/.test(baseUrlText) || baseUrl.username !== '' || baseUrl.password !== '')) {
        problems.push('PERFECTSCALE_BASE_URL must not carry a query string, a fragment, or a user name and password.');
    }

    const allowDestructive = flag('PS4K_MCP_ALLOW_DELETE');
    const policy: Policy = {
        cacheTtlMs: integer('PS4K_MCP_CACHE_TTL_SECONDS') * 1000,
        maxWaitMs: integer('PS4K_MCP_MAX_WAIT_SECONDS') * 1000,
        maxResultChars: integer('PS4K_MCP_MAX_RESULT_CHARS'),
        callTimeoutMs: integer('PS4K_MCP_CALL_TIMEOUT_SECONDS', 3600) * 1000,
        cacheEntries: CACHE_ENTRIES,
    };

    let transport: Transport = { kind: 'stdio' };
    if (mode === 'http') {
        const host = value('PS4K_MCP_HTTP_HOST');
        const port = integer(!isSet('PS4K_MCP_HTTP_PORT') && isSet('PORT') ? 'PORT' : 'PS4K_MCP_HTTP_PORT', 65_535);
        const tokenText = value('PS4K_MCP_HTTP_TOKEN');
        const token = tokenText === '' ? null : new Secret(tokenText);
        if (token !== null && !HTTP_TOKEN.test(tokenText)) {
            problems.push('PS4K_MCP_HTTP_TOKEN must be at least 16 visible ASCII characters, with no space and no comma.');
        }
        const behindProxy = flag('PS4K_MCP_HTTP_BEHIND_PROXY');
        if (token !== null && behindProxy) {
            problems.push(
                'PS4K_MCP_HTTP_TOKEN and PS4K_MCP_HTTP_BEHIND_PROXY=true cannot both be set. ' +
                    'Behind such a proxy the Authorization header carries the proxy token, so this server could never check its own. Set one of the two.',
            );
        }
        if (LOOPBACK_HOSTS.has(host)) {
            transport = { kind: 'http', exposure: { kind: 'loopback', host, port, token } };
        } else if (token !== null) {
            transport = { kind: 'http', exposure: { kind: 'network', host, port, auth: { kind: 'token', token } } };
        } else if (behindProxy) {
            transport = { kind: 'http', exposure: { kind: 'network', host, port, auth: { kind: 'proxy' } } };
        } else {
            problems.push(
                'PS4K_MCP_HTTP_HOST is not a loopback address, so PS4K_MCP_HTTP_TOKEN is required. ' +
                    'Set PS4K_MCP_HTTP_BEHIND_PROXY=true only when a proxy in front of this server authenticates every caller.',
            );
        }
    }

    if (problems.length > 0 || baseUrl === null) return { ok: false, problems };
    return {
        ok: true,
        config: {
            upstream: { baseUrl, clientId, clientSecret: new Secret(clientSecret) },
            allowDestructive,
            policy,
            transport,
        },
    };
}
