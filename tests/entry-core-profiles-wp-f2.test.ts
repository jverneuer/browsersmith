/**
 * WP-F2: the `browsersmith/core` entry, profiles, and platform composition.
 *
 * One describe per work-package checklist item. The two entries disagree on
 * purpose — `core` re-exports the raw `@browsercore/fetch` stack (no platform,
 * no default profile), the main entry wraps it with the lazy default platform
 * and chrome-140 — and these tests pin that surface plus the registry's
 * register/lookup/list behavior, `createPlatform` composition, and the lazy
 * `platform` view.
 *
 * Everything is in-process: a loopback `node:http` server on 127.0.0.1 records
 * the User-Agent the client put on the wire. No public host, no real sleeps.
 *
 * The custom profile registered in the profiles describe lives only in this
 * file's module registry (vitest isolates test files); the registry exposes no
 * unregister API, so it cannot be restored from the public surface — the
 * isolation is what keeps other test files unaffected.
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import {
    FetchConfigError,
    createClient as stackCreateClient,
    fetch as stackFetch,
} from "@browsercore/fetch";
import {
    getProfile,
    listProfiles,
    registerProfile,
    UnknownProfileError,
    type BrowserProfile,
} from "@browsercore/profiles";
import type { Time } from "@browsercore/contracts";
import * as core from "../src/core.js";
import * as main from "../src/index.js";
import { PROFILES } from "../src/profiles.js";
import {
    createClient as clientCreateClient,
    fetch as clientFetch,
    resolveProfile,
} from "../src/client.js";
import { crawl } from "../src/crawl.js";
import {
    createPlatform,
    platform,
    nodeNet,
    nodeDns,
    nodeUdp,
    nodeCryptoProvider,
    nodeCompression,
    nodeEventProvider,
    noOpTelemetry,
    nodeTime,
    systemTrustAnchors,
} from "../src/wiring.js";
import { startBehaviorServer, stopBehaviorServer } from "./fixtures/behavior-server.js";

/** Every server started by a test, closed exactly once in `afterEach`. */
const openServers: Array<{ close(): Promise<void> }> = [];

afterEach(async () => {
    const servers = openServers.splice(0);
    for (const server of servers) {
        await server.close();
    }
});

/** A loopback `node:http` server that records the User-Agent of every request. */
interface UaRecorder {
    readonly url: string;
    /** Live array: every User-Agent header observed so far, in arrival order. */
    readonly userAgents: readonly string[];
    close(): Promise<void>;
}

/** Boot a 127.0.0.1 server that records User-Agents and answers 200 "ok". */
async function startUaRecorder(): Promise<UaRecorder> {
    const seen: string[] = [];
    const server: Server = createServer((req: IncomingMessage, res: ServerResponse): void => {
        seen.push(req.headers["user-agent"] ?? "");
        res.writeHead(200, {
            "content-type": "text/plain; charset=utf-8",
            "content-length": String(Buffer.byteLength("ok")),
        });
        res.end("ok");
    });
    await new Promise<void>((resolveListen) => {
        server.listen(0, "127.0.0.1", resolveListen);
    });
    const address = server.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    return {
        url: `http://127.0.0.1:${port}/`,
        userAgents: seen,
        close: () =>
            new Promise<void>((resolveClose, rejectClose) => {
                server.closeAllConnections();
                server.close((error) => {
                    if (error === undefined) {
                        resolveClose();
                    } else {
                        rejectClose(error);
                    }
                });
            }),
    };
}

/** The message of an unknown thrown value, without narrowing by assertion. */
function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

/** The User-Agent a profile carries, or a thrown error when it has none. */
function profileUserAgent(profile: BrowserProfile): string {
    const ua = profile.http1.defaultHeaders["user-agent"];
    if (ua === undefined) {
        throw new Error(`profile ${profile.id} carries no user-agent`);
    }
    return ua;
}

/** The custom id registered by the profiles describe. */
const CUSTOM_PROFILE_ID = "test-custom";
/** A User-Agent no built-in profile carries, so the wire proves the custom profile ran. */
const CUSTOM_USER_AGENT = "WP-F2-custom-profile/1.0";

/**
 * Clone a profile under a new id, overriding only the User-Agent — the clone
 * must stay a chrome-140 fingerprint, but a marker UA is the only wire
 * observable that distinguishes it from the default profile.
 */
