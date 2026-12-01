/**
 * Loopback proxy fixtures for the crawl() proxy tests.
 *
 * Two in-process proxies with per-instance selectable behavior and a shared
 * observable log: an HTTP CONNECT proxy on `node:http` and a SOCKS5 proxy on
 * raw `node:net`. Both log every CONNECT target / SOCKS address-type and every
 * auth attempt, so tests assert on SERVER-OBSERVED wire facts (the bytes the
 * client actually put on the socket) rather than on values the test arranged.
 *
 * A failure behavior carrying a `port` fires only for that CONNECT/SOCKS
 * target port; without `port` it fires for every target. That lets one crawl
 * list mix a refused target with a good target while every other request still
 * tunnels.
 *
 * Every server binds 127.0.0.1 on an ephemeral port and close() destroys every
 * tracked socket, so the suite leaks neither listeners nor connections.
 */

import * as http from "node:http";
import * as net from "node:net";
import type { Duplex } from "node:stream";

/** Behavior of the HTTP CONNECT proxy. */
export type HttpConnectBehavior =
    | { readonly kind: "open" }
    | { readonly kind: "basic-auth"; readonly username: string; readonly password: string }
    | { readonly kind: "reject"; readonly status: number; readonly port?: number }
    | { readonly kind: "garbage"; readonly port?: number }
    | { readonly kind: "close-after-200"; readonly port?: number }
    | { readonly kind: "never-reply"; readonly port?: number };

/** Behavior of the SOCKS5 proxy. */
export type Socks5Behavior =
    | { readonly kind: "open" }
    | { readonly kind: "userpass"; readonly username: string; readonly password: string }
    | { readonly kind: "reject"; readonly rep: number; readonly port?: number }
    | { readonly kind: "close-on-greeting" };

export interface SocksConnectTarget {
    readonly atyp: number;
    readonly address: string;
    readonly port: number;
}

export interface SocksAuthAttempt {
    readonly username: string;
    readonly password: string;
    readonly ok: boolean;
}

export interface HttpAuthAttempt {
    readonly authorization: string | undefined;
    readonly ok: boolean;
}

/** Server-observed proxy facts. Arrays are mutated in place by the fixture. */
export interface ProxyLog {
    /** Every CONNECT request target, verbatim (`host:port`). */
    readonly httpConnectTargets: string[];
    /** Every non-CONNECT request line the proxy received (a tunneled request path would land here). */
    readonly httpOtherRequestLines: string[];
    readonly httpAuthAttempts: HttpAuthAttempt[];
    readonly socksConnectTargets: SocksConnectTarget[];
    readonly socksAuthAttempts: SocksAuthAttempt[];
    readonly socksReplies: number[];
}

export interface RunningHttpProxy {
    readonly port: number;
    readonly log: ProxyLog;
    close(): Promise<void>;
}

export interface RunningSocksProxy {
    readonly port: number;
    readonly log: ProxyLog;
    close(): Promise<void>;
}

function createLog(): ProxyLog {
    return {
        httpConnectTargets: [],
        httpOtherRequestLines: [],
        httpAuthAttempts: [],
        socksConnectTargets: [],
        socksAuthAttempts: [],
        socksReplies: [],
    };
}

function assertNever(value: never): never {
    throw new Error(`unexpected proxy behavior: ${String(value)}`);
}

function listen(server: http.Server | net.Server): Promise<number> {
    return new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => {
            server.removeListener("error", reject);
            const address = server.address();
            resolve(typeof address === "object" && address !== null ? address.port : 0);
        });
    });
}

function trackSockets(server: http.Server | net.Server): Set<net.Socket> {
    const sockets = new Set<net.Socket>();
    server.on("connection", (socket: net.Socket) => {
        sockets.add(socket);
        socket.once("close", () => {
            sockets.delete(socket);
        });
    });
    return sockets;
}

function closeServer(server: http.Server | net.Server, sockets: Set<net.Socket>): Promise<void> {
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

/** The origin binds 127.0.0.1 only, so the fixture resolves the loopback name deterministically. */
function dialHost(host: string): string {
    return host === "localhost" ? "127.0.0.1" : host;
}

/** The optional target-port filter, read only from the variants that carry one. */
function behaviorPort(behavior: HttpConnectBehavior | Socks5Behavior): number | undefined {
    return "port" in behavior ? behavior.port : undefined;
}

function parseConnectTarget(target: string): { readonly host: string; readonly port: number } | undefined {
    const colonAt = target.lastIndexOf(":");
    if (colonAt < 1) {
        return undefined;
    }
    const port = Number(target.slice(colonAt + 1));
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
        return undefined;
    }
    return { host: target.slice(0, colonAt), port };
}

