/**
 * WP-E1: crawl() cookie flow across targets.
 *
 * Drives the real crawl() helper against two in-process cookie fixture servers
 * (see fixtures/crawl-cookie-server.ts) over the loopback transport, and
 * asserts on what the SERVER observed: the raw `cookie` request header and the
 * raw header block. The point is the cookie lifecycle a crawler depends on —
 * session continuity inside one crawl, jar scope across crawls, a caller's
 * jar, RFC 6265 attribute handling, host isolation, redirects, per-request jar
 * overrides, concurrency, and the on-wire header shape.
 *
 * Every assertion here pins behavior that is observable today. Where the
 * observed behavior is surprising (cookies ignoring port boundaries, a race in
 * the concurrent-set case), the test says so in a comment and the campaign
 * report lists it under Findings.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { crawl } from "../src/crawl.js";
import { createCookieJar, serializeJar, deserializeJar } from "../src/index.js";
import type { CookieJar } from "../src/index.js";
import { loopbackTransportFactory } from "./fixtures/fake-transport.js";
import { CookieServer, type ObservedRequest } from "./fixtures/crawl-cookie-server.js";
import { firstResult } from "./fixtures/crawl-results.js";

/** URL-encode one Set-Cookie value for the fixture's `c` query parameter. */
const encodeCookie = (raw: string): string => encodeURIComponent(raw);

/** Build a /set URL that issues one Set-Cookie header per `c` parameter. */
function setUrl(server: CookieServer, cookies: readonly string[]): string {
    return `${server.baseUrl}/set?${cookies.map((c) => `c=${encodeCookie(c)}`).join("&")}`;
}

/** Build a /whoami URL (the fixture echoes the raw cookie header). */
function whoamiUrl(server: CookieServer): string {
    return `${server.baseUrl}/whoami`;
}

/** Build a URL for an arbitrary path on the fixture (it echoes the cookie). */
function pathUrl(server: CookieServer, pathname: string): string {
    return `${server.baseUrl}${pathname}`;
}

/** Pre-seed a jar with one cookie for the 127.0.0.1 fixture host. */
function seed(jar: CookieJar, raw: string): void {
    jar.setCookie(raw, { hostname: "127.0.0.1", pathname: "/", protocol: "http:" });
}

/** Names of the cookies a jar would send to /whoami on the fixture host. */
function jarNames(jar: CookieJar): string[] {
    return jar
        .getCookies({ hostname: "127.0.0.1", pathname: "/whoami", protocol: "http:" })
        .map((c) => c.name);
}

/** All values of one header name in a flat rawHeaders block. */
function rawHeaderValues(raw: readonly string[], name: string): string[] {
    const values: string[] = [];
    for (let i = 0; i + 1 < raw.length; i += 2) {
        const key = raw[i];
        const value = raw[i + 1];
        if (key !== undefined && value !== undefined && key.toLowerCase() === name) {
            values.push(value);
        }
    }
    return values;
}

/** The cookie header of the most recent observation for a pathname. */
function observedCookie(server: CookieServer, pathname: string): string | undefined {
    return server.lastFor(pathname)?.cookieHeader;
}

let a: CookieServer;
let b: CookieServer;

beforeEach(async () => {
    a = await CookieServer.start();
    b = await CookieServer.start();
});

afterEach(async () => {
    await a.close();
    await b.close();
});

describe("crawl() cookie flow: one session across two URLs", () => {
    it("replays a Set-Cookie from the first URL on the second (server-observed)", async () => {
        const results = await crawl([setUrl(a, ["sid=abc321"]), whoamiUrl(a)], {
            transportFactory: loopbackTransportFactory(a.port),
        });
        expect(results).toHaveLength(2);
        expect(results[0]?.ok).toBe(true);
        expect(results[1]?.ok).toBe(true);
        // The first response really carried the Set-Cookie (client-side view).
        const first = results[0]?.response;
        if (first === undefined) {
            throw new Error("first crawl result carried no response — test wiring bug");
        }
        expect(first.getSetCookie()).toEqual(["sid=abc321"]);
        // The second request carried it on the wire (server-side view).
        expect(observedCookie(a, "/whoami")).toBe("sid=abc321");
    });
});

