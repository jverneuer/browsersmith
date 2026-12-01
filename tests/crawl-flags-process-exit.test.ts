/**
 * Regression tests for jverneuer/browsersmith#100.
 *
 * `crawl()` awaited `stack.time.sleep(delayMs)` after every URL, and
 * `nodeTime.sleep` unrefs that timer. When the last fetch of a worker failed
 * without leaving a pooled connection behind, the unref'd sleep was the only
 * pending work: the event loop drained and Node exited 13 ("unsettled
 * top-level await") before the crawl settled, so the caller never received the
 * results. `crawl()` now waits out the same delay on the platform's ref'd
 * `setTimeout`, which holds the loop open until the crawl settles.
 *
 * These tests leave the process to drain on its own — a child process, not an
 * in-process crawl — because the test runner's own ref'd handles would keep
 * the loop alive and mask a drain.
 */

import { describe, it, expect, afterEach } from "vitest";
import { spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import { createServer as createNetServer } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(TEST_DIR, "..");
const CHILD_SCRIPT = join(TEST_DIR, "fixtures", "crawl-process-exit-child.ts");

/** Every case settles in well under a second; this only guards against a hung child. */
const CHILD_KILL_MS = 20_000;

interface ChildOutcome {
    readonly status: number | null;
    readonly signal: NodeJS.Signals | null;
    readonly stdout: string;
    readonly stderr: string;
}

function runChild(url: string, delayMs: number): Promise<ChildOutcome> {
    const child = spawn(process.execPath, ["--import", "tsx", CHILD_SCRIPT, url, String(delayMs)], {
        cwd: REPO_ROOT,
    });
    return new Promise<ChildOutcome>((resolve, reject) => {
        let stdout = "";
        let stderr = "";
        const stdoutStream = child.stdout;
        if (stdoutStream !== null) {
            stdoutStream.setEncoding("utf8");
            stdoutStream.on("data", (chunk: string) => {
                stdout += chunk;
            });
        }
        const stderrStream = child.stderr;
        if (stderrStream !== null) {
            stderrStream.setEncoding("utf8");
            stderrStream.on("data", (chunk: string) => {
                stderr += chunk;
            });
        }
        const killTimer = setTimeout(() => {
            child.kill("SIGKILL");
        }, CHILD_KILL_MS);
        child.once("error", (error) => {
            clearTimeout(killTimer);
            reject(error);
        });
        child.once("close", (status, signal) => {
            clearTimeout(killTimer);
            resolve({ status, signal, stdout, stderr });
        });
    });
}

/** Bind an ephemeral loopback port, then close the listener so connects are refused. */
function closedLoopbackPort(): Promise<number> {
    return new Promise((resolve, reject) => {
        const server = createNetServer();
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => {
            const address = server.address();
            if (address === null || typeof address === "string") {
                server.close(() => reject(new Error("bound address was not a TCP port")));
                return;
            }
            const port = address.port;
            server.close(() => resolve(port));
        });
    });
}

interface HttpTarget {
    readonly server: Server;
    readonly url: string;
    readonly requests: () => number;
}

/** Start a loopback HTTP server that answers 200 and counts what the child sent. */
function startHttpTarget(): Promise<HttpTarget> {
    let requestCount = 0;
    const server = createServer((_request, response) => {
        requestCount += 1;
        response.writeHead(200, { "content-type": "text/plain" });
        response.end("ok");
    });
    return new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => {
            const address = server.address();
            if (address === null || typeof address === "string") {
                server.close(() => reject(new Error("bound address was not a TCP port")));
                return;
            }
            resolve({ server, url: `http://127.0.0.1:${address.port}/`, requests: () => requestCount });
        });
    });
}

const httpTargets: HttpTarget[] = [];

afterEach(async () => {
    for (const target of httpTargets) {
        await new Promise<void>((resolve) => {
            target.server.close(() => resolve());
        });
    }
    httpTargets.length = 0;
});

interface ParsedResult {
    readonly ok: boolean;
    readonly error?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null;
}

/** Extract and validate the single `RESULT <json>` line the child prints. */
function parseResultLine(stdout: string): ParsedResult[] {
    let line: string | undefined;
    let count = 0;
    for (const candidate of stdout.split("\n")) {
        if (candidate.startsWith("RESULT ")) {
            line = candidate;
            count += 1;
        }
    }
    if (count !== 1 || line === undefined) {
        throw new Error(`expected exactly one RESULT line, found ${count}; stdout=${JSON.stringify(stdout)}`);
    }
    const parsed: unknown = JSON.parse(line.slice("RESULT ".length));
    if (!Array.isArray(parsed)) {
        throw new Error("RESULT line did not hold a JSON array");
    }
    return parsed.map((item: unknown): ParsedResult => {
        if (!isRecord(item)) {
            throw new Error("RESULT item was not an object");
        }
        const ok = item["ok"];
        const error = item["error"];
        if (typeof ok !== "boolean") {
            throw new Error("RESULT item had no boolean ok field");
        }
        if (error === undefined) {
            return { ok };
        }
        return { ok, error: typeof error === "string" ? error : String(error) };
    });
}

describe("crawl() — process exit vs natural exit", () => {
    it("a failed fetch plus delayMs 300 resolves with the recorded error instead of exiting 13 (#100)", async () => {
        const port = await closedLoopbackPort();
        const outcome = await runChild(`http://127.0.0.1:${port}/`, 300);
        // Regression guard for jverneuer/browsersmith#100: the politeness delay
        // used nodeTime.sleep, whose unref'd timer let a bare event loop drain
        // while crawl() was still pending, so Node exited 13 and the caller never
        // got the results. The ref'd timer holds the loop until the crawl
        // settles, so the child prints its RESULT line and exits 0.
        expect(outcome.signal).toBeNull();
        expect(outcome.status).toBe(0);
        const results = parseResultLine(outcome.stdout);
        expect(results).toHaveLength(1);
        expect(results[0]?.ok).toBe(false);
        expect(results[0]?.error).toContain("ECONNREFUSED");
    });

    it("control 1: the same closed port with delayMs 0 resolves deterministically", async () => {
        const port = await closedLoopbackPort();
        const outcome = await runChild(`http://127.0.0.1:${port}/`, 0);
        // The default delayMs 0 raced the loop's exit check the same way (#100):
        // the unref'd 1ms timer was the last pending work, and whether it fired
        // before the drain was a coin flip. The ref'd timer removes the race, so
        // this case now has one outcome instead of two.
        expect(outcome.signal).toBeNull();
        expect(outcome.status).toBe(0);
        const results = parseResultLine(outcome.stdout);
        expect(results).toHaveLength(1);
        expect(results[0]?.ok).toBe(false);
        expect(results[0]?.error).toContain("ECONNREFUSED");
    });

    it("control: a successful fetch's pooled connection keeps the loop alive through delayMs 300", async () => {
        const target = await startHttpTarget();
        httpTargets.push(target);
        const outcome = await runChild(target.url, 300);
        expect(outcome.status).toBe(0);
        const results = parseResultLine(outcome.stdout);
        expect(results).toHaveLength(1);
        expect(results[0]?.ok).toBe(true);
        // Server-observed: the child really fetched the URL over loopback.
        expect(target.requests()).toBe(1);
    });
});