function tunnelToOrigin(target: { readonly host: string; readonly port: number }, clientSocket: Duplex, head: Buffer): void {
    const upstream = net.connect({ host: dialHost(target.host), port: target.port });
    upstream.on("connect", () => {
        clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length > 0) {
            upstream.write(head);
        }
        upstream.pipe(clientSocket);
        clientSocket.pipe(upstream);
    });
    upstream.on("error", () => {
        clientSocket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
    });
    clientSocket.on("error", () => {
        upstream.destroy();
    });
}

/** Boot the HTTP CONNECT proxy with the given per-instance behavior. */
export async function startHttpConnectProxy(behavior: HttpConnectBehavior): Promise<RunningHttpProxy> {
    const log = createLog();
    const server = http.createServer((req, res) => {
        log.httpOtherRequestLines.push(`${req.method ?? ""} ${req.url ?? ""}`);
        res.writeHead(405);
        res.end();
    });
    server.on("connect", (req, clientSocket, head) => {
        const target = req.url ?? "";
        log.httpConnectTargets.push(target);
        const parsed = parseConnectTarget(target);
        if (parsed === undefined) {
            clientSocket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
            return;
        }
        const filteredPort = behaviorPort(behavior);
        const scoped = filteredPort === undefined || filteredPort === parsed.port;
        switch (behavior.kind) {
            case "open":
                tunnelToOrigin(parsed, clientSocket, head);
                return;
            case "basic-auth": {
                const expected = `Basic ${Buffer.from(`${behavior.username}:${behavior.password}`).toString("base64")}`;
                const header = req.headers["proxy-authorization"];
                const authorization = typeof header === "string" ? header : undefined;
                const ok = authorization === expected;
                log.httpAuthAttempts.push({ authorization, ok });
                if (!ok) {
                    clientSocket.end('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="crawl"\r\n\r\n');
                    return;
                }
                tunnelToOrigin(parsed, clientSocket, head);
                return;
            }
            case "reject":
                if (!scoped) {
                    tunnelToOrigin(parsed, clientSocket, head);
                    return;
                }
                clientSocket.end(`HTTP/1.1 ${behavior.status} Forbidden\r\n\r\n`);
                return;
            case "garbage":
                if (!scoped) {
                    tunnelToOrigin(parsed, clientSocket, head);
                    return;
                }
                clientSocket.end("not-http-at-all\r\n\r\n");
                return;
            case "close-after-200":
                if (!scoped) {
                    tunnelToOrigin(parsed, clientSocket, head);
                    return;
                }
                clientSocket.end("HTTP/1.1 200 Connection Established\r\n\r\n");
                return;
            case "never-reply":
                if (!scoped) {
                    tunnelToOrigin(parsed, clientSocket, head);
                    return;
                }
                return;
            default:
                return assertNever(behavior);
        }
    });
    const sockets = trackSockets(server);
    const port = await listen(server);
    return { port, log, close: () => closeServer(server, sockets) };
}

function socksReply(rep: number): Buffer {
    return Buffer.concat([Buffer.from([0x05, rep, 0x00, 0x01]), Buffer.alloc(6)]);
}

interface SocksAddress {
    readonly value: string;
    readonly bytes: number;
}

function readSocksAddress(buffer: Buffer, offset: number, atyp: number): SocksAddress | undefined {
    if (atyp === 0x01) {
        if (buffer.length < offset + 4) {
            return undefined;
        }
        const value = `${buffer[offset] ?? 0}.${buffer[offset + 1] ?? 0}.${buffer[offset + 2] ?? 0}.${buffer[offset + 3] ?? 0}`;
        return { value, bytes: 4 };
    }
    if (atyp === 0x04) {
        if (buffer.length < offset + 16) {
            return undefined;
        }
        const groups: string[] = [];
        for (let index = 0; index < 8; index += 1) {
            groups.push(buffer.readUInt16BE(offset + index * 2).toString(16));
        }
        return { value: groups.join(":"), bytes: 16 };
    }
    if (atyp === 0x03) {
        const length = buffer[offset];
        if (length === undefined || buffer.length < offset + 1 + length) {
            return undefined;
        }
        return { value: buffer.toString("utf8", offset + 1, offset + 1 + length), bytes: 1 + length };
    }
    return undefined;
}

type SocksStage = "greeting" | "auth" | "connect" | "tunnel" | "closed";

/** One SOCKS5 client connection: greeting, optional RFC 1929 auth, CONNECT. */
class Socks5Session {
    private buffer: Buffer = Buffer.alloc(0);
    private stage: SocksStage = "greeting";

