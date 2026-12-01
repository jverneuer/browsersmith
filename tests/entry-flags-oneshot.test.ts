/**
 * WP-F1 checklist 1 — one-shot `fetch(url, options, platform)`.
 *
 * Every client-level option of the browsersmith entry's one-shot fetch is
 * driven against a real loopback server (real TCP, real HTTP/1.1 wire, real
 * default platform). Assertions read SERVER-OBSERVED observables: the method,
 * headers and body the server received, the request order, the accepted-socket
 * count. The default profile is chrome-140, `profile: "none"` goes out on the
 * bare runtime stack, and a caller-supplied platform wins over the wiring
 * default.
 */

import { describe, expect, it } from "vitest";
import { getProfile } from "@browsercore/profiles";
import { ConnectionClosedError } from "@browsercore/http1";
import { DnsResolutionError } from "@browsercore/transport";
import {
    FetchTimeoutError,
    RedirectError,
    createCookieJar,
    createPlatform,
    fetch as oneShotFetch,
} from "../src/index.js";
import {
    bounded,
    respondOk,
    startConnectProxy,
    startRecordingHttpServer,
    startStaleServer,
    type HttpHandler,
    type RecordingHttpServer,
} from "./fixtures/entry-flags-servers.js";
import { emptyDns } from "./fixtures/entry-flags-adapters.js";
import { causeChain, expectFetchError, rejectionOf } from "./fixtures/entry-flags-errors.js";

