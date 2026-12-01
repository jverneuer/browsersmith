/**
 * WP-C: crawl() certificate classes, custom sub-policies and the IPv6 literal,
 * all against real loopback TLS with the committed throwaway chain.
 *
 * The default path (no transportFactory) is exercised: real TCP, real TLS
 * handshake, real certificate verification through the composed stack. The
 * server-observed log proves the handshake actually reached the target.
 *
 * The loopback literal 127.0.0.1 is the URL host except for the IPv6 case —
 * the leaf SAN carries IP:127.0.0.1, so the valid chains verify without a DNS
 * lookup, and the wrong-host leaf still mismatches it.
 */

import { afterEach, describe, expect, it } from "vitest";
import type { TlsPolicy } from "@browsercore/fetch";
import { crawl, type CrawlResult } from "../src/crawl.js";
import {
    readTlsChainPem,
    tlsAnchorDer,
    startHttpsTarget,
    type CrawlTargetServer,
} from "./fixtures/crawl-tls-targets-server.js";
import { bounded, headerValue, loopbackUrl } from "./fixtures/crawl-tls-targets-harness.js";
import { firstResult } from "./fixtures/crawl-results.js";

const ROOT_DER = tlsAnchorDer("root.pem");
const OTHER_ROOT_DER = tlsAnchorDer("other-root.pem");
const SELF_SIGNED_DER = tlsAnchorDer("self-signed.pem");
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

function expectRejected(result: CrawlResult): void {
    expect(result.ok).toBe(false);
    expect(result.status).toBeUndefined();
    expect(result.response).toBeUndefined();
    expect(typeof result.error).toBe("string");
    expect(result.error?.length ?? 0).toBeGreaterThan(0);
}

/** Start an https target on 127.0.0.1 with a selectable chain. */
async function httpsTarget(certificates: readonly string[], privateKey: string, host?: string): Promise<CrawlTargetServer> {
    return track(
        await startHttpsTarget({
            certificates,
            privateKey,
            alpnProtocols: ["http/1.1"],
            ...(host === undefined ? {} : { host }),
        }),
    );
}

describe("crawl() certificate classes against real TLS", () => {
    it("an expired leaf is rejected with [root] and accepted with verification none", async () => {
        const server = await httpsTarget(
            [readTlsChainPem("expired-leaf.pem"), readTlsChainPem("intermediate.pem")],
            readTlsChainPem("expired-leaf-key.pem"),
        );
        expectRejected(
            firstResult(await bounded(crawl([loopbackUrl(server.port)], { tls: ANCHORED }), "expired verifying")),
        );
        const relaxed = firstResult(
            await bounded(crawl([loopbackUrl(server.port)], { tls: UNVERIFIED }), "expired unverified"),
        );
        expect(relaxed.ok).toBe(true);
        expect(relaxed.status).toBe(200);
    });

    it("a wrong-host leaf is rejected with [root] and accepted with verification none", async () => {
        const server = await httpsTarget(
            [readTlsChainPem("wrong-host-leaf.pem"), readTlsChainPem("intermediate.pem")],
            readTlsChainPem("wrong-host-leaf-key.pem"),
        );
        expectRejected(
            firstResult(await bounded(crawl([loopbackUrl(server.port)], { tls: ANCHORED }), "wrong-host verifying")),
        );
        const relaxed = firstResult(
            await bounded(crawl([loopbackUrl(server.port)], { tls: UNVERIFIED }), "wrong-host unverified"),
        );
        expect(relaxed.ok).toBe(true);
        expect(relaxed.status).toBe(200);
    });

    it("a chain the anchor cannot issue is rejected with [other-root] and accepted with none", async () => {
        // other-root.pem is an unrelated self-signed CA: the committed chain
        // under the fixture root has no path to it.
        const server = await httpsTarget(CHAIN, LEAF_KEY);
        const otherAnchored: TlsPolicy = { trustAnchors: [OTHER_ROOT_DER] };
        expectRejected(
            firstResult(
                await bounded(crawl([loopbackUrl(server.port)], { tls: otherAnchored }), "other-root verifying"),
            ),
        );
        const relaxed = firstResult(
            await bounded(crawl([loopbackUrl(server.port)], { tls: UNVERIFIED }), "other-root unverified"),
        );
        expect(relaxed.ok).toBe(true);
        expect(relaxed.status).toBe(200);
    });

    it("a self-signed leaf is rejected with [root] and accepted with verification none", async () => {
        const server = await httpsTarget(
            [readTlsChainPem("self-signed.pem")],
            readTlsChainPem("self-signed-key.pem"),
        );
        expectRejected(
            firstResult(
                await bounded(crawl([loopbackUrl(server.port)], { tls: ANCHORED }), "self-signed verifying"),
            ),
        );
        const relaxed = firstResult(
            await bounded(crawl([loopbackUrl(server.port)], { tls: UNVERIFIED }), "self-signed unverified"),
        );
        expect(relaxed.ok).toBe(true);
        expect(relaxed.status).toBe(200);
    });
});

