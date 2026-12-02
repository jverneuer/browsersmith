/**
 * Loopback TLS / HTTP target builders for the crawl() real-transport tests.
 *
 * Every builder listens on an ephemeral loopback port and returns the URL plus
 * a connection log, so tests assert on what the SERVER observed (SNI, ALPN,
 * negotiated TLS version, request headers, HTTP version, HTTP/2 SETTINGS and
 * pseudo-header order) instead of on values the test itself arranged.
 *
 * The certificate material is the committed throwaway chain in
 * tests/fixtures/tls-chains/ (see its generate.sh) — tests never invoke
 * openssl. Every server, socket and sink is stopped by the returned close().
 */

import { readFileSync } from "node:fs";
import { createServer as createPlainHttpServer, type Server as PlainHttpServer } from "node:http";
import { createServer as createHttpsServer, type Server as HttpsServer } from "node:https";
import {
    createSecureServer,
    type Http2SecureServer,
    type Http2Session,
} from "node:http2";
import { createServer as createNetServer, type Socket as NetSocket, type Server as NetServer } from "node:net";
import type { TLSSocket } from "node:tls";
import { pemToDer } from "@browsercore/tls";

/** Committed throwaway chain file names (tests/fixtures/tls-chains/generate.sh). */
export type TlsChainFile =
    | "root.pem"
    | "intermediate.pem"
    | "leaf.pem"
    | "leaf-key.pem"
    | "other-root.pem"
    | "expired-leaf.pem"
    | "expired-leaf-key.pem"
    | "wrong-host-leaf.pem"
    | "wrong-host-leaf-key.pem"
    | "self-signed.pem"
    | "self-signed-key.pem"
    | "rsa-leaf.pem"
    | "rsa-leaf-key.pem";

const CHAIN_DIR = new URL("./tls-chains/", import.meta.url);

/** Read one committed chain fixture as a PEM string. */
export function readTlsChainPem(name: TlsChainFile): string {
    return readFileSync(new URL(name, CHAIN_DIR), "utf8");
}

/** The same fixture as raw DER — the shape trustAnchors consumes. */
export function tlsAnchorDer(name: TlsChainFile): Uint8Array {
    return pemToDer(readTlsChainPem(name));
}

/** One request the server observed, headers in wire order. */
export interface ObservedRequest {
    readonly method: string;
    readonly url: string;
    readonly rawHeaders: readonly string[];
    readonly httpVersion: string;
}

/** The client's initial HTTP/2 SETTINGS as the server received them. */
export type ObservedRemoteSettings = Readonly<Record<string, number | boolean>>;

/** One TLS connection the server accepted. */
export interface ObservedConnection {
    /** SNI the client sent; null when the ClientHello carried no server_name. */
    servername: string | null;
    /** ALPN protocol both sides agreed on; null when none was negotiated. */
    alpnProtocol: string | null;
    /** Negotiated TLS version from socket.getProtocol(); null when unknown. */
    protocol: string | null;
    /** OpenSSL name of the negotiated cipher suite from socket.getCipher(); null when unknown. */
    cipher: string | null;
    /** Requests carried over this connection, in arrival order. */
    requests: ObservedRequest[];
    /** HTTP/2 only: the client's initial SETTINGS frame. */
    remoteSettings: ObservedRemoteSettings | null;
    /** HTTP/2 only: the pseudo-header names in wire order. */
    pseudoHeaderOrder: readonly string[] | null;
    /** Server-side socket close — the pooling tests poll this. */
    closed: boolean;
}

/** A loopback target: URL, port, the connection log, and a close(). */
export interface CrawlTargetServer {
    readonly url: string;
    readonly port: number;
    /** TLS/TCP connections accepted so far, in arrival order. */
    readonly log: ObservedConnection[];
    /** HTTP/2 sessions accepted so far (0 for a non-h2 server). */
    readonly sessionCount: number;
    close(): Promise<void>;
}

/** Certificate material + TLS knobs every TLS target accepts. */
export interface TlsTargetOptions {
    /** PEM chain the server presents, leaf first (root omitted, the real shape). */
    readonly certificates: readonly string[];
    /** PEM private key matching the leaf. */
    readonly privateKey: string;
    /** ALPN protocols the server offers, in server preference order. */
    readonly alpnProtocols?: readonly string[];
    readonly minVersion?: "TLSv1.2" | "TLSv1.3";
    readonly maxVersion?: "TLSv1.2" | "TLSv1.3";
    /** OpenSSL cipher list restricting what the server accepts (node:tls `ciphers`). */
    readonly ciphers?: string;
    /** Body of the 200 response; long bodies span several TLS records. Defaults to "ok". */
    readonly responseBody?: string;
    /** Bind host. Defaults to 127.0.0.1; use "::1" for the IPv6 case. */
    readonly host?: string;
}

