/**
 * Tiny crawling helper built on {@link createClient}.
 *
 * Not a framework — just enough to walk a list of URLs (or a sitemap) with a
 * shared connection pool + cookie jar, respecting robots-style per-host
 * concurrency and an optional delay. Real scraping frameworks add retries,
 * dedupe, and queues; this gives you the browsercore primitives in one call.
 */

import { createClient, type FetchResponse, type FetchOptions, type FetchClientOptions, type TlsPolicy } from "@browsercore/fetch";
import { createCookieJar, type CookieJar } from "@browsercore/cookies";
import type { ProfileId } from "@browsercore/profiles";
import { connectHttp3, type Http3Response } from "@browsercore/http3";
import { connectQuic, makeConnectionId, type ConnectionId, type UdpAddress } from "@browsercore/quic";
import { type DatagramTransport } from "@browsercore/contracts";
import { resolveProfile } from "./client.js";
import { defaultTlsHandshakeEngine, platform } from "./wiring.js";

/**
 * Resolve an optional v2 platform bundle for crawl's full-stack needs.
 *
 * Platform bundles are optional as of contracts 0.2.6 (a platform carries
 * exactly the capabilities its runtime has). crawl() runs the whole stack —
 * TCP+DNS, crypto, events, clock — so a missing bundle here is a wiring bug,
 * not a supported configuration: name the missing path and throw.
 */
function requireBundle<T>(bundle: T | undefined, path: string): T {
    if (bundle === undefined) {
        throw new Error(`crawl() requires platform.${path} — the platform is missing that capability`);
    }
    return bundle;
}

/** Resolved-once views of the bundles crawl() needs directly (the fetch
 *  client receives the whole `platform` and resolves the rest itself). */
const stack = {
    get crypto() {
        return requireBundle(platform.crypto, "crypto");
    },
    get time() {
        return requireBundle(platform.time, "time");
    },
    get events() {
        return requireBundle(platform.events, "events");
    },
};

/** Options for {@link crawl}. */
export interface CrawlOptions {
    /** Browser profile to impersonate. Defaults to chrome-140; pass "none" for the bare runtime stack. */
    readonly profile?: ProfileId | "none";
    /** Shared cookie jar (one is created if omitted). */
    readonly cookieJar?: CookieJar;
    /** Per-request fetch options merged into every call (headers, etc.). */
    readonly fetchOptions?: FetchOptions;
    /**
     * Politeness delay after every URL in ms, including the last. Default 0.
     * The wait uses a ref'd timer, so a pending crawl keeps the process alive
     * until it settles. Normalized silently: non-finite or negative values
     * behave as 0.
     */
    readonly delayMs?: number;
    /**
     * Max concurrent in-flight requests per host. Default 1 (serial).
     * Normalized silently: non-finite or below 1 falls back to 1, fractional
     * values floor toward zero (`2.5` starts two workers).
     */
    readonly concurrency?: number;
    /**
     * Request timeout in ms per URL. Default 30_000. Normalized silently:
     * negative or non-finite values become 0 (fail fast, deterministic).
     */
    readonly timeoutMs?: number;
    /**
     * Test seam: override how the transport for an origin is established.
     * Passed through to {@link FetchClientOptions.transportFactory} — when set,
     * the client connects to this instead of opening a real TCP + TLS
     * connection. Lets behavioral tests drive crawl() against an in-process
     * fixture server without a real network. Production callers never set this.
     */
    readonly transportFactory?: FetchClientOptions["transportFactory"];
    /**
     * Opt into HTTP/3 (QUIC) for every request in this crawl. When set, each
     * URL is fetched over a fresh HTTP/3 connection instead of the default
     * TCP + TLS + HTTP/1.1|HTTP/2 path. The value is a factory that returns a
     * {@link DatagramTransport} (UDP) bound to the target origin — the same
     * shape `@browsercore/quic`'s `connectQuic` consumes. HTTP/3 is still
     * experimental in this entrypoint: the connection is established per-URL,
     * request headers/body are sent, and the response status + body are mapped
     * into the same {@link CrawlResult} shape. No connection pooling, no
     * cookie-jar coordination across the HTTP/3 path yet.
     *
     * The crawler calls {@link Http3Connection.close} after each URL. Pass a
     * factory (not a live connection) so each URL gets a clean QUIC handshake.
     *
     * Defaults to `undefined` — HTTP/1.1|HTTP/2 over TCP + TLS.
     */
    readonly http3?: (host: string, port: number) => Promise<DatagramTransport> | DatagramTransport;
    /**
     * Certificate-verification policy for the client this crawl fetches
     * through — a {@link TlsPolicy} threaded verbatim onto
     * {@link FetchClientOptions.tls} (see the client option for the full
     * semantics): `certificateVerification` (`"none"`, `"chrome"`,
     * `"custom"`), the `certificatePolicy` sub-policy, and the raw-DER
     * `trustAnchors` field. An invalid policy raises the stack's
     * `FetchConfigError` out of `crawl()` before any request starts. The
     * policy applies to the default TCP + TLS path only — the experimental
     * {@link CrawlOptions.http3} path drives `connectQuic` directly and
     * performs no certificate verification (neither chain validation nor a
     * hostname check); it keeps working under the verified-by-default stack
     * only because `@browsercore/quic` passes an explicit unverified
     * certificate policy, and trust anchors and certificate policies are not
     * supported on that path.
     *
     * Defaults to `undefined` — the client's own default applies, which is
     * Chrome-style verification against the platform's root store (or the
     * anchors supplied through this option).
     */
    readonly tls?: TlsPolicy;
}

