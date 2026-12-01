/**
 * WP-F1 checklists 2-6 — `createClient()` client-level flags over real loopback
 * TCP (and real loopback TLS for the h2 preface PING).
 *
 * Every flag is driven through the public `createClient` surface against real
 * servers; assertions read server-observed observables (request order, accepted
 * sockets, PING/HEADERS arrival) or the typed error hierarchy. No HTTP/3, no
 * QUIC, no public host.
 */

import { describe, expect, it } from "vitest";
import { ConnectionClosedError } from "@browsercore/http1";
import { FetchTimeoutError, RedirectError, createClient, createPlatform } from "../src/index.js";
import {
    bounded,
    respondOk,
    startConnectProxy,
    startRecordingHttpServer,
    startStaleServer,
    waitFor,
    type HttpHandler,
} from "./fixtures/entry-flags-servers.js";
import { ManualClock } from "./fixtures/entry-flags-manual-clock.js";
import { RecordingEventProvider } from "./fixtures/entry-flags-events.js";
import { ROOT_DER, loopbackDns, startH2FixtureServer } from "./fixtures/entry-flags-tls.js";
import { causeChain, expectFetchError, rejectionOf } from "./fixtures/entry-flags-errors.js";

/** A 302 chain `/hop1` → `/hop2` → `/hop3` → 200. */
function redirectHandler(): HttpHandler {
    return (req, res) => {
        if (req.url === "/hop1") {
            res.writeHead(302, { location: "/hop2", "content-length": "0" });
            res.end();
            return;
        }
        if (req.url === "/hop2") {
            res.writeHead(302, { location: "/hop3", "content-length": "0" });
            res.end();
            return;
        }
        respondOk(res);
    };
}

/** A handler that answers after `delayMs`, cancelling the pending answer if the client leaves. */
function slowHandler(delayMs: number): HttpHandler {
    return (_req, res) => {
        const timer = setTimeout(() => {
            respondOk(res);
        }, delayMs);
        res.on("close", () => {
            clearTimeout(timer);
        });
    };
}

/** A real pause, long enough to outlast a short idle timeout with margin. */
async function pause(ms: number): Promise<void> {
    await new Promise((resolveSleep) => {
        setTimeout(resolveSleep, ms);
    });
}

describe("createClient(): redirectPolicy", () => {
    it("follow with maxRedirects: 1 rejects a 2-hop chain with RedirectError", async () => {
        const server = await bounded(startRecordingHttpServer(redirectHandler()), "redirect server start");
        const client = createClient({ redirectPolicy: { kind: "follow", maxRedirects: 1 } });
        try {
            const rejection = await rejectionOf(bounded(client.fetch(`${server.url}/hop1`), "follow fetch"));
            expect(rejection).toBeInstanceOf(RedirectError);
            const redirectError = rejection as RedirectError;
            expect(redirectError.kind).toBe("RedirectError");
            expect(redirectError.location).toBe("/hop3");
            expect(server.requests.map((request) => request.url)).toEqual(["/hop1", "/hop2"]);
        } finally {
            await bounded(client.close(), "client close");
            await bounded(server.close(), "server close");
        }
    });

    it("manual returns the 3xx response", async () => {
        const server = await bounded(startRecordingHttpServer(redirectHandler()), "redirect server start");
        const client = createClient({ redirectPolicy: { kind: "manual" } });
        try {
            const response = await bounded(client.fetch(`${server.url}/hop1`), "manual fetch");
            expect(response.status).toBe(302);
            expect(server.requests).toHaveLength(1);
        } finally {
            await bounded(client.close(), "client close");
            await bounded(server.close(), "server close");
        }
    });

    it("error rejects with RedirectError on the first 3xx", async () => {
        const server = await bounded(startRecordingHttpServer(redirectHandler()), "redirect server start");
        const client = createClient({ redirectPolicy: { kind: "error" } });
        try {
            const rejection = await rejectionOf(bounded(client.fetch(`${server.url}/hop1`), "error fetch"));
            expect(rejection).toBeInstanceOf(RedirectError);
            const redirectError = rejection as RedirectError;
            expect(redirectError.kind).toBe("RedirectError");
            expect(redirectError.location).toBe("/hop2");
            expect(server.requests).toHaveLength(1);
        } finally {
            await bounded(client.close(), "client close");
            await bounded(server.close(), "server close");
        }
    });
});