function cloneWithMarkerUserAgent(source: BrowserProfile, id: string): BrowserProfile {
    return {
        ...source,
        id,
        http1: {
            ...source.http1,
            defaultHeaders: { ...source.http1.defaultHeaders, "user-agent": CUSTOM_USER_AGENT },
            headerOrder: [...source.http1.headerOrder],
        },
    };
}

interface EchoBody {
    readonly headers: Array<[string, string]>;
}

/** Validate the `/echo-headers` body shape (raw header pairs, wire casing). */
function isEchoBody(value: unknown): value is EchoBody {
    if (typeof value !== "object" || value === null) {
        return false;
    }
    const headers: unknown = (value as { headers?: unknown }).headers;
    return (
        Array.isArray(headers) &&
        headers.every(
            (pair) =>
                Array.isArray(pair) &&
                pair.length === 2 &&
                typeof pair[0] === "string" &&
                typeof pair[1] === "string",
        )
    );
}

/** First value of a raw header pair list whose name matches case-insensitively. */
function headerValue(pairs: readonly [string, string][], name: string): string | undefined {
    for (const [rawName, rawValue] of pairs) {
        if (rawName.toLowerCase() === name) {
            return rawValue;
        }
    }
    return undefined;
}

describe("WP-F2.1 browsersmith/core entry surface", () => {
    it("core.fetch and core.createClient are the stack's functions, not the client wrappers", () => {
        expect(core.fetch).toBe(stackFetch);
        expect(core.createClient).toBe(stackCreateClient);
        expect(core.fetch).not.toBe(clientFetch);
        expect(core.createClient).not.toBe(clientCreateClient);
        // The main entry is the opposite: it serves the wrapper functions.
        expect(main.fetch).toBe(clientFetch);
        expect(main.createClient).toBe(clientCreateClient);
    });

    it("core.createClient() with no options throws the stack's typed FetchConfigError", () => {
        let caught: unknown;
        try {
            core.createClient();
        } catch (error) {
            caught = error;
        }
        expect(caught).toBeInstanceOf(FetchConfigError);
        expect(caught).toMatchObject({ kind: "FetchConfigError" });
        // No platform reaches the stack, so the FIRST failure is the absent
        // trust-anchor source — the events-provider check is never reached.
        expect(errorMessage(caught)).toContain("trust anchors");
    });
});

describe("WP-F2.2 the two entries disagree on purpose", () => {
    it("the main entry serves a loopback request with no options; the core entry does not", async () => {
        const recorder = await startUaRecorder();
        openServers.push(recorder);
        const chromeUa = profileUserAgent(getProfile(PROFILES["chrome-140"]));

        // The runtime-free entry has no platform to inject: the call throws
        // before any request, so the recorder stays empty.
        expect(() => core.createClient()).toThrow(FetchConfigError);
        expect(recorder.userAgents).toEqual([]);

        // The composition root injects the lazy default platform and defaults
        // to chrome-140, so the SAME no-options call serves the request.
        const client = main.createClient();
        try {
            const response = await client.fetch(recorder.url);
            expect(response.status).toBe(200);
        } finally {
            await client.close();
        }
        expect(recorder.userAgents).toEqual([chromeUa]);
    });
});

describe("WP-F2.3 profiles: curated ids, registry, and crawl", () => {
    it("PROFILES keys are exactly chrome-140, chrome-158 and firefox-128", () => {
        expect(Object.keys(PROFILES).sort()).toEqual(["chrome-140", "chrome-158", "firefox-128"]);
    });

    it("listProfiles() contains every starter id", () => {
        expect(listProfiles()).toContain("chrome-140");
        expect(listProfiles()).toContain("chrome-158");
        expect(listProfiles()).toContain("firefox-128");
    });

    it("registerProfile exposes the custom profile and crawl puts its user-agent on the wire", async () => {
        const custom = cloneWithMarkerUserAgent(getProfile(PROFILES["chrome-140"]), CUSTOM_PROFILE_ID);
        registerProfile(custom);
        expect(getProfile(CUSTOM_PROFILE_ID)).toBe(custom);
        expect(listProfiles()).toContain(CUSTOM_PROFILE_ID);

        const behavior = await startBehaviorServer();
        openServers.push({ close: () => stopBehaviorServer(behavior.server) });
        const echoUrl = `http://127.0.0.1:${behavior.port}/echo-headers`;
        const results = await crawl([echoUrl], { profile: CUSTOM_PROFILE_ID });
        expect(results).toHaveLength(1);
        const result = results[0];
        if (result === undefined) {
            throw new Error("crawl returned no result");
        }
        expect(result.ok).toBe(true);
        const response = result.response;
        if (response === undefined) {
            throw new Error("crawl result carried no response");
        }
        const body: unknown = await response.json();
        if (!isEchoBody(body)) {
            throw new Error("echo-headers body did not carry a string-pair headers array");
        }
        expect(headerValue(body.headers, "user-agent")).toBe(CUSTOM_USER_AGENT);
    });

    it("an unknown profile id throws the typed UnknownProfileError", () => {
        let caught: unknown;
        try {
            getProfile("wp-f2-not-registered");
        } catch (error) {
            caught = error;
        }
        expect(caught).toBeInstanceOf(UnknownProfileError);
        expect(caught).toMatchObject({
            kind: "UnknownProfileError",
            profileId: "wp-f2-not-registered",
        });
    });
});

