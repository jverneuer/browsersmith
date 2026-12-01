/**
 * WP-B: crawl() against HTTP targets — status codes, methods, bodies, mixed
 * result lists, and request header fidelity.
 *
 * Drives `crawl()` against the WP-B node:http fixture over the loopback
 * transport (no TLS) and asserts on SERVER-OBSERVED observables (method, body
 * bytes, header order, connection count), not only on values the test itself
 * arranged.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createHash } from "node:crypto";
import { getProfile } from "@browsercore/profiles";
import { crawl } from "../src/crawl.js";
import { fetch as oneShotFetch } from "../src/index.js";
import { firstResult } from "./fixtures/crawl-results.js";
import { stopCrawlHttpTargetsServer, seededBytes } from "./fixtures/crawl-http-targets-server.js";
import { expectFetchError, rejectionOf } from "./fixtures/entry-flags-errors.js";
import {
    startCrawlHttpTargetHarness,
    atIndex,
    bodyOf,
    rawHeader,
    rawHeaderNames,
    type CrawlHttpTargetHarness,
} from "./fixtures/crawl-http-targets-harness.js";

/**
 * Chromium's HTTP/1.1 field-name casing: every dash-separated token is
 * Title-Cased, except the client-hint family, which Chromium writes lowercase
 * (http1 #64). Applied to the profile's declared order to derive the wire
 * expectation.
 */
const CLIENT_HINT_LOWERCASE_NAMES: ReadonlySet<string> = new Set([
    "sec-ch-ua",
    "sec-ch-ua-mobile",
    "sec-ch-ua-platform",
]);

function chromeWireHeaderName(name: string): string {
    if (CLIENT_HINT_LOWERCASE_NAMES.has(name)) {
        return name;
    }
    return name
        .split("-")
        .map((token) => token.charAt(0).toUpperCase() + token.slice(1).toLowerCase())
        .join("-");
}

describe("crawl() ok mapping across status boundaries", () => {
    let h: CrawlHttpTargetHarness;
    beforeEach(async () => {
        h = await startCrawlHttpTargetHarness();
    });
    afterEach(async () => {
        await stopCrawlHttpTargetsServer(h.handle);
    });

    it("maps 2xx and the non-redirect 3xx boundary to ok:true", async () => {
        const codes = [200, 201, 204, 226, 299, 300, 304];
        const results = await crawl(
            codes.map((code) => `${h.baseUrl}/status/${code}`),
            { transportFactory: h.viaLoopback },
        );
        expect(results).toHaveLength(codes.length);
        for (let i = 0; i < codes.length; i++) {
            const r = atIndex(results, i);
            expect(r.ok).toBe(true);
            expect(r.status).toBe(codes[i]);
            expect(r.response).toBeDefined();
            expect(r.error).toBeUndefined();
        }
    });

    it("maps 4xx and 5xx to ok:false with status and response, no error", async () => {
        // An HTTP error status is a result, not an exception: response defined,
        // error absent.
        const codes = [400, 401, 403, 404, 418, 429, 499, 500, 502, 503, 504, 599];
        const results = await crawl(
            codes.map((code) => `${h.baseUrl}/status/${code}`),
            { transportFactory: h.viaLoopback },
        );
        expect(results).toHaveLength(codes.length);
        for (let i = 0; i < codes.length; i++) {
            const r = atIndex(results, i);
            expect(r.ok).toBe(false);
            expect(r.status).toBe(codes[i]);
            expect(r.response).toBeDefined();
            expect(r.error).toBeUndefined();
        }
    });

    it("does not follow 300 or 304 and reads a 304 body as empty", async () => {
        const results = await crawl(
            [`${h.baseUrl}/status/300`, `${h.baseUrl}/status/304`],
            { transportFactory: h.viaLoopback },
        );
        expect(atIndex(results, 0).status).toBe(300);
        const notModified = atIndex(results, 1);
        expect(notModified.status).toBe(304);
        expect(await notModified.response?.text()).toBe("");
        // Neither 300 nor 304 is in REDIRECT_STATUS_CODES, so the server saw
        // exactly the two requests the test sent — no followed hop.
        expect(h.handle.logs.map((log) => log.url)).toEqual(["/status/300", "/status/304"]);
    });
});

describe("crawl() interim response (103 Early Hints)", () => {
    let h: CrawlHttpTargetHarness;
    beforeEach(async () => {
        h = await startCrawlHttpTargetHarness();
    });
    afterEach(async () => {
        await stopCrawlHttpTargetsServer(h.handle);
    });

    it("skips the 103 and returns the final 200 with the body intact", async () => {
        const r = firstResult(await crawl([`${h.baseUrl}/early-hints`], { transportFactory: h.viaLoopback }));
        expect(r.ok).toBe(true);
        expect(r.status).toBe(200);
        const body = (await r.response?.json()) as { earlyHints: boolean };
        expect(body).toEqual({ earlyHints: true });
        // The interim response is drained, not returned: exactly one server request.
        expect(h.handle.logs).toHaveLength(1);
    });
});

