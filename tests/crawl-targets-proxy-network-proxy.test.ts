/**
 * crawl() through HTTP CONNECT and SOCKS5 proxies (WP-D checklist 1-7).
 *
 * Every case drives the REAL stack: crawl() -> @browsercore/fetch -> real
 * TCP to an in-process proxy fixture, which logs the bytes it observed. The
 * only mock is `src/wiring.js`, and only to swap the DNS resolver for the one
 * case that needs an unresolvable name; every other bundle is forwarded to the
 * real default platform.
 *
 * The proxy reaches crawl() exclusively through `fetchOptions: { proxy }`
 * (crawl has no client-level proxy option), so each case passes the config
 * there.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DnsResolver } from "@browsercore/contracts";
import { parseProxyUrl, ProxyConfigError } from "@browsercore/proxy";
import { crawl } from "../src/crawl.js";
import {
    startHttpConnectProxy,
    startSocks5Proxy,
} from "./fixtures/crawl-proxy-server.js";
import {
    reserveClosedPort,
    startFailureOrigin,
    startPlainOrigin,
    startTlsOrigin,
} from "./fixtures/crawl-network-targets.js";

const dnsControl = vi.hoisted(() => ({ override: undefined as DnsResolver | undefined }));

// Partial mock: keep every wiring export (createPlatform, defaultTlsHandshakeEngine)
// and forward every platform bundle to the real default platform, except DNS which
// one case swaps for a resolver that answers no addresses.
vi.mock("../src/wiring.js", async (importOriginal) => {
    const actual = await importOriginal<typeof import("../src/wiring.js")>();
    const delegate = actual.platform;
    return {
        ...actual,
        platform: {
            get network() {
                return {
                    tcp: delegate.network.tcp,
                    dns: dnsControl.override ?? delegate.network.dns,
                    udp: delegate.network.udp,
                };
            },
            get crypto() {
                return delegate.crypto;
            },
            get compression() {
                return delegate.compression;
            },
            get events() {
                return delegate.events;
            },
            get telemetry() {
                return delegate.telemetry;
            },
            get time() {
                return delegate.time;
            },
            get trust() {
                return delegate.trust;
            },
        },
    };
});

interface Closeable {
    close(): Promise<void>;
}

const cleanup: Closeable[] = [];

function track<T extends Closeable>(resource: T): T {
    cleanup.push(resource);
    return resource;
}

beforeEach(() => {
    dnsControl.override = undefined;
});

afterEach(async () => {
    dnsControl.override = undefined;
    while (cleanup.length > 0) {
        const resource = cleanup.pop();
        await resource?.close();
    }
});

describe("crawl() through an HTTP CONNECT proxy to a plain origin", () => {
    it("tunnels to 200 with an object-literal proxy config", async () => {
        const origin = track(await startPlainOrigin());
        const proxy = track(await startHttpConnectProxy({ kind: "open" }));
        const results = await crawl([origin.url], {
            fetchOptions: { proxy: { scheme: "http", host: "127.0.0.1", port: proxy.port } },
        });
        expect(results).toHaveLength(1);
        expect(results[0]?.ok).toBe(true);
        expect(results[0]?.status).toBe(200);
        expect(proxy.log.httpConnectTargets).toContain(`127.0.0.1:${origin.port}`);
    });

    it("tunnels to 200 with a parseProxyUrl config", async () => {
        const origin = track(await startPlainOrigin());
        const proxy = track(await startHttpConnectProxy({ kind: "open" }));
        const results = await crawl([origin.url], {
            fetchOptions: { proxy: parseProxyUrl(`http://127.0.0.1:${proxy.port}`) },
        });
        expect(results[0]?.ok).toBe(true);
        expect(proxy.log.httpConnectTargets).toContain(`127.0.0.1:${origin.port}`);
    });

    it("reuses one tunnel for four same-origin URLs at concurrency 1", async () => {
        const origin = track(await startPlainOrigin());
        const proxy = track(await startHttpConnectProxy({ kind: "open" }));
        const urls = [1, 2, 3, 4].map((n) => `${origin.url}?n=${n}`);
        const results = await crawl(urls, {
            concurrency: 1,
            fetchOptions: { proxy: { scheme: "http", host: "127.0.0.1", port: proxy.port } },
        });
        expect(results.map((r) => r.ok)).toEqual([true, true, true, true]);
        // Pinned observed behavior: one pooled tunnel serves all four requests.
        expect(proxy.log.httpConnectTargets).toHaveLength(1);
    });
});

describe("crawl() through an HTTP CONNECT proxy to a TLS origin", () => {
    it("verifies the origin chain against the trust anchor and sees only CONNECT at the proxy", async () => {
        const origin = track(await startTlsOrigin());
        const proxy = track(await startHttpConnectProxy({ kind: "open" }));
        const results = await crawl([origin.url], {
            fetchOptions: { proxy: { scheme: "http", host: "127.0.0.1", port: proxy.port } },
            tls: { trustAnchors: [origin.rootDer] },
        });
        expect(results[0]?.ok).toBe(true);
        expect(results[0]?.status).toBe(200);
        expect(proxy.log.httpConnectTargets).toContain(`localhost:${origin.port}`);
        // TLS terminates at the origin: the proxy only ever sees CONNECT, never a request path.
        expect(proxy.log.httpOtherRequestLines).toEqual([]);
    });
});

describe("crawl() through a Basic-auth HTTP CONNECT proxy", () => {
    const username = "crawl-user";
    const password = "crawl-pass";

    it("tunnels to 200 with the correct credentials", async () => {
        const origin = track(await startPlainOrigin());
        const proxy = track(await startHttpConnectProxy({ kind: "basic-auth", username, password }));
        const results = await crawl([origin.url], {
            fetchOptions: { proxy: parseProxyUrl(`http://${username}:${password}@127.0.0.1:${proxy.port}`) },
        });
        expect(results[0]?.ok).toBe(true);
        const expected = `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`;
        expect(proxy.log.httpAuthAttempts).toContainEqual({ authorization: expected, ok: true });
    });

    it("records ok:false naming the auth failure on a wrong password", async () => {
        const origin = track(await startPlainOrigin());
        const proxy = track(await startHttpConnectProxy({ kind: "basic-auth", username, password }));
        const results = await crawl([origin.url], {
            fetchOptions: { proxy: parseProxyUrl(`http://${username}:wrong@127.0.0.1:${proxy.port}`) },
        });
        expect(results[0]?.ok).toBe(false);
        expect(results[0]?.error).toMatch(/credentials|407/iu);
        expect(proxy.log.httpAuthAttempts.some((attempt) => !attempt.ok)).toBe(true);
    });

    it("records ok:false when no credentials are offered", async () => {
        const origin = track(await startPlainOrigin());
        const proxy = track(await startHttpConnectProxy({ kind: "basic-auth", username, password }));
        const results = await crawl([origin.url], {
            fetchOptions: { proxy: { scheme: "http", host: "127.0.0.1", port: proxy.port } },
        });
        expect(results[0]?.ok).toBe(false);
        expect(results[0]?.error).toMatch(/credentials|407/iu);
        expect(proxy.log.httpAuthAttempts).toContainEqual({ authorization: undefined, ok: false });
    });
});

describe("crawl() through SOCKS5 versus SOCKS5H", () => {
    it("socks5 sends the resolved IPv4 bytes of an IP-literal origin", async () => {
        const origin = track(await startPlainOrigin());
        const proxy = track(await startSocks5Proxy({ kind: "open" }));
        const results = await crawl([origin.url], {
            fetchOptions: { proxy: parseProxyUrl(`socks5://127.0.0.1:${proxy.port}`) },
        });
        expect(results[0]?.ok).toBe(true);
        expect(proxy.log.socksConnectTargets).toContainEqual({ atyp: 0x01, address: "127.0.0.1", port: origin.port });
    });

    it("socks5h sends the hostname verbatim as ATYP domain", async () => {
        const origin = track(await startPlainOrigin());
        const host = "localhost";
        const proxy = track(await startSocks5Proxy({ kind: "open" }));
        const results = await crawl([`http://${host}:${origin.port}/`], {
            fetchOptions: { proxy: parseProxyUrl(`socks5h://127.0.0.1:${proxy.port}`) },
        });
        expect(results[0]?.ok).toBe(true);
        expect(proxy.log.socksConnectTargets).toContainEqual({ atyp: 0x03, address: host, port: origin.port });
    });

    it("socks5 on an unresolvable hostname fails with the empty-answer error", async () => {
        const proxy = track(await startSocks5Proxy({ kind: "open" }));
        dnsControl.override = { lookup: () => Promise.resolve([]) };
        const results = await crawl(["http://nonexistent.test/"], {
            fetchOptions: { proxy: parseProxyUrl(`socks5://127.0.0.1:${proxy.port}`) },
        });
        expect(results[0]?.ok).toBe(false);
        // Pinned observed behavior: the empty-answer path names DNS but not socks5h;
        // the socks5h guidance only appears when the dns adapter itself is absent.
        expect(results[0]?.error).toContain("DNS returned no addresses");
    });
});

describe("crawl() through a SOCKS5 username/password proxy", () => {
    const username = "socks-user";
    const password = "socks-pass";

    it("tunnels to 200 with the correct credentials", async () => {
        const origin = track(await startPlainOrigin());
        const proxy = track(await startSocks5Proxy({ kind: "userpass", username, password }));
        const results = await crawl([origin.url], {
            fetchOptions: { proxy: parseProxyUrl(`socks5://${username}:${password}@127.0.0.1:${proxy.port}`) },
        });
        expect(results[0]?.ok).toBe(true);
        expect(proxy.log.socksAuthAttempts).toContainEqual({ username, password, ok: true });
    });

    it("records ok:false naming the auth failure on a wrong password", async () => {
        const origin = track(await startPlainOrigin());
        const proxy = track(await startSocks5Proxy({ kind: "userpass", username, password }));
        const results = await crawl([origin.url], {
            fetchOptions: { proxy: parseProxyUrl(`socks5://${username}:wrong@127.0.0.1:${proxy.port}`) },
        });
        expect(results[0]?.ok).toBe(false);
        expect(results[0]?.error).toMatch(/auth/iu);
        expect(proxy.log.socksAuthAttempts.some((attempt) => !attempt.ok)).toBe(true);
    });

    it("records ok:false when the proxy demands auth and none is configured", async () => {
        const origin = track(await startPlainOrigin());
        const proxy = track(await startSocks5Proxy({ kind: "userpass", username, password }));
        const results = await crawl([origin.url], {
            fetchOptions: { proxy: parseProxyUrl(`socks5://127.0.0.1:${proxy.port}`) },
        });
        expect(results[0]?.ok).toBe(false);
        expect(results[0]?.error).toMatch(/auth/iu);
    });
});

describe("crawl() proxy failure modes", () => {
    it("a closed proxy port fails the URL and leaves a good URL working", async () => {
        const origin = track(await startPlainOrigin());
        const closedPort = await reserveClosedPort();
        const bad = await crawl([origin.url], {
            fetchOptions: { proxy: { scheme: "http", host: "127.0.0.1", port: closedPort } },
        });
        expect(bad[0]?.ok).toBe(false);
        expect(bad[0]?.error?.length ?? 0).toBeGreaterThan(0);
        const proxy = track(await startHttpConnectProxy({ kind: "open" }));
        const good = await crawl([origin.url], {
            fetchOptions: { proxy: { scheme: "http", host: "127.0.0.1", port: proxy.port } },
        });
        expect(good[0]?.ok).toBe(true);
    });

    it("CONNECT 403 fails the refused target while a good URL in the same list succeeds", async () => {
        const origin = track(await startPlainOrigin());
        const refusedPort = await reserveClosedPort();
        const proxy = track(await startHttpConnectProxy({ kind: "reject", status: 403, port: refusedPort }));
        const results = await crawl([`http://127.0.0.1:${refusedPort}/`, origin.url], {
            fetchOptions: { proxy: { scheme: "http", host: "127.0.0.1", port: proxy.port } },
        });
        expect(results.map((r) => r.ok)).toEqual([false, true]);
        expect(results[0]?.error?.length ?? 0).toBeGreaterThan(0);
    });

    it("a garbage CONNECT reply fails the refused target while a good URL in the same list succeeds", async () => {
        const origin = track(await startPlainOrigin());
        const refusedPort = await reserveClosedPort();
        const proxy = track(await startHttpConnectProxy({ kind: "garbage", port: refusedPort }));
        const results = await crawl([`http://127.0.0.1:${refusedPort}/`, origin.url], {
            fetchOptions: { proxy: { scheme: "http", host: "127.0.0.1", port: proxy.port } },
        });
        expect(results.map((r) => r.ok)).toEqual([false, true]);
        expect(results[0]?.error?.length ?? 0).toBeGreaterThan(0);
    });

    it("a 200-then-close CONNECT fails the refused target while a good URL in the same list succeeds", async () => {
        const origin = track(await startPlainOrigin());
        const refusedPort = await reserveClosedPort();
        const proxy = track(await startHttpConnectProxy({ kind: "close-after-200", port: refusedPort }));
        const results = await crawl([`http://127.0.0.1:${refusedPort}/`, origin.url], {
            fetchOptions: { proxy: { scheme: "http", host: "127.0.0.1", port: proxy.port } },
        });
        expect(results.map((r) => r.ok)).toEqual([false, true]);
        expect(results[0]?.error?.length ?? 0).toBeGreaterThan(0);
    });

    it("a proxy that never replies times out on the refused target while a good URL in the same list succeeds", async () => {
        const origin = track(await startPlainOrigin());
        const refusedPort = await reserveClosedPort();
        const proxy = track(await startHttpConnectProxy({ kind: "never-reply", port: refusedPort }));
        const results = await crawl([`http://127.0.0.1:${refusedPort}/`, origin.url], {
            timeoutMs: 500,
            fetchOptions: { proxy: { scheme: "http", host: "127.0.0.1", port: proxy.port } },
        });
        expect(results.map((r) => r.ok)).toEqual([false, true]);
        expect(results[0]?.error?.toLowerCase()).toContain("timed out");
    });

    for (const rep of [1, 2, 5]) {
        it(`SOCKS REP ${rep} fails the refused target while a good URL in the same list succeeds`, async () => {
            const origin = track(await startPlainOrigin());
            const refusedPort = await reserveClosedPort();
            const proxy = track(await startSocks5Proxy({ kind: "reject", rep, port: refusedPort }));
            const results = await crawl([`http://127.0.0.1:${refusedPort}/`, origin.url], {
                fetchOptions: { proxy: { scheme: "socks5", host: "127.0.0.1", port: proxy.port } },
            });
            expect(results.map((r) => r.ok)).toEqual([false, true]);
            expect(results[0]?.error?.length ?? 0).toBeGreaterThan(0);
        });
    }

    it("a SOCKS proxy that closes on the greeting fails the URL and leaves a good URL working", async () => {
        const origin = track(await startPlainOrigin());
        const proxy = track(await startSocks5Proxy({ kind: "close-on-greeting" }));
        const bad = await crawl([origin.url], {
            fetchOptions: { proxy: { scheme: "socks5", host: "127.0.0.1", port: proxy.port } },
        });
        expect(bad[0]?.ok).toBe(false);
        expect(bad[0]?.error?.length ?? 0).toBeGreaterThan(0);
        const goodProxy = track(await startSocks5Proxy({ kind: "open" }));
        const good = await crawl([origin.url], {
            fetchOptions: { proxy: { scheme: "socks5", host: "127.0.0.1", port: goodProxy.port } },
        });
        expect(good[0]?.ok).toBe(true);
    });

    it("parseProxyUrl rejects an unsupported scheme with a typed ProxyConfigError before any crawl", () => {
        expect(() => parseProxyUrl("ftp://127.0.0.1:1")).toThrow(ProxyConfigError);
    });
});

describe("crawl() origin failures through a working proxy", () => {
    it("maps a closed origin port to ok:false via the proxy's 502", async () => {
        const closedPort = await reserveClosedPort();
        const origin = track(await startPlainOrigin());
        const proxy = track(await startHttpConnectProxy({ kind: "open" }));
        const results = await crawl([`http://127.0.0.1:${closedPort}/`, origin.url], {
            fetchOptions: { proxy: { scheme: "http", host: "127.0.0.1", port: proxy.port } },
        });
        expect(results.map((r) => r.ok)).toEqual([false, true]);
        expect(results[0]?.error?.length ?? 0).toBeGreaterThan(0);
    });

    it("maps an origin that kills the connection to ok:false", async () => {
        const failure = track(await startFailureOrigin());
        const origin = track(await startPlainOrigin());
        const proxy = track(await startHttpConnectProxy({ kind: "open" }));
        const results = await crawl([`${failure.url}kill`, origin.url], {
            fetchOptions: { proxy: { scheme: "http", host: "127.0.0.1", port: proxy.port } },
        });
        expect(results.map((r) => r.ok)).toEqual([false, true]);
        expect(results[0]?.error?.length ?? 0).toBeGreaterThan(0);
    });
});
