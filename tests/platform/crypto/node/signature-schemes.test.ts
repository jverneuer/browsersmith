/**
 * Signature-scheme verification tests for the Node crypto provider's
 * {@link NodeCryptoProvider.verifySignature}.
 *
 * Every key here is a REAL key generated per run via node:crypto
 * `generateKeyPairSync` — no fixtures, no network, no timers. Each supported
 * scheme gets three checks (genuine signature verifies; one flipped signature
 * bit rejects; altered data rejects) and a cross-scheme block pins down that
 * the provider never accepts a signature produced under a different scheme
 * (wrong padding, wrong salt length, wrong digest — node verifies ECDSA
 * generically, so the curve itself is not a rejection dimension — wrong data).
 */

import { constants, generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { describe, expect, it } from "vitest";

import { NodeCryptoProvider } from "../../../../src/platform/crypto/node/node-crypto-provider.js";
import { UnsupportedAlgorithmError } from "@browsercore/crypto";
import type { SignatureScheme } from "@browsercore/contracts";

const provider = new NodeCryptoProvider();
const MESSAGE = new TextEncoder().encode("signed message");
const ALTERED_MESSAGE = new TextEncoder().encode("tampered message");

/** A key pair whose public side is the DER SPKI that verifySignature consumes. */
interface SpkiKeyPair {
    readonly spkiDer: Uint8Array;
    readonly privateKey: KeyObject;
}

function toSpkiKeyPair(publicKey: KeyObject, privateKey: KeyObject): SpkiKeyPair {
    return {
        // Certificate chains carry DER SPKI; verifySignature rehydrates exactly this.
        spkiDer: new Uint8Array(publicKey.export({ type: "spki", format: "der" })),
        privateKey,
    };
}

function rsaKeyPair(modulusLength: number): SpkiKeyPair {
    const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength });
    return toSpkiKeyPair(publicKey, privateKey);
}

function ecKeyPair(namedCurve: string): SpkiKeyPair {
    const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve });
    return toSpkiKeyPair(publicKey, privateKey);
}

function ed25519KeyPair(): SpkiKeyPair {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    return toSpkiKeyPair(publicKey, privateKey);
}

function signPss(digest: string, key: SpkiKeyPair, saltLength: number, data: Uint8Array = MESSAGE): Uint8Array {
    return new Uint8Array(sign(digest, data, {
        key: key.privateKey,
        padding: constants.RSA_PKCS1_PSS_PADDING,
        saltLength,
    }));
}

function signPkcs1(digest: string, key: SpkiKeyPair, data: Uint8Array = MESSAGE): Uint8Array {
    return new Uint8Array(sign(digest, data, { key: key.privateKey, padding: constants.RSA_PKCS1_PADDING }));
}

function signEcdsa(digest: string, key: SpkiKeyPair, data: Uint8Array = MESSAGE): Uint8Array {
    return new Uint8Array(sign(digest, data, { key: key.privateKey, dsaEncoding: "der" }));
}

function signEd25519(key: SpkiKeyPair, data: Uint8Array = MESSAGE): Uint8Array {
    return new Uint8Array(sign(null, data, key.privateKey));
}

/**
 * Flip the low bit of the final byte. The final byte always sits inside
 * framing-free payload: the tail of the RSA ciphertext block (PKCS#1 and PSS
 * alike), the tail of ECDSA DER's last INTEGER (the s value), or the tail of
 * Ed25519's raw s half — so the flip cannot touch length prefixes or DER
 * headers and the rejection must come from the scheme verification itself.
 */
function flipOneBit(signature: Uint8Array): Uint8Array {
    const flipped = Uint8Array.from(signature);
    const last = flipped.length - 1;
    // Signatures from node:crypto are never empty; the guard satisfies the
    // indexed-access type and makes the empty case explicit anyway.
    const target = flipped.at(last);
    if (target === undefined) {
        throw new Error("cannot flip a bit of an empty signature");
    }
    flipped[last] = target ^ 0x01;
    return flipped;
}

// RSA-2048 covers every SHA-256/SHA-384 RSA scheme; the larger 3072-bit key
// covers the SHA-512 schemes, mirroring the bigger real-world chain keys.
const rsa2048 = rsaKeyPair(2048);
const rsa3072 = rsaKeyPair(3072);
const p256 = ecKeyPair("P-256");
const p384 = ecKeyPair("P-384");
const p521 = ecKeyPair("P-521");
const ed25519 = ed25519KeyPair();

