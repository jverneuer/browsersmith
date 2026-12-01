/**
 * Crawl HTTP target fixture — a plain `node:http` server that logs every
 * request it observes and serves the status/method/body/redirect/hostile
 * endpoints the WP-B crawl tests drive.
 *
 * Separate from `behavior-server.ts` (which the redirect/compression suite
 * owns) so the crawler-target campaign can add hostile endpoints without
 * touching an existing fixture. The server binds `127.0.0.1` on an ephemeral
 * port; `loopbackTransportFactory` from `fake-transport.ts` connects the real
 * fetch client to it with no TLS.
 */

import { createServer, type Server, type IncomingMessage, type ServerResponse } from "node:http";
import type { Socket } from "node:net";

/** One logged request, exactly as the server observed it. */
export interface CrawlHttpTargetRequestLog {
    /** 1-based arrival order across the server's lifetime. */
    readonly order: number;
    readonly method: string;
    /** Request-line target (path + query), not the absolute URL. */
    readonly url: string;
    readonly httpVersion: string;
    /** Raw header lines in wire order, name/value pairs flattened. */
    readonly rawHeaders: readonly string[];
    /** Request body bytes as lowercase hex; "" when the request carried none. */
    readonly bodyHex: string;
    /** Id of the socket the request arrived on. */
    readonly socketId: number;
}

/** Handle returned by {@link startCrawlHttpTargetsServer}. */
export interface CrawlHttpTargetsServer {
    readonly server: Server;
    readonly port: number;
    readonly baseUrl: string;
    /** Live request log, mutated in place as requests arrive. */
    readonly logs: CrawlHttpTargetRequestLog[];
    /** TCP connections accepted so far — the connection-reuse observable. */
    readonly connectionCount: number;
    /** Byte sizes of each response-body write the fixture issued (chunked `/body`). */
    readonly chunkWrites: number[];
    /** Trailers the fixture sent, in order. */
    readonly sentTrailers: Array<Record<string, string>>;
}

/** Hash a seed string to a 32-bit PRNG state (FNV-1a). */
function seedToUint32(seed: string): number {
    let hash = 2166136261;
    for (let i = 0; i < seed.length; i++) {
        hash ^= seed.charCodeAt(i);
        hash = Math.imul(hash, 16777619);
    }
    return hash >>> 0;
}

/** mulberry32 — small, deterministic, good enough for fixture bodies. */
function mulberry32(stateIn: number): () => number {
    let state = stateIn;
    return () => {
        state = (state + 0x6d2b79f5) >>> 0;
        let t = state;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

/**
 * Deterministic byte stream for a seed. Exported so a test recomputes the
 * exact expected bytes/hash without trusting the server's own copy.
 */
export function seededBytes(seed: string, length: number): Uint8Array {
    const next = mulberry32(seedToUint32(seed));
    const out = new Uint8Array(length);
    for (let i = 0; i < length; i++) {
        out[i] = Math.floor(next() * 256);
    }
    return out;
}

/** Send a JSON response with an exact content-length. */
function sendJson(res: ServerResponse, status: number, body: unknown): void {
    const data = JSON.stringify(body);
    res.writeHead(status, {
        "content-type": "application/json",
        "content-length": Buffer.byteLength(data),
    });
    res.end(data);
}

/** Read the whole request body; empty when the request carried none. */
async function readBody(req: IncomingMessage): Promise<Buffer> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
        chunks.push(Buffer.from(chunk));
    }
    return Buffer.concat(chunks);
}

