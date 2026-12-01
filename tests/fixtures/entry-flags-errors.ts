/**
 * Error-walking helpers shared by the entry-flag tests.
 *
 * Failures are matched on the typed fetch hierarchy and on the `kind` of the
 * cause the stack wrapped — never on message text alone.
 */

import { expect } from "vitest";
import { FetchError } from "@browsercore/fetch";

/** The `.cause` chain below `error` (bounded — cycles and runaway chains). */
export function causeChain(error: Error): readonly Error[] {
    const chain: Error[] = [];
    let current: unknown = error.cause;
    while (current instanceof Error && chain.length < 10) {
        chain.push(current);
        current = current.cause;
    }
    return chain;
}

/** Assert the rejection is a {@link FetchError} and return it. */
export function expectFetchError(rejection: unknown): FetchError {
    expect(rejection).toBeInstanceOf(FetchError);
    return rejection as FetchError;
}

/** Return the rejection value of `operation` (rethrow an unexpected resolve). */
export async function rejectionOf(operation: Promise<unknown>): Promise<unknown> {
    return operation.then(
        (resolved) => {
            throw new Error(`expected the request to reject, resolved with ${String(resolved)}`);
        },
        (reason: unknown) => reason,
    );
}
