/**
 * WP-C: crawl() against real TLS and HTTP/2 targets — the default path.
 *
 * These tests drive crawl() with NO transportFactory: the real platform
 * adapters dial real loopback TCP, run a real TLS 1.3/1.2 handshake against the
 * committed throwaway chain, and speak real HTTP/1.1 or HTTP/2. Assertions read
 * the SERVER-OBSERVED connection log (SNI, ALPN, negotiated protocol, request
 * headers, HTTP version, h2 SETTINGS), never values the test arranged.
 *
 * HTTP/3/QUIC is out of scope. `localhost` appears only where the hostname is
 * under test; every await is bounded so a stalled lookup fails instead of
 * hanging the suite.
 */

import { afterEach, describe, expect, it } from "vitest";
import type { FetchResponse, TlsPolicy } from "@browsercore/fetch";
import { FetchConfigError } from "@browsercore/fetch";
import { crawl, type CrawlResult } from "../src/crawl.js";
import {
    readTlsChainPem,
    tlsAnchorDer,
    startDestroyOnClientHelloTarget,
    startHttp2Target,
    startHttpsTarget,
    startPlainHttpTarget,
    startSilentTcpTarget,
    type CrawlTargetServer,
} from "./fixtures/crawl-tls-targets-server.js";
import { bounded, localhostUrl, loopbackUrl, pollUntil, sleep } from "./fixtures/crawl-tls-targets-harness.js";
import { firstResult } from "./fixtures/crawl-results.js";

const ROOT_DER = tlsAnchorDer("root.pem");
const CHAIN = [readTlsChainPem("leaf.pem"), readTlsChainPem("intermediate.pem")];
const LEAF_KEY = readTlsChainPem("leaf-key.pem");
const ANCHORED: TlsPolicy = { trustAnchors: [ROOT_DER] };

/** Targets started by the tests below, closed in afterEach. */
const started: CrawlTargetServer[] = [];

function track(target: CrawlTargetServer): CrawlTargetServer {
    started.push(target);
    return target;
}

afterEach(async () => {
    while (started.length > 0) {
        const target = started.pop();
        await target?.close();
    }
});

/** The response of a successful result, or a loud test-wiring failure. */
function mustResponse(result: CrawlResult): FetchResponse {
    if (result.response === undefined) {
        throw new Error(`expected a response for ${result.url}, got error ${result.error ?? "none"}`);
    }
    return result.response;
}

/** Pin the shape of a recorded crawl failure. */
function expectRejected(result: CrawlResult): void {
    expect(result.ok).toBe(false);
    expect(result.status).toBeUndefined();
    expect(result.response).toBeUndefined();
    expect(typeof result.error).toBe("string");
    expect(result.error?.length ?? 0).toBeGreaterThan(0);
}

