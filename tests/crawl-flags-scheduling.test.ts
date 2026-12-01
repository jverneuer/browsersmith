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
 * The trailing delay is deliberate and pinned as such; the concurrency guards
 * pin the pool's exclusivity fix (#109), which keeps `ok` results from carrying
 * another URL's body. The numeric edges from #101 are pinned at their
 * normalized outcomes instead of the values that produced them.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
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

/**
 * True when a recorded `process.emitWarning` call carries a Timeout warning.
 *
 * Node clamps an out-of-range timer duration and warns instead of throwing, so
 * the absence of this warning is what distinguishes a normalized delay from a
 * clamped one: the timing assertions alone pass under both.
 */
function carriesTimeoutWarning(calls: readonly unknown[][]): boolean {
    return calls.some((call) =>
        call.some((argument) => typeof argument === "string" && argument.includes("Timeout")),
    );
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
 * result can be `ok` and still carry another URL's body. The pool keeps an
 * HTTP/1.1 connection exclusive while a request is in flight (#109); a
 * regression that let concurrent workers share one socket shows up here as
 * `ok:true` results whose body belongs to a different URL.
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

    it("returns every body exact at 300 URLs with concurrency 2 (fetch #109 fixed in 0.4.0)", async () => {
        // Each worker owns an exclusive HTTP/1.1 connection, so no response is
        // paired with another URL's request (see countBodyMismatches).
        const urls = Array.from({ length: 300 }, (_, i) => `${handle.baseUrl}/body?i=${i}`);
        const results = await crawl(urls, { transportFactory: viaLoopback, concurrency: 2 });
        expect(results).toHaveLength(300);
        expect(results.every((r) => r.ok)).toBe(true);
        expect(await countBodyMismatches(results, urls)).toBe(0);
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

    it("returns every body exact at 300 URLs with concurrency 4 (fetch #109 fixed in 0.4.0)", async () => {
        // Four concurrent workers get four exclusive HTTP/1.1 connections;
        // no response is paired with another URL's request.
        const urls = Array.from({ length: 300 }, (_, i) => `${handle.baseUrl}/body?i=${i}`);
        const results = await crawl(urls, { transportFactory: viaLoopback, concurrency: 4 });
        expect(results).toHaveLength(300);
        expect(results.every((r) => r.ok)).toBe(true);
        expect(await countBodyMismatches(results, urls)).toBe(0);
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

    it("returns every body exact at 300 URLs with concurrency 8 (fetch #109 fixed in 0.4.0)", async () => {
        // Eight concurrent workers get eight exclusive HTTP/1.1 connections;
        // no response is paired with another URL's request.
        const urls = Array.from({ length: 300 }, (_, i) => `${handle.baseUrl}/body?i=${i}`);
        const results = await crawl(urls, { transportFactory: viaLoopback, concurrency: 8 });
        expect(results).toHaveLength(300);
        expect(results.every((r) => r.ok)).toBe(true);
        expect(await countBodyMismatches(results, urls)).toBe(0);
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

    it("concurrency NaN falls back to one worker and fetches every URL (#101)", async () => {
        // A non-finite concurrency normalizes to 1 instead of leaving the
        // worker-loop bound NaN, which started no worker and dropped every URL.
        const urls = Array.from({ length: 3 }, (_, i) => waitUrl(20, i));
        const results = await crawl(urls, { transportFactory: viaLoopback, concurrency: Number.NaN });
        expect(handle.arrivals()).toHaveLength(3);
        expect(handle.highWaterMark()).toBe(1);
        expect(results.every((r) => r.ok)).toBe(true);
    });
});

describe("concurrency: 2.5", () => {
    it("floors to two workers (#101)", async () => {
        // Fractional concurrency floors toward zero: 2.5 runs two workers,
        // not the three an unfloored loop bound would admit.
        const urls = Array.from({ length: 6 }, (_, i) => waitUrl(80, i));
        const results = await crawl(urls, { transportFactory: viaLoopback, concurrency: 2.5 });
        expect(handle.highWaterMark()).toBe(2);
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

    it("delayMs -100 behaves as 0 and fetches every URL (#101)", async () => {
        // A negative delay normalizes to 0 instead of reaching setTimeout,
        // which clamped it to 1ms and warned. The timing assertions alone pass
        // under both, so the warning spy is what pins the normalization.
        const emitWarning = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
        try {
            const urls = Array.from({ length: 3 }, (_, i) => waitUrl(5, i));
            const results = await crawl(urls, { transportFactory: viaLoopback, delayMs: -100, concurrency: 1 });
            expect(handle.arrivals()).toHaveLength(3);
            expect(results.every((r) => r.ok)).toBe(true);
            expect(carriesTimeoutWarning(emitWarning.mock.calls)).toBe(false);
        } finally {
            emitWarning.mockRestore();
        }
    });

    it("delayMs NaN behaves as 0 (#101)", async () => {
        // A non-finite delay normalizes to 0 instead of reaching setTimeout,
        // which clamped NaN to 1ms and warned. The timing assertions alone pass
        // under both, so the warning spy is what pins the normalization.
        const emitWarning = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
        try {
            const urls = Array.from({ length: 3 }, (_, i) => waitUrl(5, i));
            const results = await crawl(urls, { transportFactory: viaLoopback, delayMs: Number.NaN, concurrency: 1 });
            expect(results.every((r) => r.ok)).toBe(true);
            for (const gap of consecutiveGaps(handle.arrivals())) {
                expect(gap).toBeLessThan(40);
            }
            expect(carriesTimeoutWarning(emitWarning.mock.calls)).toBe(false);
        } finally {
            emitWarning.mockRestore();
        }
    });

    it("never writes a second request onto a busy connection at concurrency 2 (fetch #109 fixed in 0.4.0)", async () => {
        // An HTTP/1.1 connection is exclusive while its request is in flight,
        // so the two workers never share a socket. The pool keeps one idle
        // connection per origin: six paced requests occupy at least two sockets
        // (four when the incumbent survives the 60 ms gap), and no socket ever
        // carries two overlapping requests.
        const urls = Array.from({ length: 6 }, (_, i) => waitUrl(20, i));
        const results = await crawl(urls, { transportFactory: viaLoopback, delayMs: 60, concurrency: 2 });
        expect(results.every((r) => r.ok)).toBe(true);
        expect(handle.connectionCount()).toBeGreaterThanOrEqual(2);
        const connections = new Set(handle.arrivals().map((arrival) => arrival.connectionId));
        expect(connections.size).toBeGreaterThanOrEqual(2);
        const tight = gapsByConnection(handle.arrivals()).filter(({ gaps }) =>
            gaps.some((gap) => gap < 50)
        );
        expect(tight).toHaveLength(0);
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
    it("fetches 300 URLs with concurrency 4: every result ok and every body exact (fetch #109 fixed in 0.4.0)", async () => {
        // Exclusive connections keep each response paired with its own request,
        // so even at this scale no `ok:true` result carries another URL's body
        // (see countBodyMismatches).
        const urls = Array.from({ length: 300 }, (_, i) => `${handle.baseUrl}/body?i=${i}`);
        const results = await crawl(urls, { transportFactory: viaLoopback, concurrency: 4 });
        expect(results).toHaveLength(300);
        expect(results.every((r) => r.ok)).toBe(true);
        expect(await countBodyMismatches(results, urls)).toBe(0);
        // A stale reused socket can still make a worker resend, so arrivals may
        // exceed 300; every unique URL still arrives.
        expect(handle.arrivals().length).toBeGreaterThanOrEqual(300);
        expect(new Set(handle.arrivals().map((a) => a.path)).size).toBe(300);
    });
});
