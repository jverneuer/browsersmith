/**
 * WP-C: crawl()'s per-profile wire behaviour against real TLS and HTTP/2.
 *
 * The ClientHello tests sink the first TLS record on a loopback socket and
 * hash it with @browsercore/testing's computeJa3/computeJa4; the HTTP/2 test
 * reads the SETTINGS frame and pseudo-header order the server observed; the
 * header test reads the user-agent the server observed. The default path (no
 * transportFactory) is used throughout.
 */

import { afterEach, describe, expect, it } from "vitest";
import { computeJa3, computeJa4, parseClientHelloWire, parseSniHostname } from "@browsercore/testing";
import { getProfile, listProfiles, type ProfileId } from "@browsercore/profiles";
import type { TlsPolicy } from "@browsercore/fetch";
import { crawl } from "../src/crawl.js";
import {
    readTlsChainPem,
    tlsAnchorDer,
    startClientHelloSink,
    startHttp2Target,
    startHttpsTarget,
    type ClientHelloSink,
    type CrawlTargetServer,
} from "./fixtures/crawl-tls-targets-server.js";
import { bounded, headerValue, lastRequest, localhostUrl, loopbackUrl } from "./fixtures/crawl-tls-targets-harness.js";
import { firstResult } from "./fixtures/crawl-results.js";

/** README golden: the JA4 a real Chrome 146 reports (tests/fingerprint-computation.test.ts). */
const GOLDEN_CHROME_JA4 = "t13d1516h2_8daaf6152771_d8a2da3f94cd";
/** Pinned observed firefox-128 ClientHello JA4 (stable across handshakes: GREASE is stripped). */
const FIREFOX_128_JA4 = "t13d1714h2_5b57614c22b0_6feedaa227c1";
/**
 * The measured chrome-158 ClientHello JA4: identical for all 39 captured
 * ClientHellos of the Chrome 158.0.8127.91 capture this profile was generated
 * from (jverneuer/browsercore-profiles#70; evidence
 * /tmp/bs-verify-2026-12-01/tls12/live-evidence-chrome158-ja4.md).
 */
const CHROME_158_JA4 = "t13d1517h2_8daaf6152771_cb7bf5808d99";
/** The trust_anchors extension Chrome 158 adds (jverneuer/browsercore-profiles#70). */
const TRUST_ANCHORS_EXTENSION_TYPE = 0xca34;
const TRUST_ANCHORS_EXTENSION_LENGTH = 186;

const ROOT_DER = tlsAnchorDer("root.pem");
const CHAIN = [readTlsChainPem("leaf.pem"), readTlsChainPem("intermediate.pem")];
const LEAF_KEY = readTlsChainPem("leaf-key.pem");
const ANCHORED: TlsPolicy = { trustAnchors: [ROOT_DER] };
const UNVERIFIED: TlsPolicy = { certificateVerification: "none" };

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

/** Sink one ClientHello for a crawl of `https://host:port/`; the fetch result is irrelevant. */
async function captureClientHello(profile: ProfileId | "none" | undefined, host: string): Promise<Uint8Array> {
    const sink: ClientHelloSink = await startClientHelloSink();
    try {
        const url = `https://${host}:${sink.port}/`;
        // Absent stays absent: profile undefined means crawl()'s own default.
        const options = {
            tls: UNVERIFIED,
            timeoutMs: 400,
            ...(profile === undefined ? {} : { profile }),
        };
        const [raw] = await Promise.all([
            bounded(sink.waitForClientHello(2_000), "ClientHello capture"),
            bounded(crawl([url], options), "sink crawl", 2_000),
        ]);
        return raw;
    } finally {
        await sink.close();
    }
}

