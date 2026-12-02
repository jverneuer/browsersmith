/**
 * TLS 1.2 servers that speak only the fallback suites Chrome advertises must
 * be reachable, because they are reachable for Chrome: the profiles offer the
 * two CBC fallbacks TLS_ECDHE_RSA_WITH_AES_128_CBC_SHA / ..._AES_256_CBC_SHA
 * (a Windows Server 2012 R2-generation server picks one of them, browsersmith#96)
 * and the four static-RSA suites TLS_RSA_WITH_AES_128_GCM_SHA256 /
 * AES_256_GCM_SHA384 / AES_128_CBC_SHA / AES_256_CBC_SHA
 * (jverneuer/browsercore-tls#54).
 *
 * The loopback server is node:tls pinned to TLS 1.2 and restricted to ONE
 * cipher per test, with an RSA leaf (the ECDHE_RSA and static-RSA suites need
 * one; the leaf carries keyEncipherment for the static-RSA key exchange). The
 * response is 60 KB so it spans several records in both directions of the
 * exchange. Assertions read what the server observed: protocol and negotiated
 * cipher from the server's own socket.
 */

import { afterEach, describe, expect, it } from "vitest";
import type { TlsPolicy } from "@browsercore/fetch";
import { crawl } from "../src/crawl.js";
import { readTlsChainPem, startHttpsTarget, tlsAnchorDer, type CrawlTargetServer } from "./fixtures/crawl-tls-targets-server.js";
import { bounded, loopbackUrl } from "./fixtures/crawl-tls-targets-harness.js";
import { firstResult } from "./fixtures/crawl-results.js";

const RSA_LEAF = readTlsChainPem("rsa-leaf.pem");
const RSA_LEAF_KEY = readTlsChainPem("rsa-leaf-key.pem");
/** The self-signed RSA leaf is its own anchor: an explicit custom policy. */
const RSA_ANCHORED: TlsPolicy = { trustAnchors: [tlsAnchorDer("rsa-leaf.pem")] };
/** Span several 16 KiB CBC records on the way back. */
const BODY = "x".repeat(60_000);

const started: CrawlTargetServer[] = [];

function track(target: CrawlTargetServer): CrawlTargetServer {
    started.push(target);
    return target;
}

afterEach(async () => {
    await Promise.all(started.splice(0).map((target) => target.close()));
});

describe("crawl() against a TLS 1.2 server restricted to a CBC fallback suite", () => {
    for (const cipher of ["ECDHE-RSA-AES128-SHA", "ECDHE-RSA-AES256-SHA"]) {
        it(`completes the handshake over ${cipher} and reads a multi-record response`, async () => {
            const server = track(
                await startHttpsTarget({
                    certificates: [RSA_LEAF],
                    privateKey: RSA_LEAF_KEY,
                    alpnProtocols: ["http/1.1"],
                    minVersion: "TLSv1.2",
                    maxVersion: "TLSv1.2",
                    ciphers: cipher,
                    responseBody: BODY,
                }),
            );
            const result = firstResult(await bounded(crawl([loopbackUrl(server.port)], { tls: RSA_ANCHORED }), `${cipher} crawl`));
            expect(result.ok).toBe(true);
            expect(result.status).toBe(200);
            expect(await result.response?.text()).toBe(BODY);
            expect(server.log[0]?.protocol).toBe("TLSv1.2");
            // The server names the suite from its own side of the handshake.
            expect(server.log[0]?.cipher).toBe(cipher);
        });
    }

    it("still fails closed on a CBC suite this client does not implement (ECDHE-RSA-AES256-SHA384)", async () => {
        const server = track(
            await startHttpsTarget({
                certificates: [RSA_LEAF],
                privateKey: RSA_LEAF_KEY,
                alpnProtocols: ["http/1.1"],
                minVersion: "TLSv1.2",
                maxVersion: "TLSv1.2",
                ciphers: "ECDHE-RSA-AES256-SHA384",
            }),
        );
        const result = firstResult(await bounded(crawl([loopbackUrl(server.port)], { tls: RSA_ANCHORED }), "unsupported cbc crawl"));
        expect(result.ok).toBe(false);
        expect(result.error).toMatch(/cipher suite|handshake/i);
    });
});

describe("crawl() against a TLS 1.2 server restricted to a static-RSA suite", () => {
    // Chrome advertises four static-RSA suites (jverneuer/browsercore-tls#54);
    // @browsercore/tls 0.6.2+ implements them, so the rows are positive.
    // Names are OpenSSL's, as node:tls' `ciphers` option takes them.
    const STATIC_RSA_SUITES = [
        ["AES128-GCM-SHA256", "TLS_RSA_WITH_AES_128_GCM_SHA256"],
        ["AES256-GCM-SHA384", "TLS_RSA_WITH_AES_256_GCM_SHA384"],
        ["AES128-SHA", "TLS_RSA_WITH_AES_128_CBC_SHA"],
        ["AES256-SHA", "TLS_RSA_WITH_AES_256_CBC_SHA"],
    ] as const;

    for (const [cipher, tlsName] of STATIC_RSA_SUITES) {
        it(`completes the handshake over ${tlsName} (${cipher}) and reads a multi-record response`, async () => {
            const server = track(
                await startHttpsTarget({
                    certificates: [RSA_LEAF],
                    privateKey: RSA_LEAF_KEY,
                    alpnProtocols: ["http/1.1"],
                    minVersion: "TLSv1.2",
                    maxVersion: "TLSv1.2",
                    ciphers: cipher,
                    responseBody: BODY,
                }),
            );
            const result = firstResult(await bounded(crawl([loopbackUrl(server.port)], { tls: RSA_ANCHORED }), `${cipher} crawl`));
            expect(result.ok).toBe(true);
            expect(result.status).toBe(200);
            expect(await result.response?.text()).toBe(BODY);
            expect(server.log[0]?.protocol).toBe("TLSv1.2");
            // The server names the suite from its own side of the handshake.
            expect(server.log[0]?.cipher).toBe(cipher);
        });
    }
});