describe("crawl() cookie flow: default jar scope", () => {
    it("a second crawl with no jar option starts a fresh session", async () => {
        const urls = [setUrl(a, ["sid=abc321"]), whoamiUrl(a)];
        const first = await crawl(urls, { transportFactory: loopbackTransportFactory(a.port) });
        expect(first[0]?.ok).toBe(true);
        expect(first[1]?.ok).toBe(true);
        // First crawl: the /set request is cookie-less, /whoami carries what it
        // just set.
        expect(observedCookie(a, "/set")).toBeUndefined();
        expect(observedCookie(a, "/whoami")).toBe("sid=abc321");

        a.clear();
        const second = await crawl(urls, { transportFactory: loopbackTransportFactory(a.port) });
        expect(second[0]?.ok).toBe(true);
        expect(second[1]?.ok).toBe(true);
        // The jar is per-crawl: the second crawl's FIRST request still carries
        // no cookie, so nothing survived from the first crawl. (Its /whoami
        // carries the cookie the second crawl's own /set just issued.)
        expect(observedCookie(a, "/set")).toBeUndefined();
        expect(observedCookie(a, "/whoami")).toBe("sid=abc321");
    });
});

describe("crawl() cookie flow: a caller-provided jar", () => {
    it("sends a pre-seeded cookie and stores the new one on the wire", async () => {
        const jar = createCookieJar();
        seed(jar, "pre=seed");
        const results = await crawl([setUrl(a, ["sid=abc"]), whoamiUrl(a)], {
            transportFactory: loopbackTransportFactory(a.port),
            cookieJar: jar,
        });
        expect(results[1]?.ok).toBe(true);
        expect(observedCookie(a, "/whoami")).toBe("pre=seed; sid=abc");
    });

    it("keeps the caller's jar populated after crawl() resolves (fetch #110 fixed in 0.4.0)", async () => {
        const jar = createCookieJar();
        const viaLoopback = loopbackTransportFactory(a.port);
        await crawl([setUrl(a, ["sid=abc"]), whoamiUrl(a)], {
            transportFactory: viaLoopback,
            cookieJar: jar,
        });
        // crawl() closes its client at the end, and close() drains the pool
        // without mutating the caller's jar (#110). The Set-Cookie rode the
        // second request on the wire and the jar still holds it afterwards.
        expect(observedCookie(a, "/whoami")).toBe("sid=abc");
        expect(jarNames(jar)).toEqual(["sid"]);
    });

    it("a second crawl with the same jar sends the stored cookie (fetch #110 fixed in 0.4.0)", async () => {
        const jar = createCookieJar();
        const viaLoopback = loopbackTransportFactory(a.port);
        await crawl([setUrl(a, ["sid=abc"]), whoamiUrl(a)], {
            transportFactory: viaLoopback,
            cookieJar: jar,
        });
        a.clear();
        await crawl([whoamiUrl(a)], { transportFactory: viaLoopback, cookieJar: jar });
        expect(observedCookie(a, "/whoami")).toBe("sid=abc");
    });

    it("serializeJar after a crawl captures the session cookie (fetch #110 fixed in 0.4.0)", async () => {
        const jar = createCookieJar();
        const viaLoopback = loopbackTransportFactory(a.port);
        await crawl([setUrl(a, ["sid=abc"]), whoamiUrl(a)], {
            transportFactory: viaLoopback,
            cookieJar: jar,
        });
        const restored = deserializeJar(serializeJar(jar));
        expect(jarNames(restored)).toEqual(["sid"]);
        a.clear();
        await crawl([whoamiUrl(a)], { transportFactory: viaLoopback, cookieJar: restored });
        expect(observedCookie(a, "/whoami")).toBe("sid=abc");
    });
});

