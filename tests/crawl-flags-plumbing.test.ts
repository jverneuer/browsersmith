/**
 * WP-A2: crawl() option plumbing — what reaches the client, input edges, and
 * the result shape.
 *
 * The mock is a SPY OVER THE REAL `@browsercore/fetch` `createClient` (the
 * `tests/tls-policy.test.ts` shape): by default it captures the options and
 * returns a fake client, so the assertions pin exactly what crawl() hands to
 * the stack. Tests that need real wire behaviour delegate to the real
 * implementation captured by the factory and drive it through the loopback
 * transport seam against the recording fixture server.
 *
 * Everything here pins OBSERVED behaviour; the contradicting references (if
 * any) are reported, not fixed.
 */

import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import type {
    FetchClient,
    FetchClientOptions,
    FetchOptions,
    FetchRequestId,
    FetchResponse,
} from "@browsercore/fetch";
import { parseProxyUrl } from "@browsercore/proxy";
import { createCookieJar } from "@browsercore/cookies";
import type { CrawlResult } from "../src/crawl.js";

const mocks = vi.hoisted(() => ({
    stackCreateClient: vi.fn<(options?: FetchClientOptions) => FetchClient>(),
    realCreateClient: null as ((options?: FetchClientOptions) => FetchClient) | null,
}));

vi.mock(import("@browsercore/fetch"), async (importOriginal) => {
    const actual = await importOriginal<typeof import("@browsercore/fetch")>();
    mocks.realCreateClient = actual.createClient;
    return {
        ...actual,
        createClient: mocks.stackCreateClient,
    };
});

import { crawl } from "../src/crawl.js";
import { platform } from "../src/wiring.js";
import { PROFILES } from "../src/profiles.js";
import { loopbackTransportFactory } from "./fixtures/fake-transport.js";
import {
    startPlumbingServer,
    stopPlumbingServer,
    type PlumbingServer,
    type RecordedRequest,
} from "./fixtures/crawl-plumbing-server.js";
import { firstResult } from "./fixtures/crawl-results.js";

/** One `client.fetch(url, merged)` call the fake client observed. */
interface FetchCall {
    readonly input: string;
    readonly options: FetchOptions | undefined;
}

const captured: FetchClientOptions[] = [];
const fetchCalls: FetchCall[] = [];

/** A minimal FetchResponse — crawl()'s result mapping reads only `status`. */
function fakeResponse(url: string): FetchResponse {
    return {
        url,
        status: 200,
        statusText: "OK",
        headers: {},
        bodyUsed: false,
        getHeaderValues: (): readonly string[] => [],
        getSetCookie: (): readonly string[] => [],
        body: async (): Promise<Uint8Array> => new Uint8Array(),
        json: async (): Promise<unknown> => ({}),
        text: async (): Promise<string> => "",
        clone: (): FetchResponse => fakeResponse(url),
    };
}

/** A fake FetchClient that records every fetch call and answers 200. */
function fakeClient(): FetchClient {
    return {
        id: "crawl-flags-fake" as FetchRequestId,
        fetch: vi.fn(async (input: string, options?: FetchOptions): Promise<FetchResponse> => {
            fetchCalls.push({ input, options });
            return fakeResponse(input);
        }),
        close: vi.fn(async (): Promise<void> => {}),
    };
}

/** The real stack createClient, captured by the mock factory. */
function realCreateClient(): (options?: FetchClientOptions) => FetchClient {
    const fn = mocks.realCreateClient;
    if (fn === null) {
        throw new Error("real createClient was not captured — mock wiring bug");
    }
    return fn;
}

/**
 * Route crawl()'s client through the real stack, recording each fetch call
 * before delegating — so one crawl pins BOTH the merged options and the real
 * wire behaviour.
 */
function useRealClient(): void {
    mocks.stackCreateClient.mockImplementation((options?: FetchClientOptions): FetchClient => {
        captured.push(options ?? {});
        const inner = realCreateClient()(options);
        const innerFetch = inner.fetch.bind(inner);
        return {
            id: inner.id,
            fetch: (input: string, fetchOptions?: FetchOptions): Promise<FetchResponse> => {
                fetchCalls.push({ input, options: fetchOptions });
                return innerFetch(input, fetchOptions);
            },
            close: (): Promise<void> => inner.close(),
        };
    });
}

function firstCaptured(): FetchClientOptions {
    const first = captured[0];
    if (first === undefined) {
        throw new Error("createClient was not called — test wiring bug");
    }
    return first;
}

function firstCall(): FetchCall {
    const first = fetchCalls[0];
    if (first === undefined) {
        throw new Error("client.fetch was not called — test wiring bug");
    }
    return first;
}

