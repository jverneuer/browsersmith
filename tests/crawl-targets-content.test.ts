/**
 * WP-E2: crawl() content fidelity — compression, decoding, body integrity,
 * header merge.
 *
 * Drives the real crawl() helper against the content fixture over the
 * loopback transport seam (no TLS, no DNS). Every expectation is recomputed
 * from the same seed the fixture used, so a body that comes back transformed
 * fails the comparison rather than matching a value the test arranged.
 *
 * Where a fixture outcome is intentional but surprising (an unsupported
 * content encoding, profile header casing), the test says so inline.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createHash } from "node:crypto";
import { getProfile } from "@browsercore/profiles";
import { crawl, type CrawlOptions, type CrawlResult } from "../src/crawl.js";
import { loopbackTransportFactory } from "./fixtures/fake-transport.js";
import { firstResult } from "./fixtures/crawl-results.js";
import {
    startCrawlContentServer,
    seededBytes,
    seededText,
    EMOJI_TEXT,
    JSON_BODY,
    type CrawlContentServer,
} from "./fixtures/crawl-content-server.js";

/** Compare two byte views by content (vitest's typed-array equality is not relied on). */
function expectBytes(actual: Uint8Array, expected: Uint8Array): void {
    expect(Array.from(actual)).toEqual(Array.from(expected));
}

/** Fetch one fixture path through crawl() and return its single result. */
async function crawlOne(
    baseUrl: string,
    viaLoopback: ReturnType<typeof loopbackTransportFactory>,
    path: string,
    options?: CrawlOptions,
): Promise<CrawlResult> {
    return firstResult(await crawl([`${baseUrl}${path}`], { transportFactory: viaLoopback, ...options }));
}

/** Shared per-describe fixture wiring. */
interface Fixture {
    fixture: CrawlContentServer;
    baseUrl: string;
    viaLoopback: ReturnType<typeof loopbackTransportFactory>;
}

async function startFixture(): Promise<Fixture> {
    const fixture = await startCrawlContentServer();
    return { fixture, baseUrl: fixture.baseUrl, viaLoopback: loopbackTransportFactory(fixture.port) };
}

describe("crawl() content fidelity: gzip, deflate, br", () => {
    let f: Fixture;
    beforeEach(async () => {
        f = await startFixture();
    });
    afterEach(async () => {
        await f.fixture.close();
    });

    for (const enc of ["gzip", "deflate", "br"] as const) {
        it(`decodes ${enc} text byte-exact`, async () => {
            const length = 4096;
            const r = await crawlOne(f.baseUrl, f.viaLoopback, `/encode?enc=${enc}&bytes=${length}&seed=11&text=1`);
            expect(r.ok).toBe(true);
            expect(r.status).toBe(200);
            expect(await r.response?.text()).toBe(seededText(11, length));
        });

        it(`decodes ${enc} binary bytes byte-exact`, async () => {
            const length = 4096;
            const r = await crawlOne(f.baseUrl, f.viaLoopback, `/encode?enc=${enc}&bytes=${length}&seed=12`);
            expect(r.ok).toBe(true);
            expectBytes((await r.response?.body()) ?? new Uint8Array(0), seededBytes(12, length));
        });

        it(`decodes ${enc} byte-exact when the body is chunked`, async () => {
            const length = 20000;
            const r = await crawlOne(f.baseUrl, f.viaLoopback, `/encode?enc=${enc}&bytes=${length}&seed=13&chunked=1`);
            expect(r.ok).toBe(true);
            expectBytes((await r.response?.body()) ?? new Uint8Array(0), seededBytes(13, length));
        });
    }
});

describe("crawl() content fidelity: odd content-encoding casing", () => {
    let f: Fixture;
    beforeEach(async () => {
        f = await startFixture();
    });
    afterEach(async () => {
        await f.fixture.close();
    });

    it("decodes GZIP (upper case) byte-exact", async () => {
        const length = 2048;
        const r = await crawlOne(f.baseUrl, f.viaLoopback, `/encode?enc=GZIP&bytes=${length}&seed=14`);
        expect(r.ok).toBe(true);
        expectBytes((await r.response?.body()) ?? new Uint8Array(0), seededBytes(14, length));
    });

    it("decodes Br (mixed case) byte-exact", async () => {
        const length = 2048;
        const r = await crawlOne(f.baseUrl, f.viaLoopback, `/encode?enc=Br&bytes=${length}&seed=15`);
        expect(r.ok).toBe(true);
        expectBytes((await r.response?.body()) ?? new Uint8Array(0), seededBytes(15, length));
    });

    it("decodes DEFLATE (upper case) byte-exact", async () => {
        const length = 2048;
        const r = await crawlOne(f.baseUrl, f.viaLoopback, `/encode?enc=DEFLATE&bytes=${length}&seed=16`);
        expect(r.ok).toBe(true);
        expectBytes((await r.response?.body()) ?? new Uint8Array(0), seededBytes(16, length));
    });
});

