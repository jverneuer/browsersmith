/**
 * {@link CryptoProvider} backed by Node's native `node:crypto` module.
 *
 * Higher layers call the provider methods here, never `node:crypto` directly, so the
 * backend stays replaceable. This is the Node.js adapter for the platform crypto
 * contract — consumers receive it through the Platform, never by importing this
 * class directly.
 */

import {
    randomBytes as nodeRandomBytes,
    createHash,
    createHmac,
    hkdfSync,
    createPublicKey,
    createVerify,
    createECDH,
    createCipheriv,
    createDecipheriv,
    publicEncrypt,
    verify,
    constants,
    type Cipheriv,
    type Decipheriv,
} from "node:crypto";

import {
    AES_128_GCM,
    AES_128_CCM,
    AES_256_GCM,
    CHACHA20_POLY1305,
    UnsupportedAlgorithmError,
    assertNever,
    NobleMlKem768Backend,
    NobleX25519Backend,
    type X25519Backend,
} from "@browsercore/crypto";
import type {
    EcdhCurve,
    EcdhKeyPair,
    HashId,
    MLKEM768KeyPair,
    SignatureScheme,
    X25519KeyPair,
    CryptoProvider,
} from "@browsercore/contracts";
import { aeadEncrypt, aeadDecrypt } from "./aead.js";

/**
 * Map a branded {@link HashId} to the algorithm string Node's `node:crypto`
 * expects. Exhaustive — adding a member to {@link HashId} forces every branch
 * below to compile-error until handled.
 */
function hashAlgorithmName(hash: HashId): string {
    switch (hash) {
        case "SHA-256":
            return "sha256";
        case "SHA-384":
            return "sha384";
        default:
            return assertNever(hash);
    }
}

/**
 * node:crypto verification parameters for one TLS signature scheme
 * (RFC 8446 §4.2.3). A discriminated union rather than one flat shape because
 * the scheme families need genuinely different node:crypto calls:
 *
 * - `ecdsa`: ECDSA signatures are (r, s) over a digest; a plain Verify stream
 *   against the raw KeyObject is all node:crypto needs.
 * - `rsa-pkcs1`: RSA needs the PKCS#1 v1.5 padding spelled out explicitly.
 * - `rsa-pss`: PSS with the salt pinned to the digest length. The salt length
 *   MUST equal the hash digest length (RFC 8017 §8.1.1) — this is what a
 *   conforming TLS peer produces, and node:crypto rejects any other salt.
 * - `ed25519`: PureEdDSA (RFC 8032) signs the raw message, never a pre-hash,
 *   so node:crypto requires `verify(null, ...)` — a "sha512" Verify stream
 *   with an Ed25519 key fails outright ("Unsupported crypto operation").
 */
type SignatureSchemeVerification =
    | { readonly kind: "ecdsa"; readonly digest: string }
    | { readonly kind: "rsa-pkcs1"; readonly digest: string }
    | { readonly kind: "rsa-pss"; readonly digest: string; readonly saltLength: number }
    | { readonly kind: "ed25519" };

/**
 * The signature schemes this provider can verify, keyed by TLS scheme name.
 * Covers everything the bundled Chrome profiles advertise in
 * `signatureAlgorithms` (rsa_pss_rsae_sha512, rsa_pkcs1_sha384,
 * rsa_pkcs1_sha512 included) plus the EC P-521 and Ed25519 certificates real
 * chains use — a chain signed with an advertised scheme must not become
 * unverifiable just because chain verification is enabled.
 *
 * Backed by a Map, never a plain object literal: `table[scheme]` on an object
 * resolves inherited Object.prototype members, so scheme strings like
 * "__proto__", "constructor", "toString" or "hasOwnProperty" would return
 * inherited junk instead of undefined, slip past the miss check and surface
 * as the wrong error. A Map has no prototype to inherit from.
 *
 * Keys are compile-checked against the contracts' closed {@link SignatureScheme}
 * union via the `satisfies` clause — a misspelled scheme name fails the build
 * (the union's sha1 members are intentionally absent: SHA-1 signatures must
 * throw UnsupportedAlgorithmError). The Map itself is keyed `string` because
 * verifySignature receives `scheme: string` at the API boundary and Map.get
 * is invariant in its key type, so a union-keyed map would force a cast from
 * string to the union; narrowing happens by successful lookup instead — the
 * `undefined` check below is the only place "is this a known scheme" is
 * decided, with no cast anywhere.
 */