function resultAt(results: readonly CrawlResult[], index: number): CrawlResult {
    const result = results[index];
    if (result === undefined) {
        throw new Error(`crawl() returned no result at index ${index} — test wiring bug`);
    }
    return result;
}

function requestAt(index: number): RecordedRequest {
    const request = ps.requests[index];
    if (request === undefined) {
        throw new Error(`the fixture server observed no request at index ${index} — test wiring bug`);
    }
    return request;
}

let ps: PlumbingServer;

beforeEach(async () => {
    captured.length = 0;
    fetchCalls.length = 0;
    mocks.stackCreateClient.mockReset();
    mocks.stackCreateClient.mockImplementation((options?: FetchClientOptions): FetchClient => {
        captured.push(options ?? {});
        return fakeClient();
    });
    ps = await startPlumbingServer();
});

afterEach(async () => {
    await stopPlumbingServer(ps.server);
});

describe("crawl() → createClient call shape", () => {
    it("no options: exactly cookieJar, platform, profile; chrome-140; the wiring platform; a jar", async () => {
        await crawl(["http://plumbing.test/"]);
        expect(mocks.stackCreateClient).toHaveBeenCalledTimes(1);
        const init = firstCaptured();
        expect(Object.keys(init).sort()).toEqual(["cookieJar", "platform", "profile"]);
        expect(init.profile).toBe("chrome-140");
        expect(init.platform).toBe(platform);
        const jar = init.cookieJar;
        expect(jar).toBeDefined();
        expect(typeof jar?.getCookies).toBe("function");
        expect(typeof jar?.setCookie).toBe("function");
    });

    it("profile \"none\": no profile key reaches createClient", async () => {
        await crawl(["http://plumbing.test/"], { profile: "none" });
        const init = firstCaptured();
        expect("profile" in init).toBe(false);
        expect(Object.keys(init).sort()).toEqual(["cookieJar", "platform"]);
    });

    it("profile \"firefox-128\": that value reaches createClient", async () => {
        await crawl(["http://plumbing.test/"], { profile: "firefox-128" });
        expect(firstCaptured().profile).toBe("firefox-128");
    });
});

describe("crawl() → cookieJar plumbing", () => {
    it("a provided jar reaches createClient by identity", async () => {
        const jar = createCookieJar();
        await crawl(["http://plumbing.test/"], { cookieJar: jar });
        expect(firstCaptured().cookieJar).toBe(jar);
    });

    it("omitted: one crawl's requests share one jar; two crawls get two different jars", async () => {
        useRealClient();
        const viaLoopback = loopbackTransportFactory(ps.port);
        const first = await crawl([`${ps.baseUrl}/set-cookie`, `${ps.baseUrl}/land`], {
            transportFactory: viaLoopback,
        });
        expect(captured).toHaveLength(1);
        expect(first.map((r) => r.ok)).toEqual([true, true]);
        // Server-observed: the second request of the SAME crawl carried the
        // cookie the first response stored — one shared jar.
        expect(requestAt(1).headers.cookie).toBe("plumbing=1");

        const second = await crawl([`${ps.baseUrl}/land`], { transportFactory: viaLoopback });
        expect(captured).toHaveLength(2);
        expect(resultAt(second, 0).ok).toBe(true);
        // A fresh crawl built a fresh jar: no cookie reached the wire.
        expect(requestAt(2).headers.cookie).toBeUndefined();

        const jarA = captured[0]?.cookieJar;
        const jarB = captured[1]?.cookieJar;
        expect(jarA).toBeDefined();
        expect(jarB).toBeDefined();
        expect(jarA).not.toBe(jarB);
    });
});

describe("crawl() → transportFactory and tls identity", () => {
    it("transportFactory and tls reach createClient by identity", async () => {
        const factory = loopbackTransportFactory(1);
        const policy = { certificateVerification: "chrome" } as const;
        await crawl(["http://plumbing.test/"], { transportFactory: factory, tls: policy });
        const init = firstCaptured();
        expect(init.transportFactory).toBe(factory);
        expect(init.tls).toBe(policy);
    });

    it("with neither option, neither key exists", async () => {
        await crawl(["http://plumbing.test/"]);
        const init = firstCaptured();
        expect("transportFactory" in init).toBe(false);
        expect("tls" in init).toBe(false);
    });
});

