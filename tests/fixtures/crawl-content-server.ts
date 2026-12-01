/**
 * Content-fidelity fixture — a plain `node:http` server that serves seeded
 * bodies under a caller-chosen `content-encoding`, plus raw / drip / big /
 * json / echo endpoints.
 *
 * Every body derives from a numeric seed through the exported deterministic
 * generators, so a test recomputes the exact bytes it expects instead of
 * trusting the value it arranged. The server also records every request's
 * `rawHeaders` so tests can assert on server-observed wire bytes.
 */

import { createServer, type Server, type RequestListener, type ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { gzipSync, deflateSync, brotliCompressSync, zstdCompressSync } from "node:zlib";

/** One request as the server observed it. */
export interface ObservedRequest {
    readonly method: string;
    readonly url: string;
    /** `[name, value]` pairs in wire order, duplicates preserved. */
    readonly rawHeaders: Array<[string, string]>;
}

/** Handle returned by {@link startCrawlContentServer}. */
export interface CrawlContentServer {
    readonly server: Server;
    readonly baseUrl: string;
    readonly port: number;
    /** Requests observed so far, in arrival order. */
    readonly requests: readonly ObservedRequest[];
    /**
     * Requests that arrived on a socket while another response on that same
     * socket was still in flight. Zero means every request was written only
     * after the previous response finished (no HTTP/1.1 connection sharing).
     */
    readonly overlap: number;
    /** Drop the observed-request log (between phases of one test). */
    clearRequests(): void;
    close(): Promise<void>;
}

/** Fixed multibyte text for the drip endpoint: é is 2 bytes, 😀 is 4, 世界 is 3 each. */
export const EMOJI_TEXT = "héllo 😀 世界 end";

/** Fixed JSON object served by `/json`. */
export const JSON_BODY = {
    seed: 7,
    label: "json-body",
    nested: { ok: true, values: [1, 2, 3] },
} as const;

/** Deterministic PRNG (mulberry32) — same seed, same bytes on every run. */
function mulberry32(seed: number): () => number {
    let a = seed >>> 0;
    return () => {
        a |= 0;
        a = (a + 0x6d2b79f5) | 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

/** Deterministic pseudorandom bytes for a seed. */
export function seededBytes(seed: number, length: number): Uint8Array {
    const rand = mulberry32(seed);
    const out = new Uint8Array(length);
    for (let i = 0; i < length; i++) {
        out[i] = Math.floor(rand() * 256);
    }
    return out;
}

const TEXT_ALPHABET = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 .,;:!?\n";

/** Deterministic printable text for a seed (ASCII, so its UTF-8 length is `length`). */
export function seededText(seed: number, length: number): string {
    const rand = mulberry32(seed);
    let out = "";
    for (let i = 0; i < length; i++) {
        out += TEXT_ALPHABET.charAt(Math.floor(rand() * TEXT_ALPHABET.length));
    }
    return out;
}

type Encoder = (data: Uint8Array) => Uint8Array;

/**
 * Encoders keyed by lowercased token. `zstd` is present so the fixture can
 * produce a zstd body even though the client's ContentEncoding union has no
 * such member — the point of the zstd test is the client's rejection.
 */
const ENCODERS: Readonly<Record<string, Encoder>> = {
    gzip: (data) => new Uint8Array(gzipSync(data)),
    deflate: (data) => new Uint8Array(deflateSync(data)),
    br: (data) => new Uint8Array(brotliCompressSync(data)),
    zstd: (data) => new Uint8Array(zstdCompressSync(data)),
};

/** Flip four bytes in the middle so a checksummed stream fails to decode. */
function corruptMiddle(body: Uint8Array): Uint8Array {
    const out = new Uint8Array(body);
    const mid = Math.floor(out.length / 2);
    for (let i = 0; i < 4; i++) {
        const idx = mid + i;
        if (idx < out.length) {
            out[idx] = (out[idx] ?? 0) ^ 0xff;
        }
    }
    return out;
}

/** Write the whole body with an exact `content-length`. */
function sendExact(res: ServerResponse, status: number, headers: Record<string, string>, body: Uint8Array): void {
    res.writeHead(status, { ...headers, "content-length": body.length });
    res.end(body);
}

/** Write the body in `chunkSize` pieces with no `content-length` (chunked framing). */
function sendChunked(
    res: ServerResponse,
    status: number,
    headers: Record<string, string>,
    body: Uint8Array,
    chunkSize: number,
): void {
    res.writeHead(status, headers);
    let offset = 0;
    while (offset < body.length) {
        const end = Math.min(offset + chunkSize, body.length);
        res.write(body.subarray(offset, end));
        offset = end;
    }
    res.end();
}

/** Parse the request's rawHeaders into `[name, value]` pairs, duplicates preserved. */
function observedPairs(req: { rawHeaders: readonly string[] }): Array<[string, string]> {
    const pairs: Array<[string, string]> = [];
    for (let i = 0; i + 1 < req.rawHeaders.length; i += 2) {
        const name = req.rawHeaders[i];
        const value = req.rawHeaders[i + 1];
        if (name !== undefined && value !== undefined) {
            pairs.push([name, value]);
        }
    }
    return pairs;
}

/** Start the fixture on an ephemeral loopback port. */
export async function startCrawlContentServer(): Promise<CrawlContentServer> {
    const requests: ObservedRequest[] = [];
    const timers = new Set<ReturnType<typeof setInterval>>();
    const inFlightBySocket = new Map<Socket, number>();
    let totalOverlap = 0;

    const handler: RequestListener = (req, res) => {
        const url = req.url ?? "/";
        const parsed = new URL(url, "http://127.0.0.1");
        const params = parsed.searchParams;
        requests.push({
            method: req.method ?? "GET",
            url,
            rawHeaders: observedPairs(req),
        });

        // A request that arrives while this socket still has an unfinished
        // response was written by a client that did not wait for that response.
        const socket = req.socket;
        const inFlight = inFlightBySocket.get(socket) ?? 0;
        if (inFlight > 0) {
            totalOverlap += 1;
        }
        inFlightBySocket.set(socket, inFlight + 1);
        let responseSettled = false;
        const settleResponse = (): void => {
            if (responseSettled) {
                return;
            }
            responseSettled = true;
            const current = inFlightBySocket.get(socket);
            if (current !== undefined) {
                inFlightBySocket.set(socket, current - 1);
            }
        };
        res.on("finish", settleResponse);
        res.on("close", settleResponse);

        if (parsed.pathname === "/encode") {
            handleEncode(req, res, params);
            return;
        }
        if (parsed.pathname === "/drip") {
            handleDrip(res, params, timers);
            return;
        }
        if (parsed.pathname === "/raw") {
            const hex = params.get("hex") ?? "";
            const bytes = new Uint8Array(
                (hex.match(/[0-9a-fA-F]{2}/g) ?? []).map((pair) => Number.parseInt(pair, 16)),
            );
            sendExact(res, 200, { "content-type": "application/octet-stream" }, bytes);
            return;
        }
        if (parsed.pathname === "/big") {
            const bytes = Number(params.get("bytes") ?? "65536");
            const seed = Number(params.get("seed") ?? "3");
            sendChunked(res, 200, { "content-type": "application/octet-stream" }, seededBytes(seed, bytes), 64 * 1024);
            return;
        }
        if (parsed.pathname === "/json") {
            sendExact(res, 200, { "content-type": "application/json" }, new TextEncoder().encode(JSON.stringify(JSON_BODY)));
            return;
        }
        if (parsed.pathname === "/echo") {
            const pairs = observedPairs(req);
            sendExact(res, 200, { "content-type": "application/json" }, new TextEncoder().encode(JSON.stringify({ rawHeaders: pairs })));
            return;
        }
        sendExact(res, 404, { "content-type": "application/json" }, new TextEncoder().encode(JSON.stringify({ error: "not found", url })));
    };

    const server = createServer(handler);
    await new Promise<void>((resolve) => {
        server.listen(0, "127.0.0.1", () => {
            resolve();
        });
    });
    const addr = server.address();
    const port = typeof addr === "object" && addr !== null ? addr.port : 0;

    return {
        server,
        baseUrl: `http://127.0.0.1:${port}`,
        port,
        requests,
        get overlap(): number {
            return totalOverlap;
        },
        clearRequests(): void {
            requests.length = 0;
        },
        async close(): Promise<void> {
            for (const timer of timers) {
                clearInterval(timer);
            }
            timers.clear();
            await new Promise<void>((resolve) => {
                server.close(() => {
                    resolve();
                });
            });
        },
    };
}

/** `/encode?enc=<name>&corrupt=1&chunked=1&bytes=N&seed=S&text=1&head=1`. */
function handleEncode(
    req: { method?: string | undefined },
    res: ServerResponse,
    params: URLSearchParams,
): void {
    const enc = params.get("enc") ?? "identity";
    const seed = Number(params.get("seed") ?? "1");
    const bytes = Number(params.get("bytes") ?? "64");
    const useText = params.get("text") === "1";
    const corrupt = params.get("corrupt") === "1";
    const chunked = params.get("chunked") === "1";
    const head = params.get("head") === "1";

    const plain = useText
        ? new TextEncoder().encode(seededText(seed, bytes))
        : seededBytes(seed, bytes);
    const encoder = ENCODERS[enc.toLowerCase()];
    let body = encoder === undefined ? plain : encoder(plain);
    if (corrupt) {
        body = corruptMiddle(body);
    }

    const headers: Record<string, string> = {
        "content-type": useText ? "text/plain" : "application/octet-stream",
        // Set verbatim — odd casing and unknown names are the point.
        "content-encoding": enc,
    };

    if (head || req.method === "HEAD") {
        res.writeHead(200, { ...headers, "content-length": body.length });
        res.end();
        return;
    }
    if (chunked) {
        sendChunked(res, 200, headers, body, 8192);
        return;
    }
    sendExact(res, 200, headers, body);
}

/** `/drip?ms=4&emoji=1&bytes=N&seed=S` — one body byte per `ms` interval. */
function handleDrip(
    res: ServerResponse,
    params: URLSearchParams,
    timers: Set<ReturnType<typeof setInterval>>,
): void {
    const ms = Number(params.get("ms") ?? "4");
    const seed = Number(params.get("seed") ?? "7");
    const bytes = Number(params.get("bytes") ?? "16");
    const text = params.get("emoji") === "1" ? EMOJI_TEXT : seededText(seed, bytes);
    const body = new TextEncoder().encode(text);

    res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
    let offset = 0;
    const timer = setInterval(() => {
        if (offset >= body.length) {
            clearInterval(timer);
            timers.delete(timer);
            res.end();
            return;
        }
        res.write(body.subarray(offset, offset + 1));
        offset += 1;
    }, ms);
    timers.add(timer);
    res.on("close", () => {
        clearInterval(timer);
        timers.delete(timer);
    });
}