/** One supported scheme with a genuine signature from its matching key type. */
interface SchemeCase {
    readonly scheme: string;
    readonly key: Uint8Array;
    readonly signature: Uint8Array;
}

const SCHEME_CASES: readonly SchemeCase[] = [
    { scheme: "ecdsa_secp256r1_sha256", key: p256.spkiDer, signature: signEcdsa("sha256", p256) },
    { scheme: "ecdsa_secp384r1_sha384", key: p384.spkiDer, signature: signEcdsa("sha384", p384) },
    { scheme: "ecdsa_secp521r1_sha512", key: p521.spkiDer, signature: signEcdsa("sha512", p521) },
    { scheme: "rsa_pss_rsae_sha256", key: rsa2048.spkiDer, signature: signPss("sha256", rsa2048, 32) },
    { scheme: "rsa_pss_rsae_sha384", key: rsa2048.spkiDer, signature: signPss("sha384", rsa2048, 48) },
    { scheme: "rsa_pss_rsae_sha512", key: rsa3072.spkiDer, signature: signPss("sha512", rsa3072, 64) },
    { scheme: "rsa_pkcs1_sha256", key: rsa2048.spkiDer, signature: signPkcs1("sha256", rsa2048) },
    { scheme: "rsa_pkcs1_sha384", key: rsa2048.spkiDer, signature: signPkcs1("sha384", rsa2048) },
    { scheme: "rsa_pkcs1_sha512", key: rsa3072.spkiDer, signature: signPkcs1("sha512", rsa3072) },
    { scheme: "ed25519", key: ed25519.spkiDer, signature: signEd25519(ed25519) },
];

describe("supported signature schemes accept a genuine signature and reject tampering", () => {
    for (const { scheme, key, signature } of SCHEME_CASES) {
        describe(scheme, () => {
            it("verifies a correct signature over the raw message", () => {
                expect(provider.verifySignature(scheme, key, signature, MESSAGE)).toBe(true);
            });

            it("rejects a one-bit-flipped signature", () => {
                expect(provider.verifySignature(scheme, key, flipOneBit(signature), MESSAGE)).toBe(false);
            });

            it("rejects the signature over altered data", () => {
                expect(provider.verifySignature(scheme, key, signature, ALTERED_MESSAGE)).toBe(false);
            });
        });
    }
});

describe("cross-scheme negatives", () => {
    it("rsa_pss_rsae_sha256 rejects a PKCS#1 v1.5 signature from the same key", () => {
        expect(
            provider.verifySignature(
                "rsa_pss_rsae_sha256",
                rsa2048.spkiDer,
                signPkcs1("sha256", rsa2048),
                MESSAGE,
            ),
        ).toBe(false);
    });

    it("rsa_pkcs1_sha256 rejects an RSA-PSS signature from the same key", () => {
        expect(
            provider.verifySignature(
                "rsa_pkcs1_sha256",
                rsa2048.spkiDer,
                signPss("sha256", rsa2048, 32),
                MESSAGE,
            ),
        ).toBe(false);
    });

    it("rsa_pss_rsae_sha256 rejects a PSS signature salted with 0 bytes", () => {
        expect(
            provider.verifySignature(
                "rsa_pss_rsae_sha256",
                rsa2048.spkiDer,
                signPss("sha256", rsa2048, 0),
                MESSAGE,
            ),
        ).toBe(false);
    });

    it("rsa_pss_rsae_sha256 rejects a PSS signature with the maximum salt length", () => {
        // RSA_PSS_SALTLEN_MAX_SIGN tells node:crypto to salt as much as the
        // modulus allows — the opposite extreme of the required digest-length salt.
        expect(
            provider.verifySignature(
                "rsa_pss_rsae_sha256",
                rsa2048.spkiDer,
                signPss("sha256", rsa2048, constants.RSA_PSS_SALTLEN_MAX_SIGN),
                MESSAGE,
            ),
        ).toBe(false);
    });

    it("rsa_pkcs1_sha384 rejects a SHA-256 signature over the same data", () => {
        expect(
            provider.verifySignature("rsa_pkcs1_sha384", rsa2048.spkiDer, signPkcs1("sha256", rsa2048), MESSAGE),
        ).toBe(false);
    });

    it("ecdsa_secp521r1_sha512 rejects a P-256 signature", () => {
        // The P-256 signature is genuine for its own scheme (SHA-256); the
        // secp521r1 scheme demands a SHA-512 digest, so it must not verify.
        expect(
            provider.verifySignature("ecdsa_secp521r1_sha512", p256.spkiDer, signEcdsa("sha256", p256), MESSAGE),
        ).toBe(false);
    });

    it("ed25519 rejects a signature made over different data", () => {
        const otherData = new TextEncoder().encode("a different message");
        expect(
            provider.verifySignature("ed25519", ed25519.spkiDer, signEd25519(ed25519, otherData), MESSAGE),
        ).toBe(false);
    });
});

