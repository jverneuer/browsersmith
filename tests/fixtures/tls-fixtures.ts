/**
 * Shared access to the committed throwaway TLS chain fixtures.
 *
 * The e2e harnesses drive plain-HTTP loopback servers through a fake
 * transport, so no certificate is ever presented — but a client created under
 * the verifying default still needs an anchor source to construct. These
 * helpers hand out the committed fixture material (the same bytes
 * tests/trust-anchors-e2e.test.ts drives real handshakes with) so the e2e
 * clients carry the same anchor a caller pinning the fixture CA would supply.
 */

import { readFileSync } from "node:fs";
import { pemToDer } from "@browsercore/tls";

/** Directory holding the committed fixture PEMs (regenerate with generate.sh). */
const FIXTURES_URL = new URL("./tls-chains/", import.meta.url);

/** Read one committed fixture file as text. */
export function readTlsFixture(name: string): string {
    return readFileSync(new URL(name, FIXTURES_URL), "utf8");
}

/** DER of the committed throwaway root — the anchor for the fixture chain. */
export const FIXTURE_ROOT_DER: Uint8Array = pemToDer(readTlsFixture("root.pem"));
