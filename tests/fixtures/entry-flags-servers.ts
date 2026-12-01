/**
 * Loopback servers for the entry-flag tests.
 *
 * Every server binds 127.0.0.1 on an OS-assigned port, so the client under test
 * traverses the real platform adapters (nodeDns lookup, nodeNet socket, the
 * HTTP/1.1 wire) and the assertions read SERVER-OBSERVED observables: the bytes
 * and headers received, the request order, the accepted-socket count. No test
 * contacts a public host.
 */

import {
    createServer as createHttpServer,
    type IncomingMessage,
    type Server,
    type ServerResponse,
} from "node:http";
import * as net from "node:net";

/**
 * Fail-don't-hang budget for one await or poll. Deliberately generous: a
 * loopback dial can take seconds on a loaded runner, and this guard exists to
 * fail the test rather than hang it — it asserts no latency bound.
 */
export const HANG_GUARD_MS = 5_000;

/** Rejects if `operation` does not settle within the hang guard. */
export async function bounded<T>(operation: Promise<T>, label: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
            reject(new Error(`${label} did not settle within ${HANG_GUARD_MS}ms`));
        }, HANG_GUARD_MS);
    });
    try {
        return await Promise.race([operation, timeout]);
    } finally {
        clearTimeout(timer);
    }
}

/** Poll `condition` until it holds or the hang guard expires. */
export async function waitFor(condition: () => boolean, label: string): Promise<void> {
    const deadline = Date.now() + HANG_GUARD_MS;
    while (!condition()) {
        if (Date.now() > deadline) {
            throw new Error(`${label} did not become true within ${HANG_GUARD_MS}ms`);
        }
        await new Promise((resolveSleep) => {
            setTimeout(resolveSleep, 5);
        });
    }
}

/** Listen on an OS-assigned 127.0.0.1 port; resolve with the port. */
export function listen(server: Server | net.Server): Promise<number> {
    return new Promise((resolveListen, rejectListen) => {
        server.once("error", rejectListen);
        server.listen(0, "127.0.0.1", () => {
            server.removeListener("error", rejectListen);
            const address = server.address();
            const port = typeof address === "object" && address !== null ? address.port : 0;
            resolveListen(port);
        });
    });
}

/** Stop an `http.Server` and drop its accepted sockets. */
export function closeHttpServer(server: Server): Promise<void> {
    return new Promise((resolveClose, rejectClose) => {
        server.closeAllConnections();
        server.close((error) => {
            if (error === undefined) {
                resolveClose();
            } else {
                rejectClose(error);
            }
        });
    });
}

/** One request as the server observed it. */
export interface RecordedRequest {
    readonly method: string;
    readonly url: string;
    readonly headers: Readonly<Record<string, string | string[] | undefined>>;
    readonly body: string;
}

/** A recording `node:http` server plus the observables the assertions read. */
export interface RecordingHttpServer {
    /** Base URL (ephemeral 127.0.0.1 port, no trailing slash). */
    readonly url: string;
    /** Every request the server served, in arrival order. */
    readonly requests: readonly RecordedRequest[];
    /** Accepted TCP connections so far. */
    connectionCount(): number;
    /** Accepted sockets that have closed so far. */
    closedConnectionCount(): number;
    close(): Promise<void>;
}

/** A request handler invoked after the request body has been buffered. */
export type HttpHandler = (req: IncomingMessage, res: ServerResponse) => void;

/** The minimal response surface `respondOk` needs (satisfied by `node:http`). */
export interface BodyResponder {
    writeHead(status: number, headers: Record<string, string>): void;
    end(body?: string): void;
}

/** The default 200 response with an explicit content-length (keep-alive stays reusable). */
export function respondOk(res: BodyResponder, body = "ok"): void {
    res.writeHead(200, {
        "content-type": "text/plain; charset=utf-8",
        "content-length": String(Buffer.byteLength(body)),
    });
    res.end(body);
}

/** The default handler: answer 200 with the fixed body. */
const defaultHandler: HttpHandler = (_req, res) => {
    respondOk(res);
};

