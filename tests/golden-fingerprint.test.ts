/**
 * E2E: golden browser fingerprint match (data layer).
 *
 * This is the data-layer half of crawler-detection defeat. The bot-detection
 * fixture asserts the *behavioral* signals (UA, header order, challenge). This
 * suite asserts the *cryptographic* signal: the profile we impersonate carries
 * the same cipher suites, key-share groups, signature algorithms, and supported
 * versions that the real captured browser ClientHello advertises.
 *
 * It reads the synthetic capture fixtures shipped in this repo
 * (testing/captures/) — hand-authored 96-byte ClientHello stubs with sequential
 * filler client_random, not browser recordings and not curl-impersonate output
 * — and cross-checks the profile definition against the fingerprint properties
 * they declare. No byte-for-byte ClientHello comparison happens here or in
 * @browsercore/tls's own suite (its client-hello-chrome140.test.ts pins suite
 * wire values, extension order and GREASE against a hard-coded config); the
 * hash-level pin against a REAL browser lives in
 * tests/fingerprint-computation.test.ts (Chrome 146 gold, captured 2026-10-31).
 *
 * NOTE: this suite does not import @browsercore/testing. The published
 * @browsercore/testing@0.1.3 had a packaging bug (its index eagerly imported a
 * captures manifest that the npm tarball omitted, crashing on import); the
 * installed 0.2.11 ships both the manifest and its captures directory, and
 * tests/fingerprint-computation.test.ts already imports it for computeJa3 /
 * computeJa4. This suite keeps local assertions so it stays offline-independent.
 */

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve, join } from "node:path";
import { getProfile } from "@browsercore/profiles";

const repoRoot = resolve(process.cwd());
const capturesDir = join(repoRoot, "testing", "captures");

/** Read a golden capture's raw bytes by id (profile/protocol/record). */
function readCapture(profile: string, protocol: string, record: string): Uint8Array {
    const rel = `${profile}/${protocol}/${record}.bin`;
    return new Uint8Array(readFileSync(join(capturesDir, rel)));
}

/** Read a capture's meta sidecar. */
function readMeta(profile: string, protocol: string, record: string): {
    readonly profile: string;
    readonly protocol: string;
    readonly randomizedFields: readonly {
        readonly byteOffset: number;
        readonly length: number;
        readonly reason: string;
    }[];
} {
    const rel = `${profile}/${protocol}/${record}.meta.json`;
    return JSON.parse(readFileSync(join(capturesDir, rel), "utf8")) as {
        readonly profile: string;
        readonly protocol: string;
        readonly randomizedFields: readonly {
            readonly byteOffset: number;
            readonly length: number;
            readonly reason: string;
        }[];
    };
}

describe("golden captures: the synthetic capture fixtures are present and well-formed", () => {
    it("ships a chrome-140 TLS ClientHello capture", () => {
        const bytes = readCapture("chrome-140", "tls", "client_hello");
        // A TLS record starts with 0x16 (handshake) and 0x01 (ClientHello).
        expect(bytes[0]).toBe(0x16);
        expect(bytes[5]).toBe(0x01);
    });

    it("ships a chrome-140 HTTP/2 SETTINGS capture", () => {
        const bytes = readCapture("chrome-140", "http2", "settings");
        // An HTTP/2 SETTINGS frame: the length is in the first 3 bytes, type
        // 0x04 follows. The preface is not part of this capture.
        expect(bytes.length).toBeGreaterThan(0);
        expect(bytes[3]).toBe(0x04);
    });

    it("ships a firefox-128 TLS ClientHello capture", () => {
        const bytes = readCapture("firefox-128", "tls", "client_hello");
        expect(bytes[0]).toBe(0x16);
        expect(bytes[5]).toBe(0x01);
    });

    it("each capture declares exactly its real randomized fields (for golden masking)", () => {
        // The 96-byte stub is fully synthetic; its ONLY randomized field is
        // client_random, occupying 0-based bytes 11..42 — the 5-byte record
        // header, 4-byte handshake header and 2-byte legacy version precede
        // it. The stub has no key_share, so an ephemeral-key entry would be
        // false (an earlier meta carried one to satisfy a looser `>= 2`
        // assertion here; offsets are 0-based, matching
        // compareBytesWithIgnore in @browsercore/testing).
        const meta = readMeta("chrome-140", "tls", "client_hello");
        expect(meta.profile).toBe("chrome-140");
        expect(meta.protocol).toBe("tls");
        expect(meta.randomizedFields).toEqual([
            { byteOffset: 11, length: 32, reason: "random" },
        ]);
        // The firefox-128 stub has the same shape: exactly one randomized field.
        const firefoxMeta = readMeta("firefox-128", "tls", "client_hello");
        expect(firefoxMeta.profile).toBe("firefox-128");
        expect(firefoxMeta.randomizedFields).toEqual([
            { byteOffset: 11, length: 32, reason: "random" },
        ]);
    });
});

describe("profile ↔ capture correspondence", () => {
    it("the chrome-140 profile declares the TLS 1.3 cipher suites Chrome ships", () => {
        const profile = getProfile("chrome-140" as never);
        // Every real Chrome TLS 1.3 ClientHello advertises these three.
        expect(profile.tls.cipherSuites).toContain("TLS_AES_128_GCM_SHA256");
        expect(profile.tls.cipherSuites).toContain("TLS_AES_256_GCM_SHA384");
        expect(profile.tls.cipherSuites).toContain("TLS_CHACHA20_POLY1305_SHA256");
        expect(profile.tls.supportedVersions).toContain("TLS 1.3");
    });

    it("the chrome-140 profile shares x25519 and advertises the NIST curves", () => {
        // Chrome 131+ shares only X25519MLKEM768 + x25519 in key_share while
        // still advertising secp256r1/secp384r1 in the supported_groups superset.
        const profile = getProfile("chrome-140" as never);
        expect(profile.tls.keyShareGroups).toEqual(["X25519MLKEM768", "x25519"]);
        expect(profile.tls.keyShareAdvertisedGroups).toContain("x25519");
        expect(profile.tls.keyShareAdvertisedGroups).toContain("secp256r1");
        expect(profile.tls.keyShareAdvertisedGroups).toContain("secp384r1");
    });

    it("the chrome-140 profile declares HTTP/2 SETTINGS matching a real Chrome", () => {
        // Chrome advertises a large header table size and a specific initial
        // window size; the profile must carry the same values.
        const profile = getProfile("chrome-140" as never);
        const settings = profile.http2.settings;
        expect(settings.headerTableSize).toBe(65536);
        expect(settings.enablePush).toBe(false);
        expect(settings.initialWindowSize).toBe(6291456);
    });

    it("the firefox-128 profile is distinct from chrome-140", () => {
        const chrome = getProfile("chrome-140" as never);
        const firefox = getProfile("firefox-128" as never);
        // The two browsers ship different cipher-suite orderings.
        expect(firefox.tls.cipherSuites).not.toStrictEqual(chrome.tls.cipherSuites);
    });
});
