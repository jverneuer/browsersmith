/**
 * Harness for the behavior fixture. Same pattern as the bot-server harness but
 * for redirect/compression/timeout/abort tests.
 */

import { createClient, type FetchClient, type FetchOptions, type FetchResponse } from "@browsercore/fetch";
import { connectHttp1 } from "@browsercore/http1";
import type { Transport } from "@browsercore/transport";
import { connect as connectNet } from "node:net";
import { NodeEventProvider } from "../../src/platform/events/node/event-provider.js";
import { LoopbackTransport, loopbackTransportFactory } from "./fake-transport.js";
import { startBehaviorServer, stopBehaviorServer } from "./behavior-server.js";
import { FIXTURE_ROOT_DER } from "./tls-fixtures.js";

export interface BehaviorHarness {
    readonly client: FetchClient;
    readonly baseUrl: string;
    close(): Promise<void>;
}

export async function setupBehavior(): Promise<BehaviorHarness> {
    const { server, baseUrl, port } = await startBehaviorServer();
    const client = createClient({
        events: new NodeEventProvider(),
        transportFactory: loopbackTransportFactory(port),
        // The verifying default needs an anchor source; see harness.ts for why
        // the fixture CA is the one supplied here.
        trustAnchors: [FIXTURE_ROOT_DER],
    });
    return {
        client,
        baseUrl,
        async close(): Promise<void> {
            await client.close();
            await stopBehaviorServer(server);
        },
    };
}

/** Fetch a path on the behavior fixture. */
export function fetchBehavior(
    bh: BehaviorHarness,
    path: string,
    options?: FetchOptions,
): Promise<FetchResponse> {
    return bh.client.fetch(`${bh.baseUrl}${path}`, options);
}

// Re-export the transport bits tests sometimes reach for directly.
export { LoopbackTransport, connectNet, connectHttp1 };
export type { Transport };