const SIGNATURE_SCHEME_VERIFICATIONS: ReadonlyMap<string, SignatureSchemeVerification> = new Map([
    ["ecdsa_secp256r1_sha256", { kind: "ecdsa", digest: "sha256" }],
    ["ecdsa_secp384r1_sha384", { kind: "ecdsa", digest: "sha384" }],
    ["ecdsa_secp521r1_sha512", { kind: "ecdsa", digest: "sha512" }],
    ["rsa_pss_rsae_sha256", { kind: "rsa-pss", digest: "sha256", saltLength: 32 }],
    ["rsa_pss_rsae_sha384", { kind: "rsa-pss", digest: "sha384", saltLength: 48 }],
    ["rsa_pss_rsae_sha512", { kind: "rsa-pss", digest: "sha512", saltLength: 64 }],
    ["rsa_pkcs1_sha256", { kind: "rsa-pkcs1", digest: "sha256" }],
    ["rsa_pkcs1_sha384", { kind: "rsa-pkcs1", digest: "sha384" }],
    ["rsa_pkcs1_sha512", { kind: "rsa-pkcs1", digest: "sha512" }],
    ["ed25519", { kind: "ed25519" }],
] satisfies readonly (readonly [SignatureScheme, SignatureSchemeVerification])[]);

export class NodeCryptoProvider implements CryptoProvider {
    constructor(
        private readonly x25519: X25519Backend = new NobleX25519Backend(),
        private readonly mlkem768: NobleMlKem768Backend = new NobleMlKem768Backend(),
    ) {}

    public randomBytes(length: number): Uint8Array {
        return nodeRandomBytes(length);
    }

    public sha256(data: Uint8Array): Uint8Array {
        return createHash("sha256").update(data).digest();
    }

    public sha384(data: Uint8Array): Uint8Array {
        return createHash("sha384").update(data).digest();
    }

    public hkdf(
        hash: HashId,
        salt: Uint8Array,
        ikm: Uint8Array,
        info: Uint8Array,
        length: number,
    ): Uint8Array {
        // node:crypto.hkdfSync(digest, ikm, salt, info, length).
        const digest = hashAlgorithmName(hash);
        const key = hkdfSync(digest, ikm, salt, info, length);
        return new Uint8Array(key);
    }

    public hmac(hash: HashId, key: Uint8Array, data: Uint8Array): Uint8Array {
        const algorithm = hashAlgorithmName(hash);
        const digest = createHmac(algorithm, key).update(data).digest();
        return new Uint8Array(digest);
    }

    public aes128GcmEncrypt(
        key: Uint8Array,
        nonce: Uint8Array,
        plaintext: Uint8Array,
        aad: Uint8Array,
    ): Uint8Array {
        return aeadEncrypt(AES_128_GCM, key, nonce, plaintext, aad);
    }

    public aes128GcmDecrypt(
        key: Uint8Array,
        nonce: Uint8Array,
        ciphertext: Uint8Array,
        aad: Uint8Array,
    ): Uint8Array {
        return aeadDecrypt(AES_128_GCM, key, nonce, ciphertext, aad);
    }

    public aes256GcmEncrypt(
        key: Uint8Array,
        nonce: Uint8Array,
        plaintext: Uint8Array,
        aad: Uint8Array,
    ): Uint8Array {
        return aeadEncrypt(AES_256_GCM, key, nonce, plaintext, aad);
    }

    public aes256GcmDecrypt(
        key: Uint8Array,
        nonce: Uint8Array,
        ciphertext: Uint8Array,
        aad: Uint8Array,
    ): Uint8Array {
        return aeadDecrypt(AES_256_GCM, key, nonce, ciphertext, aad);
    }

    public aes128CcmEncrypt(
        key: Uint8Array,
        nonce: Uint8Array,
        plaintext: Uint8Array,
        aad: Uint8Array,
    ): Uint8Array {
        return aeadEncrypt(AES_128_CCM, key, nonce, plaintext, aad);
    }

    public aes128CcmDecrypt(
        key: Uint8Array,
        nonce: Uint8Array,
        ciphertext: Uint8Array,
        aad: Uint8Array,
    ): Uint8Array {
        return aeadDecrypt(AES_128_CCM, key, nonce, ciphertext, aad);
    }

    public chacha20Poly1305Encrypt(
        key: Uint8Array,
        nonce: Uint8Array,
        plaintext: Uint8Array,
        aad: Uint8Array,
    ): Uint8Array {
        return aeadEncrypt(CHACHA20_POLY1305, key, nonce, plaintext, aad);
    }

    public chacha20Poly1305Decrypt(
        key: Uint8Array,
        nonce: Uint8Array,
        ciphertext: Uint8Array,
        aad: Uint8Array,
    ): Uint8Array {
        return aeadDecrypt(CHACHA20_POLY1305, key, nonce, ciphertext, aad);
    }

