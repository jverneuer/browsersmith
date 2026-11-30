/**
 * Lazy-construction proofs for the wiring module (`src/wiring.ts`).
 *
 * The default `platform` is a forwarding view over a memoized instance
 * assembled on FIRST bundle access (replaceability audit 2026-11-16,
 * remediation item #7: module-load side effects defeat Workers/edge
 * tree-shaking). This file pins that contract:
 *
 *   - MECHANISM: every bundle is an accessor property (a getter). An eager
 *     `export const platform = createPlatform()` produces plain data
 *     properties — the presence of `get` accessors is directly observable
 *     and is what lets bundlers drop the assembly when nothing reads it.
 *   - MEMOIZATION: repeated reads return the identical bundle objects.
 *     `createPlatform()` builds FRESH wrapper objects on every call (e.g. a
 *     new `network` bundle per assembly), so identity across accesses is
 *     only possible if exactly ONE assembly ever happened — a per-access
 *     re-assembly would fail these comparisons.
 *   - FORWARDING: the getters resolve to the default Node adapters.
 *   - CREATECLIENT TIMING: importing the entry (`src/client.ts`) and calling
 *     nothing reads NO bundle; the first bundle access happens inside the
 *     createClient() call (when the default platform reaches the stack) —
 *     and a caller-supplied platform bypasses the default view entirely.
 *
 * (Construction-counting via `vi.mock` of the local platform module is not
 * available here: this vitest setup only applies module mocks to node:
 * builtins and externalized packages, not local source files. Wrapper
 * identity gives the same single-assembly guarantee without it; the
 * event-provider lazy singleton — whose deferred work IS countable via a
 * node:events mock — is proven in event-provider-lazy.test.ts.)
 */

import { describe, expect, it, vi, afterEach } from "vitest";

/**
 * Count READS of the Node root store (`node:tls` `rootCertificates`) by
 * replacing the module namespace property with a counting getter. The spread
 * below copies the real namespace once (on the UNMOCKED module), so factory
 * time itself is never counted; only the adapter's accesses through the
 * mocked namespace hit the getter. This is the same getter-spy technique the
 * createClient timing proofs use on the platform bundles, applied to the one
 * deferred read the trust-anchors adapter performs.
 */
const rootStoreReads = vi.hoisted(() => ({ count: 0 }));

vi.mock("node:tls", async (importOriginal) => {
    const actual = await importOriginal<typeof import("node:tls")>();
    return {
        ...actual,
        get rootCertificates() {
            rootStoreReads.count += 1;
            return actual.rootCertificates;
        },
    };
});

import {
    createPlatform,
    defaultTlsHandshakeEngine,
    nodeCompression,
    nodeCryptoProvider,
    nodeDns,
    nodeEventProvider,
    nodeNet,
    nodeTime,
    nodeUdp,
    noOpTelemetry,
    platform,
    systemTrustAnchors,
} from "../src/wiring.js";

describe("wiring — lazy default platform", () => {
    it("exposes every bundle as a getter (the lazy mechanism, not a data property)", () => {
        for (const bundle of ["network", "crypto", "compression", "events", "telemetry", "time", "trust"] as const) {
            const descriptor = Object.getOwnPropertyDescriptor(platform, bundle);
            expect(descriptor, `platform.${bundle} must exist`).toBeDefined();
            expect(typeof descriptor?.get, `platform.${bundle} must be an accessor`).toBe("function");
            expect(descriptor?.set, `platform.${bundle} must stay read-only`).toBeUndefined();
        }
    });

    it("repeated reads return the identical bundle objects (single memoized assembly)", () => {
        expect(platform.network).toBe(platform.network);
        expect(platform.crypto).toBe(platform.crypto);
        expect(platform.compression).toBe(platform.compression);
        expect(platform.events).toBe(platform.events);
        expect(platform.telemetry).toBe(platform.telemetry);
        expect(platform.time).toBe(platform.time);
        expect(platform.trust).toBe(platform.trust);
    });

    it("the getters forward to the default Node adapters", () => {
        expect(platform.network?.tcp).toBe(nodeNet);
        expect(platform.network?.dns).toBe(nodeDns);
        expect(platform.network?.udp).toBe(nodeUdp);
        expect(platform.crypto?.provider).toBe(nodeCryptoProvider);
        expect(platform.compression).toBe(nodeCompression);
        expect(platform.events).toBe(nodeEventProvider);
        expect(platform.telemetry).toBe(noOpTelemetry);
        expect(platform.time).toBe(nodeTime);
        // The trust bundle forwards too — asserted on the function REFERENCE,
        // deliberately without calling rootStore() here: the store-read count
        // must stay untouched for the defers proofs below.
        expect(platform.trust.rootStore).toBe(systemTrustAnchors);
    });

    it("bundle reads are stable across accesses (same object back)", () => {
        expect(platform.time).toBe(platform.time);
    });
});

describe("wiring — default TLS handshake engine", () => {
    it("defaultTlsHandshakeEngine is memoized (single shared instance)", () => {
        expect(defaultTlsHandshakeEngine()).toBe(defaultTlsHandshakeEngine());
    });
});

