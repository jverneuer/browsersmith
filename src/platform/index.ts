/**
 * Platform composition root for browsersmith.
 *
 * This module is the single seam where all runtime dependencies are assembled
 * into a `Platform` object. browsersmith is the ONLY package in the stack
 * allowed to import `node:*` modules — every other package depends on the
 * `@browsercore/contracts` interfaces and receives implementations via
 * dependency injection through the Platform.
 *
 * Architecture:
 *
 *   browsersmith (composition root)
 *     └── createPlatform() assembles adapters
 *         ├── network:  node:net, node:dns, node:dgram
 *         ├── crypto:   @browsercore/crypto (Node-backed)
 *         ├── compression: @browsercore/compression (node:zlib-backed)
 *         ├── events:   node:events (EventEmitter)
 *         ├── telemetry: no-op (zero-cost default)
 *         ├── time:     Date.now() + setTimeout
 *         └── trust:    node:tls rootCertificates + NODE_EXTRA_CA_CERTS
 *
 *   Protocol packages (tls, http1, http2, http3, quic, fetch)
 *     └── receive Platform via options — never import node:*
 *
 * The default `platform` singleton is built once in `wiring.ts` and threaded
 * down through options objects. Tests construct a Platform with mock adapters.
 */

import { nodeNet, nodeDns, nodeUdp, systemTrustAnchors } from "./network/node/index.js";
import { nodeCryptoProvider } from "./crypto/node/index.js";
import { nodeCompression } from "./compression/node/index.js";
import { nodeEventProvider } from "./events/node/index.js";
import { noOpTelemetry } from "./telemetry/noop/index.js";
import { nodeTime } from "./time/node/index.js";
import type {
    Platform as ContractPlatform,
    PlatformOptions as ContractPlatformOptions,
} from "@browsercore/contracts";

/** The Platform type — re-exported from @browsercore/contracts (single source of truth). */
export type Platform = ContractPlatform;

/**
 * A Platform with EVERY bundle present — the shape {@link createPlatform}
 * assembles (omitted options fall back to the Node defaults, so no bundle is
 * ever absent from its result).
 *
 * Why not just `Platform`: contracts 0.2.6 made Platform bundles optional (a
 * platform carries exactly what its runtime has), but this composition root
 * always provisions all seven. Naming that guarantee in the return type lets
 * the lazy `platform` view in `wiring.ts` expose non-optional getters without
 * lying to `exactOptionalPropertyTypes` — and consumers of the DEFAULT
 * platform can skip the bundle-presence checks custom platforms require.
 * `CompletePlatform` is assignable to `Platform` everywhere.
 */
export type CompletePlatform = Readonly<Required<Platform>>;

/**
 * The trust bundle {@link createPlatform} provisions — structurally contracts
 * 0.2.11's `Trust`: the raw DER root certificates of the runtime's own root
 * program. Contracts 0.2.10, the published floor of the `^0.2.8` range, does
 * not name the bundle yet, so the shape is declared here and the assembled
 * object stays assignable to `Required<Platform>` under both resolutions of
 * the range.
 */
interface TrustBundle {
    /** Raw DER root certificates — the runtime's own root store. */
    readonly rootStore: () => readonly Uint8Array[];
}

/**
 * The object {@link createPlatform} assembles: {@link CompletePlatform} plus
 * the trust bundle. Named structurally because contracts 0.2.10 (the
 * published floor of the `^0.2.8` range) carries no `trust` member on
 * `Platform` for `Required<>` to expose — the intersection gives the bundle a
 * member to reach it through under both resolutions, and the type remains
 * assignable to `CompletePlatform` everywhere. Under contracts 0.2.11
 * `Required<Platform>` names the bundle itself and the intersection
 * restates it.
 */
export type AssembledPlatform = CompletePlatform & { readonly trust: TrustBundle };

/**
 * Platform override options — contracts' `PlatformOptions` plus the `trust`
 * slot, following the per-bundle optional shape of every other slot.
 * Contracts 0.2.11 adds the slot with this exact shape; 0.2.10 carries no
 * `trust` member, so the slot is declared here structurally and the
 * intersection stays assignable to both resolutions of the range.
 */
export type PlatformOptions = ContractPlatformOptions & {
    /** Replace the default Node root store behind `trust.rootStore()`. */
    readonly trust?: {
        readonly rootStore?: () => readonly Uint8Array[];
    };
};

/**
 * Build a Platform from the given options.
 *
 * Any option omitted falls back to the default Node.js implementation.
 * Call once at application startup (see `wiring.ts`) and thread the result
 * down through options objects.
 *
 * @param options - Override individual adapters. All fields optional.
 * @returns A fully-assembled Platform.
 *
 * @example
 * ```ts
 * // Production: all defaults.
 * const platform = createPlatform();
 *
 * // Test: inject a fake clock.
 * const platform = createPlatform({ time: fakeClock });
 *
 * // Private PKI: replace the root store wholesale.
 * const platform = createPlatform({ trust: { rootStore: () => [privateRootDer] } });
 * ```
 */
export function createPlatform(options?: PlatformOptions): AssembledPlatform {
    // The literal is returned from a plain (unannotated) const on purpose: an
    // annotation of `CompletePlatform` rejects `trust` as an excess property
    // wherever the caret range still resolves contracts 0.2.10, while
    // `Required<Platform>` demands the key once the range resolves 0.2.11 —
    // the structural assignability of the inferred type satisfies both
    // resolutions without a cast.
    const platform = {
        network: {
            tcp: options?.network?.tcp ?? nodeNet,
            dns: options?.network?.dns ?? nodeDns,
            udp: options?.network?.udp ?? nodeUdp,
        },
        crypto: {
            provider: options?.crypto?.provider ?? nodeCryptoProvider,
        },
        compression: options?.compression ?? nodeCompression,
        events: options?.events ?? nodeEventProvider,
        telemetry: options?.telemetry ?? noOpTelemetry,
        time: options?.time ?? nodeTime,
        // The default is the Node adapter's MEMOIZED store: `systemTrustAnchors`
        // returns the same frozen array on every call, so one root-store read
        // serves every consumer of the platform (unless the options slot
        // replaces it).
        trust: {
            rootStore: options?.trust?.rootStore ?? systemTrustAnchors,
        },
    };
    return platform;
}