describe("crawl() custom certificate sub-policies", () => {
    it("allowSelfSigned accepts the self-signed leaf", async () => {
        const server = await httpsTarget(
            [readTlsChainPem("self-signed.pem")],
            readTlsChainPem("self-signed-key.pem"),
        );
        const result = firstResult(
            await bounded(
                crawl([loopbackUrl(server.port)], {
                    tls: {
                        trustAnchors: [SELF_SIGNED_DER],
                        certificateVerification: "custom",
                        certificatePolicy: { allowSelfSigned: true },
                    },
                }),
                "allowSelfSigned crawl",
            ),
        );
        expect(result.ok).toBe(true);
        expect(result.status).toBe(200);
    });

    it("verifyHostname false accepts the wrong-host leaf", async () => {
        const server = await httpsTarget(
            [readTlsChainPem("wrong-host-leaf.pem"), readTlsChainPem("intermediate.pem")],
            readTlsChainPem("wrong-host-leaf-key.pem"),
        );
        const result = firstResult(
            await bounded(
                crawl([loopbackUrl(server.port)], {
                    tls: {
                        trustAnchors: [ROOT_DER],
                        certificateVerification: "custom",
                        certificatePolicy: { verifyHostname: false },
                    },
                }),
                "verifyHostname false crawl",
            ),
        );
        expect(result.ok).toBe(true);
        expect(result.status).toBe(200);
    });

    it("maxIntermediates 0 against leaf + intermediate is rejected (pinned)", async () => {
        // The server presents the intermediate, so the built path needs one
        // intermediate — a zero budget cannot reach the anchor.
        const server = await httpsTarget(CHAIN, LEAF_KEY);
        const result = firstResult(
            await bounded(
                crawl([loopbackUrl(server.port)], {
                    tls: {
                        trustAnchors: [ROOT_DER],
                        certificateVerification: "custom",
                        certificatePolicy: { maxIntermediates: 0 },
                    },
                }),
                "maxIntermediates 0 crawl",
            ),
        );
        expectRejected(result);
    });

    it("a validityToleranceSeconds large enough for the 2021 expiry accepts the expired leaf", async () => {
        const server = await httpsTarget(
            [readTlsChainPem("expired-leaf.pem"), readTlsChainPem("intermediate.pem")],
            readTlsChainPem("expired-leaf-key.pem"),
        );
        const result = firstResult(
            await bounded(
                crawl([loopbackUrl(server.port)], {
                    tls: {
                        trustAnchors: [ROOT_DER],
                        certificateVerification: "custom",
                        certificatePolicy: { validityToleranceSeconds: 630_720_000 },
                    },
                }),
                "validity tolerance crawl",
            ),
        );
        expect(result.ok).toBe(true);
        expect(result.status).toBe(200);
    });
});

describe("crawl() IPv6 literal target", () => {
    const ipv6Url = (port: number): string => `https://[::1]:${port}/`;

    it("with anchors the IPv6 literal is rejected (the leaf SAN has no IPv6 address)", async () => {
        const server = await httpsTarget(CHAIN, LEAF_KEY, "::1");
        const result = firstResult(
            await bounded(crawl([ipv6Url(server.port)], { tls: ANCHORED }), "ipv6 anchored crawl"),
        );
        expectRejected(result);
    });

    it("with verification none it reaches 200 and the host header is [::1]:PORT", async () => {
        const server = await httpsTarget(CHAIN, LEAF_KEY, "::1");
        const result = firstResult(
            await bounded(crawl([ipv6Url(server.port)], { tls: UNVERIFIED }), "ipv6 unverified crawl"),
        );
        expect(result.ok).toBe(true);
        expect(result.status).toBe(200);
        expect(headerValue(server.log[0]?.requests[0], "host")).toBe(`[::1]:${server.port}`);
    });
});
