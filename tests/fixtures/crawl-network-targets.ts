/**
 * Loopback origin + failure fixtures for the crawl() network tests.
 *
 * A plain `node:http` echo origin, a TLS origin presenting the committed
 * throwaway chain, and a failure origin with selectable misbehavior per path
 * (`/never`, `/stall-body`, `/kill`, `/kill-on-second`, `/drip`). Everything
 * binds 127.0.0.1 on an ephemeral port; close() destroys every tracked socket
 * so the suite leaks neither listeners nor connections.
 */

import { readFileSync } from "node:fs";
import * as http from "node:http";
import * as https from "node:https";
import * as net from "node:net";
import { pemToDer } from "@browsercore/tls";

const FIXTURES_URL = new URL("./tls-chains/", import.meta.url);

function readFixture(name: string): string {
    return readFileSync(new URL(name, FIXTURES_URL), "utf8");
}

const DRIP_CHUNK_BYTES = 1024;
const DRIP_CHUNK_COUNT = 15;
const DRIP_INTERVAL_MS = 20;

function listen(server: http.Server | https.Server | net.Server): Promise<number> {
    return new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => {
            server.removeListener("error", reject);
            const address = server.address();
            resolve(typeof address === "object" && address !== null ? address.port : 0);
        });
    });
}

function trackSockets(server: http.Server | https.Server | net.Server): Set<net.Socket> {
    const sockets = new Set<net.Socket>();
    server.on("connection", (socket: net.Socket) => {
        sockets.add(socket);
        socket.once("close", () => {
            sockets.delete(socket);
        });
    });
    return sockets;
}

function closeServer(server: http.Server | https.Server | net.Server, sockets: Set<net.Socket>): Promise<void> {
    return new Promise((resolve, reject) => {
        for (const socket of sockets) {
            socket.destroy();
        }
        server.close((error) => {
            if (error === undefined) {
                resolve();
            } else {
                reject(error);
            }
        });
    });
}

function sendEcho(res: http.ServerResponse, path: string): void {
    const body = `echo:${path}`;
    res.writeHead(200, {
        "content-type": "text/plain; charset=utf-8",
        "content-length": String(Buffer.byteLength(body)),
    });
    res.end(body);
}

export interface PlainOrigin {
    readonly url: string;
    readonly port: number;
    close(): Promise<void>;
}

/** A plain `node:http` origin whose body echoes the request path. */
export async function startPlainOrigin(): Promise<PlainOrigin> {
    const server = http.createServer((req, res) => {
        sendEcho(res, req.url ?? "/");
    });
    const sockets = trackSockets(server);
    const port = await listen(server);
    return { url: `http://127.0.0.1:${port}/`, port, close: () => closeServer(server, sockets) };
}

export interface TlsOrigin {
    /** `https://localhost:<port>/` — the host the leaf SAN carries. */
    readonly url: string;
    readonly port: number;
    /** DER of the committed root that anchors the presented chain. */
    readonly rootDer: Uint8Array;
    close(): Promise<void>;
}

/** A TLS origin presenting leaf + intermediate from the committed fixtures. */
export async function startTlsOrigin(): Promise<TlsOrigin> {
    const server = https.createServer(
        {
            key: readFixture("leaf-key.pem"),
            // Chain-file form: first certificate is the leaf, the rest ride along.
            cert: [readFixture("leaf.pem"), readFixture("intermediate.pem")].join("\n"),
            ALPNProtocols: ["http/1.1"],
        },
        (req, res) => {
            sendEcho(res, req.url ?? "/");
        },
    );
    server.on("tlsClientError", () => {});
    const sockets = trackSockets(server);
    const port = await listen(server);
    return {
        url: `https://localhost:${port}/`,
        port,
        rootDer: pemToDer(readFixture("root.pem")),
        close: () => closeServer(server, sockets),
    };
}

export interface FailureOrigin {
    readonly url: string;
    readonly port: number;
    /** TCP connections accepted so far. */
    socketCount(): number;
    /** HTTP requests parsed so far, across all sockets. */
    requestCount(): number;
    close(): Promise<void>;
}

function dripChunk(index: number): Uint8Array {
    return Uint8Array.from({ length: DRIP_CHUNK_BYTES }, () => 33 + (index % 90));
}

/** The exact body `/drip` streams: DRIP_CHUNK_COUNT chunks of DRIP_CHUNK_BYTES. */
export function dripBody(): Uint8Array {
    const chunks: Uint8Array[] = [];
    for (let index = 0; index < DRIP_CHUNK_COUNT; index += 1) {
        chunks.push(dripChunk(index));
    }
    const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
    const body = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
        body.set(chunk, offset);
        offset += chunk.length;
    }
    return body;
}

/** An origin with a misbehavior per path, plus socket/request observables. */
export async function startFailureOrigin(): Promise<FailureOrigin> {
    let sockets = 0;
    let requests = 0;
    const perSocketRequests = new Map<net.Socket, number>();

    const server = http.createServer((req, res) => {
        requests += 1;
        const socket = req.socket;
        const count = (perSocketRequests.get(socket) ?? 0) + 1;
        perSocketRequests.set(socket, count);
        const path = req.url ?? "/";
        if (path === "/never") {
            // Accept the request and never respond.
            return;
        }
        if (path === "/stall-body") {
            // Headers plus half the declared body, then nothing.
            res.writeHead(200, { "content-type": "text/plain", "content-length": "100" });
            res.write("x".repeat(50));
            return;
        }
        if (path === "/kill") {
            socket.destroy();
            return;
        }
        if (path === "/kill-on-second") {
            if (count === 1) {
                sendEcho(res, path);
            } else {
                socket.destroy();
            }
            return;
        }
        if (path === "/drip") {
            res.writeHead(200, {
                "content-type": "application/octet-stream",
                "content-length": String(DRIP_CHUNK_BYTES * DRIP_CHUNK_COUNT),
            });
            let index = 0;
            const timer = setInterval(() => {
                if (index >= DRIP_CHUNK_COUNT) {
                    clearInterval(timer);
                    res.end();
                    return;
                }
                res.write(dripChunk(index));
                index += 1;
            }, DRIP_INTERVAL_MS);
            res.on("close", () => {
                clearInterval(timer);
            });
            return;
        }
        sendEcho(res, path);
    });
    server.on("connection", () => {
        sockets += 1;
    });
    const serverSockets = trackSockets(server);
    const port = await listen(server);
    return {
        url: `http://127.0.0.1:${port}/`,
        port,
        socketCount: () => sockets,
        requestCount: () => requests,
        close: () => closeServer(server, serverSockets),
    };
}

export interface SilentTcpServer {
    readonly port: number;
    close(): Promise<void>;
}

/** Accepts TCP and never speaks — a TLS peer that stalls the handshake. */
export async function startSilentTcpServer(): Promise<SilentTcpServer> {
    const server = net.createServer((socket) => {
        socket.on("error", () => {});
    });
    const sockets = trackSockets(server);
    const port = await listen(server);
    return { port, close: () => closeServer(server, sockets) };
}

/** Reserve a TCP port and close it, so connects to it are refused. */
export async function reserveClosedPort(): Promise<number> {
    const server = net.createServer();
    const port = await listen(server);
    await closeServer(server, new Set<net.Socket>());
    return port;
}