/** HTTP/2 target knobs. */
export interface Http2TargetOptions extends TlsTargetOptions {
    /** Allow an HTTP/1.1 fallback on the same server. */
    readonly allowHttp1?: boolean;
}

/** A captured TLS ClientHello — the first record's raw bytes. */
export interface ClientHelloSink {
    readonly url: string;
    readonly port: number;
    /** Resolves with the first TLS record the client sent, then destroys the socket. */
    waitForClientHello(timeoutMs: number): Promise<Uint8Array>;
    close(): Promise<void>;
}

/** The fixed 200 response every target sends (explicit length keeps h1 alive). */
function sendOk(res: { writeHead: (status: number, headers: Record<string, string>) => void; end: (body: string) => void }, body: string = "ok"): void {
    res.writeHead(200, { "content-type": "text/plain", "content-length": String(body.length) });
    res.end(body);
}

function emptyConnection(): ObservedConnection {
    return {
        servername: null,
        alpnProtocol: null,
        protocol: null,
        cipher: null,
        requests: [],
        remoteSettings: null,
        pseudoHeaderOrder: null,
        closed: false,
    };
}

function tlsConnection(socket: TLSSocket): ObservedConnection {
    return {
        servername: typeof socket.servername === "string" ? socket.servername : null,
        alpnProtocol: typeof socket.alpnProtocol === "string" ? socket.alpnProtocol : null,
        protocol: socket.getProtocol() ?? null,
        cipher: socket.getCipher()?.name ?? null,
        requests: [],
        remoteSettings: null,
        pseudoHeaderOrder: null,
        closed: false,
    };
}

/** Project a request object onto the log shape (http1 and http2 agree here). */
function toObservedRequest(request: {
    readonly method?: string | undefined;
    readonly url?: string | undefined;
    readonly rawHeaders?: readonly string[] | undefined;
    readonly httpVersion: string;
}): ObservedRequest {
    return {
        method: request.method ?? "",
        url: request.url ?? "",
        rawHeaders: request.rawHeaders ?? [],
        httpVersion: request.httpVersion,
    };
}

/** Pseudo-header names (the ones starting with ":") in wire order. */
function pseudoHeaderOrderOf(rawHeaders: readonly string[]): readonly string[] {
    const order: string[] = [];
    for (let index = 0; index < rawHeaders.length; index += 2) {
        const name = rawHeaders[index];
        if (name !== undefined && name.startsWith(":")) {
            order.push(name);
        }
    }
    return order;
}

/** Copy the numeric/boolean SETTINGS the peer advertised. */
function copyRemoteSettings(settings: object): ObservedRemoteSettings {
    const copied: Record<string, number | boolean> = {};
    for (const entry of Object.entries(settings)) {
        const value: unknown = entry[1];
        if (typeof value === "number" || typeof value === "boolean") {
            copied[entry[0]] = value;
        }
    }
    return copied;
}

/** Resolve with the ephemeral port once `server` listens on `host`. */
function listenOn(server: NetServer | HttpsServer | Http2SecureServer | PlainHttpServer, host: string): Promise<number> {
    return new Promise((resolveListen, rejectListen) => {
        server.once("error", rejectListen);
        server.listen(0, host, () => {
            server.removeListener("error", rejectListen);
            const address = server.address();
            resolveListen(typeof address === "object" && address !== null ? address.port : 0);
        });
    });
}