describe("crawl() methods and bodies through fetchOptions", () => {
    let h: CrawlHttpTargetHarness;
    beforeEach(async () => {
        h = await startCrawlHttpTargetHarness();
    });
    afterEach(async () => {
        await stopCrawlHttpTargetsServer(h.handle);
    });

    it("sends GET and reads the body", async () => {
        const r = firstResult(await crawl([`${h.baseUrl}/echo`], {
            transportFactory: h.viaLoopback,
            fetchOptions: { method: "GET" },
        }));
        expect(r.ok).toBe(true);
        expect(atIndex(h.handle.logs, 0).method).toBe("GET");
        const body = (await r.response?.json()) as { method: string };
        expect(body.method).toBe("GET");
    });

    it("sends HEAD: the server sees HEAD and the body read is empty", async () => {
        const r = firstResult(await crawl([`${h.baseUrl}/status/200`], {
            transportFactory: h.viaLoopback,
            fetchOptions: { method: "HEAD" },
        }));
        expect(r.ok).toBe(true);
        expect(r.status).toBe(200);
        expect(await r.response?.text()).toBe("");
        expect(atIndex(h.handle.logs, 0).method).toBe("HEAD");
    });

    it("sends a POST string body as exact UTF-8 bytes", async () => {
        const body = "héllo-🚀";
        const r = firstResult(await crawl([`${h.baseUrl}/echo`], {
            transportFactory: h.viaLoopback,
            fetchOptions: { method: "POST", body },
        }));
        expect(r.ok).toBe(true);
        const log = atIndex(h.handle.logs, 0);
        expect(log.method).toBe("POST");
        expect(log.bodyHex).toBe(Buffer.from(body, "utf8").toString("hex"));
    });

    it("sends a POST Uint8Array body as exact bytes", async () => {
        const body = new Uint8Array(256);
        for (let i = 0; i < 256; i++) {
            body[i] = i;
        }
        const r = firstResult(await crawl([`${h.baseUrl}/echo`], {
            transportFactory: h.viaLoopback,
            fetchOptions: { method: "POST", body },
        }));
        expect(r.ok).toBe(true);
        const log = atIndex(h.handle.logs, 0);
        expect(log.method).toBe("POST");
        expect(log.bodyHex).toBe(Buffer.from(body).toString("hex"));
    });

    it("sends PUT, PATCH, DELETE and OPTIONS with the server observing each method", async () => {
        const methods = ["PUT", "PATCH", "DELETE", "OPTIONS"] as const;
        for (const method of methods) {
            h.handle.logs.length = 0;
            const r = firstResult(await crawl([`${h.baseUrl}/echo`], {
                transportFactory: h.viaLoopback,
                fetchOptions: { method, body: `${method}-body` },
            }));
            expect(r.ok).toBe(true);
            const log = atIndex(h.handle.logs, 0);
            expect(log.method).toBe(method);
            expect(log.bodyHex).toBe(Buffer.from(`${method}-body`, "utf8").toString("hex"));
        }
    });

    it("rejects a body on GET before any connection (fetch #113 fixed in 0.4.0)", async () => {
        const arrivalsBefore = h.handle.logs.length;
        const r = firstResult(await crawl([`${h.baseUrl}/echo`], {
            transportFactory: h.viaLoopback,
            fetchOptions: { method: "GET", body: "get-body" },
        }));
        // crawl() records the typed rejection as a failed result, and the
        // request never reached a dial: the server observed no arrival.
        expect(r.ok).toBe(false);
        expect(r.error).toBeDefined();
        expect(h.handle.logs.length).toBe(arrivalsBefore);

        // The rejection is a typed FetchError raised at the request boundary,
        // ahead of URL parsing and any I/O (#113).
        const rejection = await rejectionOf(
            oneShotFetch(`${h.baseUrl}/echo`, { method: "GET", body: "get-body" }),
        );
        const fetchError = expectFetchError(rejection);
        expect(fetchError.kind).toBe("FetchError");
        expect(h.handle.logs.length).toBe(arrivalsBefore);
    });
});

