/**
 * Tests for the platform's `trust` bundle (`createPlatform().trust.rootStore()`).
 *
 * The bundle hands out the runtime's root store — the SAME memoized, frozen
 * DER array the `systemTrustAnchors()` Node adapter serves (the platform slot
 * reuses the adapter; it never re-implements the read). Proofs:
 *
 *   - DEFAULT: at least one entry, every entry parses as a real X.509
 *     certificate (the DER parser of @browsercore/tls), the array is the
 *     frozen memoized one — asserted structurally, with no expectation on the
 *     runtime store's composition (any root set with ≥ 1 root passes).
 *   - OVERRIDE: the options slot replaces the store wholesale (identity, not
 *     a merge) and never consults the Node adapter.
 *   - NODE_EXTRA_CA_CERTS: fresh module instances (the adapter memoizes at
 *     module scope) prove the platform slot sees the same env-file additions
 *     the adapter appends — the identical array object back.
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseCertificate, pemToDer } from "@browsercore/tls";
import { rootCertificates } from "node:tls";
import { createPlatform } from "../../src/platform/index.js";
import { systemTrustAnchors } from "../../src/platform/network/node/index.js";

/**
 * Count READS of the Node root store (`node:tls` `rootCertificates`) by
 * replacing the module namespace property with a counting getter — the same
 * spy technique as tests/wiring-lazy.test.ts. The counter lets the override
 * proofs show the Node adapter is never consulted when the options slot
 * replaces the store.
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

/** The committed throwaway certificate fixtures (see their generate.sh). */
function readFixture(name: string): string {
    return readFileSync(new URL(`../fixtures/tls-chains/${name}`, import.meta.url), "utf8");
}

const FIXTURE_ROOT_DER = pemToDer(readFixture("root.pem"));
const OTHER_ROOT_DER = pemToDer(readFixture("other-root.pem"));

describe("platform trust — the default bundle", () => {
    it("hands out a non-empty store whose every entry parses as a certificate", () => {
        const store = createPlatform().trust.rootStore();
        // Hermetic by construction: ANY runtime store with at least one root
        // passes — nothing here pins which roots the store contains.
        expect(store.length).toBeGreaterThan(0);
        const seenBuffers = new Set<ArrayBufferLike>();
        for (const der of store) {
            expect(der).toBeInstanceOf(Uint8Array);
            expect(der.length).toBeGreaterThan(0);
            // Each entry is its OWN buffer (never a view into a shared
            // bundle — one entry's mutation must not corrupt another).
            expect(seenBuffers.has(der.buffer)).toBe(false);
            seenBuffers.add(der.buffer);
            // A DER X.509 parse is the "this is a certificate, not conversion
            // garbage" check; the parse RESULT is not asserted further.
            parseCertificate(der);
        }
    });

    it("returns the SAME memoized frozen array systemTrustAnchors() serves (reused, not duplicated)", () => {
        const platform = createPlatform();
        expect(platform.trust.rootStore()).toBe(systemTrustAnchors());
        expect(platform.trust.rootStore()).toBe(platform.trust.rootStore());
        expect(Object.isFrozen(platform.trust.rootStore())).toBe(true);
    });
});

