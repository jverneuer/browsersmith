/**
 * WP-B: crawl() against hostile and malformed HTTP servers.
 *
 * Every endpoint is bounded by `timeoutMs: 2000` and must end as a crawl
 * result — never a thrown crawl. Each test pins today's outcome (ok:true with
 * an exact body, or ok:false with the observed error class/message).
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { crawl } from "../src/crawl.js";
import { firstResult } from "./fixtures/crawl-results.js";
import { stopCrawlHttpTargetsServer } from "./fixtures/crawl-http-targets-server.js";
import {
    startCrawlHttpTargetHarness,
    type CrawlHttpTargetHarness,
} from "./fixtures/crawl-http-targets-harness.js";

describe("crawl() against hostile and malformed servers", () => {
    let h: CrawlHttpTargetHarness;
    beforeEach(async () => {
        h = await startCrawlHttpTargetHarness();
    });
    afterEach(async () => {
        await stopCrawlHttpTargetsServer(h.handle);
    });

    it("/kill (socket destroyed, no answer) ends as ok:false", async () => {
        const r = firstResult(await crawl([`${h.baseUrl}/kill`], {
            transportFactory: h.viaLoopback,
            timeoutMs: 2000,
        }));
        expect(r.ok).toBe(false);
        expect(r.error).toBeDefined();
        expect(r.error).toContain("transport closed");
    });

    it("/truncate (content-length 100, ten bytes, close) ends as ok:false", async () => {
        const r = firstResult(await crawl([`${h.baseUrl}/truncate`], {
            transportFactory: h.viaLoopback,
            timeoutMs: 2000,
        }));
        expect(r.ok).toBe(false);
        expect(r.error).toContain("truncated");
    });

    it("/garbage (non-HTTP bytes) ends as ok:false", async () => {
        const r = firstResult(await crawl([`${h.baseUrl}/garbage`], {
            transportFactory: h.viaLoopback,
            timeoutMs: 2000,
        }));
        expect(r.ok).toBe(false);
        expect(r.error).toContain("Invalid HTTP/1.1 response");
    });

    it("/dup-length (two conflicting content-length lines) ends as ok:false", async () => {
        const r = firstResult(await crawl([`${h.baseUrl}/dup-length`], {
            transportFactory: h.viaLoopback,
            timeoutMs: 2000,
        }));
        expect(r.ok).toBe(false);
        expect(r.error).toContain("conflicting content-length");
    });

    it("/http10 (raw HTTP/1.0 200, no content-length, close) ends ok:true with the full body", async () => {
        const r = firstResult(await crawl([`${h.baseUrl}/http10`], {
            transportFactory: h.viaLoopback,
            timeoutMs: 2000,
        }));
        expect(r.ok).toBe(true);
        expect(r.status).toBe(200);
        expect(await r.response?.text()).toBe("http10-body");
    });

    it("/bighdr (16 KiB header value) ends ok:true with the exact body", async () => {
        const r = firstResult(await crawl([`${h.baseUrl}/bighdr`], {
            transportFactory: h.viaLoopback,
            timeoutMs: 2000,
        }));
        expect(r.ok).toBe(true);
        expect(await r.response?.text()).toBe("ok");
    });

    it("/obshdr (header value with bytes 0x80-0xff) ends ok:true with the exact body", async () => {
        const r = firstResult(await crawl([`${h.baseUrl}/obshdr`], {
            transportFactory: h.viaLoopback,
            timeoutMs: 2000,
        }));
        expect(r.ok).toBe(true);
        expect(await r.response?.text()).toBe("ok");
    });

    it("/stall-headers (never answered) ends as a timeout error", async () => {
        const r = firstResult(await crawl([`${h.baseUrl}/stall-headers`], {
            transportFactory: h.viaLoopback,
            timeoutMs: 2000,
        }));
        expect(r.ok).toBe(false);
        expect(r.error).toContain("timed out");
    });

    it("/stall-body (headers, half the body, then nothing) pins a timeout error, not a partial body", async () => {
        const r = firstResult(await crawl([`${h.baseUrl}/stall-body`], {
            transportFactory: h.viaLoopback,
            timeoutMs: 2000,
        }));
        // Pin: observed today — a short content-length body that never finishes
        // is not resolved as a partial body; the request times out.
        expect(r.ok).toBe(false);
        expect(r.error).toContain("timed out");
        expect(r.response).toBeUndefined();
    });
});