/** A single crawl result. `ok` carries the response; `error` the failure. */
export interface CrawlResult {
    readonly url: string;
    readonly ok: boolean;
    readonly status?: number;
    /** Present when the fetch succeeded over the default TCP + TLS path. */
    readonly response?: FetchResponse;
    /**
     * Present when the fetch succeeded over the experimental HTTP/3 (QUIC)
     * path — see {@link CrawlOptions.http3}. `Http3Response` carries raw
     * status + headers + body (it is *not* a {@link FetchResponse}); treat the
     * two response fields as mutually exclusive.
     */
    readonly http3Response?: Http3Response;
    readonly error?: string;
}

/** Default per-host concurrency — serial by default to be polite. */
const DEFAULT_CONCURRENCY = 1;

/**
 * Resolve the worker count from the caller's `concurrency`.
 *
 * A crawler configured from an environment variable must not crash or stall on
 * one bad number, so invalid values normalize instead of throwing: non-finite
 * or below one falls back to {@link DEFAULT_CONCURRENCY}, and fractional
 * values floor toward zero (`2.5` starts two workers).
 */
function resolveConcurrency(value: number | undefined): number {
    const requested = value ?? DEFAULT_CONCURRENCY;
    if (!Number.isFinite(requested)) {
        return DEFAULT_CONCURRENCY;
    }
    return Math.max(DEFAULT_CONCURRENCY, Math.floor(requested));
}

/**
 * Resolve the inter-request delay: non-finite or negative values become 0 so
 * the normalized delay always reaches the injected clock unclamped.
 */
function resolveDelayMs(value: number | undefined): number {
    const requested = value ?? 0;
    return Number.isFinite(requested) && requested > 0 ? requested : 0;
}

/**
 * Resolve the per-URL timeout. Absent keeps the stack's own default (the key
 * stays absent downstream); a negative or non-finite value becomes 0, which
 * fails fast instead of racing a sub-millisecond timer.
 */
function resolveTimeoutMs(value: number | undefined): number | undefined {
    if (value === undefined) {
        return undefined;
    }
    return Number.isFinite(value) && value >= 0 ? value : 0;
}

/**
 * Politeness delay that keeps the event loop alive while a crawl is pending.
 *
 * `Time.sleep` is unref'd on purpose — a runtime's idle wait must not pin the
 * process — but crawl() cannot use it here: when the last fetch of a worker
 * fails without leaving a pooled connection behind, the delay was the only
 * pending work, so the loop drained and Node exited 13 before crawl() settled
 * (#100). `setTimeout` is ref'd, so this delay holds the loop until it fires,
 * and each worker awaits its own timer so none outlives the crawl.
 */
function politenessDelay(ms: number): Promise<void> {
    return new Promise((resolve) => {
        stack.time.setTimeout(ms, resolve);
    });
}

/**
 * Default QUIC connection-id length (bytes) we generate for the HTTP/3 path.
 * 8 bytes matches the common browser/ server default and keeps the long-header
 * GREASE budget reasonable.
 */