describe("crawl() cookie flow: attributes inside one crawl", () => {
    it("Path=/admin is not sent to /public and is sent to /admin/x", async () => {
        const results = await crawl(
            [setUrl(a, ["p=1; Path=/admin"]), pathUrl(a, "/public"), pathUrl(a, "/admin/x")],
            { transportFactory: loopbackTransportFactory(a.port) },
        );
        expect(results.every((r) => r.ok)).toBe(true);
        expect(observedCookie(a, "/public")).toBeUndefined();
        expect(observedCookie(a, "/admin/x")).toBe("p=1");
    });

    it("a Secure cookie set over http is never sent", async () => {
        const results = await crawl([setUrl(a, ["s=1; Secure"]), whoamiUrl(a)], {
            transportFactory: loopbackTransportFactory(a.port),
        });
        expect(results[1]?.ok).toBe(true);
        expect(observedCookie(a, "/whoami")).toBeUndefined();
    });

    it("/clear (Max-Age=0) removes the cookie", async () => {
        const results = await crawl(
            [setUrl(a, ["c=1"]), `${a.baseUrl}/clear?n=c`, whoamiUrl(a)],
            { transportFactory: loopbackTransportFactory(a.port) },
        );
        expect(results[2]?.ok).toBe(true);
        expect(observedCookie(a, "/whoami")).toBeUndefined();
    });

    it("an Expires in the past is never sent", async () => {
        const results = await crawl(
            [setUrl(a, ["e=1; Expires=Wed, 01 Jan 2020 00:00:00 GMT"]), whoamiUrl(a)],
            { transportFactory: loopbackTransportFactory(a.port) },
        );
        expect(results[1]?.ok).toBe(true);
        expect(observedCookie(a, "/whoami")).toBeUndefined();
    });

    it("a later same-name cookie overwrites an earlier one", async () => {
        const results = await crawl(
            [setUrl(a, ["sid=1"]), setUrl(a, ["sid=2"]), whoamiUrl(a)],
            { transportFactory: loopbackTransportFactory(a.port) },
        );
        expect(results[2]?.ok).toBe(true);
        expect(observedCookie(a, "/whoami")).toBe("sid=2");
    });

    it("two same-name cookies on / and /admin both travel, longer path first", async () => {
        const results = await crawl(
            [
                setUrl(a, ["dup=root; Path=/"]),
                setUrl(a, ["dup=admin; Path=/admin"]),
                pathUrl(a, "/admin/x"),
            ],
            { transportFactory: loopbackTransportFactory(a.port) },
        );
        expect(results[2]?.ok).toBe(true);
        // RFC 6265 §5.4: longer path first, so /admin's value leads.
        expect(observedCookie(a, "/admin/x")).toBe("dup=admin; dup=root");
    });

    it("several c parameters become several Set-Cookie headers, all stored and sent", async () => {
        const results = await crawl([setUrl(a, ["a=1", "b=2", "c=3"]), whoamiUrl(a)], {
            transportFactory: loopbackTransportFactory(a.port),
        });
        const setResponse = results[0]?.response;
        if (setResponse === undefined) {
            throw new Error("first crawl result carried no response — test wiring bug");
        }
        expect(setResponse.getSetCookie()).toEqual(["a=1", "b=2", "c=3"]);
        expect(observedCookie(a, "/whoami")).toBe("a=1; b=2; c=3");
    });

    it("an HttpOnly cookie is still sent (transport-level jar)", async () => {
        const results = await crawl([setUrl(a, ["h=1; HttpOnly"]), whoamiUrl(a)], {
            transportFactory: loopbackTransportFactory(a.port),
        });
        expect(results[1]?.ok).toBe(true);
        // PINS observed behavior: the jar is a transport-level store; HttpOnly
        // is recorded but never used to withhold a cookie from the wire.
        expect(observedCookie(a, "/whoami")).toBe("h=1");
    });

    it("Domain=127.0.0.1 is accepted and sent", async () => {
        const results = await crawl([setUrl(a, ["d=1; Domain=127.0.0.1"]), whoamiUrl(a)], {
            transportFactory: loopbackTransportFactory(a.port),
        });
        expect(results[1]?.ok).toBe(true);
        // PINS observed behavior: an IP-literal Domain is accepted (hostOnly
        // becomes false, and the request host matches exactly).
        expect(observedCookie(a, "/whoami")).toBe("d=1");
    });
});

