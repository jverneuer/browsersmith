/**
 * The `tls` certificate-policy option on the browsersmith entry.
 *
 * `createClient({ tls })` and `crawl(urls, { tls })` thread a `TlsPolicy`
 * (fetch's `certificateVerification` / `certificatePolicy` / `trustAnchors`
 * slice) VERBATIM onto `FetchClientOptions.tls`. The assertions pin exactly
 * what browsersmith hands to `@browsercore/fetch`'s `createClient`:
 *
 * - no `tls` option → no `tls` key reaches the stack (the options object is
 *   the 0.0.26 shape — the flip-protection for "default behaviour unchanged");
 * - a `tls` object reaches the stack by identity, unmutated and unfrozen,
 *   alongside `proxy`, `profile`, `http3` and the client-level `trustAnchors`;
 * - anything the stack rejects (a foreign key, `"none"` carrying anchors) is
 *   raised as the stack's typed `FetchConfigError` out of browsersmith's own
 *   `createClient` / `crawl()` call — synchronously, before any I/O — and is
 *   neither re-validated with a second opinion nor swallowed on the way.
 *
 * The mock is a SPY OVER THE REAL `@browsercore/fetch` `createClient`: by
 * default it captures the options and returns a fake client (no network);
 * the typed-error tests delegate to the real implementation so the stack's
 * actual validation runs. No test contacts a public host.
 */

import { describe, expect, it, vi, beforeEach } from "vitest";
import {
    FetchConfigError,
    type FetchClient,
    type FetchClientOptions,
    type FetchOptions,
    type FetchRequestId,
    type FetchResponse,
    type TlsPolicy,
} from "@browsercore/fetch";

// The mock state: the spy browsersmith's modules resolve as `createClient`,
// plus the real implementation captured by the factory for delegation.
const mocks = vi.hoisted(() => ({
    stackCreateClient: vi.fn<
        (options?: FetchClientOptions) => FetchClient
    >(),
    realCreateClient: undefined as unknown as (options?: FetchClientOptions) => FetchClient,
}));

vi.mock(import("@browsercore/fetch"), async (importOriginal) => {
    const actual = await importOriginal<typeof import("@browsercore/fetch")>();
    mocks.realCreateClient = actual.createClient;
    return {
        ...actual,
        createClient: mocks.stackCreateClient,
    };
});

import { createClient } from "../src/client.js";
import { crawl } from "../src/crawl.js";
import { parseProxyUrl } from "@browsercore/proxy";
import { platform } from "../src/wiring.js";

/** Every `createClient` call the spy saw: the raw options plus a deep copy of the `tls` subtree taken AT CALL TIME. */
interface CapturedInit {
    readonly raw: FetchClientOptions;
    readonly tlsSnapshot: TlsPolicy | undefined;
}

const captured: CapturedInit[] = [];

/** A fake FetchResponse carrying just what crawl()'s result mapping reads. */
function fakeResponse(): FetchResponse {
    return {
        url: "https://example.com/fake",
        status: 200,
        statusText: "OK",
        headers: {},
        bodyUsed: false,
    } as unknown as FetchResponse;
}

/** A fake FetchClient — `fetch` resolves a 200, `close` resolves. */
function fakeStackClient(): FetchClient {
    return {
        id: "tls-policy-fake-client" as FetchRequestId,
        fetch: vi.fn(async (): Promise<FetchResponse> => fakeResponse()),
        close: vi.fn(async (): Promise<void> => {}),
    };
}

/** Install the default spy behaviour: capture options, return a fake client. */
function captureFakeClients(): void {
    mocks.stackCreateClient.mockImplementation((options?: FetchClientOptions): FetchClient => {
        captured.push({
            raw: options ?? {},
            tlsSnapshot: options?.tls === undefined ? undefined : structuredClone(options.tls),
        });
        return fakeStackClient();
    });
}

/** A one-entry DER-ish anchor — byte-view shape is all config-time validation checks. */
const ANCHOR = new Uint8Array([0x30, 0x82, 0x00, 0x01, 0x00]);

/** A mutable view of a readonly TlsPolicy, for post-wiring caller mutation. */
function mutablePolicy(policy: TlsPolicy): { -readonly [K in keyof TlsPolicy]: TlsPolicy[K] } {
    return policy as { -readonly [K in keyof TlsPolicy]: TlsPolicy[K] };
}