describe("crawl() ClientHello on the wire per profile", () => {
    it("chrome-140 hashes to the README golden JA4 and carries SNI localhost", async () => {
        const raw = await captureClientHello(undefined, "localhost");
        expect(computeJa3(raw)).toMatch(/^[0-9a-f]{32}$/);
        expect(computeJa4(raw)).toBe(GOLDEN_CHROME_JA4);
        expect(parseSniHostname(parseClientHelloWire(raw))).toBe("localhost");
    });

    it("chrome-158 hashes to the measured Chrome 158 JA4 and carries the trust_anchors extension", async () => {
        const raw = await captureClientHello("chrome-158", "localhost");
        expect(computeJa3(raw)).toMatch(/^[0-9a-f]{32}$/);
        expect(computeJa4(raw)).toBe(CHROME_158_JA4);
        // The sink captured the ClientHello the server received; the parser
        // exposes its extension types (no fixture change needed).
        const hello = parseClientHelloWire(raw);
        const trustAnchors = hello.extensions.find(
            (extension) => extension.type === TRUST_ANCHORS_EXTENSION_TYPE,
        );
        expect(trustAnchors, "chrome-158 must send trust_anchors (0xca34)").toBeDefined();
        expect(trustAnchors?.length).toBe(TRUST_ANCHORS_EXTENSION_LENGTH);
    });

    it("firefox-128 JA4 is the pinned observed value and is stable across two handshakes", async () => {
        const first = await captureClientHello("firefox-128", "localhost");
        const second = await captureClientHello("firefox-128", "localhost");
        expect(computeJa3(first)).toMatch(/^[0-9a-f]{32}$/);
        expect(computeJa4(first)).toBe(FIREFOX_128_JA4);
        expect(computeJa4(second)).toBe(FIREFOX_128_JA4);
        expect(computeJa4(second)).toBe(computeJa4(first));
    });

    it("an IP-literal URL sends no SNI and the leaf's IP SAN still verifies", async () => {
        const raw = await captureClientHello(undefined, "127.0.0.1");
        expect(parseSniHostname(parseClientHelloWire(raw))).toBeNull();
        const server = track(
            await startHttpsTarget({
                certificates: CHAIN,
                privateKey: LEAF_KEY,
                alpnProtocols: ["http/1.1"],
            }),
        );
        const result = firstResult(
            await bounded(crawl([loopbackUrl(server.port)], { tls: ANCHORED }), "ip-san crawl"),
        );
        expect(result.ok).toBe(true);
        expect(result.status).toBe(200);
    });
});

describe("crawl() HTTP/2 wire fingerprint (chrome-140)", () => {
    it("the server observes the profile's SETTINGS and pseudo-header order", async () => {
        const server = track(
            await startHttp2Target({
                certificates: CHAIN,
                privateKey: LEAF_KEY,
                alpnProtocols: ["h2"],
            }),
        );
        const result = firstResult(
            await bounded(crawl([localhostUrl(server.port)], { tls: ANCHORED }), "h2 fingerprint crawl"),
        );
        expect(result.ok).toBe(true);
        const connection = server.log[0];
        expect(connection?.remoteSettings?.["headerTableSize"]).toBe(65_536);
        expect(connection?.remoteSettings?.["enablePush"]).toBe(false);
        expect(connection?.remoteSettings?.["initialWindowSize"]).toBe(6_291_456);
        expect(connection?.remoteSettings?.["maxHeaderListSize"]).toBe(262_144);
        expect(connection?.pseudoHeaderOrder).toEqual([":method", ":authority", ":scheme", ":path"]);
        expect(headerValue(connection?.requests[0], ":authority")).toBe(`localhost:${server.port}`);
    });
});

describe("crawl() profile to request headers over real TLS", () => {
    it("every registered profile sends the user-agent its http1 defaultHeaders promise", async () => {
        const server = track(
            await startHttpsTarget({
                certificates: CHAIN,
                privateKey: LEAF_KEY,
                alpnProtocols: ["http/1.1"],
            }),
        );
        for (const id of listProfiles()) {
            const result = firstResult(
                await bounded(crawl([loopbackUrl(server.port)], { profile: id, tls: ANCHORED }), `crawl ${id}`),
            );
            expect(result.ok, `profile ${id} should fetch ok`).toBe(true);
            const promised = getProfile(id).http1.defaultHeaders["user-agent"];
            expect(promised, `profile ${id} promises a user-agent`).toBeDefined();
            expect(headerValue(lastRequest(server), "user-agent")).toBe(promised);
        }
    });

    it("chrome-158 sends accept-encoding: gzip, deflate, br on HTTP/1.1 (the zstd gap)", async () => {
        const server = track(
            await startHttpsTarget({
                certificates: CHAIN,
                privateKey: LEAF_KEY,
                alpnProtocols: ["http/1.1"],
            }),
        );
        const result = firstResult(
            await bounded(crawl([loopbackUrl(server.port)], { profile: "chrome-158", tls: ANCHORED }), "crawl chrome-158"),
        );
        expect(result.ok).toBe(true);
        // The profile's http1.acceptEncoding is "gzip, deflate, br, zstd";
        // @browsercore/fetch intersects it with what @browsercore/compression
        // can decode (gzip, deflate, br, identity — no zstd), so zstd stays out
        // of the header. Tracked in jverneuer/browsercore-compression#33.
        expect(headerValue(lastRequest(server), "accept-encoding")).toBe("gzip, deflate, br");
    });

    it('"none" sends no user-agent (pinned)', async () => {
        const server = track(
            await startHttpsTarget({
                certificates: CHAIN,
                privateKey: LEAF_KEY,
                alpnProtocols: ["http/1.1"],
            }),
        );
        const result = firstResult(
            await bounded(
                crawl([loopbackUrl(server.port)], { profile: "none", tls: ANCHORED }),
                "crawl none",
            ),
        );
        expect(result.ok).toBe(true);
        expect(headerValue(lastRequest(server), "user-agent")).toBeUndefined();
    });
});
