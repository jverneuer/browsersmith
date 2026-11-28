/**
 * E2E proof: browsersmith's createClient() works with NO explicit platform.
 *
 * The published stack used to throw "createClient requires an events provider…"
 * for every no-platform call (fetch 0.2.x has no EventProvider fallback), which
 * broke the README Quick Start. These tests drive the REAL code path — the
 * real default platform (wiring.ts adapters) against a real loopback
 * `node:http` server on 127.0.0.1 — deliberately NOT the transportFactory test
 * seam and no mocked @browsercore/fetch, so a regression in the platform
 * injection cannot hide behind an in-memory transport or a mocked stack.
 *
 * Every await is bounded by a 2 s race so a misrouted request, a stuck socket
 * or a platform that never connects fails the test instead of hanging it.
 */

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { describe, expect, it } from "vitest";
import type { Net } from "@browsercore/contracts";
import { createClient, fetch as oneShotFetch } from "../src/client.js";
import { createPlatform } from "../src/wiring.js";

/** No single await in this file may take longer than this — fail, don't hang. */
const TWO_SECONDS_MS = 2_000;

/** The fixed body the loopback server returns for every request. */
const LOOPBACK_BODY = "browsersmith default platform round-trip";

/** The message thrown by the deliberately-hostile Net of the caller-wins test. */
const REFUSAL_MESSAGE = "caller-supplied platform refuses tcp.connect (deliberate)";

/** Rejects if `operation` does not settle within the 2 s budget. */
async function bounded<T>(operation: Promise<T>, label: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
            reject(new Error(`${label} did not settle within ${TWO_SECONDS_MS}ms`));
        }, TWO_SECONDS_MS);
    });
    try {
        return await Promise.race([operation, timeout]);
    } finally {
        clearTimeout(timer);
    }
}

/** The loopback server plus the observables the assertions read. */
interface LoopbackServer {
    /** Base URL (ephemeral 127.0.0.1 port) the client fetches. */
    readonly url: string;
    /** TCP connections the server has accepted so far (the pooling probe). */
    connectionCount(): number;
    /** HTTP requests the server has served so far. */
    requestCount(): number;
    /** Stop listening and wait for the accepted sockets to drain. */
    close(): Promise<void>;
}

/**
 * Boot a minimal `node:http` server on 127.0.0.1 with an OS-assigned port —
 * a real TCP listener, so the client under test must traverse the REAL
 * platform adapters (nodeDns lookup, nodeNet socket, HTTP/1.1 wire).
 */
async function startLoopbackServer(): Promise<LoopbackServer> {
    let connections = 0;
    let requests = 0;
    const server = createServer((_req: IncomingMessage, res: ServerResponse): void => {
        requests += 1;
        // Explicit content-length keeps the keep-alive connection reusable
        // across requests (a content-length-less body would close it).
        res.writeHead(200, {
            "content-type": "text/plain; charset=utf-8",
            "content-length": String(Buffer.byteLength(LOOPBACK_BODY)),
        });
        res.end(LOOPBACK_BODY);
    });
    server.on("connection", () => {
        connections += 1;
    });
    await new Promise<void>((resolveListen) => {
        server.listen(0, "127.0.0.1", resolveListen);
    });
    const address = server.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    return {
        url: `http://127.0.0.1:${port}/`,
        connectionCount: () => connections,
        requestCount: () => requests,
        close: () =>
            new Promise<void>((resolveClose, rejectClose) => {
                server.close((error) => {
                    if (error === undefined) {
                        resolveClose();
                    } else {
                        rejectClose(error);
                    }
                });
            }),
    };
}

/** A Net whose connect always throws — the caller-supplied-platform probe. */
const refusingNet: Net = {
    connect: () => {
        throw new Error(REFUSAL_MESSAGE);
    },
};