describe("crawl() content fidelity: zstd", () => {
    let f: Fixture;
    beforeEach(async () => {
        f = await startFixture();
    });
    afterEach(async () => {
        await f.fixture.close();
    });

    it("the chrome-140 profile does not advertise zstd in accept-encoding", () => {
        const profile = getProfile("chrome-140");
        expect(profile.http1.acceptEncoding.toLowerCase()).not.toContain("zstd");
    });

    it("pin: a zstd-encoded body is rejected as ok:false with an error", async () => {
        // zstd is outside the ContentEncoding union, so the request fails rather
        // than returning the still-compressed bytes.
        const r = await crawlOne(f.baseUrl, f.viaLoopback, "/encode?enc=zstd&bytes=256&seed=21");
        expect(r.ok).toBe(false);
        expect(r.error).toBeTypeOf("string");
        expect(r.error?.toLowerCase()).toContain("encoding");
    });
});

describe("crawl() content fidelity: unknown and identity encodings", () => {
    let f: Fixture;
    beforeEach(async () => {
        f = await startFixture();
    });
    afterEach(async () => {
        await f.fixture.close();
    });

    it("pin: an unknown encoding (bogus) is ok:false with an error", async () => {
        const r = await crawlOne(f.baseUrl, f.viaLoopback, "/encode?enc=bogus&bytes=128&seed=31");
        expect(r.ok).toBe(false);
        expect(r.error).toBeTypeOf("string");
        expect(r.error?.toLowerCase()).toContain("encoding");
    });

    it("returns an identity body as the exact raw bytes", async () => {
        const length = 3000;
        const r = await crawlOne(f.baseUrl, f.viaLoopback, `/encode?enc=identity&bytes=${length}&seed=32`);
        expect(r.ok).toBe(true);
        expectBytes((await r.response?.body()) ?? new Uint8Array(0), seededBytes(32, length));
    });
});

describe("crawl() content fidelity: corrupt gzip", () => {
    let f: Fixture;
    beforeEach(async () => {
        f = await startFixture();
    });
    afterEach(async () => {
        await f.fixture.close();
    });

    it("pin: a corrupt gzip body is ok:false with an error", async () => {
        // The middle of the encoded stream is flipped, so the decode fails while
        // the response is being read and crawl() records a failed fetch.
        const r = await crawlOne(f.baseUrl, f.viaLoopback, "/encode?enc=gzip&bytes=512&seed=41&corrupt=1");
        expect(r.ok).toBe(false);
        expect(r.error).toBeTypeOf("string");
        expect(r.error?.toLowerCase()).toContain("encoding");
    });
});

describe("crawl() content fidelity: HEAD on a gzip endpoint", () => {
    let f: Fixture;
    beforeEach(async () => {
        f = await startFixture();
    });
    afterEach(async () => {
        await f.fixture.close();
    });

    it("returns ok:true, status 200, content-encoding present, and an empty body", async () => {
        const r = await crawlOne(f.baseUrl, f.viaLoopback, "/encode?enc=gzip&bytes=64&seed=51", {
            fetchOptions: { method: "HEAD" },
        });
        expect(r.ok).toBe(true);
        expect(r.status).toBe(200);
        expect(r.response?.headers["content-encoding"]).toBe("gzip");
        const body = await r.response?.body();
        expect(body?.length).toBe(0);
    });
});