/** Start the fixture on an ephemeral loopback port. */
export async function startCrawlHttpTargetsServer(): Promise<CrawlHttpTargetsServer> {
    const logs: CrawlHttpTargetRequestLog[] = [];
    const chunkWrites: number[] = [];
    const sentTrailers: Array<Record<string, string>> = [];
    const socketIds = new Map<Socket, number>();
    let arrivalOrder = 0;
    let socketSeq = 0;
    let connections = 0;

    const server = createServer((req, res) => {
        // A dead peer mid-body must not surface as an unhandled rejection.
        respond(req, res).catch(() => {
            req.socket.destroy();
        });
    });
    server.on("connection", (socket) => {
        connections += 1;
        socketSeq += 1;
        socketIds.set(socket, socketSeq);
    });

    await new Promise<void>((resolve) => {
        server.listen(0, "127.0.0.1", () => {
            resolve();
        });
    });
    const address = server.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    const baseUrl = `http://127.0.0.1:${port}`;

    async function respond(req: IncomingMessage, res: ServerResponse): Promise<void> {
        arrivalOrder += 1;
        const order = arrivalOrder;
        const url = req.url ?? "/";
        const socketId = socketIds.get(req.socket) ?? 0;
        const body = await readBody(req);
        const entry: CrawlHttpTargetRequestLog = {
            order,
            method: req.method ?? "",
            url,
            httpVersion: req.httpVersion,
            rawHeaders: [...req.rawHeaders],
            bodyHex: body.toString("hex"),
            socketId,
        };
        logs.push(entry);
        route(req, res, entry);
    }

    function route(req: IncomingMessage, res: ServerResponse, entry: CrawlHttpTargetRequestLog): void {
        const parsed = new URL(entry.url, "http://target.invalid");
        const path = parsed.pathname;

        if (path === "/early-hints") {
            res.writeEarlyHints({ link: "</style.css>; rel=preload" });
            sendJson(res, 200, { earlyHints: true });
            return;
        }
        if (path === "/echo") {
            sendJson(res, 200, entry);
            return;
        }
        const statusMatch = /^\/status\/(\d{3})$/u.exec(path);
        if (statusMatch !== null) {
            const code = Number(statusMatch[1]);
            // 204 and 304 are body-less by framing (RFC 9112 §6.3 item 1):
            // Node suppresses a body for them regardless of what we write.
            if (code === 204 || code === 304) {
                res.writeHead(code);
                res.end();
                return;
            }
            sendJson(res, code, { status: code });
            return;
        }
        const redirectMatch = /^\/redirect\/(\d{3})$/u.exec(path);
        if (redirectMatch !== null) {
            const code = Number(redirectMatch[1]);
            const to = parsed.searchParams.get("to") ?? "/status/200";
            const timesRaw = parsed.searchParams.get("times");
            const hops = timesRaw === null ? 1 : Math.max(1, Number(timesRaw));
            const location = hops <= 1
                ? to
                : `/redirect/${code}?to=${encodeURIComponent(to)}&times=${hops - 1}`;
            res.writeHead(code, { location });
            res.end();
            return;
        }
        if (path === "/loop/a") {
            res.writeHead(302, { location: "/loop/b" });
            res.end();
            return;
        }
        if (path === "/loop/b") {
            res.writeHead(302, { location: "/loop/a" });
            res.end();
            return;
        }
        if (path === "/body") {
            const bytesParam = parsed.searchParams.get("bytes");
            const length = bytesParam === null ? 0 : Math.max(0, Number(bytesParam));
            const chunked = parsed.searchParams.get("chunked") === "1";
            const trailers = parsed.searchParams.get("trailers") === "1";
            const seed = parsed.searchParams.get("seed") ?? "seed";
            const data = seededBytes(seed, length);
            if (chunked) {
                const headers: Record<string, string> = { "content-type": "application/octet-stream" };
                if (trailers) {
                    headers["trailer"] = "x-checksum";
                }
                res.writeHead(200, headers);
                const chunkSize = 65536;
                for (let offset = 0; offset < data.length; offset += chunkSize) {
                    const chunk = data.subarray(offset, Math.min(offset + chunkSize, data.length));
                    chunkWrites.push(chunk.length);
                    res.write(chunk);
                }
                if (trailers) {
                    const trailerValues = { "x-checksum": "wp-b" };
                    sentTrailers.push(trailerValues);
                    res.addTrailers(trailerValues);
                }
                res.end();
                return;
            }
            res.writeHead(200, {
                "content-type": "application/octet-stream",
                "content-length": String(data.length),
            });
            res.end(data);
            return;
        }
        if (path === "/kill") {
            req.socket.destroy();
            return;
        }
        if (path === "/truncate") {
            res.writeHead(200, { "content-length": "100" });
            // Close the socket only after the ten bytes flush, so the client
            // sees a framed body that came up short rather than a stall.
            res.end("0123456789", () => {
                req.socket.destroy();
            });
            return;
        }
        if (path === "/garbage") {
            req.socket.write("not http at all\r\n\r\n", () => {
                req.socket.destroy();
            });
            return;
        }
        if (path === "/http10") {
            req.socket.end("HTTP/1.0 200 OK\r\nContent-Type: text/plain\r\n\r\nhttp10-body");
            return;
        }
        if (path === "/stall-headers") {
            // Never answer: the client's timeout is the only way out.
            return;
        }
        if (path === "/stall-body") {
            res.writeHead(200, { "content-length": "100" });
            res.write("01234");
            return;
        }
        if (path === "/dup-length") {
            req.socket.end("HTTP/1.1 200 OK\r\ncontent-length: 5\r\ncontent-length: 6\r\n\r\nhello");
            return;
        }
        if (path === "/bighdr") {
            res.writeHead(200, { "x-big": "a".repeat(16384), "content-length": "2" });
            res.end("ok");
            return;
        }
        if (path === "/obshdr") {
            let value = "";
            for (let byte = 0x80; byte <= 0xff; byte++) {
                value += String.fromCodePoint(byte);
            }
            res.writeHead(200, { "x-obs": value, "content-length": "2" });
            res.end("ok");
            return;
        }
        sendJson(res, 404, { error: "not found", path });
    }

    return {
        server,
        port,
        baseUrl,
        logs,
        chunkWrites,
        sentTrailers,
        get connectionCount(): number {
            return connections;
        },
    };
}

/** Stop the fixture, destroying any socket a stalled test left open. */
export async function stopCrawlHttpTargetsServer(handle: CrawlHttpTargetsServer): Promise<void> {
    handle.server.closeAllConnections();
    await new Promise<void>((resolve) => {
        handle.server.close(() => {
            resolve();
        });
    });
}
