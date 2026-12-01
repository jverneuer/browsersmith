/**
 * Scheduling tests for `crawl()`'s `concurrency` and `delayMs` flags.
 *
 * Every observable comes from the server side — in-flight high-water mark,
 * arrival order and timestamps, connection count, open sockets — so the tests
 * pin what crawl() actually puts on the wire rather than what the caller
 * arranged. The fixture is a real `node:http` server on 127.0.0.1 reached
 * through the `transportFactory` test seam (no TLS), matching the rest of the
 * suite.
 *
 * Several assertions pin surprising behavior found while writing these tests
 * (non-integer concurrency, NaN, the trailing delay, and the fetch pool's
 * shared HTTP/1.1 connection, which makes `ok` status-only and returns wrong
 * bodies under concurrency). Each carries a comment saying so.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type { Transport } from "@browsercore/transport";
import { crawl, type CrawlResult } from "../src/crawl.js";
import { loopbackTransportFactory } from "./fixtures/fake-transport.js";
import {
    startSchedulingServer,
    stopSchedulingServer,
    perPortLoopbackTransportFactory,
    type Arrival,
    type SchedulingServer,
} from "./fixtures/crawl-scheduling-server.js";

let handle: SchedulingServer;
let viaLoopback: (host: string, port: number) => Promise<Transport>;

beforeEach(async () => {
    handle = await startSchedulingServer();
    viaLoopback = loopbackTransportFactory(handle.port);
});

afterEach(async () => {
    await stopSchedulingServer(handle);
});

/** A `/wait?ms=N` URL with a distinct query so arrival order is observable. */
const waitUrl = (ms: number, index: number): string => `${handle.baseUrl}/wait?ms=${ms}&i=${index}`;

/** Consecutive arrival-time gaps, in arrival order. */
function consecutiveGaps(arrivals: readonly Arrival[]): number[] {
    const gaps: number[] = [];
    for (let i = 1; i < arrivals.length; i++) {
        const previous = arrivals[i - 1];
        const current = arrivals[i];
        if (previous === undefined || current === undefined) {
            throw new Error("arrival list is shorter than expected");
        }
        gaps.push(current.at - previous.at);
    }
    return gaps;
}

interface ConnectionGaps {
    readonly connectionId: number;
    readonly gaps: number[];
}

/** Arrival gaps grouped by the TCP connection each arrival came in on. */
function gapsByConnection(arrivals: readonly Arrival[]): ConnectionGaps[] {
    const byConnection = new Map<number, Arrival[]>();
    for (const arrival of arrivals) {
        const list = byConnection.get(arrival.connectionId);
        if (list === undefined) {
            byConnection.set(arrival.connectionId, [arrival]);
        } else {
            list.push(arrival);
        }
    }
    const out: ConnectionGaps[] = [];
    for (const [connectionId, list] of byConnection) {
        out.push({ connectionId, gaps: consecutiveGaps(list) });
    }
    return out;
}

/** Poll until `condition` holds or `limitMs` elapses (real time is the behavior). */
async function waitFor(condition: () => boolean, limitMs: number): Promise<void> {
    const start = performance.now();
    while (!condition()) {
        if (performance.now() - start >= limitMs) {
            throw new Error(`condition not met within ${limitMs}ms`);
        }
        await new Promise<void>((resolve) => {
            setTimeout(resolve, 10);
        });
    }
}

/** The request path for a fixture URL (the `/body` endpoint returns `body:<path>`). */
function pathOf(url: string): string {
    return url.slice(handle.baseUrl.length);
}

/**
 * Count results whose response body is not the one their own URL requested.
 *
 * `crawl()` sets `ok` from the status alone (`status >= 200 && status < 400`), so a
 * result can be `ok` and still carry another URL's body.
 *
 * WHY bodies go wrong: `@browsercore/fetch`'s pool `getConnection()` returns a live
 * connection to any taker with no in-use flag (pool.js:224-227 says so), while
 * `@browsercore/http1`'s `request()` is serial-only (one shared buffer, FIFO
 * waiters, no queue). Concurrent crawl workers therefore read each other's
 * responses. Review evidence: 85,293 wrong bodies in 240,000 results (35.5%) over
 * 2,400 crawls, 51,099 resends, stalls up to 10 s. Real Chrome does not pipeline
 * HTTP/1.1; it opens up to 6 connections per host.
 */
async function countBodyMismatches(results: readonly CrawlResult[], urls: readonly string[]): Promise<number> {
    let mismatches = 0;
    for (let i = 0; i < urls.length; i++) {
        const result = results[i];
        const expected = `body:${pathOf(urls[i] ?? "")}`;
        const actual = await result?.response?.text();
        if (actual !== expected) {
            mismatches += 1;
        }
    }
    return mismatches;
}