function closeHttp(server: HttpsServer | PlainHttpServer): Promise<void> {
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

/** Boot a `node:https` target (HTTP/1.1 over TLS, selectable ALPN/versions). */
export async function startHttpsTarget(options: TlsTargetOptions): Promise<CrawlTargetServer> {
    const log: ObservedConnection[] = [];
    const bySocket = new Map<object, ObservedConnection>();
    const server: HttpsServer = createHttpsServer(
        {
            key: options.privateKey,
            // Chain-file form: the first certificate is the leaf the key must
            // match; Node 26 validates a `cert` ARRAY against its last element,
            // so the joined string is the portable shape.
            cert: options.certificates.join("\n"),
            ...(options.alpnProtocols === undefined
                ? {}
                : { ALPNProtocols: [...options.alpnProtocols] }),
            ...(options.minVersion === undefined ? {} : { minVersion: options.minVersion }),
            ...(options.maxVersion === undefined ? {} : { maxVersion: options.maxVersion }),
            ...(options.ciphers === undefined ? {} : { ciphers: options.ciphers }),
        },
        (req, res) => {
            sendOk(res, options.responseBody);
            const connection = bySocket.get(req.socket);
            if (connection !== undefined) {
                connection.requests.push(toObservedRequest(req));
            }
        },
    );
    server.on("secureConnection", (socket) => {
        socket.on("error", () => {});
        const connection = tlsConnection(socket);
        socket.once("close", () => {
            connection.closed = true;
        });
        bySocket.set(socket, connection);
        log.push(connection);
    });
    // Negative cases kill the handshake mid-flight by design — a client-side
    // rejection, not a server fault; swallow the server-side notice.
    server.on("tlsClientError", () => {});
    const port = await listenOn(server, options.host ?? "127.0.0.1");
    return {
        url: `https://${options.host ?? "127.0.0.1"}:${port}/`,
        port,
        log,
        sessionCount: 0,
        close: () => closeHttp(server),
    };
}

/** Boot a `node:http2` secure target (ALPN selects h2 unless HTTP/1 is allowed). */
export async function startHttp2Target(options: Http2TargetOptions): Promise<CrawlTargetServer> {
    const log: ObservedConnection[] = [];
    const bySession = new Map<Http2Session, ObservedConnection>();
    // node:http2 emits "session" before "secureConnection" on a secure server,
    // so a session and its connection can arrive in either order. One session
    // rides one connection, so two FIFO queues pair them unambiguously.
    const connectionsWithoutSession: ObservedConnection[] = [];
    const sessionsWithoutConnection: Http2Session[] = [];
    const settingsBySession = new Map<Http2Session, ObservedRemoteSettings>();
    const sockets = new Set<TLSSocket>();
    let sessions = 0;

    function pairSession(session: Http2Session, connection: ObservedConnection): void {
        bySession.set(session, connection);
        const settings = settingsBySession.get(session);
        if (settings !== undefined) {
            connection.remoteSettings = settings;
        }
    }

    const server: Http2SecureServer = createSecureServer(
        {
            key: options.privateKey,
            cert: options.certificates.join("\n"),
            ...(options.alpnProtocols === undefined
                ? {}
                : { ALPNProtocols: [...options.alpnProtocols] }),
            ...(options.allowHttp1 === undefined ? {} : { allowHTTP1: options.allowHttp1 }),
            ...(options.minVersion === undefined ? {} : { minVersion: options.minVersion }),
            ...(options.maxVersion === undefined ? {} : { maxVersion: options.maxVersion }),
            ...(options.ciphers === undefined ? {} : { ciphers: options.ciphers }),
        },
        (req, res) => {
            sendOk(res);
            const session = req.stream?.session;
            const connection = (session === undefined ? undefined : bySession.get(session))
                ?? log[log.length - 1];
            if (connection !== undefined) {
                connection.requests.push(toObservedRequest(req));
                if (connection.pseudoHeaderOrder === null) {
                    connection.pseudoHeaderOrder = pseudoHeaderOrderOf(toObservedRequest(req).rawHeaders);
                }
            }
        },
    );
    server.on("secureConnection", (socket) => {
        socket.on("error", () => {});
        sockets.add(socket);
        const connection = tlsConnection(socket);
        socket.once("close", () => {
            connection.closed = true;
        });
        log.push(connection);
        const session = sessionsWithoutConnection.shift();
        if (session !== undefined) {
            pairSession(session, connection);
        } else {
            connectionsWithoutSession.push(connection);
        }
    });
    server.on("session", (session: Http2Session) => {
        sessions += 1;
        const connection = connectionsWithoutSession.shift();
        if (connection !== undefined) {
            pairSession(session, connection);
        } else {
            sessionsWithoutConnection.push(session);
        }
        session.on("remoteSettings", (settings) => {
            const observed = copyRemoteSettings(settings);
            settingsBySession.set(session, observed);
            const paired = bySession.get(session);
            if (paired !== undefined) {
                paired.remoteSettings = observed;
            }
        });
    });
    server.on("tlsClientError", () => {});
    const port = await listenOn(server, options.host ?? "127.0.0.1");
    return {
        url: `https://${options.host ?? "127.0.0.1"}:${port}/`,
        port,
        log,
        get sessionCount() {
            return sessions;
        },
        close: () =>
            new Promise<void>((resolveClose, rejectClose) => {
                for (const socket of sockets) {
                    socket.destroy();
                }
                server.close((error) => {
                    if (error === undefined) {
                        resolveClose();
                    } else {
                        rejectClose(error);
                    }
                });
            }),
    };
}

/** Boot a plain `node:http` target — the unaffected-plaintext case. */
export async function startPlainHttpTarget(): Promise<CrawlTargetServer> {
    const log: ObservedConnection[] = [];
    const bySocket = new Map<object, ObservedConnection>();
    const server: PlainHttpServer = createPlainHttpServer((req, res) => {
        sendOk(res);
        const connection = bySocket.get(req.socket);
        if (connection !== undefined) {
            connection.requests.push(toObservedRequest(req));
        }
    });
    server.on("connection", (socket) => {
        socket.on("error", () => {});
        const connection = emptyConnection();
        socket.once("close", () => {
            connection.closed = true;
        });
        bySocket.set(socket, connection);
        log.push(connection);
    });
    const port = await listenOn(server, "127.0.0.1");
    return {
        url: `http://127.0.0.1:${port}/`,
        port,
        log,
        sessionCount: 0,
        close: () => closeHttp(server),
    };
}

/** Boot a raw TCP target that accepts and never speaks. */
export async function startSilentTcpTarget(): Promise<CrawlTargetServer> {
    const log: ObservedConnection[] = [];
    const sockets = new Set<NetSocket>();
    const server: NetServer = createNetServer((socket) => {
        sockets.add(socket);
        socket.on("error", () => {});
        // An accepted socket with no reader stays paused, and Node defers its
        // "close" until the readable side is drained — a client that hangs up
        // would look still-open. Resuming lets the fixture observe the peer's
        // FIN, which is exactly the teardown signal under test.
        socket.resume();
        const connection = emptyConnection();
        socket.once("close", () => {
            connection.closed = true;
        });
        log.push(connection);
    });
    server.on("error", () => {});
    const port = await listenOn(server, "127.0.0.1");
    return {
        url: `https://127.0.0.1:${port}/`,
        port,
        log,
        sessionCount: 0,
        close: () =>
            new Promise<void>((resolveClose) => {
                for (const socket of sockets) {
                    socket.destroy();
                }
                server.close(() => resolveClose());
            }),
    };
}

/** Boot a raw TCP target that destroys the socket as soon as bytes arrive. */
export async function startDestroyOnClientHelloTarget(): Promise<CrawlTargetServer> {
    const sockets = new Set<NetSocket>();
    const server: NetServer = createNetServer((socket) => {
        sockets.add(socket);
        socket.on("error", () => {});
        socket.on("data", () => {
            socket.destroy();
        });
    });
    server.on("error", () => {});
    const port = await listenOn(server, "127.0.0.1");
    return {
        url: `https://127.0.0.1:${port}/`,
        port,
        log: [],
        sessionCount: 0,
        close: () =>
            new Promise<void>((resolveClose) => {
                for (const socket of sockets) {
                    socket.destroy();
                }
                server.close(() => resolveClose());
            }),
    };
}

/** Boot a ClientHello sink: capture the first TLS record, then destroy the socket. */
export function startClientHelloSink(): Promise<ClientHelloSink> {
    const sockets = new Set<NetSocket>();
    const waiters: { resolve: (bytes: Uint8Array) => void; timer: ReturnType<typeof setTimeout> }[] = [];
    let captured: Uint8Array | undefined;
    const server: NetServer = createNetServer((socket) => {
        sockets.add(socket);
        socket.on("error", () => {});
        socket.pause();
        const chunks: Buffer[] = [];
        let total = 0;
        const onData = (chunk: Buffer) => {
            chunks.push(chunk);
            total += chunk.length;
            const first = chunks[0];
            if (first === undefined || total < 5) {
                return;
            }
            const recordLength = 5 + (((first[3] ?? 0) << 8) | (first[4] ?? 0));
            if (total < recordLength) {
                return;
            }
            socket.removeListener("data", onData);
            const record = Buffer.concat(chunks, total).subarray(0, recordLength);
            socket.destroy();
            sockets.delete(socket);
            captured = new Uint8Array(record);
            for (const waiter of waiters.splice(0)) {
                clearTimeout(waiter.timer);
                waiter.resolve(captured);
            }
        };
        socket.on("data", onData);
        socket.resume();
    });
    server.on("error", () => {});
    return new Promise((resolveSink) => {
        server.listen(0, "127.0.0.1", () => {
            const address = server.address();
            const port = typeof address === "object" && address !== null ? address.port : 0;
            resolveSink({
                url: `https://127.0.0.1:${port}/`,
                port,
                waitForClientHello: (timeoutMs: number) =>
                    new Promise<Uint8Array>((resolveWaiter, rejectWaiter) => {
                        if (captured !== undefined) {
                            resolveWaiter(captured);
                            return;
                        }
                        const timer = setTimeout(
                            () => rejectWaiter(new Error(`no ClientHello within ${timeoutMs}ms`)),
                            timeoutMs,
                        );
                        waiters.push({ resolve: resolveWaiter, timer });
                    }),
                close: () =>
                    new Promise<void>((resolveClose) => {
                        for (const socket of sockets) {
                            socket.destroy();
                        }
                        server.close(() => resolveClose());
                    }),
            });
        });
    });
}