    public constructor(
        private readonly socket: net.Socket,
        private readonly behavior: Socks5Behavior,
        private readonly log: ProxyLog,
    ) {}

    public run(): void {
        this.socket.on("data", (chunk: Buffer) => {
            if (this.stage === "tunnel" || this.stage === "closed") {
                return;
            }
            this.buffer = Buffer.concat([this.buffer, chunk]);
            this.drain();
        });
        this.socket.on("error", () => {
            this.socket.destroy();
        });
    }

    private drain(): void {
        for (;;) {
            const progress = this.stage === "greeting"
                ? this.readGreeting()
                : this.stage === "auth"
                    ? this.readAuth()
                    : this.stage === "connect"
                        ? this.readConnect()
                        : false;
            if (!progress) {
                return;
            }
        }
    }

    private readGreeting(): boolean {
        if (this.buffer.length < 2) {
            return false;
        }
        const methodCount = this.buffer[1] ?? 0;
        if (this.buffer.length < 2 + methodCount) {
            return false;
        }
        this.buffer = this.buffer.subarray(2 + methodCount);
        if (this.behavior.kind === "userpass") {
            this.socket.write(Uint8Array.of(0x05, 0x02));
            this.stage = "auth";
            return true;
        }
        this.socket.write(Uint8Array.of(0x05, 0x00));
        this.stage = "connect";
        return true;
    }

    private readAuth(): boolean {
        if (this.buffer.length < 2) {
            return false;
        }
        const usernameLength = this.buffer[1] ?? 0;
        if (this.buffer.length < 2 + usernameLength) {
            return false;
        }
        const username = this.buffer.toString("utf8", 2, 2 + usernameLength);
        const passwordLengthOffset = 2 + usernameLength;
        const passwordLength = this.buffer[passwordLengthOffset] ?? 0;
        if (this.buffer.length < passwordLengthOffset + 1 + passwordLength) {
            return false;
        }
        const password = this.buffer.toString("utf8", passwordLengthOffset + 1, passwordLengthOffset + 1 + passwordLength);
        this.buffer = this.buffer.subarray(passwordLengthOffset + 1 + passwordLength);
        const ok = this.behavior.kind === "userpass"
            && username === this.behavior.username
            && password === this.behavior.password;
        this.log.socksAuthAttempts.push({ username, password, ok });
        if (!ok) {
            this.socket.write(Uint8Array.of(0x01, 0x01));
            this.socket.end();
            this.stage = "closed";
            return false;
        }
        this.socket.write(Uint8Array.of(0x01, 0x00));
        this.stage = "connect";
        return true;
    }

    private readConnect(): boolean {
        if (this.buffer.length < 4) {
            return false;
        }
        const atyp = this.buffer[3] ?? 0;
        const address = readSocksAddress(this.buffer, 4, atyp);
        if (address === undefined) {
            if (atyp !== 0x01 && atyp !== 0x03 && atyp !== 0x04) {
                this.socket.destroy();
                this.stage = "closed";
            }
            return false;
        }
        const portOffset = 4 + address.bytes;
        if (this.buffer.length < portOffset + 2) {
            return false;
        }
        const port = this.buffer.readUInt16BE(portOffset);
        this.buffer = this.buffer.subarray(portOffset + 2);
        this.log.socksConnectTargets.push({ atyp, address: address.value, port });

        if (this.behavior.kind === "reject" && (this.behavior.port === undefined || this.behavior.port === port)) {
            this.log.socksReplies.push(this.behavior.rep);
            this.socket.end(socksReply(this.behavior.rep));
            this.stage = "closed";
            return false;
        }

        const upstream = net.connect({ host: dialHost(address.value), port });
        upstream.on("connect", () => {
            this.socket.write(socksReply(0x00));
            upstream.pipe(this.socket);
            this.socket.pipe(upstream);
            this.stage = "tunnel";
        });
        upstream.on("error", () => {
            this.log.socksReplies.push(0x05);
            this.socket.end(socksReply(0x05));
            this.stage = "closed";
        });
        this.socket.on("error", () => {
            upstream.destroy();
        });
        return false;
    }
}

/** Boot the SOCKS5 proxy with the given per-instance behavior. */
export async function startSocks5Proxy(behavior: Socks5Behavior): Promise<RunningSocksProxy> {
    const log = createLog();
    const server = net.createServer((socket) => {
        if (behavior.kind === "close-on-greeting") {
            socket.destroy();
            return;
        }
        new Socks5Session(socket, behavior, log).run();
    });
    const sockets = trackSockets(server);
    const port = await listen(server);
    return { port, log, close: () => closeServer(server, sockets) };
}