const QUIC_CONNECTION_ID_LEN = 8;

/** Generate a random QUIC connection id of `length` bytes. */
const randomConnectionId = (length: number): ConnectionId =>
    makeConnectionId(stack.crypto.provider.randomBytes(length));

/** Resolve the UDP address family for a host string (naive IPv6 detection). */
function familyForHost(host: string): 4 | 6 {
    return host.includes(":") ? 6 : 4;
}

/**
 * Fetch a single URL over HTTP/3 (QUIC) and map the result into the crawl
 * result shape. Each call establishes a fresh QUIC + HTTP/3 connection — no
 * pooling, no cookie-jar coordination. The connection is always closed before
 * returning.
 *
 * The request body (if any) is encoded from string -> UTF-8 bytes to satisfy
 * the HTTP/3 layer's `Bytes` contract. Headers from `fetchOptions` are copied
 * verbatim; the caller controls Accept / User-Agent / etc.
 */
async function fetchHttp3(
    url: string,
    factory: (host: string, port: number) => Promise<DatagramTransport> | DatagramTransport,
    fetchOptions?: FetchOptions,
    timeoutMs?: number,
): Promise<CrawlResult> {
    let parsed: URL;
    try {
        parsed = new URL(url);
    } catch {
        return { url, ok: false, error: `invalid URL: ${url}` };
    }
    const scheme = parsed.protocol === "https:" ? "https" : "http";
    const host = parsed.hostname;
    const defaultPort = scheme === "https" ? 443 : 80;
    const port = parsed.port === "" ? defaultPort : Number(parsed.port);
    // HTTP/3 always runs over HTTPS in practice; honour the URL scheme.
    if (scheme !== "https") {
        return { url, ok: false, error: `HTTP/3 requires https (got ${parsed.protocol})` };
    }
    const path = parsed.pathname + parsed.search;

    let transport: DatagramTransport;
    try {
        transport = await factory(host, port);
    } catch (err) {
        return { url, ok: false, error: err instanceof Error ? err.message : String(err) };
    }

    const peer: UdpAddress = { address: host, port, family: familyForHost(host) };
    const handshakeTimeoutMs = timeoutMs ?? 10_000;

    // The TLS 1.3 handshake engine is injected EXPLICITLY (contracts
    // `TlsHandshakeEngine`, backed by @browsercore/tls in wiring.ts) — quic's
    // deprecated dynamic-import default never runs for browsersmith callers.
    const quic = await connectQuic({
        transport,
        peer,
        serverName: host,
        initialDcid: randomConnectionId(QUIC_CONNECTION_ID_LEN),
        initialScid: randomConnectionId(QUIC_CONNECTION_ID_LEN),
        handshakeTimeoutMs,
        handshakeEngine: defaultTlsHandshakeEngine(),
        clock: stack.time,
    });

    const http3 = await connectHttp3({
        quic,
        settingsAckTimeoutMs: handshakeTimeoutMs,
        clock: stack.time,
        events: stack.events,
    });

    try {
        const headers = new Map<string, string>();
        if (fetchOptions?.headers !== undefined) {
            for (const [k, value] of Object.entries(fetchOptions.headers)) {
                headers.set(k, value);
            }
        }
        const body = fetchOptions?.body;
        const bodyBytes = body === undefined
            ? undefined
            : typeof body === "string"
                ? new TextEncoder().encode(body)
                : body;
        const res = await http3.request({
            method: fetchOptions?.method ?? "GET",
            scheme,
            authority: parsed.host,
            path,
            headers,
            body: bodyBytes,
        });
        return {
            url,
            ok: res.statusCode >= 200 && res.statusCode < 400,
            status: res.statusCode,
            http3Response: res,
        };
    } catch (err) {
        return { url, ok: false, error: err instanceof Error ? err.message : String(err) };
    } finally {
        await http3.close();
    }
}

