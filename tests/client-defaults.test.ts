/**
 * The impersonation default on the browsersmith entry.
 *
 * Raw @browsercore/fetch is opt-in; browsersmith flips that. The wrapper is
 * tested against a mocked stack client so these assertions pin exactly what
 * we hand to @browsercore/fetch: chrome-140 when nothing is picked, the
 * picked profile when one is, and NO profile key at all for "none" (an
 * explicit `profile: undefined` is forbidden under exactOptionalPropertyTypes).
 */

import { describe, expect, it, vi, beforeEach } from "vitest";
import type {
    FetchClient,
    FetchClientOptions,
    FetchOptions,
    FetchResponse,
} from "@browsercore/fetch";
import type { Platform } from "../src/platform/index.js";

// Mocks carry the REAL @browsercore/fetch signatures they stand in for, so
// `mock.calls` entries expose their argument types to the assertions below.
// Neither mock needs an implementation: no test consumes a return value —
// they only pin the arguments browsersmith hands to the stack.
const mocks = vi.hoisted(() => ({
    stackCreateClient: vi.fn<(options?: FetchClientOptions) => FetchClient>(),
    stackFetch: vi.fn<
        (input: string, options?: FetchOptions, platform?: Platform) => Promise<FetchResponse>
    >(),
}));

vi.mock("@browsercore/fetch", () => ({
    createClient: mocks.stackCreateClient,
    fetch: mocks.stackFetch,
}));

import {
    createClient,
    fetch,
    resolveProfile,
    DEFAULT_PROFILE,
    NO_IMPERSONATION,
    type ClientInit,
} from "../src/client.js";
import { fetch as stackFetch } from "@browsercore/fetch";
import { createPlatform, platform } from "../src/wiring.js";

beforeEach(() => {
    mocks.stackCreateClient.mockClear();
    mocks.stackFetch.mockClear();
});

describe("resolveProfile", () => {
    it("defaults to chrome-140", () => {
        expect(resolveProfile()).toBe("chrome-140");
        expect(DEFAULT_PROFILE).toBe("chrome-140");
    });

    it("passes a picked profile through", () => {
        expect(resolveProfile("firefox-128")).toBe("firefox-128");
    });

    it("maps the none sentinel to undefined (no impersonation)", () => {
        expect(resolveProfile("none")).toBeUndefined();
        expect(NO_IMPERSONATION).toBe("none");
    });
});

describe("createClient default", () => {
    it("injects chrome-140 when no profile is given", () => {
        createClient();
        expect(mocks.stackCreateClient).toHaveBeenCalledTimes(1);
        const init = mocks.stackCreateClient.mock.calls[0]![0]!;
        expect(init.profile).toBe("chrome-140");
    });

    it("honors a picked profile", () => {
        createClient({ profile: "firefox-128" });
        expect(mocks.stackCreateClient.mock.calls[0]![0]!.profile).toBe("firefox-128");
    });

    it("omits the profile key entirely for \"none\"", () => {
        createClient({ profile: "none" });
        const init = mocks.stackCreateClient.mock.calls[0]![0]!;
        expect("profile" in init).toBe(false);
    });

    it("forwards the rest of the options untouched", () => {
        const jar = { getCookies: () => [] } as unknown as never;
        createClient({ cookieJar: jar, timeoutMs: 1234 });
        const init = mocks.stackCreateClient.mock.calls[0]![0]!;
        expect(init.cookieJar).toBe(jar);
        expect(init.timeoutMs).toBe(1234);
    });

    it("injects the default wiring platform when no platform is given", () => {
        // @browsercore/fetch has no EventProvider fallback: the platform it
        // receives must be browsersmith's lazy wiring view (the same object
        // one-shot fetch() injects), or the stack would reject the client.
        createClient();
        const init = mocks.stackCreateClient.mock.calls[0]![0]!;
        expect(init.platform).toBe(platform);
    });

    it("uses a caller-supplied platform untouched (identity, not a copy)", () => {
        const mine = createPlatform();
        createClient({ platform: mine });
        const init = mocks.stackCreateClient.mock.calls[0]![0]!;
        expect(init.platform).toBe(mine);
    });
});

describe("certificate verification passthrough", () => {
    it("the ClientInit type exposes trustAnchors and retryOnStaleConnection (compile-time surface)", () => {
        // Typechecked by tsconfig.test.json: both options come from fetch's
        // FetchClientOptions through `Omit<FetchClientOptions, "profile">`,
        // so a browsersmith consumer can pass them without an import from
        // @browsercore/fetch.
        const init: ClientInit = { trustAnchors: [new Uint8Array([0x30])], retryOnStaleConnection: true };
        expect(init.trustAnchors).toHaveLength(1);
        expect(init.retryOnStaleConnection).toBe(true);
    });

    it("forwards trustAnchors to the stack client unchanged (same array identity)", () => {
        const anchors = [new Uint8Array([1, 2, 3]), new Uint8Array([4, 5, 6])];
        createClient({ trustAnchors: anchors });
        const init = mocks.stackCreateClient.mock.calls[0]![0]!;
        // Identity, not a copy: what the caller derived (e.g. systemTrustAnchors()
        // or pemToDer output) is exactly what fetch receives; the stack
        // copies + freezes it at createClient.
        expect(init.trustAnchors).toBe(anchors);
        // The default profile still applies alongside the passthrough option.
        expect(init.profile).toBe("chrome-140");
    });

    it("forwards retryOnStaleConnection to the stack client unchanged", () => {
        createClient({ retryOnStaleConnection: false });
        const init = mocks.stackCreateClient.mock.calls[0]![0]!;
        expect(init.retryOnStaleConnection).toBe(false);
    });

    it("the one-shot fetch() passes per-request options but has NO per-request trustAnchors (client-level only by design)", () => {
        // fetch 0.2.29 deliberately scopes trustAnchors to createClient — a
        // per-request override would need its own connection-pool key — so
        // FetchOptions (and therefore ClientRequestInit) does not admit the
        // key at all; the docs must say the same. Here we pin the passthrough
        // of the stale-connection option that IS per-request.
        fetch("https://example.com/", { retryOnStaleConnection: false });
        const opts = mocks.stackFetch.mock.calls[0]![1]!;
        expect(opts.retryOnStaleConnection).toBe(false);
    });
});

describe("one-shot fetch default", () => {
    it("injects chrome-140 and the wiring platform", () => {
        fetch("https://example.com/");
        expect(stackFetch).toHaveBeenCalledTimes(1);
        const [url, opts, plat] = mocks.stackFetch.mock.calls[0]!;
        expect(url).toBe("https://example.com/");
        expect(opts!.profile).toBe("chrome-140");
        expect(plat).toBe(platform);
    });

    it("drops the profile for \"none\"", async () => {
        await fetch("https://example.com/", { profile: "none" });
        const opts = mocks.stackFetch.mock.calls[0]![1]!;
        expect("profile" in opts).toBe(false);
    });
});