/** The bundles whose getters count accesses in the createClient timing proofs. */
const LAZY_BUNDLES = [
    "network",
    "crypto",
    "compression",
    "events",
    "telemetry",
    "time",
    "trust",
] as const;

type LazyBundle = (typeof LAZY_BUNDLES)[number];

/**
 * Replace one bundle getter with a counting pass-through: the mock delegates
 * to the original lazy getter, so assembly behavior is unchanged and only the
 * ACCESS TIMING is recorded. `src/client.ts` must not be imported statically
 * in this file — the timing proofs need its first evaluation (and its import
 * of this instrumented `platform` view) to happen inside the test.
 */
function countBundleReads(bundle: LazyBundle): ReturnType<typeof vi.spyOn> {
    const lazyGetter = Object.getOwnPropertyDescriptor(platform, bundle)?.get;
    if (lazyGetter === undefined) {
        throw new Error(`platform.${bundle} lost its lazy getter`);
    }
    return vi.spyOn(platform, bundle, "get").mockImplementation(() => lazyGetter.call(platform));
}

function totalReads(spies: ReturnType<typeof countBundleReads>[]): number {
    return spies.reduce((sum, spy) => sum + spy.mock.calls.length, 0);
}

describe("wiring — createClient defers default-platform assembly", () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it("importing the entry assembles nothing; createClient() makes the first bundle access", async () => {
        // Instrument BEFORE the entry is evaluated, so an import-time assembly
        // (e.g. a module-scope createPlatform() or an eagerly-destructured
        // bundle added to src/client.ts) would be counted here.
        const spies = LAZY_BUNDLES.map(countBundleReads);
        // First evaluation of src/client.js in this module registry: its
        // import of wiring.js is a registry hit on the SAME instrumented view.
        const entry = await import("../src/client.js");
        expect(totalReads(spies), "importing the entry must not read any platform bundle").toBe(0);

        entry.createClient();
        expect(
            totalReads(spies),
            "creating a client must reach the default platform (fetch resolves events/net/time from it)",
        ).toBeGreaterThan(0);
        const eventsIndex = LAZY_BUNDLES.indexOf("events");
        expect(
            spies[eventsIndex]!.mock.calls.length,
            "fetch has no EventProvider fallback — the events bundle must be read",
        ).toBeGreaterThan(0);
    });

    it("a caller-supplied platform bypasses the default view entirely (zero bundle reads)", async () => {
        const spies = LAZY_BUNDLES.map(countBundleReads);
        const { createClient } = await import("../src/client.js");
        const mine = createPlatform();
        createClient({ platform: mine });
        expect(
            totalReads(spies),
            "with a caller platform, createClient must not touch the default view",
        ).toBe(0);
    });
});

describe("wiring — systemTrustAnchors defers the Node root store", () => {
    /**
     * The same laziness contract as the platform view, for the other deferred
     * read the wiring surface exports: `systemTrustAnchors()` (the
     * `node:tls`/`node:fs` root-store adapter). Importing ANY entry must not
     * touch `rootCertificates`; the FIRST default use performs the read
     * exactly once; later calls neither re-read nor reconvert (memoized).
     */
    it("import reads nothing; the first default use reads the store exactly once; later calls do not re-read", async () => {
        // Fresh module registry so the adapter's memoization starts cold —
        // earlier proofs in this file build clients through the default
        // platform, which under the verifying default has already read the
        // store. Measured from here: importing adds no read, the first default
        // client use performs exactly one, and memoization holds after it.
        vi.resetModules();
        const beforeImport = rootStoreReads.count;
        // An import-time store read (an eagerly-destructured rootCertificates
        // or a top-level conversion) would be counted here.
        const entry = await import("../src/index.js");
        expect(rootStoreReads.count, "importing the entry must not read the root store").toBe(beforeImport);

        // A client built under the default policy resolves its anchors from
        // platform.trust.rootStore() — the first such use reads the store.
        entry.createClient();
        expect(rootStoreReads.count, "the first default use must read the root store exactly once").toBe(beforeImport + 1);
        entry.createClient();
        expect(rootStoreReads.count, "memoization must not re-read on a second default use").toBe(beforeImport + 1);

        const anchors = entry.systemTrustAnchors();
        expect(anchors.length).toBeGreaterThan(0);
        expect(entry.systemTrustAnchors()).toBe(anchors);
        expect(rootStoreReads.count, "the memoized adapter must not re-read the root store").toBe(beforeImport + 1);
    });

    it("the platform's trust bundle rides the memoized adapter: reading it, and calling rootStore(), reads the store no further", () => {
        // Runs AFTER the test above memoized the store (count = 1). Assembling
        // the platform (the trust getter forwards to createPlatform()) must
        // not read `rootCertificates` — the bundle holds the adapter
        // REFERENCE until first use — and rootStore() must hit the memoized
        // array, not the Node store a second time.
        const readsBefore = rootStoreReads.count;
        const bundle = platform.trust;
        expect(rootStoreReads.count).toBe(readsBefore);
        const store = bundle.rootStore();
        expect(store.length).toBeGreaterThan(0);
        expect(store).toBe(systemTrustAnchors());
        expect(rootStoreReads.count, "the platform slot must ride the memoized store").toBe(readsBefore);
    });
});