    public x25519GenerateKeyPair(): X25519KeyPair {
        // Delegate to the default X25519 backend (noble-curves). The backend
        // applies RFC 7748 §5 clamping internally, removing the DER/ASN.1 bug
        // class that plagued the old node:crypto KeyObject path.
        const secretKey = this.randomBytes(32);
        const publicKey = this.x25519.publicKey(secretKey);
        return { publicKey, secretKey };
    }

    public x25519SharedSecret(secretKey: Uint8Array, peerPublicKey: Uint8Array): Uint8Array {
        // Delegate to the default X25519 backend. The noble-curves backend
        // handles the RFC 7748 §5 degenerate (all-zero) u-coordinate correctly,
        // returning the mandated 32 zero bytes — no special-casing needed.
        return this.x25519.sharedSecret(secretKey, peerPublicKey);
    }

    public mlkem768GenerateKeyPair(): MLKEM768KeyPair {
        // Pure-TS noble-post-quantum backend: node:crypto has no ML-KEM yet.
        return this.mlkem768.generateKeyPair();
    }

    public mlkem768Decapsulate(secretKey: Uint8Array, ciphertext: Uint8Array): Uint8Array {
        return this.mlkem768.decapsulate(secretKey, ciphertext);
    }

    public x25519MLKEM768SharedSecret(
        x25519SecretKey: Uint8Array,
        x25519PeerPublicKey: Uint8Array,
        mlkemSecretKey: Uint8Array,
        mlkemCiphertext: Uint8Array,
    ): Uint8Array {
        // draft-ietf-tls-ecdhe-mlkem: ML-KEM shared secret || X25519 shared
        // secret (post-quantum first), fed to the key schedule as one 64-byte
        // secret. Order verified against OpenSSL's X25519MLKEM768 peer.
        const postQuantum = this.mlkem768.decapsulate(mlkemSecretKey, mlkemCiphertext);
        const classical = this.x25519.sharedSecret(x25519SecretKey, x25519PeerPublicKey);
        const hybrid = new Uint8Array(classical.length + postQuantum.length);
        hybrid.set(postQuantum, 0);
        hybrid.set(classical, postQuantum.length);
        return hybrid;
    }

    public verifySignature(
        scheme: string,
        publicKey: Uint8Array,
        signature: Uint8Array,
        data: Uint8Array,
    ): boolean {
        // Rehydrate the DER SPKI into a KeyObject node:crypto can verify with.
        const key = createPublicKey({ key: Buffer.from(publicKey), format: "der", type: "spki" });
        // Narrowing by successful lookup: the Map lookup is the only scheme
        // check, so every string that misses — including Object.prototype
        // member names like "__proto__", which a plain object literal would
        // resolve to inherited junk — lands in the typed UnsupportedAlgorithmError.
        const verification = SIGNATURE_SCHEME_VERIFICATIONS.get(scheme);
        if (verification === undefined) {
            throw new UnsupportedAlgorithmError(`unsupported signature scheme: ${scheme}`);
        }
        switch (verification.kind) {
            case "ecdsa":
                // node:crypto verifies ECDSA generically: the curve is NOT
                // enforced (any EC key's (r, s) verifies against the digest
                // alone), so only the digest distinguishes the ecdsa_* schemes.
                return createVerify(verification.digest).update(data).verify(key, signature);
            case "rsa-pkcs1":
                return createVerify(verification.digest).update(data).verify(
                    { key, padding: constants.RSA_PKCS1_PADDING },
                    signature,
                );
            case "rsa-pss":
                // The table pins each PSS salt to its digest length (RFC 8017
                // §8.1.1), so a signature salted differently is rejected here
                // rather than silently accepted for the wrong scheme.
                return createVerify(verification.digest).update(data).verify(
                    { key, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: verification.saltLength },
                    signature,
                );
            case "ed25519":
                // PureEdDSA: the message itself is signed, so the digest must
                // be null — node:crypto rejects a hashed Verify stream with an
                // Ed25519 key.
                return verify(null, data, key, signature);
            default:
                return assertNever(verification);
        }
    }

    public ecdhGenerateKeyPair(curve: EcdhCurve): EcdhKeyPair {
        const ecdh = createECDH(ecdhCurveToNode(curve));
        ecdh.generateKeys();
        // getPublicKey() defaults to uncompressed form (0x04 || x || y) — exactly
        // the layout TLS 1.3 KeyShareEntry expects.
        //
        // getPrivateKey() returns a big-endian scalar with leading zero bytes
        // stripped, so it can be shorter than the curve's fixed byte length
        // (e.g. 47 bytes for secp384r1 instead of 48). Left-pad to the curve's
        // canonical length so callers get a fixed-width scalar.
        const scalarLength = curve === "secp256r1" ? 32 : 48;
        const rawScalar = ecdh.getPrivateKey();
        const secretKey = new Uint8Array(scalarLength);
        secretKey.set(rawScalar, scalarLength - rawScalar.length);
        return {
            curve,
            publicKey: new Uint8Array(ecdh.getPublicKey()),
            secretKey,
        };
    }

