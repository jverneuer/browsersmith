/**
 * WP-B: crawl() against HTTP targets — redirect following, redirect policy
 * flags, hop limits, and method/body behavior across a redirect.
 *
 * Drives `crawl()` against the WP-B node:http fixture over the loopback
 * transport (no TLS). Redirect outcomes are asserted on the final response and
 * on the SERVER-OBSERVED method/body of the hop target.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { crawl } from "../src/crawl.js";
import { firstResult } from "./fixtures/crawl-results.js";
import { stopCrawlHttpTargetsServer } from "./fixtures/crawl-http-targets-server.js";
import {
    startCrawlHttpTargetHarness,
    atIndex,
    loggedRequest,
    type CrawlHttpTargetHarness,
} from "./fixtures/crawl-http-targets-harness.js";

describe("crawl() unfollowed redirects", () => {
    let h: CrawlHttpTargetHarness;
    beforeEach(async () => {
        h = await startCrawlHttpTargetHarness();
    });
    afterEach(async () => {
        await stopCrawlHttpTargetsServer(h.handle);
    });

    it("reports 3xx as ok:true with status and response when followRedirects is false", async () => {
        // Pin: a crawler sees an unfollowed redirect as success — ok:true with
        // the 3xx status and a response, no error. The target carries a real
        // Location so the flag is what stops the hop, not a missing header.
        const codes = [301, 302, 303, 307, 308];
        const results = await crawl(
            codes.map((code) => `${h.baseUrl}/redirect/${code}?to=${encodeURIComponent("/status/200")}&times=1`),
            { transportFactory: h.viaLoopback, fetchOptions: { followRedirects: false } },
        );
        expect(results).toHaveLength(codes.length);
        for (let i = 0; i < codes.length; i++) {
            const r = atIndex(results, i);
            expect(r.ok).toBe(true);
            expect(r.status).toBe(codes[i]);
            expect(r.response).toBeDefined();
            expect(r.error).toBeUndefined();
        }
        // No hop was followed: one server request per URL.
        expect(h.handle.logs).toHaveLength(codes.length);
    });
});

describe("crawl() follows redirects by default", () => {
    let h: CrawlHttpTargetHarness;
    beforeEach(async () => {
        h = await startCrawlHttpTargetHarness();
    });
    afterEach(async () => {
        await stopCrawlHttpTargetsServer(h.handle);
    });

    it("follows 301/302/303/307/308 to the final 200 and reports the final URL", async () => {
        const codes = [301, 302, 303, 307, 308];
        for (const code of codes) {
            const input = `${h.baseUrl}/redirect/${code}?to=${encodeURIComponent("/status/200")}&times=1`;
            const r = firstResult(await crawl([input], { transportFactory: h.viaLoopback }));
            expect(r.ok).toBe(true);
            expect(r.status).toBe(200);
            expect(r.response?.url).toBe(`${h.baseUrl}/status/200`);
            expect(r.url).toBe(input);
            expect(r.error).toBeUndefined();
        }
    });

    it("pins the outcome of an absolute Location with a different host form", async () => {
        const input = `${h.baseUrl}/redirect/302?to=${encodeURIComponent(`http://localhost:${h.handle.port}/status/200`)}&times=1`;
        const r = firstResult(await crawl([input], { transportFactory: h.viaLoopback }));
        // Pin: observed today — the loopback transport ignores the host and
        // connects to 127.0.0.1:port, so the host-form change is transparent.
        expect(r.ok).toBe(true);
        expect(r.status).toBe(200);
        expect(r.response?.url).toBe(`http://localhost:${h.handle.port}/status/200`);
    });

    it("follows exactly 20 hops", async () => {
        const r = firstResult(await crawl(
            [`${h.baseUrl}/redirect/302?to=${encodeURIComponent("/status/200")}&times=20`],
            { transportFactory: h.viaLoopback },
        ));
        expect(r.ok).toBe(true);
        expect(r.status).toBe(200);
        expect(r.response?.url).toBe(`${h.baseUrl}/status/200`);
    });

    it("stops at 21 hops with an error naming the limit", async () => {
        const r = firstResult(await crawl(
            [`${h.baseUrl}/redirect/302?to=${encodeURIComponent("/status/200")}&times=21`],
            { transportFactory: h.viaLoopback },
        ));
        expect(r.ok).toBe(false);
        expect(r.error).toBeDefined();
        expect(r.error).toContain("redirect limit exceeded");
        expect(r.error).toContain("20");
    });

    it("honours maxRedirects: 2 on a 3-hop chain", async () => {
        const r = firstResult(await crawl(
            [`${h.baseUrl}/redirect/302?to=${encodeURIComponent("/status/200")}&times=3`],
            { transportFactory: h.viaLoopback, fetchOptions: { maxRedirects: 2 } },
        ));
        expect(r.ok).toBe(false);
        expect(r.error).toContain("redirect limit exceeded");
        expect(r.error).toContain("2");
    });

    it("honours maxRedirects: 0 on a 1-hop chain", async () => {
        const r = firstResult(await crawl(
            [`${h.baseUrl}/redirect/302?to=${encodeURIComponent("/status/200")}&times=1`],
            { transportFactory: h.viaLoopback, fetchOptions: { maxRedirects: 0 } },
        ));
        expect(r.ok).toBe(false);
        expect(r.error).toContain("redirect limit exceeded");
        expect(r.error).toContain("0");
    });

    it("fails on an A to B to A loop", async () => {
        const r = firstResult(await crawl([`${h.baseUrl}/loop/a`], { transportFactory: h.viaLoopback }));
        expect(r.ok).toBe(false);
        expect(r.error).toContain("redirect limit exceeded");
    });

    it("pins the outcome of an empty Location", async () => {
        const r = firstResult(await crawl([`${h.baseUrl}/redirect/302?to=&times=1`], {
            transportFactory: h.viaLoopback,
        }));
        // Pin: observed today — an empty Location resolves to the same URL, so
        // the client follows it until the limit and reports ok:false.
        expect(r.ok).toBe(false);
        expect(r.error).toContain("redirect limit exceeded");
    });
});

describe("crawl() method across redirects", () => {
    let h: CrawlHttpTargetHarness;
    beforeEach(async () => {
        h = await startCrawlHttpTargetHarness();
    });
    afterEach(async () => {
        await stopCrawlHttpTargetsServer(h.handle);
    });

    it("303 converts POST to GET and drops the body", async () => {
        const body = "redirect-body";
        const r = firstResult(await crawl([`${h.baseUrl}/redirect/303?to=%2Fecho&times=1`], {
            transportFactory: h.viaLoopback,
            fetchOptions: { method: "POST", body },
        }));
        expect(r.ok).toBe(true);
        const hop = loggedRequest(h.handle.logs, "/echo");
        expect(hop.method).toBe("GET");
        expect(hop.bodyHex).toBe("");
    });

    it("307 and 308 preserve POST and the body", async () => {
        for (const code of [307, 308]) {
            h.handle.logs.length = 0;
            const body = `redirect-body-${code}`;
            const r = firstResult(await crawl([`${h.baseUrl}/redirect/${code}?to=%2Fecho&times=1`], {
                transportFactory: h.viaLoopback,
                fetchOptions: { method: "POST", body },
            }));
            expect(r.ok).toBe(true);
            const hop = loggedRequest(h.handle.logs, "/echo");
            expect(hop.method).toBe("POST");
            expect(hop.bodyHex).toBe(Buffer.from(body, "utf8").toString("hex"));
        }
    });

    it("301 and 302 rewrite a POST to a bodyless GET at the target (fetch #114 fixed in 0.4.0)", async () => {
        for (const code of [301, 302]) {
            h.handle.logs.length = 0;
            const body = `redirect-body-${code}`;
            const r = firstResult(await crawl([`${h.baseUrl}/redirect/${code}?to=%2Fecho&times=1`], {
                transportFactory: h.viaLoopback,
                fetchOptions: { method: "POST", body },
            }));
            expect(r.ok).toBe(true);
            const hop = loggedRequest(h.handle.logs, "/echo");
            // Chromium's ComputeMethodForRedirect: 301/302 turn a POST into a
            // bodyless GET exactly like 303; 307/308 keep the method and body
            // (pinned by the adjacent tests).
            expect(hop.method).toBe("GET");
            expect(hop.bodyHex).toBe("");
        }
    });
});
