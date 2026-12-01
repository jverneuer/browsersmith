/**
 * crawl() direct DNS failure (WP-D checklist 8).
 *
 * The only mock is `src/wiring.js`: `platform` is replaced by a real
 * `createPlatform({ network: { dns } })` whose resolver answers no addresses,
 * while `createPlatform` and `defaultTlsHandshakeEngine` come from the original
 * module. crawl() threads that platform into its client, so the fetch dial
 * consults the mocked resolver.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import type { DnsResolver, IPAddress } from "@browsercore/contracts";
import { crawl } from "../src/crawl.js";

const dnsMock = vi.hoisted(() => ({
    lookup: vi.fn<(hostname: string, family: 4 | 6) => Promise<readonly IPAddress[]>>(
        () => Promise.resolve([]),
    ),
}));

vi.mock("../src/wiring.js", async (importOriginal) => {
    const actual = await importOriginal<typeof import("../src/wiring.js")>();
    const resolver: DnsResolver = { lookup: dnsMock.lookup };
    return {
        ...actual,
        platform: actual.createPlatform({ network: { dns: resolver } }),
    };
});

describe("crawl() direct DNS failure", () => {
    afterEach(() => {
        dnsMock.lookup.mockClear();
    });

    it("records ok:false naming DNS and consults the injected resolver with the hostname", async () => {
        const results = await crawl(["https://nonexistent.test/"]);
        expect(results[0]?.ok).toBe(false);
        expect(results[0]?.error?.toLowerCase()).toContain("dns");
        const consulted = dnsMock.lookup.mock.calls.some(([hostname]) => hostname === "nonexistent.test");
        expect(consulted).toBe(true);
    });
});
