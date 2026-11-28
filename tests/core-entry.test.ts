/**
 * Tests for the `browsersmith/core` entry (`src/core.ts`).
 *
 * The core entry is the runtime-free surface: fetch re-exports, profiles,
 * cookies, and the contracts types an edge consumer composes against — and
 * NOTHING from the Node composition root. These tests pin the surface on
 * three layers:
 *
 *   1. RUNTIME — the exported symbols are present, and every platform
 *      adapter / Node-only symbol is absent.
 *   2. SOURCE GRAPH — a static walk over the import graph reachable from
 *      `src/core.ts` finds zero `node:` module specifiers. This is the proof
 *      that would fail if a Node adapter (e.g. the trust-anchors reader and
 *      its `node:tls`/`node:fs` imports) ever leaked into core's graph —
 *      whether directly or through a re-export.
 *   3. BUILT ARTIFACT — when `dist/core.js` exists, the built file itself
 *      must reference no `node:` module. There is no complementary CI grep:
 *      this check simply runs whenever `dist` is present (the gate order
 *      runs tests BEFORE build, so a fresh checkout has no dist yet and the
 *      source-graph proof above is then the active guard).
 */

import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import * as core from "../src/core.js";

describe("browsersmith/core entry", () => {
    it("exports the runtime-free surface (fetch, profiles, cookies)", () => {
        expect(typeof core.fetch).toBe("function");
        expect(typeof core.createClient).toBe("function");
        expect(typeof core.getProfile).toBe("function");
        expect(typeof core.listProfiles).toBe("function");
        expect(typeof core.registerProfile).toBe("function");
        expect(typeof core.createCookieJar).toBe("function");
        expect(typeof core.serializeJar).toBe("function");
        expect(typeof core.deserializeJar).toBe("function");
        expect(core.PROFILES).toBeDefined();
    });

    it("exports the fetch error hierarchy", () => {
        expect(typeof core.FetchError).toBe("function");
        expect(typeof core.FetchProxyError).toBe("function");
        expect(typeof core.FetchTimeoutError).toBe("function");
        expect(typeof core.ProtocolError).toBe("function");
        expect(typeof core.RedirectError).toBe("function");
    });

    it("does NOT export the Node composition root, adapters, or node-only helpers", () => {
        const surface = core as unknown as Record<string, unknown>;
        const banned = [
            "platform",
            "createPlatform",
            "createTlsHandshakeEngine",
            "defaultTlsHandshakeEngine",
            "nodeNet",
            "nodeDns",
            "nodeUdp",
            "nodeCryptoProvider",
            "nodeCompression",
            "nodeEventProvider",
            "nodeTime",
            "noOpTelemetry",
            "systemTrustAnchors",
            "crawl",
            "connectQuic",
            "connectHttp3",
            "connectViaProxy",
            "parseProxyUrl",
        ];
        for (const symbol of banned) {
            expect(surface[symbol], `core must not export ${symbol}`).toBeUndefined();
        }
    });
});

/** Import/export specifiers of one TS source, extracted statement-precisely. */
function importedSpecifiers(source: string): readonly string[] {
    const specifiers: string[] = [];
    // `import ... from "x"` / `export ... from "x"` — the statement anchor
    // keeps prose mentions of node: in comments out of the match, and the
    // clause between keyword and `from` may span MULTIPLE lines (`import {\n
    // …\n} from "x"`, `export { … } from "x"`, `export * from "x"`). The gap
    // therefore runs to the statement's terminating `;` — guarded so it can
    // never swallow a following statement (a start-of-line import/export
    // keyword inside the gap means the previous statement never had a from
    // clause; the anchor then re-sits on that next statement).
    for (const match of source.matchAll(
        /(?:^|\n)\s*(?:import|export)\s(?:(?!(?:^|\n)\s*(?:import|export)\b)[^;])*?from\s*["']([^"']+)["']/gu,
    )) {
        specifiers.push(match[1]!);
    }
    // Bare side-effect imports: `import "x";`
    for (const match of source.matchAll(/(?:^|\n)\s*import\s*["']([^"']+)["']/gu)) {
        specifiers.push(match[1]!);
    }
    return specifiers;
}

/**
 * Walk the import graph from `entry` following ONLY relative specifiers (bare
 * specifiers resolve into node_modules, whose code is not this entry's graph)
 * and report every `node:` specifier reachable from it.
 */
function collectNodeBuiltInLeaks(entry: string, visited: Set<string>): readonly string[] {
    if (visited.has(entry)) {
        return [];
    }
    visited.add(entry);
    const leaks: string[] = [];
    for (const specifier of importedSpecifiers(readFileSync(entry, "utf8"))) {
        if (specifier.startsWith("node:")) {
            leaks.push(`${entry} -> ${specifier}`);
            continue;
        }
        if (specifier.startsWith(".")) {
            // NodeNext relative imports are written with a .js extension; the
            // source files are .ts.
            const target = specifier.endsWith(".js")
                ? resolve(dirname(entry), `${specifier.slice(0, -3)}.ts`)
                : resolve(dirname(entry), `${specifier}.ts`);
            leaks.push(...collectNodeBuiltInLeaks(target, visited));
        }
    }
    return leaks;
}

describe("browsersmith/core runtime independence (the node: leak proof)", () => {
    it("the source-graph walk detects a MULTI-LINE import of node:fs", () => {
        // The walk's extraction must see statements whose clause spans lines —
        // a multi-line `import { … } from "node:fs"` (and its export-from
        // siblings) is exactly the shape a Node leak would take in formatted
        // source. With a single-line-only regex this extraction misses the
        // node: specifier and the leak proof above would go blind to it.
        const source = [
            "import {",
            "    readFileSync,",
            "    writeFileSync,",
            '} from "node:fs";',
            "import { helper } from './helper.js';",
            "export * from \"node:path\";",
            "export {",
            "    format,",
            '} from "./format.js";',
        ].join("\n");
        expect(importedSpecifiers(source)).toEqual([
            "node:fs",
            "./helper.js",
            "node:path",
            "./format.js",
        ]);
    });

    it("no module reachable from the core entry imports a node: built-in", () => {
        const entry = fileURLToPath(new URL("../src/core.ts", import.meta.url));
        const leaks = collectNodeBuiltInLeaks(entry, new Set<string>());
        expect(
            leaks,
            "the core entry graph must be runtime-free; found node: imports",
        ).toEqual([]);
    });

    it("the BUILT core entry references no node: built-in module (when built)", () => {
        const built = fileURLToPath(new URL("../dist/core.js", import.meta.url));
        // The gate order runs tests BEFORE build, so a fresh checkout has no
        // dist yet; the source-graph proof above is then the active guard.
        // This check runs whenever `dist` exists — there is no CI grep of
        // the built entry.
        if (!existsSync(built)) {
            return;
        }
        const builtSource = readFileSync(built, "utf8");
        const nodeReferences = [
            ...(builtSource.matchAll(/from\s*["']node:[^"']+["']/gu) ?? []),
        ];
        expect(
            nodeReferences.map((match) => match[0]),
            "the built core entry must not import node builtins",
        ).toEqual([]);
    });
});