/**
 * Crawl a list of URLs with a shared client (pooled connections + cookie jar).
 *
 * Each URL is fetched with the configured profile; cookies flow between
 * requests via the shared jar. Results are returned in input order. A failed
 * fetch (timeout, network error) does not abort the crawl — it is recorded as
 * `{ ok: false, error }` and the next URL proceeds.
 *
 * The politeness delay waits on a ref'd timer, so a pending crawl keeps the
 * process alive until it settles: awaiting crawl() always yields the results,
 * even when its last fetch failed (#100).
 *
 * @example
 * ```ts
 * const results = await crawl([
 *   "https://example.com/",
 *   "https://example.com/page-2",
 * ]);
 * for (const r of results) console.log(r.url, r.status);
 * ```
 */
export async function crawl(
    urls: readonly string[],
    options?: CrawlOptions,
): Promise<CrawlResult[]> {
    const profile = resolveProfile(options?.profile);
    const jar = options?.cookieJar ?? createCookieJar();
    // Numeric options resolve once, here: each normalizer documents its rule
    // on the CrawlOptions field and returns a value safe to hand to the clock,
    // the fetch layer and the worker loop.
    const delayMs = resolveDelayMs(options?.delayMs);
    const concurrency = resolveConcurrency(options?.concurrency);
    const timeoutMs = resolveTimeoutMs(options?.timeoutMs);
    // Assemble client options so absent optionals stay absent — under
    // exactOptionalPropertyTypes, `{ transportFactory: undefined }` is rejected
    // because the field's type is `(host, port) => ...` (no `undefined`).
    // The lazy `platform` is passed whole (fetch's single decoupled injection
    // seam): it resolves net/dns/events/crypto/compression from it — crypto
    // included, which the real-TCP path requires for the TLS handshake.
    const clientOptions: { -readonly [K in keyof FetchClientOptions]: FetchClientOptions[K] } = {
        cookieJar: jar,
        platform,
    };
    if (profile !== undefined) {
        clientOptions.profile = profile;
    }
    if (options?.transportFactory !== undefined) {
        clientOptions.transportFactory = options.transportFactory;
    }
    // Same absent-stays-absent rule as transportFactory: with no tls option
    // the client options carry no tls key (byte-identical to before the
    // option existed). The value is threaded verbatim — fetch validates it
    // (typed FetchConfigError out of this call, before any request) and owns
    // anchor resolution; browsersmith adds no opinion of its own.
    if (options?.tls !== undefined) {
        clientOptions.tls = options.tls;
    }
    const client = createClient(clientOptions);

    const results: CrawlResult[] = Array.from({ length: urls.length });
    // Process in batches of `concurrency` per host. Simple and polite.
    let cursor = 0;
    const http3Factory = options?.http3;
    // Positive guard computed once, outside the loop: a non-negated name keeps
    // the no-negated-condition rule happy and avoids re-testing per-URL.
    const usingHttp3 = http3Factory !== undefined;
    async function worker(): Promise<void> {
        while (cursor < urls.length) {
            const index = cursor;
            cursor += 1;
            const url = urls[index];
            if (url === undefined) {
                continue;
            }
            if (usingHttp3) {
                // Experimental HTTP/3 path: one QUIC + HTTP/3 connection per URL.
                const merged: FetchOptions = {
                    ...options?.fetchOptions,
                    ...(timeoutMs === undefined ? {} : { timeoutMs }),
                };
                // oxlint-disable-next-line no-await-in-loop — sequential fetch within each worker is intentional for per-host politeness
                results[index] = await fetchHttp3(url, http3Factory, merged, timeoutMs);
            } else {
                try {
                    const merged: FetchOptions = {
                        ...options?.fetchOptions,
                        ...(timeoutMs === undefined ? {} : { timeoutMs }),
                    };
                    // oxlint-disable-next-line no-await-in-loop — sequential fetch within each worker is intentional for per-host politeness
                    const response = await client.fetch(url, merged);
                    results[index] = {
                        url,
                        ok: response.status >= 200 && response.status < 400,
                        status: response.status,
                        response,
                    };
                } catch (err) {
                    results[index] = {
                        url,
                        ok: false,
                        error: err instanceof Error ? err.message : String(err),
                    };
                }
            }
            // oxlint-disable-next-line no-await-in-loop — sequential delay between batches is intentional for politeness
            await politenessDelay(delayMs);
        }
    }
    const workers: Promise<void>[] = [];
    for (let i = 0; i < Math.max(1, concurrency); i++) {
        workers.push(worker());
    }
    await Promise.all(workers);
    await client.close();
    return results;
}
