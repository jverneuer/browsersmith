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

/**
 * Blank out every `//` line comment and every block comment, preserving
 * newlines (the extraction anchors are line/`;`-based) and leaving every
 * non-comment byte — string-literal contents included — untouched.
 * String-aware: a comment marker inside a quoted string or template literal
 * is text, not a comment, so string contents are never damaged; template
 * interpolations re-enter code, so comments there are stripped too.
 * NOT regex-aware: the `/…/` frame of a regex literal is not modeled, so
 * adjacent slashes inside one are misread as comment markers — the
 * under-report limit documented on `importedSpecifiers`, kept unreachable
 * on the walked graph by the regex-literal guard test below.
 */
function stripComments(source: string): string {
    let out = "";
    // Open frames: the quote character of a string/template frame, "{" for a
    // code brace, "I" for a template interpolation's code part. A `/` marker
    // starts a comment only when the top frame is code (empty stack or "I").
    const stack: string[] = [];
    for (let i = 0; i < source.length; i++) {
        const ch = source.charAt(i);
        const next = source.charAt(i + 1);
        const top = stack.length > 0 ? stack[stack.length - 1] : "";
        const inString = top !== "" && top !== "{" && top !== "I";
        if (inString) {
            out += ch;
            if (ch === "\\") {
                out += next;
                i += 1;
            } else if (ch === top) {
                stack.pop();
            } else if (top === "`" && ch === "$" && next === "{") {
                out += next;
                i += 1;
                stack.push("I");
            }
            continue;
        }
        if (ch === "/" && next === "/") {
            const lineEnd = source.indexOf("\n", i);
            const stop = lineEnd === -1 ? source.length : lineEnd;
            out += " ".repeat(stop - i);
            i = stop - 1; // the loop's i++ re-lands on the newline (or the end)
            continue;
        }
        if (ch === "/" && next === "*") {
            const blockEnd = source.indexOf("*/", i + 2);
            const stop = blockEnd === -1 ? source.length : blockEnd + 2;
            for (let j = i; j < stop; j++) {
                out += source.charAt(j) === "\n" ? "\n" : " ";
            }
            i = stop - 1;
            continue;
        }
        out += ch;
        if (ch === "'" || ch === '"' || ch === "`") {
            stack.push(ch);
        } else if (ch === "{") {
            stack.push("{");
        } else if (ch === "}") {
            if (top === "I" || top === "{") {
                stack.pop();
            }
        }
    }
    return out;
}