describe("unknown signature scheme", () => {
    it("throws UnsupportedAlgorithmError with the exact message format", () => {
        // A real RSA SPKI so the failure is the scheme lookup, not key parsing.
        const verifyUnknown = () =>
            provider.verifySignature("not_a_real_scheme", rsa2048.spkiDer, new Uint8Array(0), MESSAGE);
        expect(verifyUnknown).toThrow(UnsupportedAlgorithmError);
        expect(verifyUnknown).toThrow(
            "Unsupported crypto algorithm: unsupported signature scheme: not_a_real_scheme",
        );
    });
});

describe("ML-DSA schemes fail closed (no provider verifies them yet)", () => {
    // Chrome 158 advertises mldsa44/65/87 ahead of the classic schemes
    // (jverneuer/browsercore-profiles#70); node:crypto has no ML-DSA, so an
    // ML-DSA-signed handshake must surface as the typed error, never as a
    // silent pass (jverneuer/browsercore-tls#133, jverneuer/browsercore-crypto#74).
    const ML_DSA_SCHEMES: readonly SignatureScheme[] = ["mldsa44", "mldsa65", "mldsa87"];

    for (const scheme of ML_DSA_SCHEMES) {
        it(`throws UnsupportedAlgorithmError for ${scheme}`, () => {
            const verifyMlDsa = () =>
                provider.verifySignature(scheme, rsa2048.spkiDer, new Uint8Array(0), MESSAGE);
            expect(verifyMlDsa).toThrow(UnsupportedAlgorithmError);
            expect(verifyMlDsa).toThrow(
                `Unsupported crypto algorithm: unsupported signature scheme: ${scheme}`,
            );
        });
    }
});

describe("prototype-member and empty scheme names still throw the typed error", () => {
    // "__proto__", "constructor", "toString" and "hasOwnProperty" resolve to
    // Object.prototype members on a plain object-literal table, so the lookup
    // guard must catch them without ever consulting the prototype chain. The
    // empty string and the bogus non-union name cover the plain-miss path.
    const PROTOTYPE_AND_EDGE_NAMES: readonly string[] = [
        "__proto__",
        "constructor",
        "toString",
        "hasOwnProperty",
        "",
        "ml_dsa_44_sha512",
    ];

    for (const scheme of PROTOTYPE_AND_EDGE_NAMES) {
        it(`throws UnsupportedAlgorithmError with the exact message for ${JSON.stringify(scheme)}`, () => {
            const verifyUnknown = () =>
                provider.verifySignature(scheme, rsa2048.spkiDer, new Uint8Array(0), MESSAGE);
            expect(verifyUnknown).toThrow(UnsupportedAlgorithmError);
            expect(verifyUnknown).toThrow(
                `Unsupported crypto algorithm: unsupported signature scheme: ${scheme}`,
            );
        });
    }

    it("throws UnsupportedAlgorithmError for a closed-union member the provider does not support", () => {
        // "rsa_pkcs1_sha1" IS in the contracts' SignatureScheme union (compile-
        // checked here) but is intentionally absent from the provider table:
        // SHA-1 signatures must surface as the typed unsupported error, never
        // as a silent pass or an untyped crash.
        const sha1Scheme: SignatureScheme = "rsa_pkcs1_sha1";
        const verifyUnknown = () =>
            provider.verifySignature(sha1Scheme, rsa2048.spkiDer, new Uint8Array(0), MESSAGE);
        expect(verifyUnknown).toThrow(UnsupportedAlgorithmError);
        expect(verifyUnknown).toThrow(
            "Unsupported crypto algorithm: unsupported signature scheme: rsa_pkcs1_sha1",
        );
    });
});