describe("concurrency: 1", () => {
    it("keeps exactly one request in flight and preserves input order over 5 waits", async () => {
        const urls = Array.from({ length: 5 }, (_, i) => waitUrl(80, i));
        const results = await crawl(urls, { transportFactory: viaLoopback, concurrency: 1 });
        // /wait?ms=80 holds each request open 80ms, so the server sees the full worker count in flight.
        expect(handle.highWaterMark()).toBe(1);
        expect(results).toHaveLength(5);
        expect(results.every((r) => r.ok)).toBe(true);
        expect(results.map((r) => r.url)).toEqual(urls);
    });
});

describe("concurrency: 2", () => {
    it("keeps exactly two requests in flight over 6 waits", async () => {
        const urls = Array.from({ length: 6 }, (_, i) => waitUrl(80, i));
        const results = await crawl(urls, { transportFactory: viaLoopback, concurrency: 2 });
        // /wait?ms=80 holds each request open 80ms, so the server sees the full worker count in flight.
        expect(handle.highWaterMark()).toBe(2);
        expect(results.every((r) => r.ok)).toBe(true);
    });

    it("returns another URL's body for at least one result at 300 URLs (pins observed behavior)", async () => {
        // Pins observed behavior (see countBodyMismatches): the fetch pool shares one
        // HTTP/1.1 connection across workers, so ok is status-only and bodies are
        // wrong. Review: 85,293/240,000 wrong bodies (35.5%) over 2,400 crawls.
        const urls = Array.from({ length: 300 }, (_, i) => `${handle.baseUrl}/body?i=${i}`);
        const results = await crawl(urls, { transportFactory: viaLoopback, concurrency: 2 });
        expect(results.every((r) => r.ok)).toBe(true);
        expect(await countBodyMismatches(results, urls)).toBeGreaterThan(0);
    });
});

describe("concurrency: 4", () => {
    it("keeps exactly four requests in flight over 8 waits", async () => {
        const urls = Array.from({ length: 8 }, (_, i) => waitUrl(80, i));
        const results = await crawl(urls, { transportFactory: viaLoopback, concurrency: 4 });
        // /wait?ms=80 holds each request open 80ms, so the server sees the full worker count in flight.
        expect(handle.highWaterMark()).toBe(4);
        expect(results.every((r) => r.ok)).toBe(true);
    });

    it("returns another URL's body for at least one result at 300 URLs (pins observed behavior)", async () => {
        // Pins observed behavior (see countBodyMismatches): the fetch pool shares one
        // HTTP/1.1 connection across workers, so ok is status-only and bodies are
        // wrong. Review: 115-280 mismatches in 20 of 20 crawls at this size.
        const urls = Array.from({ length: 300 }, (_, i) => `${handle.baseUrl}/body?i=${i}`);
        const results = await crawl(urls, { transportFactory: viaLoopback, concurrency: 4 });
        expect(results.every((r) => r.ok)).toBe(true);
        expect(await countBodyMismatches(results, urls)).toBeGreaterThan(0);
    });
});

describe("concurrency: 8 over 4 URLs", () => {
    it("never exceeds the URL count and still fetches all four", async () => {
        const urls = Array.from({ length: 4 }, (_, i) => waitUrl(80, i));
        const results = await crawl(urls, { transportFactory: viaLoopback, concurrency: 8 });
        // /wait?ms=80 holds each request open 80ms, so the server sees the full worker count in flight.
        expect(handle.highWaterMark()).toBe(4);
        expect(results.every((r) => r.ok)).toBe(true);
    });

    it("returns another URL's body for at least one result at 300 URLs (pins observed behavior)", async () => {
        // Pins observed behavior (see countBodyMismatches): the fetch pool shares one
        // HTTP/1.1 connection across workers, so ok is status-only and bodies are
        // wrong. Measured 267-283 mismatches in 5 of 5 runs at this size.
        const urls = Array.from({ length: 300 }, (_, i) => `${handle.baseUrl}/body?i=${i}`);
        const results = await crawl(urls, { transportFactory: viaLoopback, concurrency: 8 });
        expect(results.every((r) => r.ok)).toBe(true);
        expect(await countBodyMismatches(results, urls)).toBeGreaterThan(0);
    });
});

