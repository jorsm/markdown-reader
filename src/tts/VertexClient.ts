import { createPrivateKey, sign, type KeyObject } from "node:crypto";
import { readFile } from "node:fs/promises";

/** The Gemini TTS models the reader offers, as the toolbar names them; Flash-Lite trades quality for latency. */
export const MODELS: Record<string, string> = { "gemini-3.8-flash-lite-tts": "Flash-Lite", "gemini-3.8-flash-tts": "Flash" };

/** The model used when the setting names none or an unknown one. */
export const DEFAULT_MODEL = "gemini-3.8-flash-lite-tts";

/** Where Vertex AI serves the 3.8 TTS models: the global endpoint, or a multi-region one. */
export const LOCATIONS = [
    "global",
    "eu",
    "us",
] as const;

/** One of {@link LOCATIONS}. */
export type Location = (typeof LOCATIONS)[number];

/**
 * Fixed: the key file's `token_uri` is not followed, so a tampered file cannot send the signed assertion elsewhere.
 */
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const SCOPE = "https://www.googleapis.com/auth/cloud-platform";
/** How long the signed assertion is valid (the most Google allows), and how early before expiry a token is renewed. */
const ASSERTION_S = 3600;
const RENEW_EARLY_MS = 60_000;
const TOKEN_TIMEOUT_MS = 15_000;
/** Waits before retrying a 429, a 5xx or a network failure that came before any audio. */
const RETRY_DELAYS_MS = [
    1000,
    2000,
    4000,
];
/** A stream that sends nothing for this long has hung. */
const IDLE_TIMEOUT_MS = 30_000;
/** How long Vertex may take to answer a request with its status, before any audio. */
const ANSWER_TIMEOUT_MS = 20_000;
/** 16-bit mono PCM at this rate unless the response says otherwise. */
const DEFAULT_SAMPLE_RATE = 24_000;

/** What is needed from a Google service account JSON key. */
export interface ServiceAccount {
    projectId: string;
    clientEmail: string;
    privateKey: KeyObject;
}

/** The service account file is missing, unreadable or not a service account key. The message never contains the key. */
export class ServiceAccountError extends Error {
    override readonly name = "ServiceAccountError";
}

/** Vertex or Google's token endpoint answered with an error status; 401 and 403 mean the account is not allowed. */
export class VertexError extends Error {
    override readonly name = "VertexError";

    constructor(
        readonly status: number,
        message: string,
        readonly retryable = false,
    ) {
        super(message);
    }
}

/** Reads and checks a service account JSON key. */
export async function readServiceAccount(file: string): Promise<ServiceAccount> {
    let parsed: unknown;
    try {
        parsed = JSON.parse(await readFile(file, "utf8"));
    } catch (error) {
        throw new ServiceAccountError(`The service account file ${file} can't be read as JSON (${(error as { code?: string }).code ?? "invalid JSON"}).`);
    }
    const key = parsed as { type?: unknown; project_id?: unknown; client_email?: unknown; private_key?: unknown };
    if (key.type !== "service_account" || typeof key.project_id !== "string" || typeof key.client_email !== "string" || typeof key.private_key !== "string") {
        throw new ServiceAccountError(`${file} is not a Google service account key.`);
    }
    try {
        return { projectId: key.project_id, clientEmail: key.client_email, privateKey: createPrivateKey(key.private_key) };
    } catch {
        throw new ServiceAccountError(`${file} has an unreadable private key.`);
    }
}

/**
 * A service account's OAuth access token: a JWT signed with its key (RS256) exchanged with Google, kept until it is
 * about to expire. Concurrent requests share one exchange. The token never goes into logs or errors.
 */
export class AccessToken {
    private token: { value: Promise<string>; expiresAt: number } | undefined;

    constructor(
        readonly account: ServiceAccount,
        private readonly fetchImpl: typeof fetch = fetch,
        private readonly now: () => number = Date.now,
    ) {}

    /** The valid token, exchanged again only when missing or about to expire. */
    get(): Promise<string> {
        if (this.token && this.now() < this.token.expiresAt - RENEW_EARLY_MS) {
            return this.token.value;
        }
        const token = { value: Promise.resolve(""), expiresAt: Infinity };
        token.value = this.exchange().then(
            ({ value, seconds }) => {
                token.expiresAt = this.now() + seconds * 1000;
                return value;
            },
            (error: unknown) => {
                if (this.token === token) {
                    this.token = undefined;
                }
                throw error;
            },
        );
        this.token = token;
        return token.value;
    }

