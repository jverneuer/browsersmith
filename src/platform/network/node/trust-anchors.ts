/**
 * Node.js adapter for trust-anchor material — the DER root certificates a
 * Node runtime offers.
 *
 * WHICH STORE (and which NOT): this reads Node's bundled Mozilla root store
 * (`rootCertificates` from `node:tls` — the roots compiled into the Node
 * binary) PLUS the certificates a deployment added through the
 * `NODE_EXTRA_CA_CERTS` environment variable. It is the store a NODE runtime
 * offers to its own TLS stack. It is NOT the operating system's certificate
 * store — `node:tls` has no API for that, and browsersmith deliberately does
 * not shell out to `security`/`update-ca-certificates`/`certutil` to scrape
 * one.
 *
 * DELIBERATELY SILENT, unlike Node: when the `NODE_EXTRA_CA_CERTS` file is
 * unreadable or contains a malformed block, the Node runtime prints a warning
 * and boots without the extra roots, while this adapter makes the identical
 * trust decision (store shrinks, no throw) without emitting any warning.
 *
 * WHY this lives in the composition root: `node:tls` and `node:fs` are Node
 * built-ins, and browsersmith is the only package in the stack allowed to
 * import them (see .claude/code-standards.md §21). The exported DER anchors
 * are the default anchor source for `@browsercore/fetch`'s Chrome-style
 * verification (`platform.trust.rootStore()`), and are also handed to it
 * through the `trustAnchors` option — the anchors themselves are
 * protocol-agnostic bytes, but collecting them from a runtime store is a
 * runtime adapter's job.
 *
 * LAZY AND MEMOIZED: importing this module performs no work — the root store
 * is read and converted on the FIRST `systemTrustAnchors()` call, and later
 * calls return the SAME frozen array (kept because re-reading 120+
 * certificates per client would be pure waste, and so a caller cannot add or
 * drop anchors behind the stack's back).
 *
 * FROZEN means the ARRAY: `Object.freeze` on the anchor list prevents adding,
 * removing or re-pointing entries. Each DER buffer is its own fresh copy of
 * its own PEM block (never a view into a shared bundle) — buffer-level
 * freezing is impossible on every engine: `Object.freeze` on a TypedArray
 * with elements throws `TypeError: Cannot freeze array buffer views with
 * elements`. Verification is still mutation-proof: `@browsercore/fetch`'s
 * `createClient` re-copies the entries it accepts, so a caller who edits a
 * buffer AFTER passing it never changes what an established client verifies.
 */

import { rootCertificates } from "node:tls";
import { readFileSync } from "node:fs";
import { parseCertificate, pemToDer } from "@browsercore/tls";

/** The PEM markers `pemToDer` also matches (kept here to SPLIT bundles). */
const PEM_CERTIFICATE_BEGIN = "-----BEGIN CERTIFICATE-----";
const PEM_CERTIFICATE_END = "-----END CERTIFICATE-----";

/** Memoized store — `undefined` until the first `systemTrustAnchors()` call. */
let systemAnchors: readonly Uint8Array[] | undefined;

/**
 * The root certificates the current Node runtime trusts, as raw DER.
 *
 * Returns Node's bundled Mozilla roots plus any `NODE_EXTRA_CA_CERTS`
 * additions, each converted from PEM to DER with `@browsercore/tls`'s
 * `pemToDer`. The ARRAY is frozen (see the freeze note above for the
 * buffer-level detail); each buffer is its own conversion of its own PEM
 * block (never a view into a shared bundle). The SAME frozen array comes
 * back on every later call.
 *
 * The primary consumer is the default anchor source browsersmith's
 * `createClient` reaches through `platform.trust.rootStore()`; the same
 * store can also be supplied explicitly:
 *
 * ```ts
 * import { createClient, systemTrustAnchors } from "browsersmith";
 * const client = createClient({ trustAnchors: systemTrustAnchors() });
 * ```
 */
export function systemTrustAnchors(): readonly Uint8Array[] {
    // WHY `??=` on a module-scope `let`: first call reads and converts, later
    // calls return the identical frozen object — and merely importing this
    // module must not touch the root store at all (edge cold starts and
    // tree-shaking; the same laziness contract as the wiring platform view).
    systemAnchors ??= collectAnchors();
    return systemAnchors;
}

/** Read and convert the whole store (first call only). */
function collectAnchors(): readonly Uint8Array[] {
    const anchors: Uint8Array[] = [];
    // Node's bundled Mozilla roots: one PEM string per certificate. No
    // try/catch here on purpose — these are compiled into the binary; a
    // conversion failure would mean a broken Node build and must surface,
    // not vanish into a silently smaller store.
    for (const pem of rootCertificates) {
        anchors.push(pemToDer(pem));
    }
    // Deployment-added roots. EXTERNAL data (env var + file contents), so
    // every failure is tolerated the way Node itself tolerates it at
    // startup: an unset variable, an unreadable path, or a malformed block
    // shrinks the store instead of throwing — Node warns and boots without
    // the extra roots, and this adapter must not turn that same environment
    // into a hard error for callers.
    const extraCaPath = process.env["NODE_EXTRA_CA_CERTS"];
    if (extraCaPath !== undefined && extraCaPath !== "") {
        let bundle: string;
        try {
            bundle = readFileSync(extraCaPath, "utf8");
        } catch {
            return Object.freeze(anchors);
        }
        for (const block of certificateBlocks(bundle)) {
            try {
                const der = pemToDer(block);
                // `pemToDer` accepts any well-formed base64, so a block of
                // junk text can still "convert" into non-empty garbage bytes.
                // Only DER that PARSES as a real X.509 certificate enters the
                // store — the env file is external data, and a block that is
                // not a certificate is skipped the way Node's own loader
                // skips unparseable entries (a fetch-side FetchConfigError or
                // a mid-handshake path-builder failure would surface far from
                // the actual misconfiguration).
                parseCertificate(der);
                anchors.push(der);
            } catch {
                // Malformed block — skip it (see the tolerance comment above).
            }
        }
    }
    return Object.freeze(anchors);
}

/**
 * Split a PEM bundle (the `NODE_EXTRA_CA_CERTS` file shape: concatenated
 * certificates, arbitrary text between them) into complete
 * BEGIN/END CERTIFICATE blocks. `pemToDer` takes the FIRST block of its
 * input, so feeding it the raw bundle would silently drop every certificate
 * after the first — splitting is what makes the whole bundle load.
 */
function certificateBlocks(bundle: string): readonly string[] {
    const blocks: string[] = [];
    let cursor = 0;
    for (;;) {
        const begin = bundle.indexOf(PEM_CERTIFICATE_BEGIN, cursor);
        if (begin === -1) {
            break;
        }
        const end = bundle.indexOf(PEM_CERTIFICATE_END, begin);
        if (end === -1) {
            break;
        }
        blocks.push(bundle.slice(begin, end + PEM_CERTIFICATE_END.length));
        cursor = end + PEM_CERTIFICATE_END.length;
    }
    return blocks;
}