describe("crawl() response bodies", () => {
    let h: CrawlHttpTargetHarness;
    beforeEach(async () => {
        h = await startCrawlHttpTargetHarness();
    });
    afterEach(async () => {
        await stopCrawlHttpTargetsServer(h.handle);
    });

    it("reads a content-length: 0 body as an empty string", async () => {
        const r = firstResult(await crawl([`${h.baseUrl}/body?bytes=0`], { transportFactory: h.viaLoopback }));
        expect(r.ok).toBe(true);
        expect(await r.response?.text()).toBe("");
    });

    it("reads 1 MiB of seeded bytes byte-exact", async () => {
        const seed = "wp-b-1m";
        const r = firstResult(await crawl(
            [`${h.baseUrl}/body?bytes=1048576&seed=${seed}`],
            { transportFactory: h.viaLoopback },
        ));
        const bytes = await bodyOf(r.response);
        expect(Buffer.from(bytes).equals(Buffer.from(seededBytes(seed, 1048576)))).toBe(true);
    });

    it("reads a 6 MiB chunked body in 64 KiB writes with an exact sha256", async () => {
        const seed = "wp-b-6m";
        const r = firstResult(await crawl(
            [`${h.baseUrl}/body?bytes=6291456&chunked=1&seed=${seed}`],
            { transportFactory: h.viaLoopback },
        ));
        const bytes = await bodyOf(r.response);
        const expected = createHash("sha256")
            .update(Buffer.from(seededBytes(seed, 6291456)))
            .digest("hex");
        expect(createHash("sha256").update(Buffer.from(bytes)).digest("hex")).toBe(expected);
        // The fixture wrote the body in 64 KiB pieces: 6 MiB / 64 KiB = 96 writes.
        expect(h.handle.chunkWrites).toEqual(Array.from({ length: 96 }, () => 65536));
    });

    it("reads a chunked body with trailers", async () => {
        const seed = "wp-b-trailers";
        const r = firstResult(await crawl(
            [`${h.baseUrl}/body?bytes=4096&chunked=1&trailers=1&seed=${seed}`],
            { transportFactory: h.viaLoopback },
        ));
        const bytes = await bodyOf(r.response);
        expect(Buffer.from(bytes).equals(Buffer.from(seededBytes(seed, 4096)))).toBe(true);
        // The fixture announced and sent the trailer; the body still decodes whole.
        expect(h.handle.sentTrailers).toEqual([{ "x-checksum": "wp-b" }]);
    });

    it("reuses ONE connection across five content-length responses", async () => {
        const connectionsBefore = h.handle.connectionCount;
        const results = await crawl(
            [1, 2, 3, 4, 5].map((n) => `${h.baseUrl}/body?bytes=1024&seed=reuse-${n}`),
            { transportFactory: h.viaLoopback },
        );
        expect(results.every((r) => r.ok)).toBe(true);
        expect(h.handle.connectionCount).toBe(connectionsBefore + 1);
        const socketIds = new Set(h.handle.logs.map((log) => log.socketId));
        expect(socketIds.size).toBe(1);
    });
});

describe("crawl() mixed result list", () => {
    let h: CrawlHttpTargetHarness;
    beforeEach(async () => {
        h = await startCrawlHttpTargetHarness();
    });
    afterEach(async () => {
        await stopCrawlHttpTargetsServer(h.handle);
    });

    it("preserves input order across land, 404, kill, loop, land", async () => {
        const urls = [
            `${h.baseUrl}/status/200`,
            `${h.baseUrl}/status/404`,
            `${h.baseUrl}/kill`,
            `${h.baseUrl}/loop/a`,
            `${h.baseUrl}/status/200`,
        ];
        const results = await crawl(urls, { transportFactory: h.viaLoopback, timeoutMs: 2000 });
        expect(results.map((r) => r.url)).toEqual(urls);
        expect(results.map((r) => r.ok)).toEqual([true, false, false, false, true]);
    });
});

describe("crawl() request header fidelity", () => {
    let h: CrawlHttpTargetHarness;
    beforeEach(async () => {
        h = await startCrawlHttpTargetHarness();
    });
    afterEach(async () => {
        await stopCrawlHttpTargetsServer(h.handle);
    });

    it("sends the request-line target and the host header with the port", async () => {
        const r = firstResult(await crawl([`${h.baseUrl}/echo`], { transportFactory: h.viaLoopback }));
        expect(r.ok).toBe(true);
        const log = atIndex(h.handle.logs, 0);
        expect(log.url).toBe("/echo");
        expect(rawHeader(log.rawHeaders, "host")).toBe(`127.0.0.1:${h.handle.port}`);
    });

    it("pins chrome-140's declared header order and Title-Casing on the wire (fetch #112, http1 #64)", async () => {
        const r = firstResult(await crawl([`${h.baseUrl}/echo`], { transportFactory: h.viaLoopback }));
        expect(r.ok).toBe(true);
        const log = atIndex(h.handle.logs, 0);
        // fetch orders the wire per the profile's declared http1.headerOrder
        // (#112); http1 Title-Cases every token except the client hints (#64).
        const expected = getProfile("chrome-140").http1.headerOrder.map(chromeWireHeaderName);
        expect(rawHeaderNames(log.rawHeaders)).toEqual(expected);
        expect(expected[0]).toBe("Host");
        expect(rawHeader(log.rawHeaders, "host")).toBe(`127.0.0.1:${h.handle.port}`);
        expect(rawHeader(log.rawHeaders, "connection")).toBe("keep-alive");
    });

    it("delivers a caller x-custom header with its value", async () => {
        const r = firstResult(await crawl([`${h.baseUrl}/echo`], {
            transportFactory: h.viaLoopback,
            fetchOptions: { headers: { "x-custom": "1" } },
        }));
        expect(r.ok).toBe(true);
        expect(rawHeader(atIndex(h.handle.logs, 0).rawHeaders, "x-custom")).toBe("1");
    });
});