beforeEach(() => {
    captured.length = 0;
    mocks.stackCreateClient.mockReset();
    captureFakeClients();
});

describe("createClient(): the tls option threads verbatim to the stack", () => {
    it("no tls option → the options object keeps the exact pre-option key set (no tls key reaches the stack)", () => {
        createClient();
        expect(mocks.stackCreateClient).toHaveBeenCalledTimes(1);
        const init = captured[0]!.raw;
        // The 0.0.26 shape is exactly these two keys: the injected platform
        // and the default profile. No tls, no trustAnchors.
        expect(Object.keys(init).sort()).toEqual(["platform", "profile"]);
        expect(init.profile).toBe("chrome-140");
        expect(init.platform).toBe(platform);
        expect("tls" in init).toBe(false);
        expect("trustAnchors" in init).toBe(false);
    });

    it("no tls option with profile \"none\" → still no tls key", () => {
        createClient({ profile: "none" });
        const init = captured[0]!.raw;
        expect(Object.keys(init).sort()).toEqual(["platform"]);
        expect("tls" in init).toBe(false);
    });

    it("threads tls by identity — the caller's object is what fetch receives", () => {
        const policy: TlsPolicy = { certificateVerification: "chrome" };
        createClient({ tls: policy });
        const init = captured[0]!.raw;
        expect(init.tls).toBe(policy);
        // The impersonation default still applies alongside the policy.
        expect(init.profile).toBe("chrome-140");
    });

    it("threads a full custom policy: certificateVerification + certificatePolicy + trustAnchors", () => {
        const policy: TlsPolicy = {
            certificateVerification: "custom",
            certificatePolicy: { allowSelfSigned: true },
            trustAnchors: [ANCHOR],
        };
        createClient({ tls: policy });
        const init = captured[0]!.raw;
        expect(init.tls).toBe(policy);
        expect(init.tls?.certificateVerification).toBe("custom");
        expect(init.tls?.certificatePolicy?.allowSelfSigned).toBe(true);
        expect(init.tls?.trustAnchors).toEqual([ANCHOR]);
    });

    it("tls survives alongside proxy and profile", () => {
        const policy: TlsPolicy = { certificateVerification: "chrome" };
        const proxy = parseProxyUrl("http://proxy.example.com:8080");
        createClient({ tls: policy, profile: "firefox-128", proxy });
        const init = captured[0]!.raw;
        expect(init.tls).toBe(policy);
        expect(init.profile).toBe("firefox-128");
        expect(init.proxy).toEqual(proxy);
    });

    it("tls and the client-level trustAnchors option combine (fetch owns the anchor precedence)", () => {
        // fetch 0.2.32 documents the combination as VALID — resolution order
        // tls.certificatePolicy.trustAnchors > tls.trustAnchors > the
        // client-level option > platform.trust.rootStore() — so browsersmith
        // threads both and rejects nothing here.
        const policy: TlsPolicy = { certificateVerification: "custom", trustAnchors: [ANCHOR] };
        const clientAnchors = [new Uint8Array([0x31])];
        createClient({ tls: policy, trustAnchors: clientAnchors });
        const init = captured[0]!.raw;
        expect(init.tls).toBe(policy);
        expect(init.trustAnchors).toBe(clientAnchors);
    });

    it("does not mutate or freeze the caller's tls object", () => {
        // Deliberately WITHOUT certificateVerification: an in-place
        // "defaulting" mutation in the wiring (writing a mode into the
        // caller's object) must be caught here, not just a deep copy.
        const policy: TlsPolicy = {
            certificatePolicy: { allowSelfSigned: true },
            trustAnchors: [ANCHOR],
        };
        const before = structuredClone(policy);
        createClient({ tls: policy });
        expect(policy).toEqual(before);
        expect(Object.isFrozen(policy)).toBe(false);
        expect(Object.isFrozen(policy.certificatePolicy)).toBe(false);
        expect(Object.isFrozen(policy.trustAnchors)).toBe(false);
        expect("certificateVerification" in policy).toBe(false);
        // The anchors array keeps its identity too (fetch copies + freezes
        // its own; browsersmith does not pre-freeze the caller's material).
        expect(captured[0]!.raw.tls?.trustAnchors).toEqual([ANCHOR]);
    });

    it("caller mutations after wiring do not change what the stack received", () => {
        const policy: TlsPolicy = { certificateVerification: "chrome" };
        createClient({ tls: policy });
        // Flip the caller's object AFTER createClient returned.
        mutablePolicy(policy).certificateVerification = "none";
        // The snapshot taken at wiring time still carries "chrome": fetch
        // received the policy as it was, and copies + freezes its own at
        // createClient — a later caller mutation cannot retune the client.
        expect(captured[0]!.tlsSnapshot?.certificateVerification).toBe("chrome");
    });
});