describe("crawl() cookie flow: host isolation", () => {
    it("pins observed behavior: a cookie set on A is also sent to B (ports do not scope cookies)", async () => {
        // A and B differ only by port; the URL hostname is the same 127.0.0.1.
        // The factory routes by the URL's port so each URL reaches its server.
        const viaFixtures = (host: string, port: number): Promise<import("@browsercore/transport").Transport> =>
            loopbackTransportFactory(port)(host, port);
        const results = await crawl([setUrl(a, ["sid=abc321"]), whoamiUrl(b)], {
            transportFactory: viaFixtures,
        });
        expect(results[1]?.ok).toBe(true);
        // PINS observed behavior: RFC 6265 cookie scope is host-only, so the
        // port difference between A and B does not isolate the cookie.
        expect(observedCookie(b, "/whoami")).toBe("sid=abc321");
    });

    it("a cookie set for localhost is not sent to 127.0.0.1", async () => {
        // Two factories on A's port, one per host form; the factory connects by
        // port, so both URL forms reach the same fixture server.
        const viaLocalhost = loopbackTransportFactory(a.port);
        const viaIp = loopbackTransportFactory(a.port);
        const routeByHost = (host: string, port: number): Promise<import("@browsercore/transport").Transport> =>
            host === "localhost" ? viaLocalhost(host, port) : viaIp(host, port);
        const localhostBase = `http://localhost:${a.port}`;
        const ipBase = `http://127.0.0.1:${a.port}`;
        const results = await crawl(
            [
                `${localhostBase}/set?c=${encodeCookie("sid=from-localhost")}`,
                `${ipBase}/whoami`,
            ],
            { transportFactory: routeByHost },
        );
        expect(results[1]?.ok).toBe(true);
        expect(observedCookie(a, "/whoami")).toBeUndefined();
    });

    it("a cookie set for 127.0.0.1 is not sent to localhost", async () => {
        const viaLocalhost = loopbackTransportFactory(a.port);
        const viaIp = loopbackTransportFactory(a.port);
        const routeByHost = (host: string, port: number): Promise<import("@browsercore/transport").Transport> =>
            host === "localhost" ? viaLocalhost(host, port) : viaIp(host, port);
        const localhostBase = `http://localhost:${a.port}`;
        const ipBase = `http://127.0.0.1:${a.port}`;
        const results = await crawl(
            [`${ipBase}/set?c=${encodeCookie("sid=from-ip")}`, `${localhostBase}/whoami`],
            { transportFactory: routeByHost },
        );
        expect(results[1]?.ok).toBe(true);
        expect(observedCookie(a, "/whoami")).toBeUndefined();
    });
});

describe("crawl() cookie flow: across a redirect", () => {
    it("stores the 302 Set-Cookie before the followed request", async () => {
        const results = await crawl([`${a.baseUrl}/login?sid=xyz`], {
            transportFactory: loopbackTransportFactory(a.port),
        });
        const r = firstResult(results);
        expect(r.ok).toBe(true);
        expect(r.status).toBe(200);
        // The followed /dashboard request carried the 302's cookie.
        expect(observedCookie(a, "/dashboard")).toBe("sid=xyz");
        const response = r.response;
        if (response === undefined) {
            throw new Error("login crawl result carried no response — test wiring bug");
        }
        // PINS observed behavior: getSetCookie() exposes only the FINAL
        // response's values (WHATWG); the 302's Set-Cookie is not surfaced.
        expect(response.getSetCookie()).toEqual([]);
    });
});