describe("crawl() content fidelity: decoding text and json", () => {
    let f: Fixture;
    beforeEach(async () => {
        f = await startFixture();
    });
    afterEach(async () => {
        await f.fixture.close();
    });

    it("reads a dripped emoji/multibyte text exactly through text()", async () => {
        const r = await crawlOne(f.baseUrl, f.viaLoopback, "/drip?ms=4&emoji=1");
        expect(r.ok).toBe(true);
        expect(await r.response?.text()).toBe(EMOJI_TEXT);
    });

    it("returns invalid UTF-8 bytes exactly through body()", async () => {
        const r = await crawlOne(f.baseUrl, f.viaLoopback, "/raw?hex=61c328ff62");
        expect(r.ok).toBe(true);
        expectBytes((await r.response?.body()) ?? new Uint8Array(0), new Uint8Array([0x61, 0xc3, 0x28, 0xff, 0x62]));
    });

    it("pin: text() replaces invalid UTF-8 with U+FFFD rather than throwing", async () => {
        const r = await crawlOne(f.baseUrl, f.viaLoopback, "/raw?hex=61c328ff62");
        expect(await r.response?.text()).toBe("a�(�b");
    });

    it("parses /json through json()", async () => {
        const r = await crawlOne(f.baseUrl, f.viaLoopback, "/json");
        expect(r.ok).toBe(true);
        expect(await r.response?.json()).toEqual(JSON_BODY);
    });
});

describe("crawl() content fidelity: large bodies", () => {
    let f: Fixture;
    beforeEach(async () => {
        f = await startFixture();
    });
    afterEach(async () => {
        await f.fixture.close();
    });

    it("streams 8 MiB of seeded bytes with an exact sha256", async () => {
        const bytes = 8388608;
        const seed = 61;
        const r = await crawlOne(f.baseUrl, f.viaLoopback, `/big?bytes=${bytes}&seed=${seed}`);
        expect(r.ok).toBe(true);
        expect(r.status).toBe(200);
        const body = (await r.response?.body()) ?? new Uint8Array(0);
        expect(body.length).toBe(bytes);
        const sha = (data: Uint8Array): string => createHash("sha256").update(data).digest("hex");
        expect(sha(body)).toBe(sha(seededBytes(seed, bytes)));
    });

    it("decodes 1 MiB of gzipped compressible text exactly", async () => {
        const bytes = 1048576;
        const seed = 62;
        const r = await crawlOne(f.baseUrl, f.viaLoopback, `/encode?enc=gzip&bytes=${bytes}&seed=${seed}&text=1`);
        expect(r.ok).toBe(true);
        expect(r.status).toBe(200);
        expect(await r.response?.text()).toBe(seededText(seed, bytes));
    });
});