/** Read a profile's `user-agent` default, failing loudly if it carries none. */
function profileUserAgent(id: "chrome-140" | "firefox-128"): string {
    const agent = getProfile(id).http1.defaultHeaders["user-agent"];
    if (agent === undefined) {
        throw new Error(`profile ${id} carries no user-agent default`);
    }
    return agent;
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

describe("one-shot fetch(): profile selection", () => {
    it("defaults to chrome-140 (server-observed user-agent)", async () => {
        const server = await bounded(startRecordingHttpServer(), "recording server start");
        try {
            const response = await bounded(oneShotFetch(`${server.url}/`), "default-profile fetch");
            expect(response.status).toBe(200);
            const request = server.requests[0];
            expect(request?.method).toBe("GET");
            expect(request?.headers["user-agent"]).toBe(profileUserAgent("chrome-140"));
        } finally {
            await bounded(server.close(), "server close");
        }
    });

    it("honors profile: \"firefox-128\"", async () => {
        const server = await bounded(startRecordingHttpServer(), "recording server start");
        try {
            const response = await bounded(
                oneShotFetch(`${server.url}/`, { profile: "firefox-128" }),
                "firefox-profile fetch",
            );
            expect(response.status).toBe(200);
            expect(server.requests[0]?.headers["user-agent"]).toBe(profileUserAgent("firefox-128"));
        } finally {
            await bounded(server.close(), "server close");
        }
    });

    it("profile: \"none\" sends no user-agent and no accept-encoding", async () => {
        const server = await bounded(startRecordingHttpServer(), "recording server start");
        try {
            const response = await bounded(
                oneShotFetch(`${server.url}/`, { profile: "none" }),
                "none-profile fetch",
            );
            expect(response.status).toBe(200);
            const headers = server.requests[0]?.headers;
            expect(headers?.["user-agent"]).toBeUndefined();
            expect(headers?.["accept-encoding"]).toBeUndefined();
        } finally {
            await bounded(server.close(), "server close");
        }
    });
});

describe("one-shot fetch(): per-request method, headers, body, cookieJar", () => {
    it("method, custom headers and body reach the wire", async () => {
        const server = await bounded(startRecordingHttpServer(), "recording server start");
        try {
            const response = await bounded(
                oneShotFetch(`${server.url}/submit`, {
                    method: "POST",
                    headers: { "x-entry-flag": "oneshot" },
                    body: "hello-body",
                }),
                "post fetch",
            );
            expect(response.status).toBe(200);
            expect(await bounded(response.text(), "body read")).toBe("ok");
            const request = server.requests[0];
            expect(request?.method).toBe("POST");
            expect(request?.headers["x-entry-flag"]).toBe("oneshot");
            expect(request?.body).toBe("hello-body");
        } finally {
            await bounded(server.close(), "server close");
        }
    });

    it("sends the cookies held in a caller-provided cookieJar", async () => {
        const server = await bounded(startRecordingHttpServer(), "recording server start");
        try {
            const jar = createCookieJar();
            jar.setCookie("sid=abc123", { hostname: "127.0.0.1", pathname: "/", protocol: "http:" });
            const response = await bounded(
                oneShotFetch(`${server.url}/`, { cookieJar: jar }),
                "cookie-jar fetch",
            );
            expect(response.status).toBe(200);
            expect(server.requests[0]?.headers["cookie"]).toBe("sid=abc123");
        } finally {
            await bounded(server.close(), "server close");
        }
    });

    it("keeps a caller-provided jar after the one-shot fetch resolves (fetch #110 fixed in 0.4.0)", async () => {
        // The one-shot fetch() closes its client internally; closing drains the
        // pool but leaves the caller's jar alone (#110), so the cookie the jar
        // carried survives both the resolve and the tick after it.
        const server = await bounded(startRecordingHttpServer(), "recording server start");
        try {
            const jar = createCookieJar();
            const cookieUrl = { hostname: "127.0.0.1", pathname: "/", protocol: "http:" as const };
            jar.setCookie("sid=abc123", cookieUrl);
            const response = await bounded(oneShotFetch(`${server.url}/`, { cookieJar: jar }), "jar fetch");
            expect(response.status).toBe(200);
            expect(jar.getCookies(cookieUrl).map((cookie) => cookie.name)).toEqual(["sid"]);
            await new Promise<void>((resolve) => {
                setTimeout(resolve, 0);
            });
            expect(jar.getCookies(cookieUrl).map((cookie) => cookie.name)).toEqual(["sid"]);
        } finally {
            await bounded(server.close(), "server close");
        }
    });
});

describe("one-shot fetch(): redirects, timeoutMs, signal", () => {
    it("followRedirects: false returns the 3xx response", async () => {
        const server = await bounded(startRecordingHttpServer(redirectHandler()), "redirect server start");
        try {
            const response = await bounded(
                oneShotFetch(`${server.url}/hop1`, { followRedirects: false }),
                "manual-redirect fetch",
            );
            expect(response.status).toBe(302);
            expect(server.requests).toHaveLength(1);
        } finally {
            await bounded(server.close(), "server close");
        }
    });

    it("maxRedirects: 1 rejects a 2-hop chain with RedirectError", async () => {
        const server = await bounded(startRecordingHttpServer(redirectHandler()), "redirect server start");
        try {
            const rejection = await rejectionOf(
                bounded(oneShotFetch(`${server.url}/hop1`, { maxRedirects: 1 }), "limited-redirect fetch"),
            );
            expect(rejection).toBeInstanceOf(RedirectError);
            const redirectError = rejection as RedirectError;
            expect(redirectError.kind).toBe("RedirectError");
            expect(redirectError.location).toBe("/hop3");
            // The first hop was followed before the limit was hit.
            expect(server.requests.map((request) => request.url)).toEqual(["/hop1", "/hop2"]);
        } finally {
            await bounded(server.close(), "server close");
        }
    });

    it("timeoutMs rejects a slow origin with FetchTimeoutError carrying timeoutMs", async () => {
        const server = await bounded(startRecordingHttpServer(slowHandler(400)), "slow server start");
        try {
            const startedAt = performance.now();
            const rejection = await rejectionOf(
                bounded(oneShotFetch(`${server.url}/slow`, { timeoutMs: 100 }), "timeout fetch"),
            );
            const elapsedMs = performance.now() - startedAt;
            expect(rejection).toBeInstanceOf(FetchTimeoutError);
            const timeoutError = rejection as FetchTimeoutError;
            expect(timeoutError.kind).toBe("FetchTimeoutError");
            expect(timeoutError.timeoutMs).toBe(100);
            expect(elapsedMs).toBeGreaterThanOrEqual(90);
            expect(elapsedMs).toBeLessThan(2_000);
        } finally {
            await bounded(server.close(), "server close");
        }
    });

    it("an aborted signal rejects with an AbortError kind", async () => {
        const server = await bounded(startRecordingHttpServer(slowHandler(400)), "slow server start");
        try {
            const controller = new AbortController();
            setTimeout(() => {
                controller.abort();
            }, 50);
            const rejection = await rejectionOf(
                bounded(oneShotFetch(`${server.url}/slow`, { signal: controller.signal }), "aborted fetch"),
            );
            const fetchError = expectFetchError(rejection);
            expect(fetchError.kind).toBe("AbortError");
        } finally {
            await bounded(server.close(), "server close");
        }
    });
});

describe("one-shot fetch(): proxy and the caller platform", () => {
    it("tunnels a plain origin through a local CONNECT proxy", async () => {
        const origin = await bounded(startRecordingHttpServer(), "origin server start");
        const proxy = await bounded(startConnectProxy(), "proxy start");
        try {
            const response = await bounded(
                oneShotFetch(`${origin.url}/`, {
                    proxy: { scheme: "http", host: "127.0.0.1", port: proxy.port },
                }),
                "proxied fetch",
            );
            expect(response.status).toBe(200);
            expect(await bounded(response.text(), "body read")).toBe("ok");
            // The proxy served the tunnel; the origin served the request.
            expect(proxy.targets).toEqual([`127.0.0.1:${origin.url.split(":").at(-1)}`]);
            expect(origin.requests).toHaveLength(1);
        } finally {
            await bounded(proxy.close(), "proxy close");
            await bounded(origin.close(), "origin close");
        }
    });

    it("a caller platform whose resolver answers [] fails with a DNS-named error", async () => {
        const server = await bounded(startRecordingHttpServer(), "recording server start");
        try {
            const platform = createPlatform({ network: { dns: emptyDns() } });
            const rejection = await rejectionOf(
                bounded(oneShotFetch(`http://localhost:${portOf(server)}/`, undefined, platform), "dns fetch"),
            );
            const fetchError = expectFetchError(rejection);
            expect(fetchError.message).toMatch(/DNS/);
            const dnsErrors = causeChain(fetchError).filter((error) => error instanceof DnsResolutionError);
            expect(dnsErrors.length).toBeGreaterThan(0);
            // The caller platform won: no dial reached the server.
            expect(server.connectionCount()).toBe(0);
        } finally {
            await bounded(server.close(), "server close");
        }
    });
});

describe("one-shot fetch(): parallel requests and the stale-connection resend", () => {
    it("ten parallel one-shot fetches all succeed and emit no MaxListenersExceededWarning", async () => {
        const server = await bounded(startRecordingHttpServer(), "recording server start");
        const originalEmitWarning = process.emitWarning;
        const warnings: string[] = [];
        process.emitWarning = ((...args: unknown[]) => {
            warnings.push(args.map((arg) => (arg instanceof Error ? arg.message : String(arg))).join(" "));
        }) as typeof process.emitWarning;
        try {
            const statuses = await Promise.all(
                Array.from({ length: 10 }, (_value, index) =>
                    bounded(oneShotFetch(`${server.url}/p${index}`), `parallel fetch ${index}`).then(
                        (response) => response.status,
                    ),
                ),
            );
            expect(statuses).toEqual(Array.from({ length: 10 }, () => 200));
            expect(server.requests).toHaveLength(10);
            expect(
                warnings.some((warning) => warning.includes("MaxListenersExceededWarning")),
            ).toBe(false);
        } finally {
            process.emitWarning = originalEmitWarning;
            await bounded(server.close(), "server close");
        }
    });

    it("default retryOnStaleConnection resends the stale reused connection and succeeds", async () => {
        const server = await bounded(startStaleServer(), "stale server start");
        try {
            const response = await bounded(oneShotFetch(`${server.url}/hop1`), "stale default fetch");
            expect(response.status).toBe(200);
            expect(await bounded(response.text(), "body read")).toBe("ok");
            // Two sockets, three requests: the reused socket died on the second
            // request and the resent request went out on a fresh one.
            expect(server.stats()).toEqual({ sockets: 2, requests: 3 });
        } finally {
            await bounded(server.close(), "server close");
        }
    });

    it("retryOnStaleConnection: false surfaces the stale-connection FetchError", async () => {
        const server = await bounded(startStaleServer(), "stale server start");
        try {
            const rejection = await rejectionOf(
                bounded(
                    oneShotFetch(`${server.url}/hop1`, { retryOnStaleConnection: false }),
                    "stale opt-out fetch",
                ),
            );
            const fetchError = expectFetchError(rejection);
            expect(fetchError).not.toBeInstanceOf(FetchTimeoutError);
            const closedErrors = causeChain(fetchError).filter(
                (error) => error instanceof ConnectionClosedError,
            );
            expect(closedErrors.length).toBeGreaterThan(0);
        } finally {
            await bounded(server.close(), "server close");
        }
    });
});

/** The ephemeral port of a recording server's base URL. */
function portOf(server: RecordingHttpServer): number {
    const port = Number(server.url.split(":").at(-1));
    if (Number.isNaN(port)) {
        throw new Error(`server URL carries no port: ${server.url}`);
    }
    return port;
}
