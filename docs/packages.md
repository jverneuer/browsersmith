# Package map

browsersmith is the umbrella; the protocol logic lives in the `@browsercore/*` packages. This page is a one-paragraph-per-package tour: what each owns, what it depends on, and when you'd install it directly instead of via `browsersmith`. For the layer cake these stack into, see [architecture](./architecture.md); for the profile registry, see [profiles](./profiles.md).

## Leaf packages

Eight protocol-level building blocks. None depend on `fetch` or `browsersmith`; the HTTP layers above compose them. Listed bottom-up: `transport` first, `http3` last.

### `@browsercore/transport` [![npm](https://img.shields.io/npm/v/@browsercore/transport)](https://www.npmjs.com/package/@browsercore/transport)

**Responsibility:** Owns the byte-stream `Transport` interface (`read` / `write` / `close`): the seam every protocol layer above is wired against.

**Depends on:** `contracts` (shared types only).

**Public API highlights:** `Transport` interface (the contract), `connect()` factory for TCP, `TcpTransport`, typed error family (`ConnectTimeoutError`, `DnsResolutionError`, …).

**Install standalone when:** you want a custom transport (a TUN device, a WebRTC datachannel, an in-process mock) to feed into `@browsercore/tls` or `@browsercore/quic`.

**Repo:** [github.com/jverneuer/browsercore-transport](https://github.com/jverneuer/browsercore-transport)

### `@browsercore/tls` [![npm](https://img.shields.io/npm/v/@browsercore/tls)](https://www.npmjs.com/package/@browsercore/tls)

**Responsibility:** Pure-TypeScript TLS 1.3 client: handshake, record layer, RFC 8446 §7.1 key schedule, X.509 validation. Key shares: X25519, secp256r1, secp384r1. No `node:crypto`, no native bindings. The server-negotiated TLS 1.2 fallback runs the full RFC 5246 flight: the six ECDHE AEAD suites, the two ECDHE_RSA AES-CBC fallback suites (from 0.6.1) and the four static-RSA suites (from 0.6.2) — the twelve suites Chrome advertises (jverneuer/browsercore-tls#54); not implemented are 0-RTT early data and mTLS. Received NewSessionTickets ARE parsed, the resumption PSK is derived and tickets are cached per server name (`TlsConnection.getResumptionTicket()`); supplying one via `resumptionTicket` makes the ClientHello offer it as the single `pre_shared_key` identity, while `early_data` (0-RTT) is never sent. HelloRetryRequest and cert compression (`compress_certificate`, RFC 8879, brotli) ARE implemented.

**Depends on:** `contracts`, `crypto`, `transport`.

**Public API highlights:** `connectTls()`, `buildClientHello()` / `parseServerHello()`, `TlsConnection` interface, `pemToDer` / certificate-validation helpers, typed error classes.

**Install standalone when:** you want to forge or inspect arbitrary TLS ClientHellos for security research, without the HTTP layers.

**Repo:** [github.com/jverneuer/browsercore-tls](https://github.com/jverneuer/browsercore-tls)

### `@browsercore/crypto` [![npm](https://img.shields.io/npm/v/@browsercore/crypto)](https://www.npmjs.com/package/@browsercore/crypto)

**Responsibility:** The `CryptoProvider` surface plus pure crypto primitives: AEAD cipher ids, HKDF/hash ids, an X25519 backend (`NobleX25519Backend`), and PKCS#8/SPKI key helpers, with typed errors included. The Node implementation of the provider lives in browsersmith (`nodeCryptoProvider`, backed by `node:crypto`); no backend is wired in here. The provider's optional methods for the TLS 1.2 fallback suites — AES-CBC encrypt/decrypt, HMAC-SHA1 and RSA PKCS#1 v1.5 encryption, added to the `CryptoProvider` contract in `@browsercore/contracts` 0.2.12 — are implemented only in browsersmith's provider; a provider without them gets `handshake_failure` at the ServerHello when a server selects one of those suites.

**Depends on:** `contracts` (shared types only).

**Public API highlights:** `CryptoProvider` interface, AEAD/cipher id constants (`AES_128_GCM`, `CHACHA20_POLY1305`, `X25519`, …), `NobleX25519Backend`, key-format helpers, `CryptoError` family with `kind` discriminator.

**Install standalone when:** you're implementing a `CryptoProvider` for a new runtime and want the primitive types and X25519 backend without Node bindings.

**Repo:** [github.com/jverneuer/browsercore-crypto](https://github.com/jverneuer/browsercore-crypto)

### `@browsercore/compression` [![npm](https://img.shields.io/npm/v/@browsercore/compression)](https://www.npmjs.com/package/@browsercore/compression)

**Responsibility:** The `CompressionProvider` interface (8 sync methods: gzip, gunzip, deflate, inflate, inflateRaw, brotliCompress, brotliDecompress, decompress) plus `ContentEncoding` and browser-tolerant decoding rules, keeping the backend swappable for http1 / http2 / http3 (none of which import `node:zlib` directly). The Node adapter wrapping `node:zlib` lives in browsersmith (`nodeCompression`).

**Depends on:** none. It is a leaf package.

**Public API highlights:** `CompressionProvider` interface, `ContentEncoding` literal union, `SUPPORTED_ENCODINGS` (`gzip` / `deflate` / `br` / `identity`), `CompressionError` family with `kind` discriminator.

**Install standalone when:** you want browser-tolerant body decoding in your own HTTP client: case-insensitive headers, `x-gzip`→`gzip` aliasing, deflate fallback that retries raw inflate on zlib-wrapped failure.

**Repo:** [github.com/jverneuer/browsercore-compression](https://github.com/jverneuer/browsercore-compression)

### `@browsercore/http1` [![npm](https://img.shields.io/npm/v/@browsercore/http1)](https://www.npmjs.com/package/@browsercore/http1)

**Responsibility:** HTTP/1.1 request-line + header serialization with explicit, load-bearing header ordering: the part of the fingerprint that HTTP/1.1-only targets actually check.

**Depends on:** `contracts`, `transport`.

**Public API highlights:** `connectHttp1()`, `serializeRequest()`, `parseResponse()`, `CookieInterceptor` seam, typed error family (`ResponseTruncatedError`, `ConnectionClosedError`, …).

**Install standalone when:** you're driving HTTP/1.1 directly over a custom transport and need browser-ordered headers without the full fetch stack.

**Repo:** [github.com/jverneuer/browsercore-http1](https://github.com/jverneuer/browsercore-http1)

### `@browsercore/http2` [![npm](https://img.shields.io/npm/v/@browsercore/http2)](https://www.npmjs.com/package/@browsercore/http2)

**Responsibility:** HTTP/2 framing: `SETTINGS` frame values, `WINDOW_UPDATE`, HPACK encoder / decoder, configurable pseudo-header order (profiles pin `:method :authority :scheme :path` for chrome-140). Owns the Akamai HTTP/2 fingerprint signal.

**Depends on:** `contracts`, `crypto`, `transport`.

**Public API highlights:** `connectHttp2()`, `Http2Connection`, `Http2Stream`, `Http2Settings`, typed error family (`GoawayReceivedError`, `RstStreamError`, `Http2PingTimeoutError`, …).

**Install standalone when:** you want to drive HTTP/2 directly with custom `SETTINGS` or pseudo-header ordering.

**Repo:** [github.com/jverneuer/browsercore-http2](https://github.com/jverneuer/browsercore-http2)

### `@browsercore/quic` [![npm](https://img.shields.io/npm/v/@browsercore/quic)](https://www.npmjs.com/package/@browsercore/quic)

**Responsibility:** RFC 9000 QUIC transport: packet / frame parsing, packet protection (AEAD over `@browsercore/crypto`), stream lifecycle, transport parameters. Owns the QUIC Initial-packet fingerprint that HTTP/3 bot detection keys on.

**Depends on:** `contracts`, `crypto`, `tls` (via the injected `TlsHandshakeEngine`), `transport` (the UDP / datagram variant).

**Public API highlights:** `connectQuic()`, `QuicConnection`, `QuicStream`, `QuicTransportParameters`, `QuicError` family (`ConnectionClosedError`, `HandshakeTimeoutError`, `FlowControlError`, …).

**Install standalone when:** you want a raw QUIC connection: HTTP/3 fuzzing, non-HTTP/3 QUIC protocols, or Initial-packet fingerprint research.

**Repo:** [github.com/jverneuer/browsercore-quic](https://github.com/jverneuer/browsercore-quic)

### `@browsercore/http3` [![npm](https://img.shields.io/npm/v/@browsercore/http3)](https://www.npmjs.com/package/@browsercore/http3)

**Responsibility:** HTTP/3 framing + QPACK (the HTTP/2 HPACK analog) over `@browsercore/quic`. Experimental: the fetch-level integration is opt-in via `crawl(urls, { http3 })` and is not wired into `fetch()` itself.

**Depends on:** `contracts` (option validation via `zod`).

**Public API highlights:** `connectHttp3()`, `Http3Connection`, `Http3Request`, `Http3Response`, `Http3Error` family (`QpackDecodeError`, `SettingsAckTimeoutError`, `GoawayReceivedError`, …).

**Install standalone when:** you want HTTP/3 today: the opt-in `crawl(urls, { http3 })` path is the fetch-level integration.

**Repo:** [github.com/jverneuer/browsercore-http3](https://github.com/jverneuer/browsercore-http3)

## Composition packages

Three packages that compose the leaf layers into a higher-level API: the surface a typical user actually calls.

### `@browsercore/fetch` [![npm](https://img.shields.io/npm/v/@browsercore/fetch)](https://www.npmjs.com/package/@browsercore/fetch)

**Responsibility:** Composes `@browsercore/tls` + `@browsercore/http1` | `@browsercore/http2` + `@browsercore/cookies` into a single `fetch()` call. Owns redirect handling, timeouts, content-negotiation, connection pooling, stale-connection resends, and the typed error surface.

**Depends on:** `contracts`, `tls`, `http1`, `http2`, `cookies`, `profiles`, `proxy`, `compression`, `transport`, `crypto`.

**Public API highlights:** `fetch()`, `createClient()` (sync: returns `FetchClient`, not `Promise`), `FetchClient` interface, `FetchError` / `FetchTimeoutError` / `RedirectError` / `ProtocolError`.

**Install standalone when:** you want the fetch API + fingerprinting but don't need the curated `PROFILES` map or the `crawl()` helper. `@browsercore/fetch` accepts a `ProfileId` string directly.

**Repo:** [github.com/jverneuer/browsercore-fetch](https://github.com/jverneuer/browsercore-fetch)

### `@browsercore/profiles` [![npm](https://img.shields.io/npm/v/@browsercore/profiles)](https://www.npmjs.com/package/@browsercore/profiles)

**Responsibility:** Profile registry: single source of truth for browser fingerprint bundles. Each `BrowserProfile` is a `{ id, name, version, tls, http1, http2 }` bundle. Ships eleven profiles (`chrome-140`, `chrome-158`, `firefox-128` pinned in browsersmith's `PROFILES`, plus `chrome-120/128`, `firefox-120/135`, `safari-17/18`, `edge-120/128`); `registerProfile(profile)` takes a full `BrowserProfile` and adds or overwrites by id. See [profiles](./profiles.md).

**Depends on:** `contracts` (shared types only).

**Public API highlights:** `getProfile(id)`, `listProfiles()`, `registerProfile(profile)`, `ProfileId` branded type, `BrowserProfile` / `TlsProfile` / `Http1Profile` / `Http2Profile` interfaces, `buildExpectedClientHello()` / `validateProfileAgainstCapture()` golden-validation helpers.

**Install standalone when:** you're using `@browsercore/fetch` directly (not browsersmith) and want the full registry instead of just the three starter ids.

**Repo:** [github.com/jverneuer/browsercore-profiles](https://github.com/jverneuer/browsercore-profiles)

### `@browsercore/cookies` [![npm](https://img.shields.io/npm/v/@browsercore/cookies)](https://www.npmjs.com/package/@browsercore/cookies)

**Responsibility:** `CookieJar`: parses `Set-Cookie`, applies `SameSite` + `Secure` + `HttpOnly` + `Partitioned` (CHIPS) rules; `serializeJar()` / `deserializeJar()` persist to JSON strings (I/O-free; the caller writes the file). Composed into `fetch()` so it lives here rather than with the leaves.

**Depends on:** `contracts` (shared types only); leaf, composed into `fetch()`.

**Public API highlights:** `createCookieJar()`, `serializeJar(jar)`, `deserializeJar(json)`, `CookieJar` interface, `Cookie` type.

**Install standalone when:** you want a spec-aware cookie jar (SameSite, CHIPS) in your own HTTP client without buying into the rest of the stack.

**Repo:** [github.com/jverneuer/browsercore-cookies](https://github.com/jverneuer/browsercore-cookies)

## Companion packages

Three packages that don't ship protocol logic but support the ecosystem: dev tooling, golden captures, and a local inspector.

### `@browsercore/dev` [![npm](https://img.shields.io/npm/v/@browsercore/dev)](https://www.npmjs.com/package/@browsercore/dev)

**Responsibility:** Shared dev tooling: `tsconfig.base.json` (strict, `exactOptionalPropertyTypes`, `noUncheckedIndexedAccess`, `verbatimModuleSyntax`, `isolatedModules`), `oxlint` base config, `vitest` config factory, the `coverage-md` COVERAGE.md generator.

**Depends on:** optional tooling backends (`zod`, `@xenova/transformers`, `@tursodatabase/database`). They are consumed as a devDependency everywhere.

**Public API highlights:** `tsconfig.base.json`, `oxlint` base config, `definePackageConfig({ name })` vitest factory, `coverage-md` bin.

**Install standalone when:** you're contributing a new `@browsercore/*` package: extend `@browsercore/dev/tsconfig.base.json` and call `definePackageConfig({ name })` in your `vitest.config.ts`.

**Repo:** [github.com/jverneuer/browsercore-dev](https://github.com/jverneuer/browsercore-dev)

### `@browsercore/testing` [![npm](https://img.shields.io/npm/v/@browsercore/testing)](https://www.npmjs.com/package/@browsercore/testing)

**Responsibility:** Golden packet capture fixtures plus the load/compare helpers around them. The captures checked into browsersmith's own `testing/captures/` for chrome-140/firefox-128 are **synthetic stubs** (96-byte ClientHello fixtures with sequential filler `client_random`, 2 cipher suites, no GREASE/key share; a 21-byte SETTINGS stub); they are not recordings of a browser. The published `@browsercore/testing` npm package additionally carries real captures under its `captures/` directory: curl_cffi captures (chrome-131, firefox-133, safari-17) and the real chrome-140 HTTP/2 SETTINGS frame (`1:65536;2:0;4:6291456;6:262144`) that browsersmith's HTTP/2 parity pin compares against. `@browsercore/tls`'s `client-hello-chrome140.test.ts` does not compare capture bytes at all: it pins the chrome-140 profile's cipher-suite wire values, extension order and GREASE generation against a hard-coded config.

**Depends on:** the `@browsercore` protocol packages it replays (`fetch`, `tls`, `http1`, `http2`, `crypto`, `cookies`, `profiles`, `contracts`, `transport`, `compression`).

**Public API highlights:** ClientHello + HTTP/2 `SETTINGS` capture fixtures, version-tagged capture metadata, `loadGolden` / `compareAgainstGolden` / `compareBytesWithIgnore` / `computeJa3` / `computeJa4` / `parseClientHello` helpers.

**Install standalone when:** you're writing fingerprint regression tests against `@browsercore/tls` or `@browsercore/http2` and want reference capture fixtures.

**Repo:** [github.com/jverneuer/browsercore-testing](https://github.com/jverneuer/browsercore-testing)

### `@browsercore/devtools` [![npm](https://img.shields.io/npm/v/@browsercore/devtools)](https://www.npmjs.com/package/@browsercore/devtools)

**Responsibility:** Local request inspector: a small dev server that renders the outgoing ClientHello, HTTP/2 frames, and response headers for a browsersmith fetch in an HTML view. Companion tool, not a runtime dep of the stack.

**Depends on:** the `@browsercore` packages it inspects (`fetch`, `tls`, `http1`, `http2`, `crypto`, `cookies`, `profiles`, `transport`).

**Public API highlights:** local inspector server, request-diff view, ClientHello + HTTP/2 frame decoder.

**Install standalone when:** you're debugging "why is this target still blocking me?" and want to see exactly what's on the wire.

**Repo:** [github.com/jverneuer/browsercore-devtools](https://github.com/jverneuer/browsercore-devtools)

## When to use browsersmith vs a leaf package

For 95% of users, `npm install browsersmith` is the right call: you get the curated `PROFILES` map, the `crawl()` helper, and the full re-export surface in one install. The umbrella holds no protocol logic of its own; it's the Node `Platform` composition root (the adapters in `src/platform/`) plus the curated `PROFILES` const and the `crawl()` helper over `@browsercore/{fetch, profiles, cookies, http3, quic}`. Everything else is transitive.

Reach for a leaf package directly when (a) you're doing security research and only need one protocol layer: `@browsercore/tls` for ClientHello forging, `@browsercore/quic` for Initial-packet fuzzing; (b) you're building a non-fetch HTTP client and want to reuse the TLS / HTTP/2 / cookie-jar primitives; or (c) you want HTTP/3 today. `@browsercore/http3` is currently the only way to drive QUIC through the stack, via `crawl(urls, { http3 })` rather than `fetch()`.