describe("crawl() default path with the committed chain", () => {
    it("trustAnchors [root] reaches 200 with the body intact", async () => {
        const server = track(
            await startHttpsTarget({
                certificates: CHAIN,
                privateKey: LEAF_KEY,
                alpnProtocols: ["http/1.1"],
            }),
        );
        const result = firstResult(
            await bounded(crawl([localhostUrl(server.port)], { tls: ANCHORED }), "anchored crawl"),
        );
        expect(result.ok).toBe(true);
        expect(result.status).toBe(200);
        expect(result.error).toBeUndefined();
        expect(await bounded(mustResponse(result).text(), "body read")).toBe("ok");
    });

    it("no tls option is rejected: the fixture root is not in the Node store", async () => {
        const server = track(
            await startHttpsTarget({
                certificates: CHAIN,
                privateKey: LEAF_KEY,
                alpnProtocols: ["http/1.1"],
            }),
        );
        const result = firstResult(
            await bounded(crawl([localhostUrl(server.port)]), "default crawl"),
        );
        expectRejected(result);
    });

    it("explicit chrome verification without anchors is rejected", async () => {
        const server = track(
            await startHttpsTarget({
                certificates: CHAIN,
                privateKey: LEAF_KEY,
                alpnProtocols: ["http/1.1"],
            }),
        );
        const result = firstResult(
            await bounded(
                crawl([localhostUrl(server.port)], { tls: { certificateVerification: "chrome" } }),
                "chrome without anchors",
            ),
        );
        expectRejected(result);
    });

    it("explicit chrome verification with trustAnchors [root] reaches 200", async () => {
        const server = track(
            await startHttpsTarget({
                certificates: CHAIN,
                privateKey: LEAF_KEY,
                alpnProtocols: ["http/1.1"],
            }),
        );
        const result = firstResult(
            await bounded(
                crawl([localhostUrl(server.port)], {
                    tls: { certificateVerification: "chrome", trustAnchors: [ROOT_DER] },
                }),
                "chrome anchored crawl",
            ),
        );
        expect(result.ok).toBe(true);
        expect(result.status).toBe(200);
    });

    it("certificateVerification none reaches 200 without anchors", async () => {
        const server = track(
            await startHttpsTarget({
                certificates: CHAIN,
                privateKey: LEAF_KEY,
                alpnProtocols: ["http/1.1"],
            }),
        );
        const result = firstResult(
            await bounded(
                crawl([localhostUrl(server.port)], { tls: { certificateVerification: "none" } }),
                "unverified crawl",
            ),
        );
        expect(result.ok).toBe(true);
        expect(result.status).toBe(200);
    });
});

describe("crawl() invalid TLS policies reject the promise", () => {
    it('"none" carrying trust anchors raises FetchConfigError before any connection', async () => {
        const server = track(
            await startHttpsTarget({
                certificates: CHAIN,
                privateKey: LEAF_KEY,
                alpnProtocols: ["http/1.1"],
            }),
        );
        const rejection = await bounded(
            crawl([loopbackUrl(server.port)], {
                tls: { certificateVerification: "none", trustAnchors: [ROOT_DER] },
            }).then(
                () => {
                    throw new Error("expected crawl() to reject");
                },
                (error: unknown) => error,
            ),
            "none with anchors",
        );
        expect(rejection).toBeInstanceOf(FetchConfigError);
        expect(rejection).toMatchObject({ kind: "FetchConfigError" });
        expect(server.log).toHaveLength(0);
        expect(server.sessionCount).toBe(0);
    });

    it("a fingerprint-owning foreign key in tls raises FetchConfigError before any connection", async () => {
        const server = track(
            await startHttpsTarget({
                certificates: CHAIN,
                privateKey: LEAF_KEY,
                alpnProtocols: ["http/1.1"],
            }),
        );
        // A JS caller can pass an object with a key outside the policy
        // surface. The string index signature models that caller without
        // TypeScript's excess-property check rejecting the literal first.
        const foreignPolicy: TlsPolicy & Record<string, unknown> = {
            cipherSuites: ["TLS_AES_128_GCM_SHA256"],
        };
        const rejection = await bounded(
            crawl([loopbackUrl(server.port)], { tls: foreignPolicy }).then(
                () => {
                    throw new Error("expected crawl() to reject");
                },
                (error: unknown) => error,
            ),
            "foreign policy key",
        );
        expect(rejection).toBeInstanceOf(FetchConfigError);
        expect(rejection).toMatchObject({ kind: "FetchConfigError" });
        expect(server.log).toHaveLength(0);
        expect(server.sessionCount).toBe(0);
    });
});

