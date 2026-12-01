/**
 * A recording {@link EventProvider} for the entry-flag tests.
 *
 * The injected provider is the stack's only observability surface: the tcp and
 * tls layers namespace their lifecycle events onto it (`tcp:<serial>:<id>:…`,
 * `tls:<serial>:<id>:…`) and fetch emits its one documented `requestResend`
 * event on it. Recording every method call lets a test pin the names the real
 * stack actually produces instead of guessing them.
 */

import type { EventProvider } from "@browsercore/contracts";

export class RecordingEventProvider implements EventProvider {
    /** Every method call, in order, as `<method>:<event>`. */
    public readonly calls: string[] = [];

    public on(event: string, _listener: (...args: unknown[]) => void): void {
        this.calls.push(`on:${event}`);
    }

    public once(event: string, _listener: (...args: unknown[]) => void): void {
        this.calls.push(`once:${event}`);
    }

    public off(event: string, _listener: (...args: unknown[]) => void): void {
        this.calls.push(`off:${event}`);
    }

    public removeListener(event: string, _listener: (...args: unknown[]) => void): void {
        this.calls.push(`removeListener:${event}`);
    }

    public emit(event: string, ..._args: unknown[]): boolean {
        this.calls.push(`emit:${event}`);
        return true;
    }

    public listenerCount(event: string): number {
        this.calls.push(`listenerCount:${event}`);
        return 0;
    }

    public removeAllListeners(event?: string): void {
        this.calls.push(`removeAllListeners:${event ?? "<all>"}`);
    }

    /** The distinct event names passed to `emit`, in first-seen order. */
    public emittedNames(): string[] {
        const names: string[] = [];
        for (const call of this.calls) {
            if (!call.startsWith("emit:")) {
                continue;
            }
            const name = call.slice("emit:".length);
            if (!names.includes(name)) {
                names.push(name);
            }
        }
        return names;
    }

    /** Whether an `emit:<name>` call was recorded. */
    public emitted(name: string): boolean {
        return this.calls.includes(`emit:${name}`);
    }
}