describe("crawl() → http3 left undefined", () => {
    it("no http3 key reaches createClient; the default path fetches through the loopback factory", async () => {
        useRealClient();
        const r = firstResult(await crawl([`${ps.baseUrl}/land`], {
            transportFactory: loopbackTransportFactory(ps.port),
        }));
        expect(r.ok).toBe(true);
        expect("http3" in firstCaptured()).toBe(false);
    });
});

describe("crawl() → client.fetch call shape", () => {
    it("no fetchOptions and no timeoutMs: every call is fetch(url, {})", async () => {
        const urls = ["http://plumbing.test/a", "http://plumbing.test/b"];
        await crawl(urls);
        expect(fetchCalls).toHaveLength(2);
        expect(fetchCalls.map((c) => c.input)).toEqual(urls);
        for (const call of fetchCalls) {
            expect(call.options).toEqual({});
        }
    });

    it("fetchOptions.headers reaches fetch as that exact object", async () => {
        const headers = { a: "1" };
        await crawl(["http://plumbing.test/"], { fetchOptions: { headers } });
        const merged = firstCall().options;
        expect(merged).toEqual({ headers: { a: "1" } });
        expect(merged?.headers).toBe(headers);
    });

    it("crawl timeoutMs reaches fetch as { timeoutMs: 111 }", async () => {
        await crawl(["http://plumbing.test/"], { timeoutMs: 111 });
        expect(firstCall().options).toEqual({ timeoutMs: 111 });
    });

    it("crawl timeoutMs wins over fetchOptions.timeoutMs (pin: the crawl-level value reaches fetch)", async () => {
        await crawl(["http://plumbing.test/"], { timeoutMs: 111, fetchOptions: { timeoutMs: 222 } });
        expect(firstCall().options?.timeoutMs).toBe(111);
    });

    it("an object carrying all eleven FetchOptions fields survives into merged field for field", async () => {
        const headers = { "x-all": "1" };
        const body = new Uint8Array([1, 2, 3]);
        const jar = createCookieJar();
        const proxy = parseProxyUrl("http://proxy.test:8080");
        const signal = new AbortController().signal;
        const fetchOptions: FetchOptions = {
            method: "POST",
            headers,
            body,
            profile: PROFILES["chrome-140"],
            followRedirects: false,
            maxRedirects: 3,
            timeoutMs: 222,
            cookieJar: jar,
            proxy,
            retryOnStaleConnection: false,
            signal,
        };
        await crawl(["http://plumbing.test/"], { fetchOptions });
        const merged = firstCall().options;
        expect(merged).toEqual(fetchOptions);
        expect(merged?.headers).toBe(headers);
        expect(merged?.signal).toBe(signal);
        expect(merged?.proxy).toBe(proxy);
        expect(merged?.cookieJar).toBe(jar);
        expect(merged?.body).toBe(body);
    });
});

describe("crawl() → profile conflict on the wire", () => {
    it("client built with firefox-128, per-request chrome-140 wins the wire UA (pin: chrome-140)", async () => {
        useRealClient();
        const r = firstResult(await crawl([`${ps.baseUrl}/land`], {
            profile: "firefox-128",
            fetchOptions: { profile: "chrome-140" },
            transportFactory: loopbackTransportFactory(ps.port),
        }));
        expect(r.ok).toBe(true);
        expect(firstCaptured().profile).toBe("firefox-128");
        const ua = requestAt(0).headers["user-agent"];
        expect(typeof ua).toBe("string");
        expect(ua).toContain("Chrome/140.0.0.0");
        expect(ua).not.toContain("Firefox");
    });

    it("control: the client profile alone reaches the wire (firefox-128 UA)", async () => {
        useRealClient();
        await crawl([`${ps.baseUrl}/land`], {
            profile: "firefox-128",
            transportFactory: loopbackTransportFactory(ps.port),
        });
        const ua = requestAt(0).headers["user-agent"];
        expect(typeof ua).toBe("string");
        expect(ua).toContain("Firefox/128.0");
    });
});

