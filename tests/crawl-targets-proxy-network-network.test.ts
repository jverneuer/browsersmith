/**
 * crawl() across direct network failure modes (WP-D checklist 9-12).
 *
 * Real TCP to in-process loopback origins only: a closed port, a
 * keep-alive-then-kill origin, a never-responding origin, a body-stalling
 * origin, a silent TLS peer, and a byte-drip origin. Every wait is a real
 * timeout under 400 ms (the drip success case is bounded by the server's own
 * ~300 ms schedule), asserted with a lower bound and a generous upper bound.
 */

import { afterEach, describe, expect, it } from "vitest";
import { crawl } from "../src/crawl.js";
import { startHttpConnectProxy, startSocks5Proxy } from "./fixtures/crawl-proxy-server.js";
import {
    dripBody,
    reserveClosedPort,
    startFailureOrigin,
    startPlainOrigin,
    startSilentTcpServer,
} from "./fixtures/crawl-network-targets.js";

interface Closeable {
    close(): Promise<void>;
}

const cleanup: Closeable[] = [];

function track<T extends Closeable>(resource: T): T {
    cleanup.push(resource);
    return resource;
}

afterEach(async () => {
    while (cleanup.length > 0) {
        const resource = cleanup.pop();
        await resource?.close();
    }
});

describe("crawl() direct to a closed port", () => {
    it("records ok:false with a non-empty error within 2s", async () => {
        const closedPort = await reserveClosedPort();
        const start = Date.now();
        const results = await crawl([`http://127.0.0.1:${closedPort}/`]);
        const elapsed = Date.now() - start;
        expect(results[0]?.ok).toBe(false);
        expect(results[0]?.error?.length ?? 0).toBeGreaterThan(0);
        expect(elapsed).toBeLessThan(2000);
    });
});

describe("crawl() stale keep-alive resend", () => {
    it("retries the second URL on a fresh connection by default", async () => {
        const failure = track(await startFailureOrigin());
        const results = await crawl([`${failure.url}kill-on-second`, `${failure.url}kill-on-second`], {
            concurrency: 1,
        });
        expect(results.map((r) => r.ok)).toEqual([true, true]);
        // Server-observed: two sockets, three requests (the killed second request
        // plus the transparent resend on a fresh connection).
        expect(failure.socketCount()).toBe(2);
        expect(failure.requestCount()).toBe(3);
    });

    it("surfaces the failure when retryOnStaleConnection is false", async () => {
        const failure = track(await startFailureOrigin());
        const results = await crawl([`${failure.url}kill-on-second`, `${failure.url}kill-on-second`], {
            concurrency: 1,
            fetchOptions: { retryOnStaleConnection: false },
        });
        expect(results[0]?.ok).toBe(true);
        expect(results[1]?.ok).toBe(false);
        expect(results[1]?.error?.length ?? 0).toBeGreaterThan(0);
    });
});

describe("crawl() timeouts", () => {
    it("/never times out inside the bounded elapsed window", async () => {
        const failure = track(await startFailureOrigin());
        const timeoutMs = 200;
        const start = Date.now();
        const results = await crawl([`${failure.url}never`], { timeoutMs });
        const elapsed = Date.now() - start;
        expect(results[0]?.ok).toBe(false);
        expect(results[0]?.error?.toLowerCase()).toContain("timed out");
        expect(elapsed).toBeGreaterThanOrEqual(timeoutMs);
        expect(elapsed).toBeLessThanOrEqual(timeoutMs + 1500);
    });

    it("/stall-body times out with no partial result", async () => {
        const failure = track(await startFailureOrigin());
        const timeoutMs = 200;
        const start = Date.now();
        const results = await crawl([`${failure.url}stall-body`], { timeoutMs });
        const elapsed = Date.now() - start;
        expect(results[0]?.ok).toBe(false);
        expect(results[0]?.status).toBeUndefined();
        expect(results[0]?.response).toBeUndefined();
        expect(results[0]?.error?.toLowerCase()).toContain("timed out");
        expect(elapsed).toBeGreaterThanOrEqual(timeoutMs);
        expect(elapsed).toBeLessThanOrEqual(timeoutMs + 1500);
    });

    it("a TLS server that never speaks times out", async () => {
        const silent = track(await startSilentTcpServer());
        const timeoutMs = 200;
        const start = Date.now();
        const results = await crawl([`https://127.0.0.1:${silent.port}/`], {
            timeoutMs,
            tls: { certificateVerification: "none" },
        });
        const elapsed = Date.now() - start;
        expect(results[0]?.ok).toBe(false);
        expect(results[0]?.error?.toLowerCase()).toContain("timed out");
        expect(elapsed).toBeGreaterThanOrEqual(timeoutMs);
        expect(elapsed).toBeLessThanOrEqual(timeoutMs + 1500);
    });

    it("a proxy that never replies times out", async () => {
        const origin = track(await startPlainOrigin());
        const proxy = track(await startHttpConnectProxy({ kind: "never-reply" }));
        const timeoutMs = 200;
        const start = Date.now();
        const results = await crawl([origin.url], {
            timeoutMs,
            fetchOptions: { proxy: { scheme: "http", host: "127.0.0.1", port: proxy.port } },
        });
        const elapsed = Date.now() - start;
        expect(results[0]?.ok).toBe(false);
        expect(results[0]?.error?.toLowerCase()).toContain("timed out");
        expect(elapsed).toBeGreaterThanOrEqual(timeoutMs);
        expect(elapsed).toBeLessThanOrEqual(timeoutMs + 1500);
    });

    it("/drip fails under a 150ms budget and succeeds byte-exact under 5000ms", async () => {
        const failure = track(await startFailureOrigin());
        const failed = await crawl([`${failure.url}drip`], { timeoutMs: 150 });
        expect(failed[0]?.ok).toBe(false);
        expect(failed[0]?.error?.toLowerCase()).toContain("timed out");

        const succeeded = await crawl([`${failure.url}drip`], { timeoutMs: 5000 });
        expect(succeeded[0]?.ok).toBe(true);
        const body = await succeeded[0]?.response?.body();
        expect(body).toEqual(dripBody());
    });
});

describe("crawl() isolation and leak-free failure handling", () => {
    it("keeps input order across mixed failures and observes no unhandledRejection", async () => {
        const origin = track(await startPlainOrigin());
        const failure = track(await startFailureOrigin());
        const closedPort = await reserveClosedPort();
        const refusedPort = await reserveClosedPort();
        const proxy = track(await startSocks5Proxy({ kind: "reject", rep: 0x05, port: refusedPort }));
        const proxyConfig = { scheme: "socks5" as const, host: "127.0.0.1", port: proxy.port };

        const urls = [
            origin.url,
            `http://127.0.0.1:${closedPort}/`,
            origin.url,
            `${failure.url}never`,
            origin.url,
            `http://127.0.0.1:${refusedPort}/`,
            origin.url,
        ];
        const unhandled: unknown[] = [];
        const onUnhandled = (reason: unknown): void => {
            unhandled.push(reason);
        };
        process.on("unhandledRejection", onUnhandled);
        try {
            const results = await crawl(urls, { timeoutMs: 200, fetchOptions: { proxy: proxyConfig } });
            expect(results.map((r) => r.ok)).toEqual([true, false, true, false, true, false, true]);
            // Give any late rejection a macrotask to surface before asserting.
            await new Promise<void>((resolve) => setImmediate(resolve));
        } finally {
            process.removeListener("unhandledRejection", onUnhandled);
        }
        expect(unhandled).toEqual([]);
    });
});
