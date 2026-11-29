/**
 * Compile-time pins for the `TlsPolicy` re-export on both entrypoints.
 *
 * browsersmith only re-exports the type — `src/core.ts` (the runtime-free
 * `browsersmith/core` entry) and `src/index.ts` (the main entry) each forward
 * the canonical `TlsPolicy` from `@browsercore/fetch`. Nothing else in the
 * suite imports the type FROM AN ENTRY (behavioral tests import it from
 * `@browsercore/fetch` directly), so dropping either re-export would go
 * unnoticed: these type-only imports fail the typecheck gate
 * (`npm run typecheck`) the moment an entry stops carrying it. The runtime
 * assertions are the trivial twin: a policy value typed through each entry's
 * re-export behaves as the plain object it is.
 */

import { describe, expect, it } from "vitest";
import type { TlsPolicy } from "../src/core.js";
import type { TlsPolicy as MainEntryTlsPolicy } from "../src/index.js";

// Typed through the `browsersmith/core` re-export.
const corePolicy: TlsPolicy = { certificateVerification: "chrome" };
// Typed through the main entry's re-export.
const mainPolicy: MainEntryTlsPolicy = { certificateVerification: "custom" };
// Both entries forward the same canonical type: a policy typed by one entry's
// re-export is usable wherever the other's is expected.
const crossPolicy: MainEntryTlsPolicy = corePolicy;

describe("TlsPolicy is reachable from both entrypoints", () => {
    it("the browsersmith/core re-export types a usable policy object", () => {
        expect(corePolicy.certificateVerification).toBe("chrome");
        expect("certificateVerification" in corePolicy).toBe(true);
    });

    it("the main entry's re-export types the same policy shape", () => {
        expect(mainPolicy.certificateVerification).toBe("custom");
        expect(crossPolicy.certificateVerification).toBe("chrome");
    });
});
