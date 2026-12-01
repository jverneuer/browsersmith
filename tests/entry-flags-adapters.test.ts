/**
 * WP-F1 checklists 7-8 — single-adapter overrides and the `tls` / `trustAnchors`
 * edges, driven through the real browsersmith seam.
 *
 * A fake adapter injected through `createPlatform` travels the real path
 * (createClient → fetch's option resolution → the protocol layers), so a test
 * proves the composition root threaded it, not that a mock was called directly.
 * The TLS edges run against real loopback TLS with the committed throwaway
 * fixture certificates.
 */

import { describe, expect, it } from "vitest";
import { gzipSync } from "node:zlib";
import { ContentEncodingError } from "@browsercore/http1";
import { TlsCertificateError } from "@browsercore/tls";
import { FetchTimeoutError, createClient, createPlatform } from "../src/index.js";
import { bounded, respondOk, startRecordingHttpServer, type HttpHandler } from "./fixtures/entry-flags-servers.js";
import {
    refusingNet,
    recordingCompression,
    rejectingDns,
    throwingCompression,
} from "./fixtures/entry-flags-adapters.js";
import {
    ANCHORED_CHAIN,
    OTHER_ROOT_DER,
    ROOT_DER,
    SELF_SIGNED_CHAIN,
    loopbackDns,
    startHttpsFixtureServer,
} from "./fixtures/entry-flags-tls.js";
import { causeChain, expectFetchError, rejectionOf } from "./fixtures/entry-flags-errors.js";

/** The message the deliberately-hostile Net throws. */
const REFUSAL_MESSAGE = "caller-supplied platform refuses tcp.connect (deliberate)";

/** Assert a rejection is a FetchError surfacing a typed TLS certificate failure. */
function expectTlsCertificateError(rejection: unknown): TlsCertificateError {
    const fetchError = expectFetchError(rejection);
    expect(fetchError).not.toBeInstanceOf(FetchTimeoutError);
    const certificateErrors = causeChain(fetchError).filter(
        (error) => error instanceof TlsCertificateError,
    );
    const typed = certificateErrors[0];
    expect(typed, "the cause chain must carry a TlsCertificateError").toBeInstanceOf(
        TlsCertificateError,
    );
    return typed as TlsCertificateError;
}

/** A handler that answers `/gz` with a gzip body and everything else plainly. */
function compressionHandler(): HttpHandler {
    const gzBody = gzipSync(Buffer.from("hello gzip"));
    return (req, res) => {
        if (req.url === "/gz") {
            res.writeHead(200, {
                "content-type": "text/plain; charset=utf-8",
                "content-encoding": "gzip",
                "content-length": String(gzBody.length),
            });
            res.end(gzBody);
            return;
        }
        respondOk(res, "plain body");
    };
}

describe("single-adapter overrides: net and dns", () => {
    it("a refusing net adapter surfaces a typed FetchError naming the connect failure", async () => {
        const server = await bounded(startRecordingHttpServer(), "recording server start");
        const platform = createPlatform({ network: { tcp: refusingNet(REFUSAL_MESSAGE) } });
        const client = createClient({ platform });
        try {
            const rejection = await rejectionOf(bounded(client.fetch(`${server.url}/`), "hostile-net fetch"));
            const fetchError = expectFetchError(rejection);
            expect(fetchError.kind).toBe("FetchError");
            expect(fetchError.message).toContain(REFUSAL_MESSAGE);
            // No dial reached the server.
            expect(server.connectionCount()).toBe(0);
        } finally {
            await bounded(client.close(), "client close");
            await bounded(server.close(), "server close");
        }
    });

    it("a rejecting dns adapter surfaces a FetchError naming DNS", async () => {
        const server = await bounded(startRecordingHttpServer(), "recording server start");
        const platform = createPlatform({
            network: { dns: rejectingDns("deliberate resolver rejection") },
        });
        const client = createClient({ platform });
        try {
            const rejection = await rejectionOf(
                bounded(client.fetch(`http://localhost:${portOf(server)}/`), "hostile-dns fetch"),
            );
            const fetchError = expectFetchError(rejection);
            expect(fetchError.message).toMatch(/DNS/);
            expect(server.connectionCount()).toBe(0);
        } finally {
            await bounded(client.close(), "client close");
            await bounded(server.close(), "server close");
        }
    });
});