describe("crawl() → fetchOptions.signal", () => {
    it("a signal aborted before the crawl: every result is ok:false with an error, and crawl resolves", async () => {
        useRealClient();
        const controller = new AbortController();
        controller.abort();
        const results = await crawl([`${ps.baseUrl}/land`, `${ps.baseUrl}/land`], {
            transportFactory: loopbackTransportFactory(ps.port),
            fetchOptions: { signal: controller.signal },
        });
        expect(results).toHaveLength(2);
        for (const r of results) {
            expect(r.ok).toBe(false);
            expect(typeof r.error).toBe("string");
            expect(r.error?.length).toBeGreaterThan(0);
        }
    });

    it("a signal aborted from the server's first response: crawl resolves, a result is ok:false, no unhandledRejection", async () => {
        useRealClient();
        const controller = new AbortController();
        const aborting = await startPlumbingServer({
            onRequest: () => controller.abort(),
            // Hold the first response so the abort lands before the bytes do.
            firstResponseDelayMs: 50,
        });
        const unhandled: unknown[] = [];
        const onUnhandled = (reason: unknown): void => {
            unhandled.push(reason);
        };
        process.on("unhandledRejection", onUnhandled);
        try {
            const results = await crawl([`${aborting.baseUrl}/land`, `${aborting.baseUrl}/land`], {
                transportFactory: loopbackTransportFactory(aborting.port),
                fetchOptions: { signal: controller.signal },
            });
            // Give a stray rejection a chance to surface before asserting.
            await new Promise((resolve) => {
                setTimeout(resolve, 30);
            });
            expect(results.length).toBeGreaterThan(0);
            expect(results.some((r) => !r.ok)).toBe(true);
            expect(unhandled).toEqual([]);
        } finally {
            process.off("unhandledRejection", onUnhandled);
            await stopPlumbingServer(aborting.server);
        }
    });
});

describe("crawl() → input edges", () => {
    const BAD_INPUTS: readonly string[] = [
        "",
        "not a url",
        "ftp://127.0.0.1/x",
        "file:///etc/passwd",
        "data:text/plain,hi",
        "http://",
        "http://127.0.0.1:99999/",
        "//127.0.0.1/x",
    ];

    for (const bad of BAD_INPUTS) {
        it(`bad input ${JSON.stringify(bad)}: ok:false with an error and no status/response; the good URL still succeeds`, async () => {
            useRealClient();
            const results = await crawl([bad, `${ps.baseUrl}/land`], {
                transportFactory: loopbackTransportFactory(ps.port),
            });
            const badResult = resultAt(results, 0);
            expect(badResult.url).toBe(bad);
            expect(badResult.ok).toBe(false);
            expect(typeof badResult.error).toBe("string");
            expect(badResult.error?.length).toBeGreaterThan(0);
            expect(badResult.status).toBeUndefined();
            expect(badResult.response).toBeUndefined();
            // Isolation: the bad input did not take the good URL down with it.
            expect(resultAt(results, 1).ok).toBe(true);
        });
    }
});

describe("crawl() → URL forms through the loopback factory", () => {
    async function fetchForm(url: string): Promise<{ result: CrawlResult; request: RecordedRequest }> {
        useRealClient();
        const result = firstResult(await crawl([url], {
            transportFactory: loopbackTransportFactory(ps.port),
        }));
        return { result, request: requestAt(0) };
    }

    it("query string: ok; result.url verbatim; the server saw the raw target", async () => {
        const url = `${ps.baseUrl}/land?a=1&b=2`;
        const { result, request } = await fetchForm(url);
        expect(result.ok).toBe(true);
        expect(result.url).toBe(url);
        expect(request.url).toBe("/land?a=1&b=2");
    });

    it("fragment: ok; not sent on the wire; dropped from the final response URL", async () => {
        const url = `${ps.baseUrl}/land#frag`;
        const { result, request } = await fetchForm(url);
        expect(result.ok).toBe(true);
        expect(result.url).toBe(url);
        expect(request.url).toBe("/land");
        expect(result.response?.url).toBe(`${ps.baseUrl}/land`);
    });

    it("percent-encoded path: ok; the server saw the encoded form (pin: /l%61nd, not /land)", async () => {
        const url = `${ps.baseUrl}/l%61nd`;
        const { result, request } = await fetchForm(url);
        expect(result.ok).toBe(true);
        expect(result.url).toBe(url);
        expect(request.url).toBe("/l%61nd");
    });

    it("userinfo: ok; host header is the host; no Authorization header was synthesized", async () => {
        const url = `http://u:p@127.0.0.1:${ps.port}/land`;
        const { result, request } = await fetchForm(url);
        expect(result.ok).toBe(true);
        expect(result.url).toBe(url);
        expect(request.headers.host).toBe(`127.0.0.1:${ps.port}`);
        expect(request.headers.authorization).toBeUndefined();
    });

    it("uppercase scheme and host: ok; normalized on the wire", async () => {
        const url = `HTTP://127.0.0.1:${ps.port}/land`;
        const { result, request } = await fetchForm(url);
        expect(result.ok).toBe(true);
        expect(result.url).toBe(url);
        expect(request.url).toBe("/land");
        expect(request.headers.host).toBe(`127.0.0.1:${ps.port}`);
    });

    it("another host name: ok; the factory ignores the host and the Host header carries it", async () => {
        const url = "http://other.test/land";
        const { result, request } = await fetchForm(url);
        expect(result.ok).toBe(true);
        expect(result.url).toBe(url);
        expect(request.url).toBe("/land");
        expect(request.headers.host).toBe("other.test");
    });

    it("IDN host: ok; the Host header carries the punycode form", async () => {
        const url = "http://bücher.test/land";
        const { result, request } = await fetchForm(url);
        expect(result.ok).toBe(true);
        expect(result.url).toBe(url);
        expect(request.url).toBe("/land");
        expect(request.headers.host).toBe("xn--bcher-kva.test");
    });

    it("IPv6 literal: ok; the Host header carries the bracketed literal", async () => {
        const url = `http://[::1]:${ps.port}/land`;
        const { result, request } = await fetchForm(url);
        expect(result.ok).toBe(true);
        expect(result.url).toBe(url);
        expect(request.url).toBe("/land");
        expect(request.headers.host).toBe(`[::1]:${ps.port}`);
    });
});