/**
 * Boot a recording `node:http` server. The handler runs after the body is
 * buffered, so a handler can read the recorded request (the last entry) or the
 * raw `req`/`res`.
 */
export async function startRecordingHttpServer(handler: HttpHandler = defaultHandler): Promise<RecordingHttpServer> {
    const requests: RecordedRequest[] = [];
    let connections = 0;
    let closedConnections = 0;
    const server: Server = createHttpServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (chunk: Buffer) => {
            chunks.push(chunk);
        });
        req.on("end", () => {
            requests.push({
                method: req.method ?? "",
                url: req.url ?? "",
                headers: req.headers,
                body: Buffer.concat(chunks).toString("utf8"),
            });
            handler(req, res);
        });
    });
    server.on("connection", (socket) => {
        connections += 1;
        socket.on("close", () => {
            closedConnections += 1;
        });
    });
    const port = await listen(server);
    return {
        url: `http://127.0.0.1:${port}`,
        requests,
        connectionCount: () => connections,
        closedConnectionCount: () => closedConnections,
        close: () => closeHttpServer(server),
    };
}

/** The stale-connection server's observables. */
export interface StaleServer {
    /** Base URL (ephemeral 127.0.0.1 port, no trailing slash). */
    readonly url: string;
    /** Accepted sockets and served requests, cumulatively. */
    stats(): { sockets: number; requests: number };
    close(): Promise<void>;
}

/**
 * A server that answers the FIRST request on each socket and destroys the
 * socket on the SECOND — the keep-alive reuse race, deterministically. `/hop1`
 * answers 302 to `/hop2`; every other path answers 200.
 */
export async function startStaleServer(): Promise<StaleServer> {
    let sockets = 0;
    let requests = 0;
    const perSocket = new Map<number, number>();
    const server: Server = createHttpServer((req, res) => {
        requests += 1;
        const socketId = (req.socket as { readonly __entryFlagId?: number }).__entryFlagId ?? 0;
        const seen = (perSocket.get(socketId) ?? 0) + 1;
        perSocket.set(socketId, seen);
        if (seen >= 2) {
            req.socket.destroy();
            return;
        }
        if (req.url === "/hop1") {
            res.writeHead(302, { location: "/hop2", "content-length": "0" });
            res.end();
            return;
        }
        respondOk(res);
    });
    server.on("connection", (socket) => {
        sockets += 1;
        (socket as { __entryFlagId?: number }).__entryFlagId = sockets;
    });
    const port = await listen(server);
    return {
        url: `http://127.0.0.1:${port}`,
        stats: () => ({ sockets, requests }),
        close: () => closeHttpServer(server),
    };
}

/** A local HTTP CONNECT proxy plus the tunnel targets it observed. */
export interface ConnectProxy {
    readonly port: number;
    /** Every CONNECT target in arrival order, as `host:port`. */
    readonly targets: readonly string[];
    close(): Promise<void>;
}

/** Boot a minimal HTTP CONNECT proxy (the examples/proxy-fetch.ts shape). */
export async function startConnectProxy(): Promise<ConnectProxy> {
    const targets: string[] = [];
    const server = createHttpServer();
    server.on("connect", (req, clientSocket, head) => {
        const target = req.url ?? "";
        targets.push(target);
        const colonAt = target.lastIndexOf(":");
        if (colonAt < 1) {
            clientSocket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
            return;
        }
        const host = target.slice(0, colonAt);
        const port = Number(target.slice(colonAt + 1));
        const upstream = net.connect(port, host);
        upstream.on("connect", () => {
            clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
            upstream.write(head);
            upstream.pipe(clientSocket);
            clientSocket.pipe(upstream);
        });
        upstream.on("error", () => {
            clientSocket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
        });
        clientSocket.on("error", () => {
            upstream.destroy();
        });
    });
    const port = await listen(server);
    return {
        port,
        targets,
        close: () => closeHttpServer(server),
    };
}
