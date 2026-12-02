# TLS Fingerprinting (JA3/JA4)

browsercore's TLS layer (`@browsercore/tls`) constructs a ClientHello that
matches the target browser profile's capture parity, pinned from two
complementary sources of truth. (1) **Hash-level, from a real browser**:
`tests/fingerprint-computation.test.ts` pins the JA4 of the Chrome 146 capture
behind `chrome-140` (`t13d1516h2_8daaf6152771_d8a2da3f94cd`) and its JA3
normalized extension set, `tests/crawl-targets-tls-h2-profiles.test.ts` pins
the JA4 measured for the Chrome 158.0.8127.91 capture behind `chrome-158`
(`t13d1517h2_8daaf6152771_cb7bf5808d99`) on the wire, and
`tests/impersonation-config.test.ts` pins the Akamai HTTP/2 fingerprint components: the SETTINGS order
(`[1, 2, 4, 6]`), the connection WINDOW_UPDATE (15663105), and the pseudo-header
order (`m,a,s,p`), against values captured from a real Chrome 146
(2026-10-31, via browserleaks); the full Akamai string reads
`1:65536;2:0;4:6291456;6:262144|15663105|0|m,a,s,p`. (2) **Byte-level, for
the pieces with no randomised fields**: HTTP/2 SETTINGS byte-compare exactly
against the real 33-byte chrome-140 SETTINGS capture shipped in the published
`@browsercore/testing` package. The ClientHello itself is hash-pinned, not
byte-compared: the emitted extension order is Chrome's canonical
pre-permutation order, whereas Chrome shuffles its extension order on every
handshake, so the bytes match the canonical shape rather than any single real
Chrome connection (the JA4 hash normalizes that permutation away).

## How the ClientHello is built

`buildClientHello()` in `tls/src/handshake/client-hello.ts` serializes the
handshake message in RFC 8446 order:

```
legacy_version(2) || random(32) || session_id || cipher_suites ||
compression_methods || extensions
```

The signals that drive the fingerprint come from a `BrowserProfile`'s
`TlsProfile` (`profiles/src/types.ts`):

