/**
 * Shared helpers for the crawl() real-transport tests.
 *
 * `localhost` is used as a URL host only where the hostname itself is under
 * test (SNI, hostname verification, `:authority`). Those lookups ride the real
 * resolver, so every await in this campaign is bounded: a stalled lookup must
 * fail the test, never hang it.
 */

import type { CrawlTargetServer, ObservedRequest } from "./crawl-tls-targets-server.js";

/** No single bounded await in this campaign may take longer than this. */
export const BOUNDED_MS = 5_000;

/** Reject if `operation` does not settle within `timeoutMs`. */
export async function bounded<T>(operation: Promise<T>, label: string, timeoutMs: number = BOUNDED_MS): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
            reject(new Error(`${label} did not settle within ${timeoutMs}ms`));
        }, timeoutMs);
    });
    try {
        return await Promise.race([operation, timeout]);
    } finally {
        clearTimeout(timer);
    }
}

/** The URL whose host is the loopback name — the hostname-under-test form. */
export function localhostUrl(port: number): string {
    return `https://localhost:${port}/`;
}

/** The URL whose host is the loopback literal — no DNS lookup. */
export function loopbackUrl(port: number): string {
    return `https://127.0.0.1:${port}/`;
}

/** Sleep for `ms` — used only to poll a server-observed close/timeout. */
export function sleep(ms: number): Promise<void> {
    return new Promise((resolveSleep) => {
        setTimeout(resolveSleep, ms);
    });
}

/** The value of a header the server observed, or undefined when absent. */
export function headerValue(request: ObservedRequest | undefined, name: string): string | undefined {
    const headers = request?.rawHeaders ?? [];
    for (let index = 0; index + 1 < headers.length; index += 2) {
        const key = headers[index];
        if (key !== undefined && key.toLowerCase() === name) {
            return headers[index + 1];
        }
    }
    return undefined;
}

/** The most recent request any connection carried. */
export function lastRequest(server: CrawlTargetServer): ObservedRequest | undefined {
    for (let index = server.log.length - 1; index >= 0; index -= 1) {
        const requests = server.log[index]?.requests;
        if (requests !== undefined && requests.length > 0) {
            return requests.at(-1);
        }
    }
    return undefined;
}

/** Poll `probe` until it returns true or `budgetMs` elapses; final result. */
export async function pollUntil(probe: () => boolean, budgetMs: number, stepMs: number): Promise<boolean> {
    const deadline = Date.now() + budgetMs;
    for (;;) {
        if (probe()) {
            return true;
        }
        if (Date.now() >= deadline) {
            return false;
        }
        await sleep(stepMs);
    }
}