describe("crawl() content fidelity: no cross-talk under concurrency", () => {
    let f: Fixture;
    beforeEach(async () => {
        f = await startFixture();
    });
    afterEach(async () => {
        await f.fixture.close();
    });

    interface Spec {
        readonly path: string;
        readonly kind: "text" | "bytes";
        readonly expected: string | Uint8Array;
    }

    const specs: Spec[] = [
        // The drip body is slow on purpose: it widens the window in which a
        // second worker's request can reach a socket whose previous response
        // is still in flight, making the overlap signal deterministic.
        { path: "/drip?ms=20&bytes=8&seed=90", kind: "text", expected: seededText(90, 8) },
        { path: "/encode?enc=gzip&bytes=5000&seed=71&text=1", kind: "text", expected: seededText(71, 5000) },
        { path: "/encode?enc=deflate&bytes=5000&seed=72", kind: "bytes", expected: seededBytes(72, 5000) },
        { path: "/encode?enc=br&bytes=5000&seed=73&text=1", kind: "text", expected: seededText(73, 5000) },
        { path: "/encode?enc=identity&bytes=5000&seed=74", kind: "bytes", expected: seededBytes(74, 5000) },
        { path: "/encode?enc=gzip&bytes=5000&seed=75", kind: "bytes", expected: seededBytes(75, 5000) },
        { path: "/encode?enc=br&bytes=5000&seed=76&text=1", kind: "text", expected: seededText(76, 5000) },
        { path: "/encode?enc=deflate&bytes=5000&seed=79", kind: "bytes", expected: seededBytes(79, 5000) },
        { path: "/json", kind: "text", expected: JSON.stringify(JSON_BODY) },
        { path: "/raw?hex=00ff10", kind: "bytes", expected: new Uint8Array([0x00, 0xff, 0x10]) },
        { path: "/encode?enc=GZIP&bytes=5000&seed=78", kind: "bytes", expected: seededBytes(78, 5000) },
        { path: "/encode?enc=identity&bytes=5000&seed=80&text=1", kind: "text", expected: seededText(80, 5000) },
    ];

    async function bodyMatches(spec: Spec, r: CrawlResult | undefined): Promise<boolean> {
        if (spec.kind === "text") {
            return (await r?.response?.text()) === spec.expected;
        }
        const actual = (await r?.response?.body()) ?? new Uint8Array(0);
        const expected = spec.expected;
        return actual.length === expected.length && actual.every((byte, i) => byte === expected[i]);
    }

    function crawlAll(concurrency: number): Promise<CrawlResult[]> {
        return crawl(
            specs.map((s) => `${f.baseUrl}${s.path}`),
            { transportFactory: f.viaLoopback, concurrency },
        );
    }

    it("returns every body exact with no overlapping requests at concurrency 1 (control)", async () => {
        const results = await crawlAll(1);
        expect(results).toHaveLength(specs.length);
        for (let i = 0; i < specs.length; i++) {
            const spec = specs[i];
            if (spec === undefined) {
                continue;
            }
            expect(results[i]?.ok).toBe(true);
            expect(await bodyMatches(spec, results[i])).toBe(true);
        }
        expect(f.fixture.overlap).toBe(0);
    });

    for (const concurrency of [2, 4]) {
        it(`keeps every request on its own connection under concurrency ${concurrency} (fetch #109 fixed in 0.4.0)`, async () => {
            // HTTP/1.1 is serial: the pool marks a connection exclusive while a
            // request is in flight, so a concurrent worker dials its own socket
            // instead of writing a second request onto an occupied one. The
            // fixture counts a request that arrives while its socket still has
            // an unfinished response, so zero means no connection was shared
            // and every body still matches its own URL.
            const results = await crawlAll(concurrency);
            expect(results).toHaveLength(specs.length);
            expect(f.fixture.overlap).toBe(0);
            for (let i = 0; i < specs.length; i++) {
                const spec = specs[i];
                if (spec === undefined) {
                    continue;
                }
                expect(results[i]?.ok).toBe(true);
                expect(await bodyMatches(spec, results[i])).toBe(true);
            }
        });
    }
});

describe("crawl() content fidelity: header merge on the wire", () => {
    let f: Fixture;
    beforeEach(async () => {
        f = await startFixture();
    });
    afterEach(async () => {
        await f.fixture.close();
    });

    interface EchoBody {
        rawHeaders: Array<[string, string]>;
    }

    async function echo(options?: CrawlOptions): Promise<EchoBody> {
        const r = await crawlOne(f.baseUrl, f.viaLoopback, "/echo", options);
        expect(r.ok).toBe(true);
        return (await r.response?.json()) as EchoBody;
    }

    it("caller accept-language wins exactly once and x-extra is added", async () => {
        const body = await echo({ fetchOptions: { headers: { "accept-language": "xx", "x-extra": "1" } } });
        const languages = body.rawHeaders.filter(([name]) => name.toLowerCase() === "accept-language");
        expect(languages).toHaveLength(1);
        expect(languages[0]?.[1]).toBe("xx");
        const extras = body.rawHeaders.filter(([name]) => name.toLowerCase() === "x-extra");
        expect(extras).toHaveLength(1);
        expect(extras[0]?.[1]).toBe("1");
    });

    it("with no caller header the profile default accept-encoding is on the wire", async () => {
        const body = await echo();
        const encodings = body.rawHeaders.filter(([name]) => name.toLowerCase() === "accept-encoding");
        expect(encodings).toHaveLength(1);
        expect(encodings[0]?.[1]).toBe("gzip, deflate, br");
    });

    it("pins Title-Cased caller headers and the fixed Host-first order (fetch #112, http1 #64)", async () => {
        const body = await echo({ fetchOptions: { headers: { "accept-language": "xx", "x-extra": "1" } } });
        const names = body.rawHeaders.map(([name]) => name);
        // http1 0.2.12 Title-Cases every token of a caller-supplied name.
        expect(names).toContain("Accept-Language");
        expect(names).toContain("X-Extra");
        // fetch 0.5.0 serializes per the profile's declared headerOrder: Host
        // first, then Connection, with caller extras appended after.
        expect(names[0]).toBe("Host");
        const connection = body.rawHeaders.find(([name]) => name === "Connection");
        expect(connection?.[1]).toBe("keep-alive");
    });
});
