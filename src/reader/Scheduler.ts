/** What preparing a unit gives: something to play as soon as `run` resolves, and when its preparation ends. */
export interface Prepared {
    /** Settles when preparing is over (the stream ended); until then the unit holds its slot. */
    done: Promise<void>;
}

interface Entry<T extends Prepared> {
    promise: Promise<T>;
    resolve: (value: T) => void;
    reject: (error: unknown) => void;
    controller: AbortController;
    state: "queued" | "running" | "playable" | "done";
}

/** Rejects the promise of a unit that is no longer wanted, so nothing waits on it forever. */
export class NotWantedError extends Error {
    constructor() {
        super("Audio no longer wanted");
        this.name = "AbortError";
    }
}

/**
 * Prepares the units the player needs next, at most `concurrency` at a time, in order. A unit is playable once `run`
 * resolves (its first audio arrived) and keeps its slot until its `done` settles (the stream ended), so streams are
 * what is limited. A new `want` list replaces the queue: units no longer wanted are aborted and their promises
 * rejected; a unit that failed is retried when wanted again.
 */
export class Scheduler<T extends Prepared> {
    private readonly entries = new Map<string, Entry<T>>();

    constructor(
        private readonly concurrency: () => number,
        private readonly run: (id: string, signal: AbortSignal) => Promise<T>,
    ) {}

    /** Sets the window of units to prepare, in playing order: drops units outside it and queues new ones. */
    want(ids: string[]): void {
        const wanted = new Set(ids);
        for (const [
            id,
            entry,
        ] of this.entries) {
            if (entry.state !== "done" && !wanted.has(id)) {
                this.drop(id, entry);
            }
        }
        for (const id of ids) {
            if (!this.entries.has(id)) {
                this.entries.set(id, newEntry<T>());
            }
        }
        this.pump(ids);
    }

    /** The unit once it can play; rejects if preparing it fails before that, or it stops being wanted. */
    ready(id: string): Promise<T> {
        const entry = this.entries.get(id);
        return entry ? entry.promise : Promise.reject(new NotWantedError());
    }

    /** True when the unit can play without waiting. */
    isReady(id: string): boolean {
        const state = this.entries.get(id)?.state;
        return state === "playable" || state === "done";
    }

    /** Forgets one unit, so the next `want` prepares it again (its audio was deleted, or its stream failed). */
    forget(id: string): void {
        const entry = this.entries.get(id);
        if (entry) {
            this.drop(id, entry);
        }
    }

    /** Forgets everything, e.g. after the voice, language, model or style changed. */
    reset(): void {
        for (const [
            id,
            entry,
        ] of this.entries) {
            this.drop(id, entry);
        }
    }

    private drop(id: string, entry: Entry<T>): void {
        entry.controller.abort();
        entry.reject(new NotWantedError());
        this.entries.delete(id);
    }

    private pump(order: string[] = [...this.entries.keys()]): void {
        let busy = [...this.entries.values()].filter((e) => e.state === "running" || e.state === "playable").length;
        for (const id of order) {
            if (busy >= this.concurrency()) {
                return;
            }
            const entry = this.entries.get(id);
            if (entry?.state !== "queued") {
                continue;
            }
            entry.state = "running";
            busy++;
            const failed = (error: unknown) => {
                if (this.entries.get(id) === entry) {
                    this.entries.delete(id);
                }
                entry.reject(error);
                this.pump();
            };
            this.run(id, entry.controller.signal).then((prepared) => {
                if (entry.state !== "running") {
                    return;
                }
                entry.state = "playable";
                entry.resolve(prepared);
                prepared.done.then(() => {
                    if (entry.state === "playable") {
                        entry.state = "done";
                    }
                    this.pump();
                }, failed);
            }, failed);
        }
    }
}

function newEntry<T>(): Entry<T & Prepared> {
    let resolve!: (value: T & Prepared) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<T & Prepared>((res, rej) => {
        resolve = res;
        reject = rej;
    });
    // eslint-disable-next-line no-restricted-syntax -- a unit dropped before the player reached it rejects with nobody awaiting; that is expected.
    promise.catch(() => {});
    return { promise, resolve, reject, controller: new AbortController(), state: "queued" };
}
