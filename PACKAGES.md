# browsercore packages

A modular, extensible TypeScript networking stack that implements protocol layers
in user space with TLS + HTTP fingerprints driven by browser profiles (hash-pinned
against goldens recorded from a real Chrome 146; HTTP/2 SETTINGS byte-compared
against the real chrome-140 capture in `@browsercore/testing`). The packages are
published independently under the `@browsercore/*` scope and composed by the
**`browsersmith`** entry package into a single `fetch()`.

## Leaf primitives

| package | role |
| --- | --- |
| [`@browsercore/transport`](https://github.com/jverneuer/browsercore-transport) | Reliable ordered byte-stream over TCP + DNS: the socket layer everything sits on. |
| [`@browsercore/crypto`](https://github.com/jverneuer/browsercore-crypto) | Cryptographic primitives (AEAD, HKDF, X25519, hashing) behind a runtime-neutral provider interface; the Node backend lives in browsersmith. |
| [`@browsercore/compression`](https://github.com/jverneuer/browsercore-compression) | gzip / deflate / brotli `CompressionProvider` interface + browser-tolerant decoding rules; the Node `node:zlib` backend lives in browsersmith. |

## Protocol layers

| package | role |
| --- | --- |
| [`@browsercore/tls`](https://github.com/jverneuer/browsercore-tls) | TLS 1.3 client in pure TypeScript with an RFC 5246 TLS 1.2 fallback when the server negotiates it (the twelve suites Chrome advertises: six ECDHE AEAD, two ECDHE_RSA AES-CBC-SHA, four static-RSA — jverneuer/browsercore-tls#54); browser-profile-driven fingerprints. |
| [`@browsercore/proxy`](https://github.com/jverneuer/browsercore-proxy) | HTTP CONNECT + SOCKS5/5h tunnels over any byte stream: what fetch()'s `proxy` option drives. |
| [`@browsercore/quic`](https://github.com/jverneuer/browsercore-quic) | QUIC transport (RFC 9000): packet framing, streams, congestion; it is HTTP/3's base. |
| [`@browsercore/http1`](https://github.com/jverneuer/browsercore-http1) | HTTP/1.1 client over any byte stream. |
| [`@browsercore/http2`](https://github.com/jverneuer/browsercore-http2) | HTTP/2 client: framing, HPACK, stream multiplexing. |
| [`@browsercore/http3`](https://github.com/jverneuer/browsercore-http3) | HTTP/3 framing + QPACK over QUIC. |

## HTTP surface

| package | role |
| --- | --- |
| [`@browsercore/fetch`](https://github.com/jverneuer/browsercore-fetch) | The developer-facing `fetch()` that composes the full stack (TLS + HTTP/1–3 + cookies + profiles + proxy). |

## Support

| package | role |
| --- | --- |
| [`@browsercore/cookies`](https://github.com/jverneuer/browsercore-cookies) | RFC 6265 cookie jar with SameSite enforcement. |
| [`@browsercore/profiles`](https://github.com/jverneuer/browsercore-profiles) | Browser fingerprint definitions (JA3/JA4, TLS/HTTP2 settings) for impersonation. |
| [`@browsercore/testing`](https://github.com/jverneuer/browsercore-testing) | Protocol-verification harness + golden capture fixtures (the in-repo captures are synthetic stubs, not browser recordings). |
| [`@browsercore/devtools`](https://github.com/jverneuer/browsercore-devtools) | Packet inspector / TLS-HTTP visualizer tooling. |

## Entry point

| package | role |
| --- | --- |
| **`browsersmith`** ([repo](https://github.com/jverneuer/browsersmith)) | *Batteries-included* one-install package that wires the stack above into a single browser-profile-driven `fetch()`. It holds no protocol logic of its own: just `src/index.ts` (a configured `fetch` + the Node `Platform` composition root), `src/core.ts` (the `browsersmith/core` runtime-free entry for edge consumers), `src/profiles.ts` (preset fingerprints), and `src/crawl.ts` (a higher-level crawl helper). It depends on every `@browsercore/*` package above. The default `Platform` is assembled lazily on first use (no module-load side effects), the TLS handshake engine is injected explicitly at every `connectQuic` call site, and UDP is a per-connection `UdpSocketFactory`. |

## Edge composition

| package | role |
| --- | --- |
| [`@browsercore/platform-workers`](https://github.com/jverneuer/browsercore-platform-workers) | Cloudflare Workers `Platform` adapter (pure-noble crypto, `cloudflare:sockets` shim). Compose it with `@browsercore/fetch` (or take `browsersmith/core` for the runtime-free re-export surface) to run the same browser-profile-driven stack on Workers without the Node adapters. |

## Dependency direction

```
browsersmith  ──►  fetch ──►  tls, http1, http2, cookies, profiles, compression, proxy, transport, crypto, contracts
                       │
                       └──►  http3 ──► quic
                                  └──► tls ──► crypto, transport
```

Install a single layer for a targeted use case, or install **`browsersmith`** to get the whole stack behind one `fetch()` (Workers: `@browsercore/fetch` + `@browsercore/platform-workers`).