describe("concurrency: 0, -3 and NaN", () => {
    it("concurrency 0 falls back to one worker and fetches every URL once", async () => {
        const urls = Array.from({ length: 3 }, (_, i) => waitUrl(20, i));
        const results = await crawl(urls, { transportFactory: viaLoopback, concurrency: 0 });
        expect(handle.arrivals()).toHaveLength(3);
        expect(handle.highWaterMark()).toBe(1);
        expect(results.every((r) => r.ok)).toBe(true);
    });

    it("concurrency -3 falls back to one worker and fetches every URL once", async () => {
        const urls = Array.from({ length: 3 }, (_, i) => waitUrl(20, i));
        const results = await crawl(urls, { transportFactory: viaLoopback, concurrency: -3 });
        expect(handle.arrivals()).toHaveLength(3);
        expect(handle.highWaterMark()).toBe(1);
        expect(results.every((r) => r.ok)).toBe(true);
    });

    it("concurrency NaN starts no worker and fetches nothing (pins observed behavior)", async () => {
        // Math.max(1, NaN) is NaN, so the worker loop runs zero iterations and
        // every result slot stays empty — the URLs are silently dropped.
        const urls = Array.from({ length: 3 }, (_, i) => waitUrl(20, i));
        const results = await crawl(urls, { transportFactory: viaLoopback, concurrency: Number.NaN });
        expect(handle.arrivals()).toHaveLength(0);
        expect(results).toHaveLength(3);
        expect(results[0]).toBeUndefined();
        expect(results[1]).toBeUndefined();
        expect(results[2]).toBeUndefined();
    });
});

describe("concurrency: 2.5", () => {
    it("runs three workers (pins observed behavior: the worker count is not floored)", async () => {
        // The loop bound is Math.max(1, 2.5) === 2.5, so `i < 2.5` admits
        // i = 0, 1, 2 — three workers, not two.
        const urls = Array.from({ length: 6 }, (_, i) => waitUrl(80, i));
        const results = await crawl(urls, { transportFactory: viaLoopback, concurrency: 2.5 });
        expect(handle.highWaterMark()).toBe(3);
        expect(results.every((r) => r.ok)).toBe(true);
    });
});

describe("result order under out-of-order completion", () => {
    it("returns results in input order while the server completes them out of order", async () => {
        const urls = [waitUrl(300, 0), waitUrl(200, 1), waitUrl(100, 2), waitUrl(10, 3)];
        const results = await crawl(urls, { transportFactory: viaLoopback, concurrency: 4 });
        expect(results.map((r) => r.url)).toEqual(urls);
        const inputPaths = urls.map((u) => u.slice(handle.baseUrl.length));
        const completed = handle.completions().map((c) => c.path);
        expect(completed).not.toEqual(inputPaths);
        expect(completed[0]).toBe(waitUrl(10, 3).slice(handle.baseUrl.length));
    });
});

describe("delayMs", () => {
    it("spaces consecutive arrivals by at least the delay with concurrency 1", async () => {
        const urls = Array.from({ length: 3 }, (_, i) => waitUrl(5, i));
        const results = await crawl(urls, { transportFactory: viaLoopback, delayMs: 60, concurrency: 1 });
        expect(results.every((r) => r.ok)).toBe(true);
        const gaps = consecutiveGaps(handle.arrivals());
        expect(gaps).toHaveLength(2);
        for (const gap of gaps) {
            expect(gap).toBeGreaterThanOrEqual(50);
        }
    });

    it("delayMs 0 finishes well under a second", async () => {
        const urls = Array.from({ length: 3 }, (_, i) => waitUrl(5, i));
        const start = performance.now();
        const results = await crawl(urls, { transportFactory: viaLoopback, delayMs: 0, concurrency: 1 });
        const elapsed = performance.now() - start;
        expect(results.every((r) => r.ok)).toBe(true);
        expect(elapsed).toBeLessThan(1000);
    });

    it("delayMs -100 completes and fetches every URL", async () => {
        // Node clamps a negative timer to 1ms and emits a TimeoutNegativeWarning.
        const urls = Array.from({ length: 3 }, (_, i) => waitUrl(5, i));
        const results = await crawl(urls, { transportFactory: viaLoopback, delayMs: -100, concurrency: 1 });
        expect(handle.arrivals()).toHaveLength(3);
        expect(results.every((r) => r.ok)).toBe(true);
    });

    it("delayMs NaN completes with no effective delay (pins observed behavior)", async () => {
        // Node clamps a NaN timer to 1ms, so the observed gaps are ~9ms — a 4x
        // margin under this 40ms ceiling, and far below the delayMs: 60 case.
        const urls = Array.from({ length: 3 }, (_, i) => waitUrl(5, i));
        const results = await crawl(urls, { transportFactory: viaLoopback, delayMs: Number.NaN, concurrency: 1 });
        expect(results.every((r) => r.ok)).toBe(true);
        for (const gap of consecutiveGaps(handle.arrivals())) {
            expect(gap).toBeLessThan(40);
        }
    });

    it("can place two requests on one keep-alive connection back to back (pins observed behavior)", async () => {
        // The fetch pool keys one HTTP/1.1 connection per origin and hands it
        // to any worker that asks, so both workers can be on the same socket at
        // once — the delay does not separate them.
        const urls = Array.from({ length: 6 }, (_, i) => waitUrl(20, i));
        const results = await crawl(urls, { transportFactory: viaLoopback, delayMs: 60, concurrency: 2 });
        expect(results.every((r) => r.ok)).toBe(true);
        const tight = gapsByConnection(handle.arrivals()).filter(({ gaps }) =>
            gaps.some((gap) => gap < 50)
        );
        expect(tight.length).toBeGreaterThan(0);
    });
});

