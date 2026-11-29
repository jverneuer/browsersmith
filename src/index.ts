/**
 * browsercore — customer-facing entrypoint.
 *
 * One install composes the entire browsercore networking and impersonation
 * stack: browser-profile-driven TLS + HTTP/2 fingerprints, cookie jar, redirect
 * handling, and content negotiation behind a single `fetch()` call.
 *
 * Most consumers only need {@link fetch} and {@link createClient}. Every
 * client impersonates a real browser by default (chrome-140); pick another
 * profile with `profile: "firefox-128"` (etc.), or pass `profile: "none"` for
 * the bare, non-impersonated runtime stack. See `examples/` for crawling,
 * crawler-detection defeat, and protocol selection.
 *
 * @packageDocumentation
 */

// The headline API: a fetch() that composes TLS + profile + HTTP/1.1|HTTP/2.
export {
    fetch,
    createClient,
    DEFAULT_PROFILE,
    NO_IMPERSONATION,
    resolveProfile,
} from "./client.js";
export type { ClientProfile, ClientInit, ClientRequestInit } from "./client.js";
export type {
    FetchClient,
    FetchClientOptions,
    TlsPolicy,
} from "@browsercore/fetch";

export {
    FetchError,
    FetchProxyError,
    FetchTimeoutError,
    ProtocolError,
    RedirectError,
} from "@browsercore/fetch";

export type {
    FetchMethod,
    FetchOptions,
    FetchRequestId,
    FetchResponse,
    ParsedUrl,
    RedirectPolicy,
} from "@browsercore/fetch";

// Browser profiles — pick a real browser's TLS/HTTP fingerprint.
export {
    getProfile,
    listProfiles,
    registerProfile,
} from "@browsercore/profiles";
export type {
    BrowserProfile,
    ProfileId,
    ProfileName,
    TlsProfile,
    Http1Profile,
    Http2Profile,
} from "@browsercore/profiles";

// Cookie jar — persists cookies across requests (session continuity).
export { createCookieJar, serializeJar, deserializeJar } from "@browsercore/cookies";
export type { CookieJar, CookieUrl, Cookie } from "@browsercore/cookies";

// Proxy tunnels — HTTP CONNECT and SOCKS5/5h via @browsercore/proxy.
// Consumers normally reach these through the `proxy` option: a client-level
// default on createClient(), overridable per request on fetch(). The pieces
// below are re-exported for building configs from proxy URLs (parseProxyUrl),
// matching the typed error hierarchy without importing @browsercore/proxy,
// and dialing tunnels outside the fetch path entirely (connectViaProxy).
export { connectViaProxy, parseProxyUrl } from "@browsercore/proxy";
export type {
    ProxyConfig,
    ProxyCredentials,
    ProxyScheme,
    ProxyTarget,
} from "@browsercore/proxy";
export {
    ProxyAuthError,
    ProxyConfigError,
    ProxyError,
    ProxyHandshakeError,
    ProxyTunnelError,
} from "@browsercore/proxy";

// HTTP/3 over QUIC — QUIC transport + HTTP/3 framing + QPACK. Composes the
// same fetch() seam as HTTP/1.1 and HTTP/2; not yet wired into the default
// ALPN dispatch in @browsercore/fetch (opt-in via createHttp3Connection).
export { connectHttp3, Http3ConnectionImpl } from "@browsercore/http3";
export type {
    Http3Connection,
    Http3Options,
    Http3Request,
    Http3Response,
} from "@browsercore/http3";
export {
    FrameParseError as Http3FrameParseError,
    GoawayReceivedError,
    Http3Error,
    PushCancelledError,
    QpackDecodeError,
    SettingsAckTimeoutError,
    SettingsViolationError,
} from "@browsercore/http3";
export type {
    HeaderField as Http3HeaderField,
    HeaderBlock as Http3HeaderBlock,
    Http3SettingsMap,
    Http3StreamTypeValue,
    Http3FrameTypeValue,
} from "@browsercore/http3";

// QUIC transport — RFC 9000 packet headers, frames, packet protection,
// streams, and connection lifecycle over a datagram (UDP) transport. The
// transport layer HTTP/3 runs on.
export { connectQuic, QuicConnectionImpl } from "@browsercore/quic";
export type {
    QuicConnection,
    QuicOptions,
    QuicStream,
    QuicTransportParameters,
    DatagramTransport,
    DatagramCloseReason,
    ConnectionId,
    StreamId,
    StreamState,
    StreamCloseReason,
    UdpAddress,
} from "@browsercore/quic";
export {
    ConnectionClosedError,
    FlowControlError,
    FrameParseError as QuicFrameParseError,
    HandshakeTimeoutError,
    PacketParseError,
    QuicError,
    ResetStreamError,
    StopSendingError,
    TransportParameterError,
} from "@browsercore/quic";

// Convenience: the recommended starter profile ids.
export { PROFILES } from "./profiles.js";
export { crawl, type CrawlOptions, type CrawlResult } from "./crawl.js";

// Platform composition root — the single seam for all runtime dependencies.
// browsersmith is the ONLY package allowed node:* imports. The default
// Platform is LAZY (assembled on first bundle access — see wiring.ts); tests
// and custom runtimes build their own via createPlatform().
export { platform, createPlatform, createTlsHandshakeEngine, defaultTlsHandshakeEngine } from "./wiring.js";
export type { Platform, PlatformOptions, CompletePlatform, AssembledPlatform } from "./platform/index.js";

// TLS handshake engine injection — the @browsercore/tls-backed implementation
// of the contracts `TlsHandshakeEngine`, passed explicitly at every connectQuic
// call site (quic's deprecated dynamic default is dead code here).
export type { TlsHandshakeEngine } from "@browsercore/contracts";

// Platform adapters — Node.js implementations of the platform contracts.
// These are the only files in the stack that import node:net / node:dns /
// node:dgram / node:crypto / node:zlib / node:events / node:tls / node:fs
// (trust-anchors reads the Node root store). Consumers on other runtimes
// (Bun, Deno, ...) provide their own adapters via createPlatform().
// systemTrustAnchors is deliberately NOT in `browsersmith/core` — core must
// stay runtime-free (see src/core.ts and the core-entry leak proof).
export { nodeNet, nodeDns, nodeUdp, systemTrustAnchors } from "./platform/network/node/index.js";
export { nodeCryptoProvider } from "./platform/crypto/node/index.js";
export { nodeCompression } from "./platform/compression/node/index.js";
export { nodeEventProvider } from "./platform/events/node/index.js";
export { noOpTelemetry } from "./platform/telemetry/noop/index.js";
export { nodeTime } from "./platform/time/node/index.js";

// Re-export contracts so consumers can pull interfaces from one place.
export type { Net, Socket, DnsResolver, ConnectOptions, IPAddress } from "@browsercore/contracts";
export type { EventProvider } from "./platform/events/node/index.js";
export type { Telemetry } from "./platform/telemetry/noop/index.js";
export type { Time } from "./platform/time/node/index.js";
