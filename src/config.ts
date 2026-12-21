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
        doc: 'Set for a self-hosted edition.',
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
    PS4K_MCP_MAX_RESULT_CHARS: { modes: ['stdio', 'http'], default: '24000', doc: 'Size budget of one tool result.' },
    PS4K_MCP_HTTP_HOST: { modes: ['http'], default: '127.0.0.1', doc: 'Bind address in `http` mode.' },
    PS4K_MCP_HTTP_PORT: { modes: ['http'], default: '3000', doc: 'Port in `http` mode.' },
    PS4K_MCP_HTTP_TOKEN: {
        modes: ['http'],
        default: '',
        doc: 'Bearer token MCP clients must send. Required on a non-loopback host unless `PS4K_MCP_HTTP_BEHIND_PROXY=true`.',
    },
    PS4K_MCP_HTTP_BEHIND_PROXY: {
        modes: ['http'],
        default: 'false',
        doc: '`true` lets a non-loopback host start without a token, for platforms whose proxy authenticates callers and owns the `Authorization` header (for example Cloud Run with IAM).',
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
    /** Fixed, not configurable: 60 s per upstream request, 32 cached responses. */
    readonly requestTimeoutMs: number;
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

/** Fixed, not configurable. */
const REQUEST_TIMEOUT_MS = 60_000;
const CACHE_ENTRIES = 32;

/**
 * Parse the environment for one mode. Pure. It does not touch `process`, so tests pass a plain object.
 */
export function loadConfig(env: Readonly<Record<string, string | undefined>>, mode: Mode): ConfigResult {
    const problems: string[] = [];
    const value = (name: EnvName): string => {
        const raw = env[name]?.trim();
        return raw === undefined || raw === '' ? (ENV[name].default ?? '') : raw;
    };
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
    let baseUrl: URL | null = null;
    try {
        const parsed = new URL(value('PERFECTSCALE_BASE_URL').replace(/\/+$/, ''));
        if (parsed.protocol === 'https:' || parsed.protocol === 'http:') baseUrl = parsed;
    } catch {
        baseUrl = null;
    }
    if (baseUrl === null) problems.push('PERFECTSCALE_BASE_URL must be an http or https URL.');

    const allowDestructive = flag('PS4K_MCP_ALLOW_DELETE');
    const policy: Policy = {
        cacheTtlMs: integer('PS4K_MCP_CACHE_TTL_SECONDS') * 1000,
        maxWaitMs: integer('PS4K_MCP_MAX_WAIT_SECONDS') * 1000,
        maxResultChars: integer('PS4K_MCP_MAX_RESULT_CHARS'),
        requestTimeoutMs: REQUEST_TIMEOUT_MS,
        cacheEntries: CACHE_ENTRIES,
    };

    let transport: Transport = { kind: 'stdio' };
    if (mode === 'http') {
        const host = value('PS4K_MCP_HTTP_HOST');
        const port = integer('PS4K_MCP_HTTP_PORT', 65_535);
        const tokenText = value('PS4K_MCP_HTTP_TOKEN');
        const token = tokenText === '' ? null : new Secret(tokenText);
        const behindProxy = flag('PS4K_MCP_HTTP_BEHIND_PROXY');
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