describe("createClient(): proxy default and per-request override", () => {
    it("the client default serves the first request and a per-request proxy the second", async () => {
        const origin = await bounded(startRecordingHttpServer(), "origin server start");
        const proxyA = await bounded(startConnectProxy(), "proxy A start");
        const proxyB = await bounded(startConnectProxy(), "proxy B start");
        const client = createClient({
            proxy: { scheme: "http", host: "127.0.0.1", port: proxyA.port },
        });
        try {
            const first = await bounded(client.fetch(`${origin.url}/`), "default-proxy fetch");
            expect(first.status).toBe(200);
            await bounded(first.text(), "first body");
            const second = await bounded(
                client.fetch(`${origin.url}/`, {
                    proxy: { scheme: "http", host: "127.0.0.1", port: proxyB.port },
                }),
                "override-proxy fetch",
            );
            expect(second.status).toBe(200);
            await bounded(second.text(), "second body");
            // Each proxy served exactly the request routed through it.
            expect(proxyA.targets).toHaveLength(1);
            expect(proxyB.targets).toHaveLength(1);
            expect(origin.requests).toHaveLength(2);
        } finally {
            await bounded(client.close(), "client close");
            await bounded(proxyA.close(), "proxy A close");
            await bounded(proxyB.close(), "proxy B close");
            await bounded(origin.close(), "origin close");
        }
    });
});

describe("createClient(): timeoutMs default and per-request override", () => {
    it("a 100 ms client default rejects /slow and a 2000 ms per-request value overrides it", async () => {
        const server = await bounded(startRecordingHttpServer(slowHandler(400)), "slow server start");
        const client = createClient({ timeoutMs: 100 });
        try {
            const startedAt = performance.now();
            const rejection = await rejectionOf(bounded(client.fetch(`${server.url}/slow`), "default timeout"));
            const elapsedMs = performance.now() - startedAt;
            expect(rejection).toBeInstanceOf(FetchTimeoutError);
            const timeoutError = rejection as FetchTimeoutError;
            expect(timeoutError.timeoutMs).toBe(100);
            expect(elapsedMs).toBeGreaterThanOrEqual(90);
            expect(elapsedMs).toBeLessThan(2_000);

            const response = await bounded(
                client.fetch(`${server.url}/slow`, { timeoutMs: 2_000 }),
                "override timeout",
            );
            expect(response.status).toBe(200);
            expect(await bounded(response.text(), "body read")).toBe("ok");
        } finally {
            await bounded(client.close(), "client close");
            await bounded(server.close(), "server close");
        }
    });
});

describe("createClient(): idleTimeoutMs eviction", () => {
    it("idleTimeoutMs: 50 evicts the pooled connection during a 300 ms pause (second connection)", async () => {
        const server = await bounded(startRecordingHttpServer(), "recording server start");
        const client = createClient({ idleTimeoutMs: 50 });
        try {
            const first = await bounded(client.fetch(`${server.url}/`), "first pooled request");
            await bounded(first.text(), "first body");
            await pause(300);
            const second = await bounded(client.fetch(`${server.url}/`), "second pooled request");
            await bounded(second.text(), "second body");
            expect(server.connectionCount()).toBe(2);
        } finally {
            await bounded(client.close(), "client close");
            await bounded(server.close(), "server close");
        }
    });

    it("idleTimeoutMs: 0 keeps the pooled connection across the same pause (one connection)", async () => {
        const server = await bounded(startRecordingHttpServer(), "recording server start");
        const client = createClient({ idleTimeoutMs: 0 });
        try {
            const first = await bounded(client.fetch(`${server.url}/`), "first pooled request");
            await bounded(first.text(), "first body");
            await pause(300);
            const second = await bounded(client.fetch(`${server.url}/`), "second pooled request");
            await bounded(second.text(), "second body");
            expect(server.connectionCount()).toBe(1);
        } finally {
            await bounded(client.close(), "client close");
            await bounded(server.close(), "server close");
        }
    });
});

