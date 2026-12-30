/** 16-bit mono PCM at this rate unless the engine says otherwise. */
export const DEFAULT_SAMPLE_RATE = 24_000;

/** What a {@link LiveAudio} subscriber hears. */
export type LiveEvent = { type: "audio"; pcm: Buffer } | { type: "end" } | { type: "error"; error: unknown };

/**
 * A stream's 16-bit mono PCM so far, and its future chunks for whoever subscribes. Held in memory until the stream
 * ends, so the audio server can replay the start to a player that connects late.
 */
export class LiveAudio {
    private readonly chunks: Buffer[] = [];
    private readonly listeners = new Set<(event: LiveEvent) => void>();
    private ended: LiveEvent | undefined;
    private bytes = 0;
    private firstChunk!: () => void;
    private failedEarly!: (error: unknown) => void;

    /** Resolves at the first chunk, when the unit can start playing; rejects if the stream fails before it. */
    readonly started: Promise<void>;

    /** Known from the first chunk; servers read it only once the stream has started. */
    sampleRate = DEFAULT_SAMPLE_RATE;

    constructor() {
        this.started = new Promise<void>((resolve, reject) => {
            this.firstChunk = resolve;
            this.failedEarly = reject;
        });
        // eslint-disable-next-line no-restricted-syntax -- a stream nobody waits on any more may fail to start; the synthesizer's `done` reports it.
        this.started.catch(() => {});
    }

    /** Every chunk so far, then each new one, then the end or failure. Returns an unsubscribe function. */
    subscribe(listener: (event: LiveEvent) => void): () => void {
        for (const chunk of this.chunks) {
            listener({ type: "audio", pcm: chunk });
        }
        if (this.ended) {
            listener(this.ended);
            return () => undefined;
        }
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
    }

    /** The whole audio as a WAV file, for the cache once the stream has ended. */
    wav(): Buffer {
        return Buffer.concat(
            [
                wavHeader(this.sampleRate, this.bytes),
                ...this.chunks,
            ],
            44 + this.bytes,
        );
    }

    /** Adds a chunk from the engine and hands it to every subscriber. */
    push(pcm: Buffer, sampleRate: number): void {
        this.sampleRate = sampleRate;
        this.chunks.push(pcm);
        this.bytes += pcm.length;
        this.firstChunk();
        this.listeners.forEach((listener) => listener({ type: "audio", pcm }));
    }

    /** Marks the stream finished, or failed with `error`, and tells the subscribers. */
    end(error?: unknown): void {
        this.ended = error === undefined ? { type: "end" } : { type: "error", error };
        if (error !== undefined) {
            this.failedEarly(error);
        }
        this.listeners.forEach((listener) => listener(this.ended!));
        this.listeners.clear();
    }
}

/** A WAV header for 16-bit mono PCM; `dataBytes` undefined declares an unknown length, for audio still streaming. */
export function wavHeader(sampleRate: number, dataBytes?: number): Buffer {
    const data = dataBytes ?? 0xffffffff - 36;
    const header = Buffer.alloc(44);
    header.write("RIFF", 0, "ascii");
    header.writeUInt32LE(36 + data, 4);
    header.write("WAVEfmt ", 8, "ascii");
    header.writeUInt32LE(16, 16);
    header.writeUInt16LE(1, 20);
    header.writeUInt16LE(1, 22);
    header.writeUInt32LE(sampleRate, 24);
    header.writeUInt32LE(sampleRate * 2, 28);
    header.writeUInt16LE(2, 32);
    header.writeUInt16LE(16, 34);
    header.write("data", 36, "ascii");
    header.writeUInt32LE(data, 40);
    return header;
}