describe("crawl() protocol dispatch (server-observed)", () => {
    it("an h2-only server observes HTTP/2", async () => {
        const server = track(
            await startHttp2Target({
                certificates: CHAIN,
                privateKey: LEAF_KEY,
                alpnProtocols: ["h2"],
            }),
        );
        const result = firstResult(
            await bounded(crawl([loopbackUrl(server.port)], { tls: ANCHORED }), "h2 crawl"),
        );
        expect(result.ok).toBe(true);
        expect(server.log).toHaveLength(1);
        expect(server.log[0]?.alpnProtocol).toBe("h2");
        expect(server.log[0]?.requests[0]?.httpVersion).toBe("2.0");
    });

    it("an h1-only server (ALPN http/1.1) observes HTTP/1.1", async () => {
        const server = track(
            await startHttpsTarget({
                certificates: CHAIN,
                privateKey: LEAF_KEY,
                alpnProtocols: ["http/1.1"],
            }),
        );
        const result = firstResult(
            await bounded(crawl([loopbackUrl(server.port)], { tls: ANCHORED }), "h1 crawl"),
        );
        expect(result.ok).toBe(true);
        expect(server.log).toHaveLength(1);
        expect(server.log[0]?.alpnProtocol).toBe("http/1.1");
        expect(server.log[0]?.requests[0]?.httpVersion).toBe("1.1");
    });

    it("a server offering h2 and http/1.1 negotiates h2 (pinned)", async () => {
        const server = track(
            await startHttp2Target({
                certificates: CHAIN,
                privateKey: LEAF_KEY,
                alpnProtocols: ["h2", "http/1.1"],
                allowHttp1: true,
            }),
        );
        const result = firstResult(
            await bounded(crawl([loopbackUrl(server.port)], { tls: ANCHORED }), "both alpn crawl"),
        );
        expect(result.ok).toBe(true);
        expect(server.log[0]?.alpnProtocol).toBe("h2");
        expect(server.log[0]?.requests[0]?.httpVersion).toBe("2.0");
    });

    it("a plain http:// target speaks HTTP/1.1 with no TLS", async () => {
        const server = track(await startPlainHttpTarget());
        const result = firstResult(await bounded(crawl([server.url]), "plain http crawl"));
        expect(result.ok).toBe(true);
        expect(result.status).toBe(200);
        expect(server.log[0]?.protocol).toBeNull();
        expect(server.log[0]?.requests[0]?.httpVersion).toBe("1.1");
    });

    it("a TLS 1.2-only server reaches 200 over TLS 1.2 (pinned)", async () => {
        const server = track(
            await startHttpsTarget({
                certificates: CHAIN,
                privateKey: LEAF_KEY,
                alpnProtocols: ["http/1.1"],
                minVersion: "TLSv1.2",
                maxVersion: "TLSv1.2",
            }),
        );
        const result = firstResult(
            await bounded(crawl([loopbackUrl(server.port)], { tls: ANCHORED }), "tls12 crawl"),
        );
        expect(result.ok).toBe(true);
        expect(result.status).toBe(200);
        expect(server.log[0]?.protocol).toBe("TLSv1.2");
        expect(server.log[0]?.requests[0]?.httpVersion).toBe("1.1");
    });
});