describe("WP-F2.4 resolveProfile surface", () => {
    // The three resolutions (undefined -> chrome-140, "none" -> undefined, a
    // picked id -> itself) are already pinned behavior in
    // tests/client-defaults.test.ts; this describe pins only the entry surface.
    it("is exported from the main entry and absent from the core entry", () => {
        expect("resolveProfile" in main).toBe(true);
        expect(main.resolveProfile).toBe(resolveProfile);
        expect("resolveProfile" in core).toBe(false);
    });
});

describe("WP-F2.5 createPlatform composition", () => {
    const fakeTime: Time = {
        now: () => 1_700_000_000_000,
        monotonic: () => 0,
        setTimeout: () => ({}),
        clearTimeout: () => {},
        sleep: () => Promise.resolve(),
    };

    it("returns exactly the seven bundles, each the wiring default adapter", () => {
        const composed = createPlatform();
        expect(Object.keys(composed).sort()).toEqual([
            "compression",
            "crypto",
            "events",
            "network",
            "telemetry",
            "time",
            "trust",
        ]);
        expect(composed.network.tcp).toBe(nodeNet);
        expect(composed.network.dns).toBe(nodeDns);
        expect(composed.network.udp).toBe(nodeUdp);
        expect(composed.crypto.provider).toBe(nodeCryptoProvider);
        expect(composed.compression).toBe(nodeCompression);
        expect(composed.events).toBe(nodeEventProvider);
        expect(composed.telemetry).toBe(noOpTelemetry);
        expect(composed.time).toBe(nodeTime);
        expect(composed.trust.rootStore).toBe(systemTrustAnchors);
    });

    it("createPlatform({ time: fake }) replaces only time", () => {
        const composed = createPlatform({ time: fakeTime });
        expect(composed.time).toBe(fakeTime);
        expect(composed.network.tcp).toBe(nodeNet);
        expect(composed.network.dns).toBe(nodeDns);
        expect(composed.network.udp).toBe(nodeUdp);
        expect(composed.crypto.provider).toBe(nodeCryptoProvider);
        expect(composed.compression).toBe(nodeCompression);
        expect(composed.events).toBe(nodeEventProvider);
        expect(composed.telemetry).toBe(noOpTelemetry);
        expect(composed.trust.rootStore).toBe(systemTrustAnchors);
    });

    it("createPlatform({ trust: { rootStore } }) returns exactly that store", () => {
        const anchor = new Uint8Array([0x30, 0x02, 0x01, 0x01]);
        const store = [anchor];
        const rootStore = (): readonly Uint8Array[] => store;
        const composed = createPlatform({ trust: { rootStore } });
        expect(composed.trust.rootStore).toBe(rootStore);
        expect(composed.trust.rootStore()).toBe(store);
    });
});

describe("WP-F2.6 the lazy platform view", () => {
    it("repeated access to platform.time and platform.events returns the same object", () => {
        expect(platform.time).toBe(platform.time);
        expect(platform.events).toBe(platform.events);
    });

    it("every own property of platform is a getter (no data properties)", () => {
        const names = Object.getOwnPropertyNames(platform);
        expect(names.sort()).toEqual([
            "compression",
            "crypto",
            "events",
            "network",
            "telemetry",
            "time",
            "trust",
        ]);
        for (const name of names) {
            const descriptor = Object.getOwnPropertyDescriptor(platform, name);
            expect(descriptor, name).toBeDefined();
            expect(typeof descriptor?.get, name).toBe("function");
            expect(descriptor?.set, name).toBeUndefined();
            expect(descriptor?.value, name).toBeUndefined();
            expect(descriptor?.writable, name).toBeUndefined();
        }
    });
});