    public ecdhSharedSecret(curve: EcdhCurve, secretKey: Uint8Array, peerPublicKey: Uint8Array): Uint8Array {
        const ecdh = createECDH(ecdhCurveToNode(curve));
        ecdh.setPrivateKey(secretKey);
        // computeSecret returns the x-coordinate of the shared point — the raw
        // ECDH output that TLS feeds into the key schedule.
        return new Uint8Array(ecdh.computeSecret(peerPublicKey));
    }

    public aesEcbEncrypt(key: Uint8Array, block: Uint8Array): Uint8Array {
        // QUIC header protection (RFC 9001 §5.4.1) requires AES-ECB on a
        // single 16-byte block. ECB mode takes no IV. Only AES-128 (16-byte
        // key) and AES-256 (32-byte key) are used by QUIC.
        const cipher = createCipheriv(key.length === 16 ? "aes-128-ecb" : "aes-256-ecb", key, new Uint8Array(0));
        cipher.setAutoPadding(false);
        return runBlockCipher(cipher, block);
    }

    public aesCbcEncrypt(key: Uint8Array, iv: Uint8Array, plaintext: Uint8Array): Uint8Array {
        // Raw AES-CBC with no padding of its own: TLS 1.2 pads the plaintext
        // before it gets here (RFC 5246 §6.2.3.2), so the cipher must not add
        // PKCS#7 on top. The key length selects the AES variant, as for ECB.
        const cipher = createCipheriv(key.length === 16 ? "aes-128-cbc" : "aes-256-cbc", key, iv);
        cipher.setAutoPadding(false);
        return runBlockCipher(cipher, plaintext);
    }

    public aesCbcDecrypt(key: Uint8Array, iv: Uint8Array, ciphertext: Uint8Array): Uint8Array {
        const decipher = createDecipheriv(key.length === 16 ? "aes-128-cbc" : "aes-256-cbc", key, iv);
        decipher.setAutoPadding(false);
        return runBlockCipher(decipher, ciphertext);
    }

    public hmacSha1(key: Uint8Array, data: Uint8Array): Uint8Array {
        // The MAC of the TLS 1.2 CBC suites (RFC 5246 §6.2.3.1). Not routed
        // through hmac(): that method takes a HashId, and SHA-1 stays out of
        // HashId, which selects the HKDF and PRF hash everywhere else.
        return new Uint8Array(createHmac("sha1", key).update(data).digest());
    }

    public rsaEncryptPkcs1(publicKey: Uint8Array, plaintext: Uint8Array): Uint8Array {
        // RSAES-PKCS1-v1_5 (RFC 8017 §7.2): a TLS 1.2 client encrypts the
        // 48-byte pre-master secret with the server's RSA key for the
        // static-RSA suites (RFC 5246 §7.4.7.1). node:crypto adds the random
        // padding; the key is the certificate's DER SubjectPublicKeyInfo.
        const key = createPublicKey({ key: publicKey, format: "der", type: "spki" });
        return new Uint8Array(publicEncrypt({ key, padding: constants.RSA_PKCS1_PADDING }, plaintext));
    }
}

/**
 * Run a block cipher over whole blocks with node:crypto's padding switched off,
 * returning update() and final() as one array. node:crypto rejects a key or IV
 * of the wrong length and a length that is not a multiple of the block size.
 */
function runBlockCipher(cipher: Cipheriv | Decipheriv, data: Uint8Array): Uint8Array {
    const out = new Uint8Array(cipher.update(data));
    const final = new Uint8Array(cipher.final());
    const result = new Uint8Array(out.length + final.length);
    result.set(out, 0);
    result.set(final, out.length);
    return result;
}

/** Map a branded {@link EcdhCurve} to the node:crypto curve name. */
function ecdhCurveToNode(curve: EcdhCurve): string {
    switch (curve) {
        case "secp256r1":
            return "prime256v1";
        case "secp384r1":
            return "secp384r1";
        default:
            return assertNever(curve);
    }
}

/** Default Node.js crypto adapter — composed into the Platform in platform/index.ts. */
export const nodeCryptoProvider: CryptoProvider = new NodeCryptoProvider();