describe("crawl() pooling", () => {
    it("six sequential URLs reuse one HTTP/1.1 connection", async () => {
        const server = track(
            await startHttpsTarget({
                certificates: CHAIN,
                privateKey: LEAF_KEY,
                alpnProtocols: ["http/1.1"],
            }),
        );
        const urls = Array.from({ length: 6 }, () => loopbackUrl(server.port));
        const results = await bounded(
            crawl(urls, { tls: ANCHORED, concurrency: 1 }),
            "sequential h1 crawl",
        );
        expect(results.every((result) => result.ok)).toBe(true);
        expect(server.log).toHaveLength(1);
        expect(server.log[0]?.requests).toHaveLength(6);
    });

    it("six sequential URLs reuse one HTTP/2 session", async () => {
        const server = track(
            await startHttp2Target({
                certificates: CHAIN,
                privateKey: LEAF_KEY,
                alpnProtocols: ["h2"],
            }),
        );
        const urls = Array.from({ length: 6 }, () => loopbackUrl(server.port));
        const results = await bounded(
            crawl(urls, { tls: ANCHORED, concurrency: 1 }),
            "sequential h2 crawl",
        );
        expect(results.every((result) => result.ok)).toBe(true);
        expect(server.log).toHaveLength(1);
        expect(server.sessionCount).toBe(1);
        expect(server.log[0]?.requests).toHaveLength(6);
    });

    it("concurrency 6 opens six HTTP/1.1 connections (pinned)", async () => {
        const server = track(
            await startHttpsTarget({
                certificates: CHAIN,
                privateKey: LEAF_KEY,
                alpnProtocols: ["http/1.1"],
            }),
        );
        const urls = Array.from({ length: 6 }, () => loopbackUrl(server.port));
        const results = await bounded(crawl(urls, { tls: ANCHORED, concurrency: 6 }), "concurrent h1 crawl");
        expect(results.every((result) => result.ok)).toBe(true);
        expect(server.log).toHaveLength(6);
    });

    it("concurrency 6 opens six HTTP/2 sessions (pinned)", async () => {
        const server = track(
            await startHttp2Target({
                certificates: CHAIN,
                privateKey: LEAF_KEY,
                alpnProtocols: ["h2"],
            }),
        );
        const urls = Array.from({ length: 6 }, () => loopbackUrl(server.port));
        const results = await bounded(crawl(urls, { tls: ANCHORED, concurrency: 6 }), "concurrent h2 crawl");
        expect(results.every((result) => result.ok)).toBe(true);
        expect(server.sessionCount).toBe(6);
        expect(server.log).toHaveLength(6);
    });

    it("closes every crawl server socket within 1s after crawl resolves", async () => {
        const h1 = track(
            await startHttpsTarget({
                certificates: CHAIN,
                privateKey: LEAF_KEY,
                alpnProtocols: ["http/1.1"],
            }),
        );
        await bounded(
            crawl(Array.from({ length: 6 }, () => loopbackUrl(h1.port)), { tls: ANCHORED }),
            "h1 socket-close crawl",
        );
        expect(await pollUntil(() => h1.log.every((connection) => connection.closed), 1_000, 25)).toBe(true);

        const h2 = track(
            await startHttp2Target({
                certificates: CHAIN,
                privateKey: LEAF_KEY,
                alpnProtocols: ["h2"],
            }),
        );
        await bounded(
            crawl(Array.from({ length: 6 }, () => loopbackUrl(h2.port)), { tls: ANCHORED }),
            "h2 socket-close crawl",
        );
        expect(await pollUntil(() => h2.log.every((connection) => connection.closed), 1_000, 25)).toBe(true);
    });
});

describe("crawl() TLS failure classes", () => {
    it("a server that never speaks TLS fails inside timeoutMs with an error", async () => {
        const server = track(await startSilentTcpTarget());
        const startedAt = Date.now();
        const result = firstResult(
            await bounded(
                crawl([server.url], { tls: ANCHORED, timeoutMs: 250 }),
                "silent server crawl",
                2_000,
            ),
        );
        const elapsed = Date.now() - startedAt;
        expectRejected(result);
        expect(elapsed).toBeGreaterThanOrEqual(200);
        expect(elapsed).toBeLessThan(2_000);
    });

    it("pins observed behavior: a timed-out handshake leaves the client TCP socket open", async () => {
        // Pinned, not fixed: when the TLS handshake never completes, the request
        // timeout rejects the fetch but the raw TCP socket stays open (the
        // fetch README says timeout handling acts on the connection the failed
        // request used). A response timeout after a completed handshake DOES
        // close the socket — see the pooling closure test above.
        const server = track(await startSilentTcpTarget());
        const result = firstResult(
            await bounded(
                crawl([server.url], { tls: ANCHORED, timeoutMs: 250 }),
                "silent server socket pin",
                2_000,
            ),
        );
        expectRejected(result);
        await sleep(300);
        expect(server.log).toHaveLength(1);
        expect(server.log[0]?.closed).toBe(false);
    });

    it("a server that destroys the socket on ClientHello fails with a non-empty error", async () => {
        const server = track(await startDestroyOnClientHelloTarget());
        const result = firstResult(
            await bounded(
                crawl([server.url], { tls: ANCHORED, timeoutMs: 1_000 }),
                "destroy-on-ClientHello crawl",
                3_000,
            ),
        );
        expectRejected(result);
    });
});
