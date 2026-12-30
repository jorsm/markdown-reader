import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { access, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { costUsd, type Telemetry, type TokenPrice } from "../telemetry/Telemetry";
import { shortHash } from "../text/units";
import type { SynthRequest, VertexClient } from "../tts/VertexClient";
import { LiveAudio } from "./audio";

/** Bumped when the text rules change what is spoken, so old audio is not reused. */
export const PROCESSOR_ID = "rules-3";

/** One unit to synthesize, with what telemetry needs about it. */
export interface SynthJob extends SynthRequest {
    /** Selected language of the text rules; the engine detects the language itself. */
    language: string;
    /** Workspace-relative path of the document, for spend per document. */
    doc: string;
}

/** A unit whose audio can be played: cached, or streaming with its first audio arrived. */
export interface Playable {
    /** The cache key, which names the audio for {@link Synthesizer.source}. */
    key: string;
    /** Settles when the stream ends: resolved once the audio is cached, rejected if synthesis failed. */
    done: Promise<void>;
}

/** Where to read a unit's audio from: the cached WAV, or the stream still arriving. */
export type AudioSource = { file: string } | { live: LiveAudio };

interface InFlight {
    live: LiveAudio;
    done: Promise<void>;
    controller: AbortController;
    users: number;
}

/**
 * Turns spoken text into audio that can play while it streams, and caches it as WAV. A cache hit never calls the
 * engine and costs nothing. Requests for the same cache key share one stream.
 */
export class Synthesizer {
    private readonly clearListeners = new Set<() => void>();
    private readonly inFlight = new Map<string, InFlight>();

    constructor(
        private readonly cacheDir: string,
        private readonly client: VertexClient,
        private readonly telemetry: Telemetry,
        private readonly prices: () => Record<string, TokenPrice>,
    ) {
        mkdirSync(cacheDir, { recursive: true });
    }

    /** Calls `listener` before cached files are removed, so playback can stop; returns an unsubscribe function. */
    onDidClear(listener: () => void): () => void {
        this.clearListeners.add(listener);
        return () => this.clearListeners.delete(listener);
    }

    /** How many audio files the cache holds and their total size; Inworld-era MP3 files count too. */
    async stats(): Promise<CacheStats> {
        const files = (await this.entries()).filter((f) => f.endsWith(".wav") || f.endsWith(".mp3"));
        // A file removed meanwhile (a write renamed into place, another window clearing) counts as empty.
        const sizes = await Promise.all(
            files.map((f) =>
                stat(join(this.cacheDir, f)).then(
                    (s) => s.size,
                    () => 0,
                ),
            ),
        );
        return { files: files.length, bytes: sizes.reduce((sum, size) => sum + size, 0) };
    }

    /** Deletes every cached file, after telling listeners so playback stops first. Listening again bills again. */
    async clear(): Promise<void> {
        this.clearListeners.forEach((listener) => listener());
        const pending = [...this.inFlight.values()];
        pending.forEach((entry) => entry.controller.abort());
        await Promise.allSettled(pending.map((entry) => entry.done));
        const files = await this.entries();
        await Promise.all(files.map((f) => rm(join(this.cacheDir, f), { force: true })));
    }

    private async entries(): Promise<string[]> {
        // The directory is created in the constructor; if it was removed by hand, the cache is empty.
        return readdir(this.cacheDir).catch(() => []);
    }

    /** The audio of `key` as it is now: streaming, cached, or neither (never made, failed, or the cache was cleared). */
    async source(key: string): Promise<AudioSource | undefined> {
        const entry = this.inFlight.get(key);
        if (entry) {
            return { live: entry.live };
        }
        const file = this.file(key);
        return (await exists(file)) ? { file } : undefined;
    }

    /**
     * Makes the unit playable: resolves at once from the cache, or when the first audio of its stream arrives. The
     * stream goes on after that; aborting `signal` gives up this caller's interest, and the last one aborts the stream.
     */
    async prepare(job: SynthJob, signal?: AbortSignal): Promise<Playable> {
        signal?.throwIfAborted();
        const key = cacheKey(job);
        if (!this.inFlight.has(key) && (await exists(this.file(key)))) {
            this.telemetry.record({ ...this.event(job), cacheHit: true });
            return { key, done: Promise.resolve() };
        }
        signal?.throwIfAborted();
        const shared = this.inFlight.get(key);
        if (shared) {
            this.telemetry.record({ ...this.event(job), cacheHit: true });
        }
        const entry = shared ?? this.start(job, key);
        entry.users++;
        const leave = () => {
            if (--entry.users === 0) {
                entry.controller.abort();
            }
        };
        signal?.addEventListener("abort", leave, { once: true });
        // eslint-disable-next-line no-restricted-syntax -- only detaches the listener; the failure reaches callers through `done`.
        void entry.done.catch(() => {}).finally(() => signal?.removeEventListener("abort", leave));
        await abortable(entry.live.started, signal);
        return { key, done: entry.done };
    }

    private start(job: SynthJob, key: string): InFlight {
        const controller = new AbortController();
        const live = new LiveAudio();
        const entry: InFlight = { live, controller, users: 0, done: Promise.resolve() };
        entry.done = this.run(job, key, live, controller.signal).then(
            () => {
                live.end();
                this.inFlight.delete(key);
            },
            (error: unknown) => {
                live.end(error);
                this.inFlight.delete(key);
                throw error;
            },
        );
        // eslint-disable-next-line no-restricted-syntax -- callers that still want the unit await `done`; a dropped one has nobody to tell.
        entry.done.catch(() => {});
        this.inFlight.set(key, entry);
        return entry;
    }

    private async run(job: SynthJob, key: string, live: LiveAudio, signal: AbortSignal): Promise<void> {
        const base = this.event(job);
        try {
            const result = await this.client.stream(job, (pcm, sampleRate) => live.push(pcm, sampleRate), signal);
            // Write then rename: an interrupted write never leaves a truncated file at the cache key.
            const file = this.file(key);
            const partial = `${file}.${randomUUID()}.part`;
            try {
                await writeFile(partial, live.wav());
                await rename(partial, file);
            } finally {
                await rm(partial, { force: true });
            }
            this.telemetry.record({ ...base, inputTokens: result.inputTokens, outputTokens: result.outputTokens, costUsd: costUsd(result, job.model, this.prices()), firstAudioMs: result.firstAudioMs, totalMs: result.totalMs, audioMs: result.audioMs });
        } catch (error) {
            this.telemetry.record({ ...base, error: signal.aborted ? "aborted" : errorMessage(error).slice(0, 50) });
            throw error;
        }
    }

    private file(key: string): string {
        return join(this.cacheDir, `${key}.wav`);
    }

    private event(job: SynthJob) {
        return { type: "synth" as const, model: job.model, voice: job.voice, language: job.language, doc: job.doc, charsSent: job.text.length, inputTokens: 0, outputTokens: 0, costUsd: 0, cacheHit: false, firstAudioMs: 0, totalMs: 0, audioMs: 0 };
    }
}

/** Size of the audio cache. */
export interface CacheStats {
    files: number;
    bytes: number;
}

/** The audio cache key: everything that changes the audio (engine, model, voice, style, text rules, text), nothing that does not. */
export function cacheKey(job: SynthRequest): string {
    return shortHash(
        JSON.stringify([
            "gemini",
            job.model,
            job.voice,
            job.style.trim(),
            PROCESSOR_ID,
            job.text,
        ]),
        32,
    );
}

/** The message of any thrown value, for notifications and telemetry. */
export function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

/** True if `file` exists; a cached file can disappear when the cache is cleared, from any window. */
async function exists(file: string): Promise<boolean> {
    try {
        await access(file);
        return true;
    } catch {
        return false;
    }
}

/** `promise`, or a rejection with the signal's reason as soon as it aborts. */
function abortable<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
    if (!signal) {
        return promise;
    }
    return new Promise<T>((resolve, reject) => {
        const onAbort = () => reject(signal.reason);
        signal.addEventListener("abort", onAbort, { once: true });
        promise.then(
            (value) => {
                signal.removeEventListener("abort", onAbort);
                resolve(value);
            },
            (error: unknown) => {
                signal.removeEventListener("abort", onAbort);
                reject(error);
            },
        );
    });
}