    /** Forgets the token (a 401 before it expired: revoked), so the next request exchanges a new one. */
    invalidate(): void {
        this.token = undefined;
    }

    private async exchange(): Promise<{ value: string; seconds: number }> {
        const response = await this.fetchImpl(TOKEN_URL, {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: this.assertion() }).toString(),
            signal: AbortSignal.timeout(TOKEN_TIMEOUT_MS),
        });
        const body = (await response.json().catch(() => ({}))) as { access_token?: unknown; expires_in?: unknown };
        if (!response.ok || typeof body.access_token !== "string") {
            throw new VertexError(response.status, `Google refused the service account ${this.account.clientEmail} (HTTP ${response.status}).`, response.status >= 500);
        }
        return { value: body.access_token, seconds: typeof body.expires_in === "number" ? body.expires_in : ASSERTION_S };
    }

    private assertion(): string {
        const now = Math.floor(this.now() / 1000);
        const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
        const unsigned = `${encode({ alg: "RS256", typ: "JWT" })}.${encode({ iss: this.account.clientEmail, scope: SCOPE, aud: TOKEN_URL, iat: now, exp: now + ASSERTION_S })}`;
        return `${unsigned}.${sign("RSA-SHA256", Buffer.from(unsigned), this.account.privateKey).toString("base64url")}`;
    }
}

/** What the engine is asked to say, and how. */
export interface SynthRequest {
    text: string;
    model: string;
    /** A prebuilt Gemini voice name. */
    voice: string;
    /** Delivery direction, sent apart from the text so it is never read aloud; empty for none. */
    style: string;
}

/** How a finished stream went: what telemetry and spend need. */
export interface StreamResult {
    sampleRate: number;
    inputTokens: number;
    outputTokens: number;
    firstAudioMs: number;
    totalMs: number;
    audioMs: number;
}

/** Gemini 3.8 TTS on Vertex AI, streamed. `credentials` gives the token source of the configured service account. */
export class VertexClient {
    constructor(
        private readonly credentials: () => Promise<AccessToken>,
        private readonly location: () => Location,
        private readonly fetchImpl: typeof fetch = fetch,
        private readonly wait: (ms: number, signal?: AbortSignal) => Promise<void> = delay,
        private readonly answerTimeoutMs = ANSWER_TIMEOUT_MS,
    ) {}

    /**
     * Synthesizes `request`, calling `onAudio` with 16-bit mono PCM chunks as they arrive. Failures before any audio
     * (429, 5xx, network) are retried; after audio has arrived they are not, since it may already be playing.
     */
    async stream(request: SynthRequest, onAudio: (pcm: Buffer, sampleRate: number) => void, signal?: AbortSignal): Promise<StreamResult> {
        const started = performance.now();
        let firstAudioMs: number | undefined;
        let bytes = 0;
        let sampleRate: number | undefined;
        const take = (pcm: Buffer, rate: number) => {
            if (sampleRate !== undefined && rate !== sampleRate) {
                throw new VertexError(200, `Vertex changed the audio sample rate mid-stream (${sampleRate} to ${rate} Hz).`);
            }
            sampleRate = rate;
            firstAudioMs ??= Math.round(performance.now() - started);
            bytes += pcm.length;
            onAudio(pcm, rate);
        };
        for (let attempt = 0; ; attempt++) {
            try {
                const usage = await this.once(request, take, signal);
                if (!bytes) {
                    throw new VertexError(200, "Vertex returned no audio.", true);
                }
                const rate = sampleRate ?? DEFAULT_SAMPLE_RATE;
                return { sampleRate: rate, inputTokens: usage.promptTokenCount ?? 0, outputTokens: usage.candidatesTokenCount ?? 0, firstAudioMs: firstAudioMs ?? 0, totalMs: Math.round(performance.now() - started), audioMs: Math.round((bytes / 2 / rate) * 1000) };
            } catch (error) {
                const delayMs = RETRY_DELAYS_MS[attempt];
                if (bytes || signal?.aborted || delayMs === undefined || !isRetryable(error)) {
                    throw error;
                }
                await this.wait(delayMs, signal);
            }
        }
    }

