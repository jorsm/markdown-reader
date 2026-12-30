import { randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { wavHeader } from "../tts/VertexClient";
import type { AudioSource, LiveAudio } from "./Synthesizer";

/**
 * Serves unit audio to the panel's audio element and to ffplay over `http://127.0.0.1`, so a unit still streaming
 * plays while it arrives (spec 0003): a cached WAV as it is, a live stream as a WAV of unknown length. A random
 * secret in the path keeps other local pages from guessing addresses.
 */
export class AudioServer {
    private readonly secret = randomBytes(16).toString("hex");
    private readonly server: Server;
    private port = 0;

    private constructor(private readonly source: (key: string) => Promise<AudioSource | undefined>) {
        this.server = createServer((request, response) => void this.handle(request, response));
    }

    /** Starts listening on a free port of 127.0.0.1. */
    static async start(source: (key: string) => Promise<AudioSource | undefined>): Promise<AudioServer> {
        const server = new AudioServer(source);
        await new Promise<void>((resolve, reject) => {
            server.server.once("error", reject);
            server.server.listen(0, "127.0.0.1", () => resolve());
        });
        server.port = (server.server.address() as AddressInfo).port;
        // Serving audio is no reason to keep the extension host (or a test run) alive.
        server.server.unref();
        return server;
    }

    /** The origin the webview's content security policy must allow for media. */
    get origin(): string {
        return `http://127.0.0.1:${this.port}`;
    }

    /** Where the audio of cache key `key` plays from. */
    url(key: string): string {
        return `${this.origin}/${this.secret}/${key}.wav`;
    }

    /** Stops listening and drops open connections. */
    dispose(): void {
        this.server.closeAllConnections();
        this.server.close();
    }

    private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
        const match = /^\/([0-9a-f]{32})\/([0-9a-f]{32})\.wav$/.exec(request.url ?? "");
        if (request.method !== "GET" || match?.[1] !== this.secret) {
            response.writeHead(404).end();
            return;
        }
        const source = await this.source(match[2]!);
        if (!source) {
            response.writeHead(404).end();
        } else if ("file" in source) {
            await serveFile(source.file, response);
        } else {
            serveLive(source.live, response);
        }
    }
}

const HEADERS = { "content-type": "audio/wav", "cache-control": "no-store" };

async function serveFile(file: string, response: ServerResponse): Promise<void> {
    let size: number;
    try {
        size = (await stat(file)).size;
    } catch {
        // Cleared between the lookup and now.
        response.writeHead(404).end();
        return;
    }
    response.writeHead(200, { ...HEADERS, "content-length": size });
    createReadStream(file)
        .on("error", () => response.destroy())
        .pipe(response);
}

/** The audio so far, then each chunk as it arrives; a failed stream cuts the connection, so the player sees an error. */
function serveLive(live: LiveAudio, response: ServerResponse): void {
    response.writeHead(200, HEADERS);
    response.write(wavHeader(live.sampleRate));
    const unsubscribe = live.subscribe((event) => {
        if (event.type === "audio") {
            response.write(event.pcm);
        } else if (event.type === "end") {
            response.end();
        } else {
            response.destroy();
        }
    });
    // The response closes when the player hangs up or the audio ends; the request may close as soon as it is read.
    response.on("close", unsubscribe);
}