describe("createClient() without an explicit platform (real loopback, real default platform)", () => {
    it("serves a request end-to-end with no options at all", async () => {
        const server = await bounded(startLoopbackServer(), "loopback server start");
        const client = createClient();
        try {
            const response = await bounded(client.fetch(server.url), "default client fetch");
            expect(response.status).toBe(200);
            expect(await bounded(response.text(), "body read")).toBe(LOOPBACK_BODY);
        } finally {
            await bounded(client.close(), "client close");
            await bounded(server.close(), "server close");
        }
    });

    it("serves a request for profile firefox-128 with no platform", async () => {
        const server = await bounded(startLoopbackServer(), "loopback server start");
        const client = createClient({ profile: "firefox-128" });
        try {
            const response = await bounded(client.fetch(server.url), "firefox-128 client fetch");
            expect(response.status).toBe(200);
            expect(await bounded(response.text(), "body read")).toBe(LOOPBACK_BODY);
        } finally {
            await bounded(client.close(), "client close");
            await bounded(server.close(), "server close");
        }
    });

    it("serves a request for profile none (no impersonation) with no platform", async () => {
        const server = await bounded(startLoopbackServer(), "loopback server start");
        const client = createClient({ profile: "none" });
        try {
            const response = await bounded(client.fetch(server.url), "non-impersonated client fetch");
            expect(response.status).toBe(200);
            expect(await bounded(response.text(), "body read")).toBe(LOOPBACK_BODY);
        } finally {
            await bounded(client.close(), "client close");
            await bounded(server.close(), "server close");
        }
    });

    it("uses a caller-supplied platform verbatim: its tcp.connect refusal surfaces", async () => {
        const server = await bounded(startLoopbackServer(), "loopback server start");
        const hostile = createPlatform({ network: { tcp: refusingNet } });
        const client = createClient({ platform: hostile });
        try {
            // If createClient() silently swapped in the default platform, the
            // request would connect and return 200; the refusal proves the
            // caller's platform is the one the stack actually dialled.
            await expect(
                bounded(client.fetch(server.url), "hostile-platform fetch"),
            ).rejects.toThrow(REFUSAL_MESSAGE);
            expect(server.connectionCount()).toBe(0);
            expect(server.requestCount()).toBe(0);
        } finally {
            await bounded(client.close(), "client close");
            await bounded(server.close(), "server close");
        }
    });

    it("serves a request through a plain caller-supplied createPlatform()", async () => {
        const server = await bounded(startLoopbackServer(), "loopback server start");
        const mine = createPlatform();
        const client = createClient({ platform: mine });
        try {
            const response = await bounded(client.fetch(server.url), "caller-platform fetch");
            expect(response.status).toBe(200);
            expect(await bounded(response.text(), "body read")).toBe(LOOPBACK_BODY);
        } finally {
            await bounded(client.close(), "client close");
            await bounded(server.close(), "server close");
        }
    });

    it("reuses ONE TCP connection across two requests on one client (the README r1/r2 example)", async () => {
        const server = await bounded(startLoopbackServer(), "loopback server start");
        const client = createClient();
        try {
            const r1 = await bounded(client.fetch(server.url), "first pooled request");
            expect(r1.status).toBe(200);
            const r2 = await bounded(client.fetch(server.url), "second pooled request");
            expect(r2.status).toBe(200);
            expect(server.requestCount()).toBe(2);
            // Exactly one accepted socket: the pool reused the keep-alive
            // connection instead of dialing a second one.
            expect(server.connectionCount()).toBe(1);
        } finally {
            await bounded(client.close(), "client close");
            await bounded(server.close(), "server close");
        }
    });

    it("the one-shot fetch() still serves the same server without a platform (regression guard)", async () => {
        const server = await bounded(startLoopbackServer(), "loopback server start");
        try {
            const response = await bounded(oneShotFetch(server.url), "one-shot fetch");
            expect(response.status).toBe(200);
            expect(await bounded(response.text(), "body read")).toBe(LOOPBACK_BODY);
        } finally {
            await bounded(server.close(), "server close");
        }
    });
});