    private async once(request: SynthRequest, take: (pcm: Buffer, rate: number) => void, signal?: AbortSignal): Promise<Usage> {
        const tokens = await this.credentials();
        const response = await this.post(tokens, request, signal);
        const idle = new AbortController();
        let timer = setTimeout(() => idle.abort(), IDLE_TIMEOUT_MS);
        let usage: Usage = {};
        let pending = "";
        const event = (text: string) => {
            const data = text.split("\n").find((line) => line.startsWith("data:"));
            if (!data) {
                return;
            }
            const message = JSON.parse(data.slice(5)) as StreamMessage;
            if (message.error) {
                throw new VertexError(message.error.code ?? 500, `Vertex stopped the stream: ${message.error.status ?? "error"}.`, true);
            }
            usage = message.usageMetadata ?? usage;
            for (const part of message.candidates?.[0]?.content?.parts ?? []) {
                if (part.inlineData?.data) {
                    const audio = pcmOf(Buffer.from(part.inlineData.data, "base64"), part.inlineData.mimeType);
                    take(audio.samples, audio.sampleRate);
                }
            }
        };
        try {
            const reader = (response.body as ReadableStream<Uint8Array>).getReader();
            const decoder = new TextDecoder();
            const stop = () => void reader.cancel();
            idle.signal.addEventListener("abort", stop);
            signal?.addEventListener("abort", stop);
            try {
                for (;;) {
                    const { done, value } = await reader.read();
                    signal?.throwIfAborted();
                    if (idle.signal.aborted) {
                        throw new VertexError(0, `Vertex sent nothing for ${IDLE_TIMEOUT_MS / 1000} s.`, true);
                    }
                    if (done) {
                        break;
                    }
                    clearTimeout(timer);
                    timer = setTimeout(() => idle.abort(), IDLE_TIMEOUT_MS);
                    pending += decoder.decode(value, { stream: true }).replaceAll("\r", "");
                    for (let end = pending.indexOf("\n\n"); end >= 0; end = pending.indexOf("\n\n")) {
                        event(pending.slice(0, end));
                        pending = pending.slice(end + 2);
                    }
                }
                event(pending);
            } catch (error) {
                // The request has already failed; closing the connection cannot add anything to report.
                await reader.cancel().catch(() => undefined);
                throw error;
            } finally {
                idle.signal.removeEventListener("abort", stop);
                signal?.removeEventListener("abort", stop);
            }
        } finally {
            clearTimeout(timer);
        }
        return usage;
    }

    /** Sends the request; a 401 renews the token once. Error bodies are not shown: they may repeat the text. */
    private async post(tokens: AccessToken, request: SynthRequest, signal?: AbortSignal): Promise<Response> {
        const location = this.location();
        const host = location === "global" ? "aiplatform.googleapis.com" : `aiplatform.${location}.rep.googleapis.com`;
        const url = `https://${host}/v1/projects/${encodeURIComponent(tokens.account.projectId)}/locations/${location}/publishers/google/models/${encodeURIComponent(request.model)}:streamGenerateContent?alt=sse`;
        const part = { text: request.text, ...(request.style.trim() ? { speechMetadata: { style: request.style.trim() } } : {}) };
        const body = JSON.stringify({
            contents: [{ role: "user", parts: [part] }],
            generationConfig: { responseModalities: ["AUDIO"], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: request.voice } } } },
        });
        for (let renewed = false; ; renewed = true) {
            const authorization = `Bearer ${await tokens.get()}`;
            const response = await this.answered(signal, (requestSignal) => this.fetchImpl(url, { method: "POST", headers: { "content-type": "application/json", authorization }, body, signal: requestSignal }));
            if (response.ok) {
                return response;
            }
            const { status } = response;
            const reason = status >= 400 && status < 500 && status !== 429 ? await errorReason(response) : "";
            // The status already says what failed; discarding the rest of the body cannot fail in a way that matters.
            await response.body?.cancel().catch(() => undefined);
            if (status === 401 && !renewed) {
                tokens.invalidate();
                continue;
            }
            const hint = status === 401 || status === 403 ? " Check that the service account has the Vertex AI User role on its project." : "";
            throw new VertexError(status, `Vertex answered ${status}${reason ? ` (${reason})` : ""} for ${request.model}.${hint}`, status === 429 || status >= 500);
        }
    }

    /**
     * Runs `request` with a signal that follows `signal` and also aborts if no answer comes within the timeout. The
     * timeout ends with the answer: the stream that follows has its own idle timeout.
     */
    private async answered(signal: AbortSignal | undefined, request: (signal: AbortSignal) => Promise<Response>): Promise<Response> {
        const controller = new AbortController();
        const timedOut = new VertexError(0, `Vertex did not answer within ${this.answerTimeoutMs / 1000} s.`, true);
        const timer = setTimeout(() => controller.abort(timedOut), this.answerTimeoutMs);
        const follow = () => controller.abort(signal?.reason);
        if (signal?.aborted) {
            follow();
        }
        signal?.addEventListener("abort", follow, { once: true });
        try {
            return await request(controller.signal);
        } catch (error) {
            throw controller.signal.reason === timedOut ? timedOut : error;
        } finally {
            clearTimeout(timer);
        }
    }
}

