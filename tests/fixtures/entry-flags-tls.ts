/**
 * TLS fixtures + loopback TLS servers for the entry-flag tests.
 *
 * The certificate bytes are the committed throwaway fixtures in
 * tests/fixtures/tls-chains (regenerate with the committed generate.sh; these
 * tests never invoke openssl). Servers listen on 127.0.0.1 while the URL host is
 * `localhost`, so the SNI/hostname the client checks is `localhost`. The
 * deterministic {@link loopbackDns} answers only that name — macOS getaddrinfo
 * rides libuv's threadpool and has stalled the 2 s budget under the full
 * parallel suite; TCP, TLS, crypto and HTTP stay on the real default adapters.
 */

import { readFileSync } from "node:fs";
import { createServer as createHttpsServer, type Server as HttpsServer } from "node:https";
import {
    createSecureServer,
    type Http2SecureServer,
    type Http2Session,
} from "node:http2";
import { pemToDer } from "@browsercore/tls";
import type { DnsResolver, IPAddress } from "@browsercore/contracts";
import { closeHttpServer, listen, respondOk } from "./entry-flags-servers.js";

/** Path to the committed throwaway certificate fixtures. */
const TLS_FIXTURES_URL = new URL("./tls-chains/", import.meta.url);

/** Read one committed fixture file. */
export function readTlsFixture(name: string): string {
    return readFileSync(new URL(name, TLS_FIXTURES_URL), "utf8");
}

/** The DER of the fixture root that anchors the leaf+intermediate chain. */
export const ROOT_DER: Uint8Array = pemToDer(readTlsFixture("root.pem"));

/** The DER of an unrelated fixture root (anchors nothing in the chain). */
export const OTHER_ROOT_DER: Uint8Array = pemToDer(readTlsFixture("other-root.pem"));

/**
 * A deterministic resolver that answers ONLY the loopback name (127.0.0.1, no
 * v6 candidate, so the happy-eyeballs fallback never fires) and nothing else.
 * macOS getaddrinfo rides libuv's threadpool and has stalled the 2 s budget
 * under the full parallel suite; TCP, TLS, crypto and HTTP still run on the
 * real default adapters.
 */
export const loopbackDns: DnsResolver = {
    lookup(hostname, family) {
        if (hostname !== "localhost") {
            return Promise.resolve([]);
        }
        const resolved: readonly IPAddress[] =
            family === 6 ? [] : [{ address: "127.0.0.1", family: 4 }];
        return Promise.resolve(resolved);
    },
};

/** A TLS server certificate material from the committed fixtures. */
export interface TlsChain {
    /** PEM leaf + intermediate chain, leaf first. */
    readonly certificateChain: readonly string[];
    /** PEM private key matching the leaf. */
    readonly privateKeyPem: string;
}

/** The chain that {@link ROOT_DER} anchors. */
export const ANCHORED_CHAIN: TlsChain = {
    certificateChain: [readTlsFixture("leaf.pem"), readTlsFixture("intermediate.pem")],
    privateKeyPem: readTlsFixture("leaf-key.pem"),
};

/** A throwaway self-signed certificate nothing in the root store anchors. */
export const SELF_SIGNED_CHAIN: TlsChain = {
    certificateChain: [readTlsFixture("self-signed.pem")],
    privateKeyPem: readTlsFixture("self-signed-key.pem"),
};

/** A `node:https` loopback server negotiating HTTP/1.1 over ALPN. */
export interface TlsServer {
    /** Base URL — host `localhost`, ephemeral port. */
    readonly url: string;
    close(): Promise<void>;
}

/** Boot a `node:https` loopback server presenting the given chain. */
export async function startHttpsFixtureServer(chain: TlsChain): Promise<TlsServer> {
    const server: HttpsServer = createHttpsServer(
        {
            key: chain.privateKeyPem,
            cert: chain.certificateChain.join("\n"),
            ALPNProtocols: ["http/1.1"],
        },
        (_req, res) => {
            respondOk(res);
        },
    );
    // Negative cases kill the handshake mid-flight by design — a client-side
    // rejection, not a server fault; swallow the server-side notice.
    server.on("tlsClientError", () => {});
    const port = await listen(server);
    return { url: `https://localhost:${port}`, close: () => closeHttpServer(server) };
}

/** An HTTP/2 secure loopback server that records PING/HEADERS arrival order. */
export interface H2FixtureServer {
    /** Base URL — host `localhost`, ephemeral port. */
    readonly url: string;
    /** Ordered server-observed events: `ping` and `headers:<path>`. */
    readonly observed: readonly string[];
    close(): Promise<void>;
}

/** Boot a `node:http2` secure loopback server (ALPN selects h2 only). */
export async function startH2FixtureServer(): Promise<H2FixtureServer> {
    const observed: string[] = [];
    const liveSessions = new Set<Http2Session>();
    const server: Http2SecureServer = createSecureServer(
        {
            key: ANCHORED_CHAIN.privateKeyPem,
            cert: ANCHORED_CHAIN.certificateChain.join("\n"),
        },
        (req, res) => {
            observed.push(`headers:${req.url ?? ""}`);
            res.writeHead(200, {
                "content-type": "text/plain; charset=utf-8",
                "content-length": "2",
            });
            res.end("ok");
        },
    );
    server.on("session", (session: Http2Session) => {
        liveSessions.add(session);
        session.on("ping", () => {
            observed.push("ping");
        });
        session.once("close", () => {
            liveSessions.delete(session);
        });
    });
    server.on("tlsClientError", () => {});
    const port = await listen(server);
    return {
        url: `https://localhost:${port}`,
        observed,
        close: () =>
            new Promise<void>((resolveClose, rejectClose) => {
                for (const session of liveSessions) {
                    session.destroy();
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