describe("platform trust — the options override", () => {
    it("replaces the store wholesale and never consults the Node adapter", () => {
        const readsBefore = rootStoreReads.count;
        const override: () => readonly Uint8Array[] = () => [FIXTURE_ROOT_DER, OTHER_ROOT_DER];
        const platform = createPlatform({ trust: { rootStore: override } });

        // Identity, not a merge: the override IS the store the platform serves.
        expect(platform.trust.rootStore).toBe(override);
        const store = platform.trust.rootStore();
        expect(store.length).toBe(2);
        expect(Buffer.from(store[0]!).equals(Buffer.from(FIXTURE_ROOT_DER))).toBe(true);
        expect(Buffer.from(store[1]!).equals(Buffer.from(OTHER_ROOT_DER))).toBe(true);
        // Assembly + reads never touched `node:tls` `rootCertificates`: the
        // default adapter is not consulted when the slot replaces the store.
        expect(rootStoreReads.count).toBe(readsBefore);
    });

    it("two platforms with different overrides serve independent stores", () => {
        const first: () => readonly Uint8Array[] = () => [FIXTURE_ROOT_DER];
        const second: () => readonly Uint8Array[] = () => [OTHER_ROOT_DER];
        const platformOne = createPlatform({ trust: { rootStore: first } });
        const platformTwo = createPlatform({ trust: { rootStore: second } });

        expect(platformOne.trust.rootStore).toBe(first);
        expect(platformTwo.trust.rootStore).toBe(second);
        expect(platformOne.trust.rootStore()).not.toBe(platformTwo.trust.rootStore());
        expect(platformOne.trust.rootStore().length).toBe(1);
        expect(Buffer.from(platformOne.trust.rootStore()[0]!).equals(Buffer.from(FIXTURE_ROOT_DER))).toBe(true);
        expect(Buffer.from(platformTwo.trust.rootStore()[0]!).equals(Buffer.from(OTHER_ROOT_DER))).toBe(true);
    });
});

describe("platform trust — NODE_EXTRA_CA_CERTS consistency (fresh module instances)", () => {
    // The default adapter memoizes at module scope, so env-dependent behavior
    // needs FRESH module instances: vi.resetModules() + dynamic import of BOTH
    // the platform module and the trust-anchors adapter. The statically
    // imported bindings keep serving the pristine memoized store.

    afterEach(() => {
        delete process.env["NODE_EXTRA_CA_CERTS"];
        vi.resetModules();
    });

    it("the platform store carries the env-file additions, as the identical array the adapter serves", async () => {
        // A realistic deployment bundle: one certificate wrapped in noise.
        const bundle = ["deployment-managed extra roots", readFixture("other-root.pem"), "trailing noise"].join("\n");
        // The scratch bundle lives in a throwaway temp directory — never in
        // the committed fixtures directory — and the whole directory goes in
        // the finally block, so nothing is left behind even on a throw.
        const scratchDir = mkdtempSync(join(tmpdir(), "platform-trust-test-"));
        const bundlePath = join(scratchDir, "bundle.pem");
        try {
            writeFileSync(bundlePath, bundle);
            process.env["NODE_EXTRA_CA_CERTS"] = bundlePath;
            vi.resetModules();
            const freshPlatform = await import("../../src/platform/index.js");
            const freshAnchors = await import("../../src/platform/network/node/trust-anchors.js");

            const store = freshPlatform.createPlatform().trust.rootStore();
            // The additions are APPENDED after the bundled roots (the adapter's
            // documented order); the baseline is the Node binary's bundled
            // count, not the machine's OS store composition.
            expect(store.length).toBe(rootCertificates.length + 1);
            expect(Buffer.from(store[store.length - 1]!).equals(Buffer.from(OTHER_ROOT_DER))).toBe(true);
            // Consistency with the existing anchor source, pinned by object
            // identity: the platform slot serves the adapter's memoized array.
            expect(store).toBe(freshAnchors.systemTrustAnchors());
        } finally {
            rmSync(scratchDir, { recursive: true, force: true });
        }
    });

    it("tolerates an unreadable NODE_EXTRA_CA_CERTS path like the adapter does (bundled roots only)", async () => {
        // Node itself boots (warning only) with a missing extra file; the
        // platform slot inherits the adapter's tolerance instead of throwing.
        process.env["NODE_EXTRA_CA_CERTS"] = "/definitely/not/a/real/path.pem";
        vi.resetModules();
        const freshPlatform = await import("../../src/platform/index.js");
        const freshAnchors = await import("../../src/platform/network/node/trust-anchors.js");
        const store = freshPlatform.createPlatform().trust.rootStore();
        expect(store.length).toBe(rootCertificates.length);
        expect(store.length).toBeGreaterThan(0);
        expect(store).toBe(freshAnchors.systemTrustAnchors());
    });
});
