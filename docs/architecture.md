# Architecture

How the `@browsercore/*` packages stack into one browser-accurate `fetch()`: the layer cake, what swaps at which layer, and where the fingerprint actually lives on the wire.

## The layer cake

```
┌─────────────────────────────────────────────────────────────────────┐
│ browsersmith                       umbrella + PROFILES + crawl()    │
│   ↑ re-exports fetch, createClient, cookies, http3, quic            │
├─────────────────────────────────────────────────────────────────────┤
│ @browsercore/fetch                 fetch-shaped API + cookies       │
├─────────────────────────────────────────────────────────────────────┤
│ @browsercore/http3  (experimental) HTTP/3 frames + QPACK            │
├─────────────────────────────────────────────────────────────────────┤
│ @browsercore/http1   @browsercore/http2   @browsercore/quic         │
│ HTTP/1.1 + headers   HTTP/2 + SETTINGS   QUIC packets + streams     │
├─────────────────────────────────────────────────────────────────────┤
│ @browsercore/tls     @browsercore/compression   @browsercore/cookies│
│ TLS 1.3 handshake    gzip / deflate / brotli      CookieJar         │
├─────────────────────────────────────────────────────────────────────┤
│ @browsercore/transport  @browsercore/crypto   @browsercore/profiles │
│ TCP / in-memory        provider interface     pure profile data    │
└─────────────────────────────────────────────────────────────────────┘
```