/** Import/export specifiers of one TS source, extracted statement-precisely. */
function importedSpecifiers(rawSource: string): readonly string[] {
    const specifiers: string[] = [];
    // Comments are stripped FIRST: the brace gap of a multi-line statement
    // may hold a comment whose text contains import-shaped prose
    // (`// from "node:fs" is legacy`), and a comment is not an import. The
    // scan stays a conservative static scan with two documented directions
    // of imprecision:
    //   1. OVER-report — import-shaped TEXT inside a template literal is not
    //      distinguished from code and may surface as a phantom specifier
    //      (pinned by a dedicated test below).
    //   2. UNDER-report — stripComments does not model regex literals, so a
    //      regex literal containing `//` or `/*` that precedes an import in
    //      the same file can hide that import (a `/*`-shaped one with no
    //      later `*/` can blank every following line). No file on the walked
    //      graph (`src/core.ts`, `src/profiles.ts`) contains a regex
    //      literal; a guard test below fails if that ever changes.
    const source = stripComments(rawSource);
    // `import ... from "x"` / `export ... from "x"` — the clause between
    // keyword and `from` may span MULTIPLE lines (`import {\n …\n} from
    // "x"`, `export { … } from "x"`, `export * from "x"`). The gap runs to
    // the statement's terminating `;` — guarded so it can never swallow a
    // following statement (a start-of-line import/export keyword inside the
    // gap means the previous statement never had a from clause; the anchor
    // then re-sits on that next statement). An anchor may also sit directly
    // after a `;`, so two statements sharing one line are both extracted.
    for (const match of source.matchAll(
        /(?:^|[;\n])\s*(?:import|export)\s(?:(?!(?:^|\n)\s*(?:import|export)\b)[^;])*?from\s*["']([^"']+)["']/gu,
    )) {
        specifiers.push(match[1]!);
    }
    // Bare side-effect imports: `import "x";` — the same `;` anchor applies.
    for (const match of source.matchAll(/(?:^|[;\n])\s*import\s*["']([^"']+)["']/gu)) {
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

    it("a // comment inside a multi-line import's gap is NOT a specifier", () => {
        // Comments are stripped before extraction: the brace gap of a
        // multi-line import may hold a comment whose text contains
        // import-shaped prose, and a comment is not an import.
        const source = [
            "import {",
            '    // from "node:fs" is legacy',
            "    a",
            '} from "./x.js";',
        ].join("\n");
        expect(importedSpecifiers(source)).toEqual(["./x.js"]);
    });

    it("two import statements sharing one line are BOTH extracted", () => {
        // The `;` statement anchor: without it the second import is missed
        // and a real node: import could hide behind the first statement.
        expect(importedSpecifiers('import a from "node:fs"; import b from "./x.js";')).toEqual([
            "node:fs",
            "./x.js",
        ]);
        expect(importedSpecifiers('import "node:fs"; import "./x.js";')).toEqual([
            "node:fs",
            "./x.js",
        ]);
    });

    it("import-shaped text inside a template literal IS over-reported (pinned)", () => {
        // The documented direction of the scan's conservatism: template
        // literal contents are not distinguished from code, so import-looking
        // TEXT may add a phantom specifier (a false alarm that fails loud,
        // never a silent miss of a real import).
        const source = ["const banner = `", 'import x from "node:evil"', "`;"].join("\n");
        expect(importedSpecifiers(source)).toEqual(["node:evil"]);
    });

    it("a regex literal containing // or /* CAN hide a following import (pinned limitation)", () => {
        // The second documented imprecision: stripComments does not model
        // regex literals, so adjacent slashes inside a regex are misread as
        // comment markers. A `//`-shaped one blanks the rest of its line —
        // an import on that same line is lost; a `/*`-shaped one with no
        // later `*/` blanks every following line to EOF. Both assertions pin
        // this under-report; the guard test below keeps it unreachable on
        // the walked graph.
        expect(importedSpecifiers('const slashClass = /[//]/; import x from "node:fs";')).toEqual(
            [],
        );
        expect(importedSpecifiers('const blockClass = /[/*]/;\nimport y from "node:fs";')).toEqual(
            [],
        );
    });

    it("no file on the walked graph contains a regex literal (the scan's documented blind spot)", () => {
        // Conservative detector: a `/…/` frame in the contexts where
        // formatted source opens a regex literal (`= /`, `(/`, `, /`, `: /`,
        // `return /`). If this fails, a regex literal entered the walked
        // graph and stripComments' regex-literal blind spot (see the pinned
        // limitation above) becomes reachable — teach stripComments a regex
        // frame or otherwise widen the walk's safety story before trusting
        // the node: proof.
        const entry = fileURLToPath(new URL("../src/core.ts", import.meta.url));
        const visited = new Set<string>();
        collectNodeBuiltInLeaks(entry, visited);
        const regexLiterals = [...visited].flatMap((file) =>
            [
                ...readFileSync(file, "utf8").matchAll(
                    /(?:[=(,:]\s*|\breturn\s+)\/(?:[^/\\\s]|\\.)+\/[dgimsuvy]*/gu,
                ),
            ].map((match) => `${file}: ${match[0]}`),
        );
        expect(
            regexLiterals,
            "a regex literal entered the walked graph; stripComments does not model regex frames (see the pinned limitation test)",
        ).toEqual([]);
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