interface Usage {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
}

interface StreamMessage {
    candidates?: { content?: { parts?: { inlineData?: { mimeType?: string; data?: string } }[] } }[];
    usageMetadata?: Usage;
    error?: { code?: number; status?: string };
}

function isRetryable(error: unknown): boolean {
    if (error instanceof VertexError) {
        return error.retryable;
    }
    // fetch rejects network failures with a TypeError; an abort is not retried.
    return error instanceof TypeError;
}

/** The status and reasons of a 4xx body, which say what is wrong (e.g. INVALID_ARGUMENT) without echoing the text. */
async function errorReason(response: Response): Promise<string> {
    const json = (await response.json().catch(() => ({}))) as { error?: { status?: string; details?: { reason?: string }[] } };
    return [
        json.error?.status,
        ...(json.error?.details ?? []).map((d) => d.reason),
    ]
        .filter(Boolean)
        .join(" ");
}

/** The samples of one audio part: bare PCM (`audio/l16; rate=…`), or a WAV whose header is removed. */
export function pcmOf(data: Buffer, mimeType: string | undefined): { samples: Buffer; sampleRate: number } {
    if (data.subarray(0, 4).toString("ascii") !== "RIFF") {
        const rate = /rate=(\d+)/.exec(mimeType ?? "")?.[1];
        return { samples: data, sampleRate: rate ? Number(rate) : DEFAULT_SAMPLE_RATE };
    }
    let sampleRate = DEFAULT_SAMPLE_RATE;
    for (let offset = 12; offset + 8 <= data.length;) {
        const id = data.subarray(offset, offset + 4).toString("ascii");
        const size = data.readUInt32LE(offset + 4);
        if (id === "fmt ") {
            if (data.readUInt16LE(offset + 8) !== 1 || data.readUInt16LE(offset + 10) !== 1 || data.readUInt16LE(offset + 22) !== 16) {
                throw new VertexError(200, "Vertex returned audio that isn't 16-bit mono PCM.");
            }
            sampleRate = data.readUInt32LE(offset + 12);
        } else if (id === "data") {
            return { samples: data.subarray(offset + 8, Math.min(data.length, offset + 8 + size)), sampleRate };
        }
        offset += 8 + size + (size % 2);
    }
    throw new VertexError(200, "Vertex returned a WAV without audio data.", true);
}

/** A WAV header for 16-bit mono PCM; `dataBytes` undefined declares an unknown length, for audio still streaming. */
export function wavHeader(sampleRate: number, dataBytes?: number): Buffer {
    const data = dataBytes ?? 0xffffffff - 36;
    const header = Buffer.alloc(44);
    header.write("RIFF", 0, "ascii");
    header.writeUInt32LE(dataBytes === undefined ? 0xffffffff : 36 + data, 4);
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

function delay(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, ms);
        signal?.addEventListener(
            "abort",
            () => {
                clearTimeout(timer);
                reject(signal.reason);
            },
            { once: true },
        );
    });
}