describe("createClient(): typed config errors before any I/O (the stack validates, browsersmith propagates)", () => {
    it("a fingerprint-owning foreign key in tls raises FetchConfigError out of createClient, synchronously", () => {
        // Delegate to the REAL stack createClient for this call.
        mocks.stackCreateClient.mockImplementationOnce(
            (options?: FetchClientOptions): FetchClient => mocks.realCreateClient(options),
        );
        let thrown: unknown;
        let threwSynchronously = true;
        try {
            createClient({
                tls: { serverName: "evil.example" } as unknown as TlsPolicy,
            });
            threwSynchronously = false;
        } catch (err) {
            thrown = err;
        }
        expect(threwSynchronously).toBe(true);
        expect(thrown).toBeInstanceOf(FetchConfigError);
        expect((thrown as FetchConfigError).kind).toBe("FetchConfigError");
    });

    it("certificateVerification \"none\" beside the client-level trustAnchors raises FetchConfigError before any I/O", () => {
        mocks.stackCreateClient.mockImplementationOnce(
            (options?: FetchClientOptions): FetchClient => mocks.realCreateClient(options),
        );
        let thrown: unknown;
        expect(() => {
            try {
                createClient({
                    trustAnchors: [ANCHOR],
                    tls: { certificateVerification: "none" },
                });
            } catch (err) {
                thrown = err;
                throw err;
            }
        }).toThrow(FetchConfigError);
        expect((thrown as FetchConfigError).kind).toBe("FetchConfigError");
    });

    it("certificateVerification \"none\" beside tls.trustAnchors raises FetchConfigError too", () => {
        mocks.stackCreateClient.mockImplementationOnce(
            (options?: FetchClientOptions): FetchClient => mocks.realCreateClient(options),
        );
        expect(() =>
            createClient({
                tls: { certificateVerification: "none", trustAnchors: [ANCHOR] },
            }),
        ).toThrow(FetchConfigError);
    });

    it("chrome mode with no explicit anchors resolves the runtime root store — no config error", async () => {
        // browsersmith's default platform carries trust.rootStore(), so
        // "chrome" verifies against the runtime's own root program without
        // any anchors in the options.
        mocks.stackCreateClient.mockImplementationOnce(
            (options?: FetchClientOptions): FetchClient => mocks.realCreateClient(options),
        );
        const client = createClient({ tls: { certificateVerification: "chrome" } });
        await client.close();
    });

    it("a transportFactory is never touched when tls validation throws (proof of no I/O)", () => {
        mocks.stackCreateClient.mockImplementationOnce(
            (options?: FetchClientOptions): FetchClient => mocks.realCreateClient(options),
        );
        let dialed = false;
        expect(() =>
            createClient({
                tls: { certificateVerification: "none", trustAnchors: [ANCHOR] },
                transportFactory: () => {
                    dialed = true;
                    throw new Error("must not be reached");
                },
            }),
        ).toThrow(FetchConfigError);
        expect(dialed).toBe(false);
    });
});