describe("single-adapter overrides: compression", () => {
    it("decompress is called exactly once for a gzip response", async () => {
        const server = await bounded(startRecordingHttpServer(compressionHandler()), "compression server start");
        const recording = recordingCompression();
        const client = createClient({ platform: createPlatform({ compression: recording.provider }) });
        try {
            const response = await bounded(client.fetch(`${server.url}/gz`), "gzip fetch");
            expect(response.status).toBe(200);
            expect(await bounded(response.text(), "body read")).toBe("hello gzip");
            expect(recording.decompressCalls).toHaveLength(1);
            expect(recording.decompressCalls[0]?.encoding).toBe("gzip");
        } finally {
            await bounded(client.close(), "client close");
            await bounded(server.close(), "server close");
        }
    });

    it("a response with no content-encoding is passed through without a decompress call (stack behavior)", async () => {
        const server = await bounded(startRecordingHttpServer(compressionHandler()), "compression server start");
        const recording = recordingCompression();
        const client = createClient({ platform: createPlatform({ compression: recording.provider }) });
        try {
            const response = await bounded(client.fetch(`${server.url}/plain`), "identity fetch");
            expect(response.status).toBe(200);
            expect(await bounded(response.text(), "body read")).toBe("plain body");
            expect(recording.decompressCalls).toHaveLength(0);
        } finally {
            await bounded(client.close(), "client close");
            await bounded(server.close(), "server close");
        }
    });

    it("a throwing decompress makes the request reject with a ContentEncodingError cause", async () => {
        const server = await bounded(startRecordingHttpServer(compressionHandler()), "compression server start");
        const client = createClient({
            platform: createPlatform({ compression: throwingCompression("deliberate decompress failure") }),
        });
        try {
            const rejection = await rejectionOf(bounded(client.fetch(`${server.url}/gz`), "throwing gzip fetch"));
            const fetchError = expectFetchError(rejection);
            const encodingErrors = causeChain(fetchError).filter(
                (error) => error instanceof ContentEncodingError,
            );
            expect(encodingErrors.length).toBeGreaterThan(0);
            expect((encodingErrors[0] as ContentEncodingError).encoding).toBe("gzip");
        } finally {
            await bounded(client.close(), "client close");
            await bounded(server.close(), "server close");
        }
    });
});

describe("tls and trustAnchors edges at the real stack", () => {
    it("tls: {} behaves as the default: the fixture CA is rejected", async () => {
        const server = await bounded(startHttpsFixtureServer(SELF_SIGNED_CHAIN), "self-signed server start");
        const client = createClient({ dns: loopbackDns, tls: {} });
        try {
            const rejection = await rejectionOf(bounded(client.fetch(server.url), "tls-empty fetch"));
            const certificateError = expectTlsCertificateError(rejection);
            expect(certificateError.reason).toBe("self-signed");
        } finally {
            await bounded(client.close(), "client close");
            await bounded(server.close(), "server close");
        }
    });

    it("tls: { certificateVerification: \"chrome\" } with trustAnchors: [] applies the root store: rejected", async () => {
        const server = await bounded(startHttpsFixtureServer(SELF_SIGNED_CHAIN), "self-signed server start");
        const client = createClient({
            dns: loopbackDns,
            tls: { certificateVerification: "chrome" },
            trustAnchors: [],
        });
        try {
            const rejection = await rejectionOf(
                bounded(client.fetch(server.url), "tls-chrome-empty-anchors fetch"),
            );
            const certificateError = expectTlsCertificateError(rejection);
            expect(certificateError.reason).toBe("self-signed");
        } finally {
            await bounded(client.close(), "client close");
            await bounded(server.close(), "server close");
        }
    });

    it("emptying the caller's anchors array after createClient does not change verification (still accepted)", async () => {
        const server = await bounded(startHttpsFixtureServer(ANCHORED_CHAIN), "anchored server start");
        const anchors = [ROOT_DER];
        const client = createClient({ dns: loopbackDns, trustAnchors: anchors });
        try {
            const first = await bounded(client.fetch(server.url), "anchored fetch before mutation");
            expect(first.status).toBe(200);
            await bounded(first.text(), "first body");
            // The caller empties their array AFTER the client copied + froze it.
            anchors.length = 0;
            const second = await bounded(client.fetch(server.url), "anchored fetch after mutation");
            expect(second.status).toBe(200);
            expect(await bounded(second.text(), "second body")).toBe("ok");
        } finally {
            await bounded(client.close(), "client close");
            await bounded(server.close(), "server close");
        }
    });

    it("filling a caller's empty anchors array after createClient does not change verification (still rejected)", async () => {
        const server = await bounded(startHttpsFixtureServer(ANCHORED_CHAIN), "anchored server start");
        const anchors: Uint8Array[] = [];
        const client = createClient({ dns: loopbackDns, trustAnchors: anchors });
        try {
            const first = await rejectionOf(bounded(client.fetch(server.url), "empty-anchors fetch"));
            expectTlsCertificateError(first);
            // The caller fills their array AFTER the client copied + froze it.
            anchors.push(ROOT_DER);
            const second = await rejectionOf(
                bounded(client.fetch(server.url), "empty-anchors fetch after mutation"),
            );
            expectTlsCertificateError(second);
        } finally {
            await bounded(client.close(), "client close");
            await bounded(server.close(), "server close");
        }
    });

    it("replacing a wrong anchor after createClient does not change verification (still rejected)", async () => {
        const server = await bounded(startHttpsFixtureServer(ANCHORED_CHAIN), "anchored server start");
        const anchors = [OTHER_ROOT_DER];
        const client = createClient({ dns: loopbackDns, trustAnchors: anchors });
        try {
            const first = await rejectionOf(bounded(client.fetch(server.url), "wrong-anchor fetch"));
            expectTlsCertificateError(first);
            anchors.length = 0;
            anchors.push(ROOT_DER);
            const second = await rejectionOf(
                bounded(client.fetch(server.url), "wrong-anchor fetch after mutation"),
            );
            expectTlsCertificateError(second);
        } finally {
            await bounded(client.close(), "client close");
            await bounded(server.close(), "server close");
        }
    });
});

/** The ephemeral port of a recording server's base URL. */
function portOf(server: { readonly url: string }): number {
    const port = Number(server.url.split(":").at(-1));
    if (Number.isNaN(port)) {
        throw new Error(`server URL carries no port: ${server.url}`);
    }
    return port;
}
