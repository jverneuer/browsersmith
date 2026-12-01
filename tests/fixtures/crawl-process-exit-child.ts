/**
 * Child process for `tests/crawl-flags-process-exit.test.ts`.
 *
 * Runs one `crawl()` against a caller-supplied URL, then prints exactly one
 * line — `RESULT <json>` — after the crawl resolves. Nothing else goes to
 * stdout: the test asserts on that line's presence and on the exit code, and
 * the exit code is the observable the pin case is about.
 *
 * The delay is an argv value (not a constant) so the same child serves the pin
 * (300 ms) and the delay-0 control.
 */

import { crawl } from "../../src/index.js";

const url = process.argv[2];
const delayArg = process.argv[3];
if (url === undefined || delayArg === undefined) {
    process.stderr.write("usage: crawl-process-exit-child.ts <url> <delayMs>\n");
    process.exitCode = 1;
} else {
    const delayMs = Number(delayArg);
    if (!Number.isFinite(delayMs) || delayMs < 0) {
        process.stderr.write(`invalid delayMs: ${delayArg}\n`);
        process.exitCode = 1;
    } else {
        const results = await crawl([url], { timeoutMs: 300, delayMs });
        process.stdout.write(`RESULT ${JSON.stringify(results)}\n`);
    }
}