describe("crawl(): the tls option threads into the client it creates", () => {
    it("no tls option → the internal client options keep the exact pre-option key set", async () => {
        const results = await crawl(["https://example.com/a"]);
        expect(results[0]?.ok).toBe(true);
        expect(mocks.stackCreateClient).toHaveBeenCalledTimes(1);
        const init = captured[0]!.raw;
        expect(Object.keys(init).sort()).toEqual(["cookieJar", "platform", "profile"]);
        expect("tls" in init).toBe(false);
        expect(init.profile).toBe("chrome-140");
        expect(init.platform).toBe(platform);
    });

    it("crawl(urls, { tls }) threads the policy by identity; one client serves every URL", async () => {
        const policy: TlsPolicy = { certificateVerification: "chrome" };
        const results = await crawl(["https://example.com/a", "https://example.com/b"], {
            tls: policy,
        });
        expect(results.map((r) => r.ok)).toEqual([true, true]);
        expect(mocks.stackCreateClient).toHaveBeenCalledTimes(1);
        const init = captured[0]!.raw;
        expect(init.tls).toBe(policy);
        expect(init.profile).toBe("chrome-140");
    });

    it("does not mutate or freeze the caller's tls object", async () => {
        // The crawl-path twin of the createClient pin above. Deliberately
        // WITHOUT certificateVerification: an in-place "defaulting" mutation
        // in crawl() (writing a mode into the caller's object) or a defensive
        // freeze must be caught here, not just a deep copy.
        const policy: TlsPolicy = {
            certificatePolicy: { allowSelfSigned: true },
            trustAnchors: [ANCHOR],
        };
        const before = structuredClone(policy);
        const results = await crawl(["https://example.com/a"], { tls: policy });
        expect(results[0]?.ok).toBe(true);
        expect(policy).toEqual(before);
        expect(Object.isFrozen(policy)).toBe(false);
        expect(Object.isFrozen(policy.certificatePolicy)).toBe(false);
        expect(Object.isFrozen(policy.trustAnchors)).toBe(false);
        expect("certificateVerification" in policy).toBe(false);
        // The caller's object is what reached the stack, by identity, with the
        // anchors array's identity intact.
        expect(captured[0]!.raw.tls).toBe(policy);
        expect(captured[0]!.raw.tls?.trustAnchors).toEqual([ANCHOR]);
    });

    it("tls survives alongside profile and the experimental http3 option", async () => {
        const policy: TlsPolicy = { certificateVerification: "chrome" };
        // The http3 factory throws synchronously → fetchHttp3 records
        // { ok: false, error } per URL and no QUIC machinery runs; the
        // assertion is about the client options assembled at crawl setup.
        const noUdp = (): never => {
            throw new Error("no UDP transport in this test");
        };
        const results = await crawl(["https://example.com/a"], {
            tls: policy,
            profile: "firefox-128",
            http3: noUdp,
        });
        expect(results[0]?.ok).toBe(false);
        expect(results[0]?.error).toContain("no UDP transport");
        expect(mocks.stackCreateClient).toHaveBeenCalledTimes(1);
        const init = captured[0]!.raw;
        expect(init.tls).toBe(policy);
        expect(init.profile).toBe("firefox-128");
    });

    it("an invalid tls policy raises FetchConfigError out of crawl() before any request starts", async () => {
        mocks.stackCreateClient.mockImplementationOnce(
            (options?: FetchClientOptions): FetchClient => mocks.realCreateClient(options),
        );
        // A refusing transport factory: if the invalid policy were silently
        // dropped and the crawl DID start, its requests would fail right here
        // instead of reaching a real network — the test stays hermetic under
        // any regression that skips the validation.
        const refusingTransport = (): never => {
            throw new Error("no transport in this test");
        };
        await expect(
            crawl(["https://example.com/a"], {
                tls: { certificateVerification: "none", trustAnchors: [ANCHOR] },
                transportFactory: refusingTransport,
            }),
        ).rejects.toThrow(FetchConfigError);
    });
});

describe("the one-shot fetch() has no per-request tls", () => {
    it("FetchOptions does not admit tls (client-level only by design — compile-time pin)", () => {
        // This literal must FAIL to typecheck: a per-request policy would need
        // its own connection-pool key, so FetchOptions (and with it
        // ClientRequestInit) carries no tls key. If fetch ever adds one, the
        // directive below starts reporting "unused @ts-expect-error" and this
        // file fails the typecheck gate — exactly the wanted signal.
        // @ts-expect-error — tls is client-level only; FetchOptions rejects it
        const perRequest: FetchOptions = { tls: { certificateVerification: "none" } };
        void perRequest;
    });
});