describe("createClient(): retryOnStaleConnection", () => {
    it("default resends on the stale reused connection: two sockets, three requests, success", async () => {
        const server = await bounded(startStaleServer(), "stale server start");
        const client = createClient();
        try {
            const first = await bounded(client.fetch(`${server.url}/`), "first stale request");
            await bounded(first.text(), "first body");
            const second = await bounded(client.fetch(`${server.url}/`), "second stale request");
            expect(second.status).toBe(200);
            expect(await bounded(second.text(), "second body")).toBe("ok");
            expect(server.stats()).toEqual({ sockets: 2, requests: 3 });
        } finally {
            await bounded(client.close(), "client close");
            await bounded(server.close(), "server close");
        }
    });

    it("retryOnStaleConnection: false surfaces the FetchError", async () => {
        const server = await bounded(startStaleServer(), "stale server start");
        const client = createClient({ retryOnStaleConnection: false });
        try {
            const first = await bounded(client.fetch(`${server.url}/`), "first stale request");
            await bounded(first.text(), "first body");
            const rejection = await rejectionOf(
                bounded(client.fetch(`${server.url}/`), "second stale request"),
            );
            const fetchError = expectFetchError(rejection);
            expect(fetchError).not.toBeInstanceOf(FetchTimeoutError);
            const closedErrors = causeChain(fetchError).filter(
                (error) => error instanceof ConnectionClosedError,
            );
            expect(closedErrors.length).toBeGreaterThan(0);
        } finally {
            await bounded(client.close(), "client close");
            await bounded(server.close(), "server close");
        }
    });
});

describe("createClient(): prefacePing over real HTTP/2", () => {
    it("prefacePing { idleMs: 0 } makes the server observe a PING before the request HEADERS", async () => {
        const server = await bounded(startH2FixtureServer(), "h2 server start");
        const client = createClient({
            dns: loopbackDns,
            trustAnchors: [ROOT_DER],
            prefacePing: { idleMs: 0, hungMs: 2_000 },
        });
        try {
            const response = await bounded(client.fetch(server.url), "preface-ping fetch");
            expect(response.status).toBe(200);
            expect(await bounded(response.text(), "body read")).toBe("ok");
            // The PING precedes the HEADERS frame on the idle connection.
            expect(server.observed[0]).toBe("ping");
            expect(server.observed.some((entry) => entry.startsWith("headers:"))).toBe(true);
        } finally {
            await bounded(client.close(), "client close");
            await bounded(server.close(), "server close");
        }
    });

    it("absent prefacePing observes no PING", async () => {
        const server = await bounded(startH2FixtureServer(), "h2 server start");
        const client = createClient({ dns: loopbackDns, trustAnchors: [ROOT_DER] });
        try {
            const response = await bounded(client.fetch(server.url), "no-preface-ping fetch");
            expect(response.status).toBe(200);
            expect(await bounded(response.text(), "body read")).toBe("ok");
            expect(server.observed).not.toContain("ping");
        } finally {
            await bounded(client.close(), "client close");
            await bounded(server.close(), "server close");
        }
    });
});

