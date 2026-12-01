/**
 * Single-adapter overrides for the entry-flag tests.
 *
 * Each fake is injected through `createPlatform({ network | compression })` and
 * therefore travels the real browsersmith seam (createClient → fetch's option
 * resolution), so a test proves the composition root threads the adapter, not
 * that a mock was called directly.
 */

import type { CompressionProvider, DnsResolver, Net } from "@browsercore/contracts";
import { nodeCompression } from "../../src/platform/compression/node/index.js";

/** A Net whose connect always throws — the caller-supplied-platform probe. */
export function refusingNet(message: string): Net {
    return {
        connect: () => {
            throw new Error(message);
        },
    };
}

/** A resolver that answers every lookup with no addresses. */
export function emptyDns(): DnsResolver {
    return {
        lookup: () => Promise.resolve([]),
    };
}

/** A resolver that rejects every lookup. */
export function rejectingDns(message: string): DnsResolver {
    return {
        lookup: () => Promise.reject(new Error(message)),
    };
}

/** A compression provider that records every `decompress` call. */
export interface RecordingCompression {
    readonly provider: CompressionProvider;
    readonly decompressCalls: readonly { encoding: string; byteLength: number }[];
}

/** Wrap the real Node provider, recording `decompress` calls and delegating all eight methods. */
export function recordingCompression(): RecordingCompression {
    const calls: { encoding: string; byteLength: number }[] = [];
    const provider: CompressionProvider = {
        gzip: (data) => nodeCompression.gzip(data),
        gunzip: (data) => nodeCompression.gunzip(data),
        deflate: (data) => nodeCompression.deflate(data),
        inflate: (data) => nodeCompression.inflate(data),
        inflateRaw: (data) => nodeCompression.inflateRaw(data),
        brotliCompress: (data) => nodeCompression.brotliCompress(data),
        brotliDecompress: (data) => nodeCompression.brotliDecompress(data),
        decompress: (data, encoding) => {
            calls.push({ encoding, byteLength: data.length });
            return nodeCompression.decompress(data, encoding);
        },
    };
    return { provider, decompressCalls: calls };
}

/** A compression provider whose `decompress` always throws. */
export function throwingCompression(message: string): CompressionProvider {
    return {
        gzip: (data) => nodeCompression.gzip(data),
        gunzip: (data) => nodeCompression.gunzip(data),
        deflate: (data) => nodeCompression.deflate(data),
        inflate: (data) => nodeCompression.inflate(data),
        inflateRaw: (data) => nodeCompression.inflateRaw(data),
        brotliCompress: (data) => nodeCompression.brotliCompress(data),
        brotliDecompress: (data) => nodeCompression.brotliDecompress(data),
        decompress: () => {
            throw new Error(message);
        },
    };
}
