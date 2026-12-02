![header](docs/browsersmith.png)

---

[![npm version](https://img.shields.io/npm/v/browsersmith)](https://www.npmjs.com/package/browsersmith)
[![CI](https://img.shields.io/github/actions/workflow/status/jverneuer/browsersmith/ci.yml?label=ci)](https://github.com/jverneuer/browsersmith/actions/workflows/ci.yml)

A TypeScript networking stack that impersonates real browsers at the wire level.
Composes independently published `@browsercore/*` packages into a single `fetch()`
whose TLS ClientHello (JA3/JA4), HTTP/2 SETTINGS, and header naming and
ordering are driven by browser profiles. Fingerprints are pinned at hash level
against real captures: `chrome-140` carries the JA4 of the Chrome 146 capture
(`t13d1516h2_8daaf6152771_d8a2da3f94cd`; tests/fingerprint-computation.test.ts
pins the JA4 and the JA3 normalized extension set), and `chrome-158` the JA4
measured for the Chrome 158.0.8127.91 capture
(`t13d1517h2_8daaf6152771_cb7bf5808d99`; tests/crawl-targets-tls-h2-profiles.test.ts
pins it on the wire). tests/impersonation-config.test.ts pins the Akamai HTTP/2
fingerprint components (SETTINGS order, connection WINDOW_UPDATE,
pseudo-header order), and HTTP/2 SETTINGS byte-compare
exactly against the real chrome-140 SETTINGS capture shipped in the published
`@browsercore/testing` package (SETTINGS have no randomised fields). The
emitted extension order is Chrome's canonical pre-permutation order; Chrome
itself shuffles its extension order on every handshake.

browsersmith is the **composition root**. It's the only package allowed `node:*`
imports. It assembles a single `Platform` object (lazily, on first use) that
threads runtime capabilities down through options, making every protocol
package runtime-agnostic and independently swappable. Edge consumers import
[`browsersmith/core`](#platform-the-composition-root) instead and compose
their own Platform.

## Install

```sh
npm install browsersmith
```

Node ≥ 26. Zero native dependencies: the whole stack is pure TypeScript.

## What it does

```typescript
import { fetch, createClient } from "browsersmith";

// Impersonation is on by default (chrome-140). Plain and simple:
const response = await fetch("https://example.com");

// Reusable client for connection pooling:
const client = createClient();
try {
    const r1 = await client.fetch("https://example.com");
    const r2 = await client.fetch("https://example.com/api", { method: "POST" });
} finally {
    await client.close();
}

// Want a specific browser? Pick it:
const ff = createClient({ profile: "firefox-128" });

// Want no impersonation at all? Opt out:
const plain = createClient({ profile: "none" });
```

## Crawling a URL list

`crawl(urls, options?)` walks a list of URLs through one pooled client and
cookie jar and resolves with a `CrawlResult` per URL, in input order. A failed
fetch becomes `{ ok: false, error }` and does not abort the batch. Its
`delayMs` politeness pause runs after every URL, including the last; the pause
waits on a ref'd timer, so a pending crawl keeps the process alive until it
settles and awaiting `crawl()` always yields its results.

| Option | Default | Meaning |
|---|---|---|
| `concurrency` | `1` | In-flight request cap for the crawl. Normalized silently: non-finite or below 1 falls back to 1, fractional values floor toward zero (`2.5` starts two workers). |
| `delayMs` | `0` | Politeness delay after every URL in ms, including the last, on a ref'd timer. Normalized silently: non-finite or negative values behave as 0. |
| `timeoutMs` | stack default (30 s) | Per-URL request timeout in ms. Normalized silently: negative or non-finite values become 0 (fail fast); omitted leaves the stack's own default. |

The numeric options normalize rather than throw, so one bad value read from an
environment variable cannot crash or stall a run.

`crawl()` shares one cookie jar across its requests and leaves a caller-provided
jar populated when it returns: closing the crawl's client drains the connection
pool without clearing the jar, so a later `crawl()` with the same jar replays
the session and `serializeJar()` captures it. With `concurrency` above 1, each
in-flight request owns its connection to the origin (HTTP/1.1 connections are
exclusive while busy), so every response is paired with its own request. Full
guide: [docs/scraping.md](docs/scraping.md).


## Use with Crawlee

Drop browsersmith into any Crawlee crawler and every request carries a
browser-profile-driven TLS/HTTP2 fingerprint plus per-request proxy rotation, with
zero native dependencies, and it drops in next to `FetchHttpClient`:

```ts
import { CheerioCrawler } from "crawlee";
import { BrowsersmithHttpClient } from "@browsercore/crawlee";

const crawler = new CheerioCrawler({
    httpClient: new BrowsersmithHttpClient(),
});
```

Works with `CheerioCrawler`, `HttpCrawler`, `BasicCrawler`, and anything else
built on `@crawlee/http-client`. Crawlee keeps the queue, retries, sessions,
and autoscaling; browsersmith owns the wire. Full guide:
[docs/crawlee.md](docs/crawlee.md). Package:
[@browsercore/crawlee on npm](https://www.npmjs.com/package/@browsercore/crawlee).

## Browser Impersonation

Browsersmith impersonates real browsers at the network level: every layer a
bot detector inspects is reproduced from a browser profile:

- **TLS fingerprinting**: Chrome, Firefox, Safari, Edge profiles with correct
  cipher-suite ordering, extension ordering, GREASE (RFC 8701), post-quantum key
  shares (X25519MLKEM768), and signature algorithms. The ClientHello JA3/JA4
  matches the pinned goldens — `t13d1516h2_8daaf6152771_d8a2da3f94cd` for the
  Chrome 146 capture behind `chrome-140`, `t13d1517h2_8daaf6152771_cb7bf5808d99`
  for the Chrome 158.0.8127.91 capture behind `chrome-158` — in Chrome's
  canonical pre-permutation extension order (Chrome itself shuffles extension
  order on every handshake).
- **HTTP/2 fingerprinting**: Browser-specific SETTINGS values, window sizes,
  and priority semantics. The Akamai HTTP/2 fingerprint (SETTINGS order +
  WINDOW_UPDATE + PRIORITY frames) matches the target browser.
- **HTTP/1.1 fingerprinting**: Chrome-true header names, order, and defaults.
  Field names are Title-Cased per token (`Accept-Language`,
  `Upgrade-Insecure-Requests`) with the client-hint family lowercase
  (`sec-ch-ua`, `sec-ch-ua-mobile`, `sec-ch-ua-platform`), and the wire order
  is the profile's declared `http1.headerOrder`: Host first, then Connection,
  then the sec-ch-ua block. Defaults cover sec-ch-ua, sec-fetch-* and
  accept-encoding for each browser family.
- **JA3/JA4 validation**: Built-in profile validation against golden captures
  via `buildExpectedClientHello` and `validateProfileAgainstCapture`.
- **Cookie + header fidelity**: `FetchResponse.getSetCookie()`
  returns every `Set-Cookie` header verbatim on both HTTP/1.1 and HTTP/2
  (multiple `Set-Cookie` lines are never collapsed), duplicate response headers
  are preserved via `getHeaderValues()`, and HEAD/204/304 responses leave
  pooled keep-alive connections open.

### Usage

```typescript
import { fetch, createClient, platform, PROFILES } from "browsersmith";

// One-shot fetch with the chrome-140 profile applied:
const response = await fetch("https://example.com", {
    profile: PROFILES["chrome-140"],
}, platform);

// Reusable client for connection pooling + cookie jar:
const client = createClient({ profile: PROFILES["chrome-140"], platform });
```

### Available profiles

Pinned in the `PROFILES` const:

| Profile | Browser | Post-quantum key share |
|---------|---------|----------------------|
| `chrome-140` | Chrome 140+ | X25519MLKEM768 |
| `chrome-158` | Chrome 158.0.8127.91 | X25519MLKEM768 |
| `firefox-128` | Firefox 128+ | n/a |

In the registry via `getProfile()` (see [docs/profiles.md](docs/profiles.md)):

| Profile | Browser | Notes |
|---------|---------|-------|
| `safari-17` | Safari 17.x | wire-correct h2 SETTINGS |
| `safari-18` | Safari 18.x | wire-correct h2 SETTINGS |
| `chrome-120`, `chrome-128`, `firefox-120`, `firefox-135`, `edge-120`, `edge-128` | older Chrome/Firefox/Edge | |

### Verification

Each profile carries the full fingerprint data that protocol layers translate
into wire bytes. The test suites in `tests/impersonation-config.test.ts` and
`tests/fingerprint-computation.test.ts` verify the profile → protocol config →
ClientHello projection pipeline.

## Proxy

Route requests through an HTTP CONNECT or SOCKS5 proxy with the `proxy` option. Set it once on `createClient()` as a client-level default, or override it per request. Proxied connections are pooled per origin+proxy pair, and the browser fingerprint travels through the tunnel unchanged.

```typescript
import { createClient, parseProxyUrl, platform, PROFILES } from "browsersmith";

// Client-level default: every request from this client tunnels through it
const client = createClient({
    profile: PROFILES["chrome-140"],
    proxy: parseProxyUrl("socks5h://user:pass@proxy.example.com:1080"),
    platform,
});
```

```typescript
// Per-request override: rotate to a different exit for a single call
const response = await client.fetch("https://example.com", {
    proxy: parseProxyUrl("http://rotating-proxy.example.com:8080"),
});
```

`socks5` resolves the target hostname locally and sends the IP; `socks5h` sends the hostname verbatim and lets the **proxy** resolve it. Prefer `socks5h` when local DNS would leak or misresolve the target. Configs that don't come from a URL can be passed as object literals: `{ scheme: "http", host: "127.0.0.1", port: 8080 }`.

Tunnel failures surface as `FetchProxyError` with the underlying proxy error kind preserved on `proxyKind`, so auth failures, tunnel refusals and handshake corruption are distinguishable without importing `@browsercore/proxy`:

```typescript
import { FetchProxyError } from "browsersmith";

try {
    await client.fetch("https://example.com");
} catch (err) {
    if (err instanceof FetchProxyError) {
        console.error("proxy failed:", err.proxyKind, err.message); // e.g. "ProxyAuthError"
    }
}
```

## Certificate verification

By default every HTTPS connection is verified Chrome-style against the
platform's root store, or against the anchors you supply: a
`certificateVerification` left unset resolves to `"chrome"`.
`tls: { certificateVerification: "none" }` skips verification, and
`"custom"` runs the same engine with your own sub-policy.

The `tls` option is a policy object carried on `createClient()`
(and on every `crawl()`), threaded verbatim onto every TLS connection the
client dials (direct or proxied, TLS always terminates at the origin). It
carries three fields:

| Field | Values | Meaning |
|---|---|---|
| `certificateVerification` | `"none"` \| `"chrome"` \| `"custom"` | the certificate-authentication big switch |
| `certificatePolicy` | object | sub-policy for the `"custom"` mode (leniency flags, key-size floors, …) |
| `trustAnchors` | raw DER roots | the anchors a verifying mode runs against |

The policy is validated once at `createClient`, before any I/O: an invalid
one, such as a key outside the certificate surface (the fingerprint fields stay
owned by the browser profile) or `"none"` carrying anchors beside it, raises a
`FetchConfigError` (match via `err.kind === "FetchConfigError"`; the class
itself is not re-exported here). Every default inside the policy is
`@browsercore/tls`'s default; see the certificate-validation notes in that
package's README for the exact checks and limitations. The one stable
limitation: no revocation checking.

### `"chrome"`: Chrome's policy against the runtime's root store

```typescript
import { createClient } from "browsersmith";

const client = createClient({
    tls: { certificateVerification: "chrome" },
});
```

This runs Chrome 140's certificate policy (hostname matching, anchored path
validation with every sub-policy pinned at its Chrome value) against the
trust anchors the runtime offers. With no explicit anchors anywhere, those
anchors come from `platform.trust.rootStore()`: the DER roots the Node
runtime itself ships (`rootCertificates` from `node:tls` plus any
certificates added through the `NODE_EXTRA_CA_CERTS` environment variable).
It is the runtime's own root program, the NODE store, not the operating
system's certificate store, and not Chrome's store: the mode pins Chrome's
verification policy, while the root list is the runtime's. The store is read
lazily and at most once per client.

### `"none"`: no certificate authentication

```typescript
import { createClient } from "browsersmith";

const client = createClient({
    tls: { certificateVerification: "none" },
});
```

Hostname check, signature-algorithm sweep, path validation and every
sub-policy are skipped; the certificate message must still parse and the
proof-of-possession signature over the handshake transcript is still checked
("none" means "trust no checks", not "accept garbage bytes"). `"none"`
carrying anchors beside it (through `tls.trustAnchors` or the client-level
`trustAnchors` option) is a `FetchConfigError` at `createClient`: anchors
next to a mode that skips every certificate check are a contradiction, not a
downgrade path.

### `"custom"`: Chrome's engine with your sub-policy

Custom roots (a private CA, a pinned self-signed service) come as raw DER.
Convert PEM with `pemToDer` from `@browsercore/tls`. `"custom"` runs the same
engine as `"chrome"` with the same defaults, each sub-policy overridable:

```typescript
import { readFileSync } from "node:fs";
import { pemToDer } from "@browsercore/tls";
import { createClient } from "browsersmith";

const root = pemToDer(readFileSync("internal-root-ca.pem", "utf8"));
const client = createClient({
    tls: {
        certificateVerification: "custom",
        trustAnchors: [root],
        certificatePolicy: { allowSelfSigned: true },
    },
});
```

`allowSelfSigned` is a leniency flag: the path may end at a self-signed leaf.
Every other sub-policy stays at its Chrome default (the full field list:
`verifyHostname`, `allowCommonNameFallback`, `allowUntrustedRoot`,
`validityToleranceSeconds`, `minimumRsaKeyBits`, `maxIntermediates`, …) is in
the `@browsercore/tls` README, "Certificate verification modes"). A chain
that cannot be anchored (or an expired, host-mismatched, or
rejected-algorithm certificate) fails the handshake with the typed
certificate error reachable through `FetchError.cause`.

### Anchor precedence and the legacy option

The client-level `trustAnchors` option keeps working and combines with `tls`:

```typescript
import { createClient, systemTrustAnchors } from "browsersmith";

const client = createClient({ trustAnchors: systemTrustAnchors() });
```

Anchors resolve in a fixed order (`tls.certificatePolicy.trustAnchors` >
`tls.trustAnchors` > the client-level `trustAnchors` option > the runtime's
root store), and the store is consulted only for a verifying mode when no
anchor source is set anywhere. `systemTrustAnchors()` is lazy and memoized:
importing performs no work, the first call reads and converts, later calls
return the same frozen array.

`tls` and `trustAnchors` are client-level only by design: there is no
per-request override (each policy or anchor set would need its own
connection-pool key). Create a second client instead. `crawl(urls, { tls })`
takes the same policy and threads it into the client it creates; it applies
to the default TCP + TLS path only. The experimental `http3` crawl path
performs no certificate verification (neither chain validation nor a hostname
check); it keeps working under the verified-by-default stack only because
`@browsercore/quic` passes an explicit unverified certificate policy, and
trust anchors and certificate policies are not supported on that path.

## Architecture

```
@browsercore/contracts (shared interfaces + Platform service contracts)
        ▲
        │
  ┌──────┼─────────────────────────────┐
  │      │                             │
  ▼      ▼                             ▼
transport   tls   http1   http2   http3   quic   fetch   crypto   compression
  │         │      │       │       │       │       │        │         │
  └─────────┴──────┴───────┴───────┴───────┴───────┴────────┴─────────┘
                                    ▼
                           browsersmith (composition root, builds Platform)
```

## Platform: the composition root

The `Platform` object groups runtime capabilities per-service, then
per-runtime. Adding a new runtime (Bun, Deno, Workers) means implementing
each service's interfaces, and no protocol package changes. Every bundle is
OPTIONAL: a platform carries exactly the capabilities its
runtime has; consumers resolve the bundle they use and name it when missing.

```ts
interface Platform {
    readonly network?: Network;         // tcp + dns + udp factory (each optional)
    readonly crypto?: Crypto;           // provider (single randomness source)
    readonly compression?: Compression; // gzip/deflate/brotli sync shape
    readonly events?: EventProvider;    // EventTarget-backed emitter
    readonly telemetry?: Telemetry;     // logger + tracer + metrics
    readonly time?: Time;               // Time ≡ Clock (the canonical time contract)
    readonly trust?: Trust;             // rootStore(): the runtime's root store (raw DER)
}
```

### The default platform is LAZY

`import { platform } from "browsersmith"` gives you a forwarding view with a
getter per bundle over a memoized instance built on first access:
importing the package performs zero adapter work, cold starts on
Workers/edge don't pay for Node adapters they never touch, and bundlers can
tree-shake the assembly (and the adapters behind it) when nothing reads it.
The `nodeEventProvider` singleton is lazy the same way: no `EventEmitter`
until the first call.

### The platform's root store

The platform exposes the runtime's root store through `trust.rootStore()`: a
frozen array of raw DER root certificates, served from the same lazy,
memoized `systemTrustAnchors()` adapter (the default `createPlatform()` call
reuses it; a `trust: { rootStore }` option replaces it wholesale). The store
is the runtime's own root program (Node's bundled Mozilla store plus any
`NODE_EXTRA_CA_CERTS` additions), not Chrome's. By default every HTTPS
connection is verified Chrome-style against this store, or against the
anchors you supply; `tls: { certificateVerification: "none" }` skips
verification and `"custom"` takes a sub-policy
(see [Certificate verification](#certificate-verification)).

### `browsersmith/core`, the runtime-free entry

```ts
import { fetch, createClient, PROFILES } from "browsersmith/core";
```

The `./core` subpath exports ONLY the platform-neutral surface: the `fetch()`
composition, browser profiles, the cookie jar, and the `@browsercore/contracts`
types (`Platform`, `Net`, `UdpSocketFactory`, `Clock`, …) an edge consumer
composes against. Zero Node built-in imports (enforced by the core-entry test
suite, not by a release gate: a source-graph walk runs on every test pass,
and the built `dist/core.js` is re-checked whenever it exists), no platform
adapters, no `crawl()`. Node consumers should use the main entry. `./core` exists for runtimes composing
their own Platform. The `fetch()`/`createClient()` re-exported here are
`@browsercore/fetch`'s own functions, so they require a platform (or, at
minimum, an `events` provider). The main entry's default-platform injection
does not apply to this subpath.

**Cloudflare Workers recipe**: `browsersmith/platform-workers` composition is
simply `@browsercore/fetch` + `@browsercore/platform-workers` (install both;
browsersmith cross-links, not re-exports, so the Node adapters never enter an
edge bundle graph):

```ts
import { platformWorkers } from "@browsercore/platform-workers";
import { createClient } from "@browsercore/fetch";

const client = createClient({ profile: "chrome-140", platform: platformWorkers() });
```

### Injected TLS handshake engine (HTTP/3 path)

`@browsercore/quic` consumes the contracts `TlsHandshakeEngine` interface,
never `@browsercore/tls` directly (the no-hard-wires invariant). browsersmith
supplies the implementation and passes it explicitly at every `connectQuic`
call site, so quic's deprecated dynamic-import default never runs for
browsersmith consumers:

```ts
import { connectQuic, createTlsHandshakeEngine } from "browsersmith";

const quic = await connectQuic({
    /* transport, peer, ids, timeouts … */
    handshakeEngine: createTlsHandshakeEngine(), // @browsercore/tls, wrapped
});
```

### UDP is a factory, not a socket

`nodeUdp` implements `UdpSocketFactory`: `connect(address)` binds a FRESH
ephemeral `node:dgram` socket (udp4/udp6 by address family) per call and
returns a `DatagramTransport` view; `close()` releases that one socket. There
is no module-scope socket and no import-time bind, so two concurrent QUIC
"connections" never share a receive queue, and a UDP-less runtime can omit
the bundle entirely.

### Platform services (in `src/platform/`)

| Service | Node adapter | Contract |
|---------|-------------|----------|
| **network** | `network/node/{net,dns,udp}.ts` | `Network { tcp, dns, udp: UdpSocketFactory }` |
| **trust** | `network/node/trust-anchors.ts` (`systemTrustAnchors`, lazy + memoized) | `Trust { rootStore }`: DER roots (Node's bundled Mozilla store + `NODE_EXTRA_CA_CERTS`), the default anchor source behind Chrome-style verification |
| **crypto** | `crypto/node/node-crypto-provider.ts` | `Crypto { provider }` |
| **compression** | `compression/node/compression.ts` | `Compression` |
| **events** | `events/node/event-provider.ts` (lazy singleton) | `EventProvider` |
| **telemetry** | `telemetry/noop/no-op-telemetry.ts` | `NoOpTelemetry` (default) |
| **time** | `time/node/time.ts` | `Time ≡ Clock` (`now`/`monotonic`/`sleep`/`setTimeout`/`clearTimeout`) |

## Packages

### Leaf packages (no `node:*` imports)
| Package | Purpose |
|---------|---------|
| **@browsercore/contracts** [![npm version](https://img.shields.io/npm/v/@browsercore/contracts)](https://www.npmjs.com/package/@browsercore/contracts) [![CI](https://img.shields.io/github/actions/workflow/status/jverneuer/browsercore-contracts/ci.yml?label=ci)](https://github.com/jverneuer/browsercore-contracts/actions/workflows/ci.yml) | Shared interfaces, Platform service contracts, models, IANA codes |
| **@browsercore/crypto** [![npm version](https://img.shields.io/npm/v/@browsercore/crypto)](https://www.npmjs.com/package/@browsercore/crypto) [![CI](https://img.shields.io/github/actions/workflow/status/jverneuer/browsercore-crypto/ci.yml?label=ci)](https://github.com/jverneuer/browsercore-crypto/actions/workflows/ci.yml) | Pure types, errors, utils (Node backend in browsersmith) |
| **@browsercore/transport** [![npm version](https://img.shields.io/npm/v/@browsercore/transport)](https://www.npmjs.com/package/@browsercore/transport) [![CI](https://img.shields.io/github/actions/workflow/status/jverneuer/browsercore-transport/ci.yml?label=ci)](https://github.com/jverneuer/browsercore-transport/actions/workflows/ci.yml) | TCP + DNS byte stream (event backend injected) |
| **@browsercore/compression** [![npm version](https://img.shields.io/npm/v/@browsercore/compression)](https://www.npmjs.com/package/@browsercore/compression) [![CI](https://img.shields.io/github/actions/workflow/status/jverneuer/browsercore-compression/ci.yml?label=ci)](https://github.com/jverneuer/browsercore-compression/actions/workflows/ci.yml) | Pure types, errors, utils (Node backend in browsersmith) |
| **@browsercore/cookies** [![npm version](https://img.shields.io/npm/v/@browsercore/cookies)](https://www.npmjs.com/package/@browsercore/cookies) [![CI](https://img.shields.io/github/actions/workflow/status/jverneuer/browsercore-cookies/ci.yml?label=ci)](https://github.com/jverneuer/browsercore-cookies/actions/workflows/ci.yml) | RFC 6265 cookie jar |

### Layer 1 (protocol primitives)
| Package | Depends on | Purpose |
|---------|------------|---------|
| **@browsercore/tls** [![npm version](https://img.shields.io/npm/v/@browsercore/tls)](https://www.npmjs.com/package/@browsercore/tls) [![CI](https://img.shields.io/github/actions/workflow/status/jverneuer/browsercore-tls/ci.yml?label=ci)](https://github.com/jverneuer/browsercore-tls/actions/workflows/ci.yml) | crypto, transport, contracts | TLS 1.3 client (RFC 8446) with an RFC 5246 TLS 1.2 fallback the server may select: the twelve suites Chrome advertises — six ECDHE AEAD (ECDHE_RSA / ECDHE_ECDSA × AES-128-GCM / AES-256-GCM / ChaCha20-Poly1305), two ECDHE_RSA AES-CBC-SHA and four static-RSA suites (jverneuer/browsercore-tls#54); JA3/JA4 |
| **@browsercore/http1** [![npm version](https://img.shields.io/npm/v/@browsercore/http1)](https://www.npmjs.com/package/@browsercore/http1) [![CI](https://img.shields.io/github/actions/workflow/status/jverneuer/browsercore-http1/ci.yml?label=ci)](https://github.com/jverneuer/browsercore-http1/actions/workflows/ci.yml) | transport, contracts | HTTP/1.1 client |
| **@browsercore/http2** [![npm version](https://img.shields.io/npm/v/@browsercore/http2)](https://www.npmjs.com/package/@browsercore/http2) [![CI](https://img.shields.io/github/actions/workflow/status/jverneuer/browsercore-http2/ci.yml?label=ci)](https://github.com/jverneuer/browsercore-http2/actions/workflows/ci.yml) | crypto, transport, contracts, zod | HTTP/2 framing, HPACK, stream multiplexing |
| **@browsercore/proxy** [![npm version](https://img.shields.io/npm/v/@browsercore/proxy)](https://www.npmjs.com/package/@browsercore/proxy) [![CI](https://img.shields.io/github/actions/workflow/status/jverneuer/browsercore-proxy/ci.yml?label=ci)](https://github.com/jverneuer/browsercore-proxy/actions/workflows/ci.yml) | zod, contracts | HTTP CONNECT + SOCKS5/5h proxy tunnels |
| **@browsercore/profiles** [![npm version](https://img.shields.io/npm/v/@browsercore/profiles)](https://www.npmjs.com/package/@browsercore/profiles) [![CI](https://img.shields.io/github/actions/workflow/status/jverneuer/browsercore-profiles/ci.yml?label=ci)](https://github.com/jverneuer/browsercore-profiles/actions/workflows/ci.yml) | contracts | Browser fingerprint definitions |
| **@browsercore/platform-workers** [![npm version](https://img.shields.io/npm/v/@browsercore/platform-workers)](https://www.npmjs.com/package/@browsercore/platform-workers) [![CI](https://img.shields.io/github/actions/workflow/status/jverneuer/browsercore-platform-workers/ci.yml?label=ci)](https://github.com/jverneuer/browsercore-platform-workers/actions/workflows/ci.yml) | @noble/curves, @noble/hashes, @noble/ciphers, @noble/post-quantum, contracts, fetch (peer) | Cloudflare Workers platform adapter: browser-profile-driven TLS on Workers (pure-noble crypto, cloudflare:sockets shim) |

### Layer 2 (composed protocols)
| Package | Depends on | Purpose |
|---------|------------|---------|
| **@browsercore/quic** [![npm version](https://img.shields.io/npm/v/@browsercore/quic)](https://www.npmjs.com/package/@browsercore/quic) [![CI](https://img.shields.io/github/actions/workflow/status/jverneuer/browsercore-quic/ci.yml?label=ci)](https://github.com/jverneuer/browsercore-quic/actions/workflows/ci.yml) | tls, crypto, contracts, transport | QUIC transport (RFC 9000) |
| **@browsercore/fetch** [![npm version](https://img.shields.io/npm/v/@browsercore/fetch)](https://www.npmjs.com/package/@browsercore/fetch) [![CI](https://img.shields.io/github/actions/workflow/status/jverneuer/browsercore-fetch/ci.yml?label=ci)](https://github.com/jverneuer/browsercore-fetch/actions/workflows/ci.yml) | tls, http1, http2, proxy, crypto, cookies, compression, profiles, transport, contracts | Composes layers into `fetch()` API |

### Layer 3
| Package | Depends on | Purpose |
|---------|------------|---------|
| **@browsercore/http3** [![npm version](https://img.shields.io/npm/v/@browsercore/http3)](https://www.npmjs.com/package/@browsercore/http3) [![CI](https://img.shields.io/github/actions/workflow/status/jverneuer/browsercore-http3/ci.yml?label=ci)](https://github.com/jverneuer/browsercore-http3/actions/workflows/ci.yml) | zod, contracts | HTTP/3 framing + QPACK |

### Entrypoint & tooling
| Package | Purpose |
|---------|---------|
| **browsersmith** [![npm version](https://img.shields.io/npm/v/browsersmith)](https://www.npmjs.com/package/browsersmith) [![CI](https://img.shields.io/github/actions/workflow/status/jverneuer/browsersmith/ci.yml?label=ci)](https://github.com/jverneuer/browsersmith/actions/workflows/ci.yml) | Composition root + customer-facing entrypoint, `crawl()` helper |
| **@browsercore/crawlee** [![npm version](https://img.shields.io/npm/v/@browsercore/crawlee)](https://www.npmjs.com/package/@browsercore/crawlee) [![CI](https://img.shields.io/github/actions/workflow/status/jverneuer/browsercore-crawlee/ci.yml?label=ci)](https://github.com/jverneuer/browsercore-crawlee/actions/workflows/ci.yml) | Crawlee HttpClient adapter: depends on `browsersmith`, `@browsercore/fetch`, `@browsercore/transport` (peer `@crawlee/http-client`); wire-level browser impersonation inside Crawlee |
| **@browsercore/devtools** [![npm version](https://img.shields.io/npm/v/@browsercore/devtools)](https://www.npmjs.com/package/@browsercore/devtools) [![CI](https://img.shields.io/github/actions/workflow/status/jverneuer/browsercore-devtools/ci.yml?label=ci)](https://github.com/jverneuer/browsercore-devtools/actions/workflows/ci.yml) | Packet inspector, visualizers, CLI |
| **@browsercore/testing** [![npm version](https://img.shields.io/npm/v/@browsercore/testing)](https://www.npmjs.com/package/@browsercore/testing) [![CI](https://img.shields.io/github/actions/workflow/status/jverneuer/browsercore-testing/ci.yml?label=ci)](https://github.com/jverneuer/browsercore-testing/actions/workflows/ci.yml) | Golden captures, protocol verification |
| **@browsercore/dev** [![npm version](https://img.shields.io/npm/v/@browsercore/dev)](https://www.npmjs.com/package/@browsercore/dev) [![CI](https://img.shields.io/github/actions/workflow/status/jverneuer/browsercore-dev/build.yml?label=ci)](https://github.com/jverneuer/browsercore-dev/actions/workflows/build.yml) | Shared build, lint, test, coverage tooling |

## Data Flow

```
BrowserProfile (contracts/, strings + arrays)
  → profileToTlsConfig() (fetch/profile.ts)
    → ClientHelloConfig (tls/)
      → cipherSuiteToWire() (tls/handshake/client-hello.ts)
        → uses CIPHER_SUITE_CODES (contracts/)
```

## ALPN-Driven Protocol Dispatch

```
TLS ALPN result
  → "h2" → HTTP/2 with profile-seeded SETTINGS
  → else → HTTP/1.1 with profile-ordered headers
```

HTTP/3 is opt-in via the `crawl()` helper's `http3` factory. It is not part of the default ALPN dispatch.

## Commands

Run from each package's directory:

```sh
npm run build        # tsc (emit to dist/)
npm run typecheck    # tsc --noEmit
npm run lint         # oxlint --type-aware src/
npm test             # vitest run
npx vitest run --coverage   # coverage report (≥94% threshold)
```

## Coverage

CI enforces a 93% coverage floor (statements, branches, functions, lines); individual packages set their own thresholds in `vitest.config.ts` (this repo: 94%).

## Coding Standards

Every `@browsercore/*` package enforces shared `CODING_STANDARDS.md` rules:

- **Strict mode always**: `noUncheckedIndexedAccess` and `exactOptionalPropertyTypes` are non-negotiable
- **No `any`**: external data comes in as `unknown`, then gets validated
- **Discriminated unions for state**, no nullable-field combos
- **Branded ID types**: `StreamId`, `ConnectionId`, `SessionId` are opaque branded types
- **Interfaces for domain objects, type aliases for states/constraints**
- **Immutable data + `readonly`** everywhere
- **Exhaustive switches** with `assertNever(x)` in the default branch

## Contributing

Contributions are very welcome, and not just code. A great bug report, a fingerprint reproduction, a golden capture or a docs fix moves the project forward just as much as a PR.

- **New here?** Read the [contribution guide](CONTRIBUTING.md), it's written to get you started in minutes.
- **Questions?** Ask in [Discussions](https://github.com/jverneuer/browsersmith/discussions). No wrong questions.
- **First issue?** Browse [`good first issue`](https://github.com/jverneuer/browsersmith/issues?q=is%3Aissue+is%3Aopen+label%3A%22good+first+issue%22).
- **Security?** Report privately via [SECURITY.md](SECURITY.md), never in a public issue.

## License

MIT

---

<div align="center">

**You found the unicorn.**

It lives at the bottom of this README because almost nobody scrolls this far. Since you did, legend says the rest of your day is going to be amazing. That's not a feature, it's a law.

</div>