describe("trailing delay", () => {
    it("waits delayMs after the last URL too (pins observed behavior)", async () => {
        // The sleep sits after the fetch inside the worker loop, so a one-URL
        // crawl still pays the delay before crawl() resolves.
        const url = `${handle.baseUrl}/land`;
        const withDelayStart = performance.now();
        await crawl([url], { transportFactory: viaLoopback, delayMs: 150 });
        const withDelay = performance.now() - withDelayStart;
        const withoutDelayStart = performance.now();
        await crawl([url], { transportFactory: viaLoopback, delayMs: 0 });
        const withoutDelay = performance.now() - withoutDelayStart;
        expect(withDelay).toBeGreaterThanOrEqual(140);
        expect(withoutDelay).toBeLessThan(150);
    });
});

describe("lifecycle", () => {
    it("drops the server's open sockets after the crawl resolves", async () => {
        const url = `${handle.baseUrl}/land`;
        const results = await crawl([url], { transportFactory: viaLoopback });
        expect(results.every((r) => r.ok)).toBe(true);
        expect(handle.connectionCount()).toBeGreaterThan(0);
        await waitFor(() => handle.openSockets() === 0, 400);
        expect(handle.openSockets()).toBe(0);
    });

    it("crawl([]) opens no connection and returns [] quickly even with a delay", async () => {
        const start = performance.now();
        const results = await crawl([], { transportFactory: viaLoopback, delayMs: 200 });
        const elapsed = performance.now() - start;
        expect(results).toEqual([]);
        expect(elapsed).toBeLessThan(100);
        expect(handle.connectionCount()).toBe(0);
    });
});

describe("the per-host concurrency claim", () => {
    it("lets one origin run two requests in flight under concurrency 2 (pins observed behavior)", async () => {
        const second = await startSchedulingServer();
        try {
            const factory = perPortLoopbackTransportFactory();
            const urls = [
                `${handle.baseUrl}/wait?ms=120&i=0`,
                `${handle.baseUrl}/wait?ms=120&i=1`,
                `${second.baseUrl}/wait?ms=120&i=2`,
                `${second.baseUrl}/wait?ms=120&i=3`,
            ];
            const results = await crawl(urls, { transportFactory: factory, concurrency: 2 });
            expect(results.every((r) => r.ok)).toBe(true);
            // The cap is global, not per host: origin A alone reaches two in
            // flight, and origin B only starts once a worker frees up.
            expect(handle.highWaterMark()).toBe(2);
            expect(second.highWaterMark()).toBe(2);
            const firstA = handle.arrivals()[0];
            const firstB = second.arrivals()[0];
            if (firstA === undefined || firstB === undefined) {
                throw new Error("expected an arrival on each origin");
            }
            expect(firstB.at - firstA.at).toBeGreaterThanOrEqual(50);
        } finally {
            await stopSchedulingServer(second);
        }
    });
});

describe("many URLs", () => {
    it("fetches 300 URLs with concurrency 4: ok is status-only and bodies are wrong at scale (pins observed behavior)", async () => {
        // `ok` is `status >= 200 && status < 400`, so it says nothing about the body.
        // At 300 URLs / concurrency 4 the shared-connection desync (see
        // countBodyMismatches) gives 166-286 wrong bodies in 20 of 20 runs while
        // every result stays ok.
        const urls = Array.from({ length: 300 }, (_, i) => `${handle.baseUrl}/body?i=${i}`);
        const results = await crawl(urls, { transportFactory: viaLoopback, concurrency: 4 });
        expect(results).toHaveLength(300);
        expect(results.every((r) => r.ok)).toBe(true);
        expect(await countBodyMismatches(results, urls)).toBeGreaterThan(0);
        // A desynchronized pooled connection can make a worker retry its last
        // URL, so arrivals can exceed 300; every unique URL still arrives.
        expect(handle.arrivals().length).toBeGreaterThanOrEqual(300);
        expect(new Set(handle.arrivals().map((a) => a.path)).size).toBe(300);
    });
});