describe("crawl() → result shape", () => {
    it("a success has exactly ok, response, status, url", async () => {
        useRealClient();
        const r = firstResult(await crawl([`${ps.baseUrl}/land`], {
            transportFactory: loopbackTransportFactory(ps.port),
        }));
        expect(r.ok).toBe(true);
        expect(Object.keys(r).sort()).toEqual(["ok", "response", "status", "url"]);
    });

    it("a failure has exactly error, ok, url", async () => {
        useRealClient();
        const r = firstResult(await crawl(["not a url"]));
        expect(r.ok).toBe(false);
        expect(Object.keys(r).sort()).toEqual(["error", "ok", "url"]);
    });

    it("after /redirect/301: result.url is the input, response.url is the final URL", async () => {
        useRealClient();
        const input = `${ps.baseUrl}/redirect/301`;
        const r = firstResult(await crawl([input], {
            transportFactory: loopbackTransportFactory(ps.port),
        }));
        expect(r.ok).toBe(true);
        expect(r.url).toBe(input);
        expect(r.response?.url).toBe(`${ps.baseUrl}/land`);
    });
});

describe("crawl() → duplicate URLs", () => {
    it("the same URL five times: five ok results and five server-observed arrivals", async () => {
        useRealClient();
        const url = `${ps.baseUrl}/land`;
        const results = await crawl([url, url, url, url, url], {
            transportFactory: loopbackTransportFactory(ps.port),
        });
        expect(results).toHaveLength(5);
        expect(results.every((r) => r.ok)).toBe(true);
        expect(ps.requests).toHaveLength(5);
        expect(ps.requests.every((r) => r.url === "/land")).toBe(true);
    });
});

describe("crawl() → timeoutMs edge values (#101)", () => {
    // Negative and non-finite timeouts normalize to 0, so they reach
    // client.fetch as 0 and fail with "Request timed out after 0ms". 0 and a
    // fractional positive pass through unchanged. The behavior pin holds the
    // fixture's response 50ms so the timeout deterministically fires first;
    // the plumbing pin uses the fake client. The 60ms drain waits past the
    // hold so the handler finishes before the server closes — nothing is left
    // pending.
    const EDGES: readonly { label: string; input: number; expected: number }[] = [
        { label: "0", input: 0, expected: 0 },
        { label: "-1", input: -1, expected: 0 },
        { label: "NaN", input: Number.NaN, expected: 0 },
        { label: "Infinity", input: Number.POSITIVE_INFINITY, expected: 0 },
        { label: "1.5", input: 1.5, expected: 1.5 },
    ];

    for (const edge of EDGES) {
        it(`timeoutMs ${edge.label}: normalizes to ${edge.expected} and the request times out`, async () => {
            await crawl(["http://plumbing.test/"], { timeoutMs: edge.input });
            expect(Object.is(firstCall().options?.timeoutMs, edge.expected)).toBe(true);

            const slow = await startPlumbingServer({ firstResponseDelayMs: 50 });
            try {
                useRealClient();
                const r = firstResult(await crawl([`${slow.baseUrl}/land`], {
                    transportFactory: loopbackTransportFactory(slow.port),
                    timeoutMs: edge.input,
                }));
                expect(r.ok).toBe(false);
                expect(typeof r.error).toBe("string");
                expect(r.error?.length).toBeGreaterThan(0);
                if (edge.expected === 0) {
                    expect(r.error).toContain("Request timed out after 0ms");
                }
            } finally {
                await new Promise((resolve) => {
                    setTimeout(resolve, 60);
                });
                await stopPlumbingServer(slow.server);
            }
        });
    }
});
