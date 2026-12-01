/**
 * Recording fixture server for the crawl() plumbing tests.
 *
 * The behavior fixture answers a fixed route table and cannot report what it
 * received; the plumbing tests need SERVER-OBSERVED observables (the raw
 * request target, the exact header values, arrival counts) for URLs the route
 * table would 404. This server records every request and answers 200 to any
 * path, plus the two routes a redirect/cookie pin needs.
 *
 * Routes:
 *   GET /redirect/301 → 301 with Location: /land
 *   GET /set-cookie    → 200 with Set-Cookie: plumbing=1; Path=/
 *   anything else      → 200 JSON { "ok": true }
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

/** One server-observed request, captured at arrival time. */
export interface RecordedRequest {
    readonly method: string;
    /** Raw request target (path + query, exactly as it arrived on the wire). */
    readonly url: string;
    readonly headers: IncomingMessage["headers"];
    readonly rawHeaders: readonly string[];
    readonly body: string;
    /** Monotonic ms at arrival — for timing-between-arrivals assertions. */
    readonly at: number;
}

export interface PlumbingServerOptions {
    /**
     * Hook fired once per request, after the body is read and before the
     * response is written — lets a test drive behavior from the server side
     * (e.g. abort a signal from the first response).
     */
    readonly onRequest?: (request: RecordedRequest) => void;
    /**
     * Hold the FIRST response this many ms before writing it. A test that
     * aborts a signal from `onRequest` needs the abort to land before the
     * response bytes arrive, or the two race.
     */
    readonly firstResponseDelayMs?: number;
}

export interface PlumbingServer {
    readonly server: Server;
    readonly port: number;
    /** Base URL on the literal loopback host the server bound. */
    readonly baseUrl: string;
    /** Every request observed so far, in arrival order. */
    readonly requests: readonly RecordedRequest[];
}

/** Read a request body fully; GET/HEAD normally carry none. */
async function readBody(req: IncomingMessage): Promise<string> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
        chunks.push(Buffer.from(chunk));
    }
    return Buffer.concat(chunks).toString("utf8");
}

/** Send a JSON response. */
function sendJson(res: ServerResponse, status: number, body: unknown): void {
    const data = JSON.stringify(body);
    res.writeHead(status, {
        "content-type": "application/json",
        "content-length": Buffer.byteLength(data),
    });
    res.end(data);
}

/** Start the recording fixture on an ephemeral loopback port. */
export async function startPlumbingServer(
    options: PlumbingServerOptions = {},
): Promise<PlumbingServer> {
    const requests: RecordedRequest[] = [];
    const server = createServer((req, res) => {
        void (async () => {
            const body = await readBody(req);
            const record: RecordedRequest = {
                method: req.method ?? "GET",
                url: req.url ?? "/",
                headers: req.headers,
                rawHeaders: req.rawHeaders,
                body,
                at: Number(process.hrtime.bigint() / 1_000_000n),
            };
            requests.push(record);
            options.onRequest?.(record);
            if (requests.length === 1) {
                const holdMs = options.firstResponseDelayMs ?? 0;
                if (holdMs > 0) {
                    await new Promise((resolve) => {
                        setTimeout(resolve, holdMs);
                    });
                }
            }
            if (req.url === "/redirect/301") {
                res.writeHead(301, { location: "/land" });
                res.end();
                return;
            }
            if (req.url === "/set-cookie") {
                res.writeHead(200, { "content-type": "application/json", "set-cookie": "plumbing=1; Path=/" });
                res.end(JSON.stringify({ ok: true }));
                return;
            }
            sendJson(res, 200, { ok: true });
        })().catch(() => {
            res.destroy();
        });
    });
    await new Promise<void>((resolve) => {
        server.listen(0, "127.0.0.1", () => {
            resolve();
        });
    });
    const addr = server.address();
    const port = typeof addr === "object" && addr !== null ? addr.port : 0;
    return { server, port, baseUrl: `http://127.0.0.1:${port}`, requests };
}

/** Stop the recording fixture. */
export async function stopPlumbingServer(server: Server): Promise<void> {
    await new Promise<void>((resolve) => {
        server.close(() => {
            resolve();
        });
    });
}