Read from the bottom up. The leaf packages (`transport`, `crypto`, `compression`, `cookies`, `profiles`) define interfaces and pure data. None of them imports a Node adapter (their Node backends live in browsersmith's Platform adapters), and their only `@browsercore/*` dependency is `@browsercore/contracts` for the shared types. Every layer above composes from below. `browsersmith` itself is the composition root: the re-export facade, the curated `PROFILES` constant, the `crawl()` helper, and the Node Platform adapters. It owns no protocol logic.

Everything below `browsersmith` is independently installable. Want a raw TCP `Transport` for a non-HTTP use case? `npm install @browsercore/transport`. Want to forge TLS `ClientHello`s for research? `import { connectTls, buildClientHello } from "@browsercore/tls"` and never touch `fetch`. See [packages.md](./packages.md) for the per-package tour.

## Why modular?

Three reasons, in order of how much they matter.

**Testability.** Each layer is a set of pure functions over explicit inputs: `buildClientHello(config)` takes a `ClientHelloConfig` and returns bytes; `parseServerHello(buf)` takes bytes and returns a structured object. No hidden globals, no ambient `process` access, no I/O smuggled inside the protocol logic. That makes golden-packet regression tests possible: the `@browsercore/tls` package's `tests/client-hello-chrome140.test.ts` hard-codes the chrome-140 profile's 16-cipher list and 16-extension order in a synthetic config and asserts three things about the builder: every offered suite (TLS 1.2 suites and the GREASE placeholder included) maps to a valid non-zero IANA wire value and never `0x0000`; extensions are emitted in the profile's exact order, with GREASE sentinels first and last and 15 of the 16 profile extensions emitted (only pre_shared_key (41) is skipped, because the builder offers no PSK identities; compress_certificate (27) is emitted with body `02 00 02`); and GREASE values are generated when `grease: true`. It compares against no capture bytes. Byte-level parity evidence lives in the crawlee integration's fingerprint-parity gate. CI enforces a 93% coverage gate on every PR.

**Swappability.** The `Transport` interface is the seam. In production it's TCP via `@browsercore/transport`. In tests it's an in-memory `FakeTransport` queue (the same shape the `@browsercore/tls` package's in-process `TlsServerSim` drives). A TUN device or a WebRTC datachannel implements the same interface, so no layer above `transport` needs to know. The same shape applies to `CompressionProvider` (the Node adapter wraps `node:zlib`; a `WebCompressionStream` or wasm brotli backend fits the same interface) and the crypto provider (the Node adapter wraps `node:crypto`; a WebCrypto or HSM backend is plausible). No forks required.

**Standalone use.** Security researchers can `import { connectTls, buildClientHello } from "@browsercore/tls"` to craft arbitrary `ClientHello`s, or `import { connectQuic } from "@browsercore/quic"` to drive a raw QUIC connection for HTTP/3 fuzzing. No layer is gated behind the layer above. The leaf packages are public APIs, not internal modules.

## What swaps at which layer

| Layer | Interface | Default impl | Swap-in example |
|---|---|---|---|
| Transport | `Transport` (read / write / close) | `@browsercore/transport` (TCP via `node:net`) | In-memory `FakeTransport` for tests; a WebRTC datachannel or TUN device |
| Crypto | AEAD, AES-CBC + HMAC-SHA1/SHA-384 and RSA PKCS#1 v1.5 encryption (TLS 1.2 fallback suites, jverneuer/browsercore-tls#54) / X25519 / ECDH / HKDF / signatures | `@browsercore/crypto` (`node:crypto`) | WebCrypto backend, Rust-native via `napi-rs`, HSM via PKCS#11 |
| Compression | `CompressionProvider` (8 methods) | `@browsercore/compression` (`node:zlib` sync APIs) | `WebCompressionStream`, wasm brotli, test double |
| Datagram | `DatagramTransport` (send / receive datagrams) | caller-supplied UDP socket | in-memory loopback for tests |
| Profile | `StarterProfile` data | `@browsercore/profiles` (Chrome 140, Chrome 158, Firefox 128) | your own via `registerProfile()` |

The `Transport` seam matters most: it's how the test suite drives the entire stack without a real network. See [examples.md](./examples.md) for the custom-`Transport` recipe.

## Where the fingerprint lives

Four signals, four packages, four config fields. browsersmith's whole value prop is that all four are configurable *and* that the shipped profiles get them all right simultaneously.

- **TLS `ClientHello`** → `@browsercore/tls`. The `ClientHelloConfig.extensionOrder` field is an explicit `number[]` the builder emits **exactly** as given. The source comment calls it out: *"the primary fingerprinting signal, so the order is load-bearing."* The `grease` flag toggles RFC 8701 GREASE injection (cipher list, `supported_versions`, `key_share`, plus 1–2 random GREASE extension types). The cipher suite list is also order-sensitive. JA3 and JA4 are computed from these three fields together.

- **HTTP/1.1 header order** → `@browsercore/http1`. When the server negotiates `http/1.1`, the request line and headers are serialized in the order the profile specifies. Any detector that inspects raw HTTP/1.1 bytes (Cloudflare, DataDome) reads this order.

- **HTTP/2 `SETTINGS` + pseudo-header order** → `@browsercore/http2`. Owns the `SETTINGS` frame values, `WINDOW_UPDATE`, and the `:method :authority :scheme :path` pseudo-header order. Together these produce the Akamai HTTP/2 fingerprint string (`1:65536;...`). HPACK-encoded user headers follow.

- **HTTP/3 + QUIC** (experimental) → `@browsercore/quic` owns the QUIC transport parameters and Initial-packet fingerprint; `@browsercore/http3` owns the HTTP/3 `SETTINGS` frame and QPACK dynamic table.

A profile bundles all four. Pass `profile: PROFILES["chrome-140"]` and browsersmith threads the right `ClientHelloConfig`, HTTP/1.1 header order, and HTTP/2 `SETTINGS` into each layer. See [profiles.md](./profiles.md).

## The HTTP/3 path

HTTP/3 is a **separate code path**, not a flag on the default `fetch()`. The default `fetch()` and `createClient()` use TCP + TLS + HTTP/1.1|HTTP/2 (ALPN-negotiated). HTTP/3 over QUIC is opt-in, and `@browsercore/fetch` does **not** depend on `@browsercore/http3` or `@browsercore/quic`; those reach the user via the `browsersmith` umbrella's re-export surface, bypassing `fetch()`.

Two entry points:

```typescript
// Option A: via crawl() with an http3 datagram-transport factory.
import { crawl } from "browsersmith";

const results = await crawl(["https://cloudflare.com/cdn-cgi/trace"], {
  // Factory returns a DatagramTransport bound to (host, port).
  // No default factory is wired in; you bring your own.
  http3: (host, port) => makeUdpTransport({ host, port }),
});
```

```typescript
// Option B: direct leaf-package composition.
import { connectQuic } from "@browsercore/quic";
import { connectHttp3 } from "@browsercore/http3";
import { platform } from "browsersmith";

const transport = makeUdpTransport({ host: "cloudflare.com", port: 443 });
const quic = await connectQuic({
  transport,
  peer: { address: "cloudflare.com", port: 443, family: 4 },
  serverName: "cloudflare.com",
  initialDcid: randomCid(),
  initialScid: randomCid(),
});
// connectHttp3 requires the injected events + clock (no fallbacks):
const http3 = await connectHttp3({ quic, events: platform.events, clock: platform.time });
const res = await http3.request({
  method: "GET", scheme: "https", authority: "cloudflare.com", path: "/",
  headers: new Map<string, string>(),
  body: undefined,
});
```

Current limitations, called out in `src/crawl.ts`:

- One fresh QUIC connection per URL: no connection pooling.
- No cookie-jar coordination across the HTTP/3 path.
- The `http3` option takes a datagram-transport **factory**, not a live `QuicConnection`. Each URL gets a clean QUIC handshake; the crawler closes the connection after each request.

Treat this path as experimental and unstable. See [examples.md](./examples.md) for the full HTTP/3 recipe.

## Data flow of a single `fetch()` call

What happens when you call `await fetch(url, { profile: PROFILES["chrome-140"] }, platform)`:

1. **Resolve the profile** via `getProfile("chrome-140")`: returns `{ tls, http1, http2 }` config bundles.
2. **Open a TCP `Transport`** to the resolved host:port via `@browsercore/transport`.
3. **Hand the transport to `connectTls()`** from `@browsercore/tls` along with the TLS profile. Handshake completes (chrome-140 shares X25519MLKEM768 + x25519 key shares and advertises secp256r1/secp384r1 besides; AES-GCM or ChaCha20-Poly1305 record layer up).
4. **ALPN negotiates** `h2` (or `http/1.1` as fallback).
5. **Dispatch to the protocol layer.** If `h2`: `@browsercore/http2` opens a stream, sends `SETTINGS`, sends `HEADERS` with pseudo-headers in profile order + HPACK-encoded user headers. If `http/1.1`: `@browsercore/http1` writes the request line + headers in profile order.
6. **Response arrives.** `@browsercore/compression` decodes the body if `Content-Encoding` is set (gzip / deflate / brotli, with a browser-tolerant deflate fallback that retries raw inflate on framing failure).
7. **Cookies** (if a `CookieJar` was provided) are parsed and stored; redirects are followed up to the configured limit.
8. **`FetchResponse` is returned** with `status`, `headers`, `url` (post-redirect), and a one-shot, fully buffered body (`body()` / `text()` / `json()`).

Drill into each package at [packages.md](./packages.md).

## When to drop down a layer

Three cases where you'd skip `fetch()` and import a leaf package directly:

- **Security research / fingerprint forging.** `import { connectTls, buildClientHello } from "@browsercore/tls"`: craft arbitrary `ClientHello`s, drive the full TLS 1.3 handshake, inspect server certificates.
- **Custom QUIC experiments.** `import { connectQuic } from "@browsercore/quic"`: drive a raw QUIC connection for fuzzing or transport research.
- **HTTP/3 today.** `import { connectHttp3 } from "@browsercore/http3"`: the fetch-level HTTP/3 integration is still experimental; for production HTTP/3, use the leaf package directly.