describe("crawl() cookie flow: per-request jar override", () => {
    it("fetchOptions.cookieJar wins over the crawl-level jar", async () => {
        const jarA = createCookieJar();
        seed(jarA, "a=1");
        const jarB = createCookieJar();
        seed(jarB, "b=2");
        const results = await crawl([setUrl(a, ["sess=1"]), whoamiUrl(a)], {
            transportFactory: loopbackTransportFactory(a.port),
            cookieJar: jarA,
            fetchOptions: { cookieJar: jarB },
        });
        expect(results[1]?.ok).toBe(true);
        // Only jarB's cookie is on the wire; jarA's is not.
        expect(observedCookie(a, "/whoami")).toBe("b=2; sess=1");
        // The new cookie landed in jarB, and jarA kept the value it was seeded
        // with: closing the crawl's client drains the pool but leaves both
        // caller jars alone (#110).
        expect(jarNames(jarB).sort()).toEqual(["b", "sess"]);
        expect(jarNames(jarA)).toEqual(["a"]);
    });
});

describe("crawl() cookie flow: concurrency safety", () => {
    it("stores all eight concurrent Set-Cookie values (no lost update)", async () => {
        const jar = createCookieJar();
        const setUrls = Array.from({ length: 8 }, (_, i) => setUrl(a, [`c${i}=${i}`]));
        const results = await crawl([...setUrls, whoamiUrl(a)], {
            transportFactory: loopbackTransportFactory(a.port),
            concurrency: 8,
            // Inspecting the per-request jar after the crawl proves every
            // concurrent Set-Cookie value was stored.
            fetchOptions: { cookieJar: jar },
        });
        expect(results.every((r) => r.ok)).toBe(true);
        const names = jar
            .getCookies({ hostname: "127.0.0.1", pathname: "/whoami", protocol: "http:" })
            .map((c) => c.name)
            .sort();
        expect(names).toEqual(["c0", "c1", "c2", "c3", "c4", "c5", "c6", "c7"]);
    });

    it("pins observed behavior: the concurrent /whoami carries a non-empty subset of the eight cookies", async () => {
        const setUrls = Array.from({ length: 8 }, (_, i) => setUrl(a, [`c${i}=${i}`]));
        const results = await crawl([...setUrls, whoamiUrl(a)], {
            transportFactory: loopbackTransportFactory(a.port),
            concurrency: 8,
        });
        expect(results.every((r) => r.ok)).toBe(true);
        const expected = Array.from({ length: 8 }, (_, i) => `c${i}=${i}`);
        const pairs = observedCookie(a, "/whoami")?.split("; ") ?? [];
        // crawl() hands the ninth URL to the first worker that frees, so the
        // /whoami header may be built before the other /set responses land.
        // Asserted here is only that the header is non-empty and every pair is
        // one of the eight. Which subset arrives is a race — observed 1-8 of 8
        // on this machine — so the exact set is deliberately not pinned.
        expect(pairs.length).toBeGreaterThan(0);
        for (const pair of pairs) {
            expect(expected).toContain(pair);
        }
    });
});

describe("crawl() cookie flow: Cookie header shape", () => {
    it("two cookies travel in one '; '-separated header in jar order", async () => {
        const results = await crawl([setUrl(a, ["a=1", "b=2"]), whoamiUrl(a)], {
            transportFactory: loopbackTransportFactory(a.port),
        });
        expect(results[1]?.ok).toBe(true);
        const who: ObservedRequest | undefined = a.lastFor("/whoami");
        if (who === undefined) {
            throw new Error("server observed no /whoami request — test wiring bug");
        }
        expect(who.cookieHeader).toBe("a=1; b=2");
        // Exactly one Cookie header line carried both values.
        expect(rawHeaderValues(who.rawHeaders, "cookie")).toEqual(["a=1; b=2"]);
    });
});
