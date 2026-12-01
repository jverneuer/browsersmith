/**
 * Scheduling fixture — a plain `node:http` server that observes crawl()'s
 * request timing from the server side: when each request arrives, how many
 * are in flight at once, and which socket each arrived on.
 *
 * Endpoints:
 *   GET /wait?ms=N → waits N ms, then 200 JSON `{ path }`
 *   GET /land       → 200 JSON `{ path }` at once
 *   GET /body?i=N   → 200 `body:<path>` at once, unique per URL
 *
 * Timestamps come from `performance.now()` (monotonic), so deltas are stable
 * regardless of wall-clock adjustments.
 */

import { createServer, type Server, type RequestListener, type ServerResponse } from "node:http";
import { connect as connectNet, type Socket } from "node:net";
import type { Transport } from "@browsercore/transport";
import { LoopbackTransport } from "./fake-transport.js";

/** One observed request arrival. */
export interface Arrival {
    readonly url: string;
    readonly path: string;
    /** `performance.now()` when the request headers arrived. */
    readonly at: number;
    readonly socket: Socket;
    /** Stable id for the TCP connection this request arrived on. */
    readonly connectionId: number;
}

/** One observed response completion. */
export interface Completion {
    readonly path: string;
    /** `performance.now()` when the response finished. */
    readonly at: number;
}

/** Handle to a running scheduling fixture. */
export interface SchedulingServer {
    readonly server: Server;
    readonly port: number;
    readonly baseUrl: string;
    /** Most requests in flight at the same moment. */
    highWaterMark(): number;
    /** Arrivals in arrival order, with timestamps. */
    arrivals(): readonly Arrival[];
    /** Completions in completion order, with timestamps. */
    completions(): readonly Completion[];
    /** Total TCP connections accepted. */
    connectionCount(): number;
    /** Currently open sockets. */
    openSockets(): number;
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

/** Start the scheduling fixture on an ephemeral 127.0.0.1 port. */
export async function startSchedulingServer(): Promise<SchedulingServer> {
    const arrivals: Arrival[] = [];
    const completions: Completion[] = [];
    const sockets = new Set<Socket>();
    const connectionIds = new Map<Socket, number>();
    let inFlight = 0;
    let highWater = 0;
    let connections = 0;

    const connectionIdOf = (socket: Socket): number => {
        const existing = connectionIds.get(socket);
        if (existing !== undefined) {
            return existing;
        }
        // A socket the "connection" listener missed (should not happen) still
        // needs a stable identity.
        const assigned = connections + 1;
        connectionIds.set(socket, assigned);
        return assigned;
    };

    const handler: RequestListener = (req, res) => {
        const url = req.url ?? "/";
        const parsed = new URL(url, "http://127.0.0.1");
        const socket = req.socket;
        arrivals.push({ url, path: url, at: performance.now(), socket, connectionId: connectionIdOf(socket) });
        inFlight += 1;
        highWater = Math.max(highWater, inFlight);
        let settled = false;
        const finish = (): void => {
            if (settled) {
                return;
            }
            settled = true;
            inFlight -= 1;
            completions.push({ path: url, at: performance.now() });
        };
        res.once("close", finish);

        if (parsed.pathname === "/land") {
            sendJson(res, 200, { path: url });
            return;
        }
        if (parsed.pathname === "/body") {
            const text = `body:${url}`;
            res.writeHead(200, {
                "content-type": "text/plain",
                "content-length": Buffer.byteLength(text),
            });
            res.end(text);
            return;
        }
        if (parsed.pathname === "/wait") {
            const ms = Number(parsed.searchParams.get("ms") ?? "0");
            setTimeout(() => {
                sendJson(res, 200, { path: url });
            }, ms);
            return;
        }
        sendJson(res, 404, { path: url });
    };

    const server = createServer(handler);
    // Node's default keep-alive timeout is 5s. A worker whose response was
    // misread on a shared connection stalls until the server closes that idle
    // socket, so the default would add ~6s to every concurrency test; 200ms
    // keeps the pinned retry quick without closing a connection between the
    // 60ms-spaced requests those tests rely on.
    server.keepAliveTimeout = 200;
    server.on("connection", (socket: Socket) => {
        connections += 1;
        sockets.add(socket);
        connectionIds.set(socket, connections);
        socket.once("close", () => {
            sockets.delete(socket);
        });
    });
    await new Promise<void>((resolve) => {
        server.listen(0, "127.0.0.1", resolve);
    });
    const addr = server.address();
    const port = typeof addr === "object" && addr !== null ? addr.port : 0;
    return {
        server,
        port,
        baseUrl: `http://127.0.0.1:${port}`,
        highWaterMark: () => highWater,
        arrivals: () => arrivals.slice(),
        completions: () => completions.slice(),
        connectionCount: () => connections,
        openSockets: () => sockets.size,
    };
}

/** Stop the scheduling fixture, dropping any socket still open. */
export async function stopSchedulingServer(handle: SchedulingServer): Promise<void> {
    handle.server.closeAllConnections();
    await new Promise<void>((resolve) => {
        handle.server.close(() => {
            resolve();
        });
    });
}

/**
 * A `transportFactory` that honors the dialed port instead of pinning one.
 * Lets a multi-origin scheduling test point two fixture servers at one
 * client without DNS.
 */
export function perPortLoopbackTransportFactory(): (host: string, port: number) => Promise<Transport> {
    return async (_host, port) => {
        const socket = connectNet({ host: "127.0.0.1", port });
        const transport = new LoopbackTransport(socket, "127.0.0.1", port);
        if (socket.readyState !== "open") {
            await new Promise<void>((resolve, reject) => {
                socket.once("connect", resolve);
                socket.once("error", reject);
            });
        }
        return transport;
    };
}