describe("createClient(): injected clock", () => {
    it("timeoutMs fires on the fake clock with no real wait and reports timeoutMs", async () => {
        const server = await bounded(
            startRecordingHttpServer(() => {
                // Never answers: the request arrives, the response never does.
            }),
            "silent server start",
        );
        const clock = new ManualClock();
        const client = createClient({ clock, timeoutMs: 1_000 });
        try {
            // Bounded so a regression that never fires the timeout fails the
            // test instead of hanging it. `settled` records whether the request
            // has already completed; it must still be pending before the advance.
            // A real timer could also satisfy that, so the clock-armed assertion
            // below is the one that actually pins the injected clock.
            let settled = false;
            const pending = bounded(client.fetch(`${server.url}/`), "fake-clock timeout fetch");
            void pending.then(
                () => {
                    settled = true;
                },
                () => {
                    settled = true;
                },
            );
            await waitFor(() => server.requests.length > 0, "request arrival");
            expect(settled).toBe(false);
            // The injected clock armed the 1000 ms attempt timer. If createClient
            // drops the clock threading, the client falls back to the real clock,
            // `arms` stays empty, and advancing the fake clock never fires.
            expect(clock.arms).toContain(1_000);
            clock.advance(1_001);
            const rejection = await rejectionOf(pending);
            expect(rejection).toBeInstanceOf(FetchTimeoutError);
            const timeoutError = rejection as FetchTimeoutError;
            expect(timeoutError.timeoutMs).toBe(1_000);
        } finally {
            await bounded(client.close(), "client close");
            await bounded(server.close(), "server close");
        }
    });

    it("idleTimeoutMs eviction fires on the fake clock", async () => {
        const server = await bounded(startRecordingHttpServer(), "recording server start");
        const clock = new ManualClock();
        const client = createClient({ clock, idleTimeoutMs: 50 });
        try {
            const first = await bounded(client.fetch(`${server.url}/`), "first pooled request");
            await bounded(first.text(), "first body");
            // Real time well past the 50 ms idle timeout, but the eviction timer
            // is armed on the INJECTED clock: while the fake clock is in charge
            // the pooled socket must still be open. If the client ignored the
            // clock, the real 50 ms timer would close it during this wait.
            await pause(120);
            expect(server.closedConnectionCount()).toBe(0);
            clock.advance(51);
            await waitFor(() => server.closedConnectionCount() > 0, "idle eviction close");
            const second = await bounded(client.fetch(`${server.url}/`), "second pooled request");
            await bounded(second.text(), "second body");
            expect(server.connectionCount()).toBe(2);
        } finally {
            await bounded(client.close(), "client close");
            await bounded(server.close(), "server close");
        }
    });
});

describe("createClient(): injected EventProvider", () => {
    it("emits at least one event per request on the injected provider", async () => {
        const server = await bounded(startH2FixtureServer(), "h2 server start");
        const recorder = new RecordingEventProvider();
        const platform = createPlatform({ events: recorder, network: { dns: loopbackDns } });
        const client = createClient({ platform, trustAnchors: [ROOT_DER] });
        try {
            const response = await bounded(client.fetch(server.url), "event-recording fetch");
            expect(response.status).toBe(200);
            expect(await bounded(response.text(), "body read")).toBe("ok");
            // Close before reading the names: the tls layer's terminal `close`
            // event lands when the pooled connection drains.
            await bounded(client.close(), "client close");
            const names = recorder.emittedNames();
            expect(names.length).toBeGreaterThan(0);
            // The tcp and tls layers namespace their lifecycle events onto the
            // injected provider; pin the names the real stack produced.
            expect(names.some((name) => name.startsWith("tcp:") && name.endsWith(":data"))).toBe(true);
            expect(names.some((name) => name.startsWith("tls:") && name.endsWith(":close"))).toBe(true);
            expect(names.every((name) => name.startsWith("tcp:") || name.startsWith("tls:"))).toBe(true);
        } finally {
            await bounded(client.close(), "client close");
            await bounded(server.close(), "server close");
        }
    });

    it("emits the documented requestResend event when a stale connection is resent", async () => {
        const server = await bounded(startStaleServer(), "stale server start");
        const recorder = new RecordingEventProvider();
        const platform = createPlatform({ events: recorder });
        const client = createClient({ platform });
        try {
            const first = await bounded(client.fetch(`${server.url}/`), "first resend request");
            await bounded(first.text(), "first body");
            const second = await bounded(client.fetch(`${server.url}/`), "second resend request");
            await bounded(second.text(), "second body");
            expect(server.stats()).toEqual({ sockets: 2, requests: 3 });
            expect(recorder.emitted("requestResend")).toBe(true);
        } finally {
            await bounded(client.close(), "client close");
            await bounded(server.close(), "server close");
        }
    });
});
