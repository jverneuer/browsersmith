/**
 * Manual-advance {@link Clock} for the entry-flag tests.
 *
 * Re-implemented from the read-only browsercore-fetch helper (its tests/helpers/
 * manual-clock.ts) because that file is outside this repo: the behaviour under
 * test is browsersmith's threading of `clock` onto fetch's request-timeout and
 * pool-idle timers, and a fake clock drives both at exact virtual instants with
 * zero real waiting. Every armed delay is recorded in {@link ManualClock.arms}
 * so a test can assert which timers the client armed.
 */

import type { Clock, TimerHandle } from "@browsercore/contracts";

/** A scheduled virtual timer. The object itself is the opaque {@link TimerHandle}. */
interface VirtualTimer {
    readonly dueMs: number;
    readonly sequence: number;
    readonly fire: () => void;
}

export class ManualClock implements Clock {
    private wallMs: number;
    private monoMs = 0;
    private nextSequence = 0;
    private readonly pendingTimers = new Set<VirtualTimer>();
    /** Milliseconds of every `setTimeout` call, in order. */
    public readonly arms: number[] = [];

    constructor(wallMs = 1_700_000_000_000) {
        this.wallMs = wallMs;
    }

    public now(): number {
        return this.wallMs;
    }

    public monotonic(): number {
        return this.monoMs;
    }

    public sleep(ms: number): Promise<void> {
        return new Promise<void>((resolveSleep) => {
            this.setTimeout(ms, resolveSleep);
        });
    }

    public setTimeout(ms: number, fn: () => void): TimerHandle {
        const timer: VirtualTimer = {
            dueMs: this.monoMs + ms,
            sequence: this.nextSequence++,
            fire: fn,
        };
        this.pendingTimers.add(timer);
        this.arms.push(ms);
        return timer;
    }

    public clearTimeout(handle: TimerHandle): void {
        for (const timer of this.pendingTimers) {
            if (timer === handle) {
                this.pendingTimers.delete(timer);
                return;
            }
        }
    }

    /** Advance monotonic + wall time and fire every due timer in due order. */
    public advance(ms: number): void {
        this.monoMs += ms;
        this.wallMs += ms;
        const due = Array.from(this.pendingTimers)
            .filter((timer) => timer.dueMs <= this.monoMs)
            .sort((a, b) => a.sequence - b.sequence);
        for (const timer of due) {
            this.pendingTimers.delete(timer);
            timer.fire();
        }
    }
}