| Field | Type | Fingerprint impact |
| --- | --- | --- |
| `cipherSuites` | `readonly string[]` | Order matters. Chrome starts with a GREASE placeholder (`TLS_GREASE_RESERVED_0`), Firefox does not. |
| `extensionOrder` | `readonly number[]` | IANA extension type ids in the canonical pre-permutation order they are emitted in. The chrome-140 profile stores `[13, 65037, 17613, 45, 18, 35, 27, 0, 5, 11, 23, 51, 43, 65281, 10, 16]` (17613 = application_settings; the extension SET matches the real-Chrome JA3n gold); firefox-128 stores `[0, 23, 65281, 10, 11, 35, 16, 5, 34, 51, 43, 13, 45, 28, 27, 65037]`. |
| `supportedVersions` | `readonly string[]` | Advertised TLS versions. `["TLS 1.3", "TLS 1.2"]` for all built-ins; when a server negotiates TLS 1.2 the handshake completes with the twelve fallback suites Chrome advertises (jverneuer/browsercore-tls#54). |
| `keyShareGroups` | `readonly string[]` | `(EC)DHE` groups in the key_share extension. Chrome 131+ shares `["X25519MLKEM768", "x25519"]` only (the profile's `keyShareAdvertisedGroups` superset still advertises secp256r1/secp384r1); firefox-128 shares `["x25519", "secp256r1", "secp384r1", "secp521r1", "ffdhe2048", "ffdhe3072"]`. |
| `signatureAlgorithms` | `readonly string[]` | CertificateVerify algorithms. |
| `grease` | `boolean` | Whether to emit RFC 8701 GREASE values. Chrome/Edge/Safari: `true`. Firefox: `false`. |
| `recordSizeLimit?` | `number` | Optional `record_size_limit` extension value. |

## Translation seam

`fetch/src/profile.ts` is the **only** place that bridges the data layer
(string-based profiles) and the protocol layer (literal-union configs). The
`profileToTlsConfig()` function validates every value against the exhaustive
`CipherSuite`, `NamedGroup`, and `SignatureScheme` sets. Invalid values throw a
`FetchError` here, never deeper in the stack.

```ts
// tls/src/types.ts: the strict unions profiles are narrowed to (abridged;
// each union carries the full IANA member set):
export type CipherSuite =
    | "TLS_AES_128_GCM_SHA256"   // 0x1301
    | "TLS_AES_256_GCM_SHA384"   // 0x1302
    | "TLS_CHACHA20_POLY1305_SHA256" // 0x1303
    | "TLS_AES_128_CCM_SHA256"   // 0x1304
    | "TLS_GREASE_RESERVED_0"    // GREASE placeholder
    // …plus the ECDHE/RSA AES-GCM, ChaCha20 and CBC suite literals (28 total, incl. the GREASE placeholder).

export type NamedGroup =
    | "secp256r1" | "secp384r1" | "secp521r1" | "x25519" | "x448"
    | "ffdhe2048" | "ffdhe3072"
    | "X25519MLKEM768" | "X25519Kyber768";

export type SignatureScheme =
    | "ecdsa_secp256r1_sha256" | "ecdsa_secp384r1_sha384" | "ecdsa_secp521r1_sha512"
    | "ecdsa_sha1" | "ed25519"
    | "rsa_pss_rsae_sha256" | "rsa_pss_rsae_sha384" | "rsa_pss_rsae_sha512"
    | "rsa_pkcs1_sha256" | "rsa_pkcs1_sha384" | "rsa_pkcs1_sha512" | "rsa_pkcs1_sha1";
```

Cipher suites map to IANA wire bytes via an exhaustive `cipherSuiteToWire()`
switch; `assertNever` in the default branch means adding a suite is a compile
error until handled.

## GREASE (RFC 8701)

Chrome, Edge, and Safari enable GREASE: they reserve cipher `0x?a?a`, extension
`0x?a?a`, and key-share group `0x?a?a` to force server tolerance. In the
profile data this is the `grease: true` flag and the `TLS_GREASE_RESERVED_0`
sentinel at the top of `cipherSuites`. Firefox omits all of it (`grease: false`),
which itself is a distinguishing signal.

## JA3 / JA4 verification

`@browsercore/testing` exports `computeJa3()` and `computeJa4()`. The test suite
(`tests/golden-fingerprint.test.ts`) does not compare generated bytes against
captures. It cross-checks the profile definitions against the captures' declared
fingerprint properties (suite names, key-share groups, SETTINGS values). The
captures in `testing/captures/` are **synthetic fixtures**, not browser
recordings and not curl-impersonate output:

- `chrome-140/tls/client_hello.bin`: a hand-authored 96-byte stub (sequential
  filler `client_random`, 2 cipher suites, 4 extensions, no GREASE, no key share)
- `firefox-128/tls/client_hello.bin`: the same stub shape with a different filler

The `.meta.json` sidecars list randomized fields for masking. In the stubs only
`client_random` is genuinely randomized: it occupies 0-based bytes 11-42
(offset 11, length 32: 5-byte record header + 4-byte handshake header +
2-byte legacy version precede it), and there is no ephemeral key: offset 49
falls inside the cipher-suite bytes. Each sidecar therefore lists exactly one
randomized field: client_random at 0-based offset 11, length 32. HTTP/2
SETTINGS frames have **no** randomized fields; their `.meta.json` has an
empty `randomizedFields` array.

## What the connection exposes

Once handshaked, the `TlsConnection.state` discriminated union carries the
negotiated parameters:

```ts
// tls/src/types.ts
export type TlsState =
    | { readonly state: "connecting" }
    | { readonly state: "handshaking" }
    | { readonly state: "open";
        readonly sessionId: TlsSessionId;
        readonly protocolVersion: ProtocolVersion;  // TLS 1.3 when the server offers it, else TLS 1.2 via the twelve fallback suites (browsercore-tls#54)
        readonly cipherSuite: CipherSuite;
        readonly alpnProtocol?: string; }           // "h2" | "http/1.1"
    | { readonly state: "closed"; readonly reason: CloseReason };
```

The `alpnProtocol` value is what `fetch/src/dispatch.ts` reads to branch into
HTTP/2 or HTTP/1.1.
