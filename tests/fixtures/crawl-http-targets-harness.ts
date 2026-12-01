/**
 * Shared harness for the WP-B crawl HTTP-target tests.
 *
 * Boots the WP-B node:http fixture, wires the loopback transport into a
 * `crawl()` options-ready factory, and offers small strict-TS narrowing
 * helpers so the test files stay free of `!`/`any` while asserting on
 * server-observed logs.
 */

import type { Transport } from "@browsercore/transport";
import type { FetchResponse } from "@browsercore/fetch";
import { loopbackTransportFactory } from "./fake-transport.js";
import {
    startCrawlHttpTargetsServer,
    type CrawlHttpTargetsServer,
    type CrawlHttpTargetRequestLog,
} from "./crawl-http-targets-server.js";

/** A started fixture plus the transport factory bound to its port. */
export interface CrawlHttpTargetHarness {
    readonly handle: CrawlHttpTargetsServer;
    readonly baseUrl: string;
    readonly viaLoopback: (host: string, p: number) => Promise<Transport>;
}

/** Start the fixture and bind the loopback transport to its ephemeral port. */
export async function startCrawlHttpTargetHarness(): Promise<CrawlHttpTargetHarness> {
    const handle = await startCrawlHttpTargetsServer();
    return {
        handle,
        baseUrl: handle.baseUrl,
        viaLoopback: loopbackTransportFactory(handle.port),
    };
}

/** Narrow `items[index]` to defined; a missing entry is a test wiring bug. */
export function atIndex<T>(items: readonly T[], index: number): T {
    const item = items[index];
    if (item === undefined) {
        throw new Error(`missing item at index ${index} — test wiring bug`);
    }
    return item;
}

/** Consume a response body, failing loudly when the response is absent. */
export async function bodyOf(response: FetchResponse | undefined): Promise<Uint8Array> {
    if (response === undefined) {
        throw new Error("expected a response — test wiring bug");
    }
    return response.body();
}

/** Find the one logged request whose request-line target equals `url`. */
export function loggedRequest(
    logs: readonly CrawlHttpTargetRequestLog[],
    url: string,
): CrawlHttpTargetRequestLog {
    const found = logs.find((log) => log.url === url);
    if (found === undefined) {
        throw new Error(`no logged request for ${url} — test wiring bug`);
    }
    return found;
}

/** Read one raw header value case-insensitively from a flattened rawHeaders array. */
export function rawHeader(rawHeaders: readonly string[], name: string): string | undefined {
    for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
        const key = rawHeaders[i];
        const value = rawHeaders[i + 1];
        if (key !== undefined && value !== undefined && key.toLowerCase() === name.toLowerCase()) {
            return value;
        }
    }
    return undefined;
}

/** Raw header names in wire order. */
export function rawHeaderNames(rawHeaders: readonly string[]): string[] {
    const names: string[] = [];
    for (let i = 0; i < rawHeaders.length; i += 2) {
        const key = rawHeaders[i];
        if (key !== undefined) {
            names.push(key);
        }
    }
    return names;
}
