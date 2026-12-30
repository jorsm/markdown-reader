const test = require("node:test");
const assert = require("node:assert/strict");
const { mkdtempSync, readdirSync, readFileSync, statSync } = require("node:fs");
const { join } = require("node:path");
const { tmpdir } = require("node:os");
const { Telemetry } = require("../out/telemetry/Telemetry.js");
const { Synthesizer, cacheKey } = require("../out/reader/Synthesizer.js");
const { AudioServer } = require("../out/reader/AudioServer.js");
const { renderDocument } = require("../out/text/units.js");
const { sseStream, fakeGoogle, vertexClient } = require("./fakeVertex.js");

const MARKER = "zebra-marker-7f3a";
const PRICES = { "gemini-3.8-flash-lite-tts": { input: 1, output: 12 } };

async function setup(tts) {
    const dir = mkdtempSync(join(tmpdir(), "markdown-reader-"));
    const google = fakeGoogle(tts);
    const client = await vertexClient(google);
    const telemetry = new Telemetry(dir);
    const synthesizer = new Synthesizer(join(dir, "audio"), client, telemetry, () => PRICES);
    const job = { text: `This paragraph carries ${MARKER}.`, voice: "Algieba", model: "gemini-3.8-flash-lite-tts", style: "Calm.", language: "en", doc: "docs/specs/x.md" };
    return { dir, google, telemetry, synthesizer, job };
}

/** A synthesizer over a stub client whose stream the test drives: `stream.audio`, `stream.finish`, `stream.fail`. */
function stubbed() {
    const dir = mkdtempSync(join(tmpdir(), "markdown-reader-"));
    const streams = [];
    const client = {
        stream: (request, onAudio, signal) =>
            new Promise((resolve, reject) => {
                const stream = {
                    signal,
                    audio: (pcm) => onAudio(pcm, 24000),
                    finish: () => resolve({ sampleRate: 24000, inputTokens: 1, outputTokens: 2, firstAudioMs: 1, totalMs: 2, audioMs: 3 }),
                    fail: (error) => reject(error),
                };
                signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
                streams.push(stream);
            }),
    };
    const telemetry = new Telemetry(dir);
    const synthesizer = new Synthesizer(join(dir, "audio"), client, telemetry, () => PRICES);
    const job = { text: "A paragraph.", voice: "Algieba", model: "gemini-3.8-flash-lite-tts", style: "", language: "en", doc: "probe.md" };
    return { dir, streams, telemetry, synthesizer, job };
}

const tick = () => new Promise(setImmediate);

/** Waits until `condition` holds: preparing checks the cache on disk before it starts a stream. */
async function until(condition) {
    for (let i = 0; i < 1000 && !condition(); i++) {
        await new Promise((resolve) => setTimeout(resolve, 1));
    }
    assert.ok(condition(), "timed out waiting");
}

function allFiles(dir) {
    return readdirSync(dir, { recursive: true })
        .map((f) => join(dir, f))
        .filter((f) => statSync(f).isFile());
}

test("document text, tokens and the key never reach telemetry or the spend ledger", async () => {
    const { dir, synthesizer, job } = await setup();
    await (
        await synthesizer.prepare(job)
    ).done;
    await (
        await synthesizer.prepare(job)
    ).done;
    for (const file of allFiles(dir).filter((f) => !f.endsWith(".wav"))) {
        const content = readFileSync(file, "utf8");
        assert.ok(!content.includes(MARKER), `${file} contains document text`);
        assert.ok(!content.includes("token-1"), `${file} contains an access token`);
        assert.ok(!content.includes("PRIVATE KEY"), `${file} contains the key`);
    }
});

test("spend is input and output tokens at their prices, and a cache hit costs nothing and makes no request", async () => {
    const { google, telemetry, synthesizer, job } = await setup();
    await (
        await synthesizer.prepare(job)
    ).done;
    await (
        await synthesizer.prepare(job)
    ).done;
    assert.equal(google.ttsCalls().length, 1);
    const month = telemetry.monthSpend();
    assert.equal(month.costUsd, (10 * 1 + 50 * 12) / 1_000_000);
    assert.equal(month.requests, 1);
    assert.equal(month.cacheHits, 1);
});

test("voice, style and model each make a different cache entry; the language alone does not", async () => {
    const { google, synthesizer, job } = await setup();
    for (const variant of [
        job,
        { ...job, voice: "Kore" },
        { ...job, style: "Excited." },
        { ...job, model: "gemini-3.8-flash-tts" },
        { ...job, language: "it" },
    ]) {
        await (
            await synthesizer.prepare(variant)
        ).done;
    }
    assert.equal(google.ttsCalls().length, 4);
    assert.notEqual(cacheKey(job), cacheKey({ ...job, style: " Calm. x" }));
    assert.equal(cacheKey(job), cacheKey({ ...job, style: " Calm. " }), "surrounding spaces do not change the audio");
});

test("snake_case speech is sent without separator words, so cached symbol-word audio is not reused", async () => {
    const { google, synthesizer, job } = await setup();
    const [unit] = renderDocument("`billings_consumption_daily_usage`", "it").units;
    await (
        await synthesizer.prepare({ ...job, language: "it", text: unit.spoken })
    ).done;
    assert.equal(google.ttsCalls()[0].body.contents[0].parts[0].text, "billings consumption daily usage");
});

test("a unit is playable at its first audio chunk, long before its stream ends, and is cached as WAV when it ends", async () => {
    const { synthesizer, streams, job } = stubbed();
    let playable;
    const preparing = synthesizer.prepare(job).then((p) => (playable = p));
    await until(() => streams.length === 1);
    assert.equal(playable, undefined, "nothing to play before audio arrives");
    streams[0].audio(Buffer.alloc(480, 1));
    await preparing;
    const source = await synthesizer.source(playable.key);
    assert.ok("live" in source, "while streaming, the audio comes from the live stream");
    streams[0].audio(Buffer.alloc(480, 2));
    streams[0].finish();
    await playable.done;
    const cached = await synthesizer.source(playable.key);
    const wav = readFileSync(cached.file);
    assert.equal(wav.subarray(0, 4).toString(), "RIFF");
    assert.equal(wav.readUInt32LE(40), 960, "the cached WAV declares exactly the audio it holds");
    assert.deepEqual(
        wav.subarray(44),
        Buffer.concat([
            Buffer.alloc(480, 1),
            Buffer.alloc(480, 2),
        ]),
    );
});

test("a stream that fails after its first chunk leaves no cache file, so a later attempt synthesizes again", async () => {
    const { dir, synthesizer, streams, job } = stubbed();
    const preparing = synthesizer.prepare(job);
    await until(() => streams.length === 1);
    streams[0].audio(Buffer.alloc(480));
    const playable = await preparing;
    streams[0].fail(new Error("stream cut"));
    await assert.rejects(playable.done, /stream cut/);
    assert.equal(await synthesizer.source(playable.key), undefined);
    assert.ok(!allFiles(dir).some((file) => file.endsWith(".wav") || file.endsWith(".part")));
    const retry = synthesizer.prepare(job);
    await until(() => streams.length === 2);
    streams[1].audio(Buffer.alloc(480));
    streams[1].finish();
    await (
        await retry
    ).done;
});

test("simultaneous requests for identical audio share one stream and record one bill", async () => {
    const { synthesizer, streams, telemetry, job } = stubbed();
    const both = Promise.all([
        synthesizer.prepare(job),
        synthesizer.prepare(job),
    ]);
    await until(() => streams.length === 1);
    await tick();
    assert.equal(streams.length, 1);
    streams[0].audio(Buffer.alloc(480));
    streams[0].finish();
    const [
        a,
        b,
    ] = await both;
    assert.equal(a.key, b.key);
    await a.done;
    assert.equal(telemetry.monthSpend().requests, 1);
    assert.equal(telemetry.monthSpend().cacheHits, 1);
});

test("dropping one waiter leaves the shared stream running; dropping every waiter aborts it", async () => {
    const { synthesizer, streams, job } = stubbed();
    const first = new AbortController();
    const second = new AbortController();
    const a = synthesizer.prepare(job, first.signal);
    const b = synthesizer.prepare(job, second.signal);
    await until(() => streams.length === 1);
    await tick();
    first.abort();
    await assert.rejects(a, { name: "AbortError" });
    assert.equal(streams[0].signal.aborted, false);
    second.abort();
    await assert.rejects(b, { name: "AbortError" });
    assert.equal(streams[0].signal.aborted, true);
});

test("clearing the cache tells listeners first, then deletes every audio file", async () => {
    const { dir, google, synthesizer, job } = await setup();
    await (
        await synthesizer.prepare(job)
    ).done;
    assert.equal((await synthesizer.stats()).files, 1);
    let filesWhenNotified;
    synthesizer.onDidClear(() => (filesWhenNotified = readdirSync(join(dir, "audio")).length));
    await synthesizer.clear();
    assert.equal(filesWhenNotified, 1, "listeners run before the files are deleted, so playback stops first");
    assert.deepEqual(await synthesizer.stats(), { files: 0, bytes: 0 });
    await (
        await synthesizer.prepare(job)
    ).done;
    assert.equal(google.ttsCalls().length, 2, "a cleared unit is synthesized again");
});

test("synthesis error messages in telemetry are limited to the first 50 characters", async () => {
    const { dir, synthesizer, streams, telemetry, job } = stubbed();
    const message = "x".repeat(90);
    const preparing = synthesizer.prepare(job);
    await until(() => streams.length === 1);
    streams[0].fail(new Error(message));
    await assert.rejects(preparing, { message });
    const event = JSON.parse(readFileSync(allFiles(join(dir, "telemetry"))[0], "utf8").trim());
    assert.equal(event.error, message.slice(0, 50));
    assert.equal(telemetry.monthSpend().requests, 0);
});

test("the audio server hands each of three chunks to a client before the next arrives, then serves the cached WAV with all three", async () => {
    const { synthesizer, streams, job } = stubbed();
    const server = await AudioServer.start((key) => synthesizer.source(key));
    try {
        const preparing = synthesizer.prepare(job);
        await until(() => streams.length === 1);
        streams[0].audio(Buffer.alloc(480, 1));
        const { key, done } = await preparing;
        assert.match(server.url(key), /^http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{32}\/[0-9a-f]{32}\.wav$/);
        const response = await fetch(server.url(key));
        assert.equal(response.headers.get("content-type"), "audio/wav");
        const reader = response.body.getReader();
        let received = Buffer.alloc(0);
        while (received.length < 44 + 480) {
            received = Buffer.concat([
                received,
                Buffer.from((await reader.read()).value),
            ]);
        }
        assert.equal(received.readUInt32LE(4), 0xffffffff, "a live unit is a WAV of unknown length");
        streams[0].audio(Buffer.alloc(480, 2));
        while (received.length < 44 + 960) {
            received = Buffer.concat([
                received,
                Buffer.from((await reader.read()).value),
            ]);
        }
        streams[0].audio(Buffer.alloc(480, 3));
        streams[0].finish();
        for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
            received = Buffer.concat([
                received,
                Buffer.from(chunk.value),
            ]);
        }
        const audio = Buffer.concat([
            Buffer.alloc(480, 1),
            Buffer.alloc(480, 2),
            Buffer.alloc(480, 3),
        ]);
        assert.deepEqual(received.subarray(44), audio);
        await done;
        const cached = Buffer.from(await (await fetch(server.url(key))).arrayBuffer());
        assert.equal(cached.subarray(0, 4).toString(), "RIFF");
        assert.equal(cached.readUInt32LE(4), 36 + audio.length);
        assert.equal(cached.readUInt32LE(40), audio.length);
        assert.deepEqual(cached.subarray(44), audio);
    } finally {
        server.dispose();
    }
});

test("the audio server answers 404 to a wrong secret and to unknown audio, so other local pages can't fetch it", async () => {
    const { synthesizer } = stubbed();
    const server = await AudioServer.start((key) => synthesizer.source(key));
    try {
        const key = "a".repeat(32);
        assert.equal((await fetch(server.url(key))).status, 404);
        assert.equal((await fetch(`${server.origin}/${"0".repeat(32)}/${key}.wav`)).status, 404);
    } finally {
        server.dispose();
    }
});

test("a stream that fails while a client listens cuts the connection, so the player sees an error, not a short success", async () => {
    const { synthesizer, streams, job } = stubbed();
    const server = await AudioServer.start((key) => synthesizer.source(key));
    try {
        const preparing = synthesizer.prepare(job);
        await until(() => streams.length === 1);
        streams[0].audio(Buffer.alloc(480));
        const { key, done } = await preparing;
        const response = await fetch(server.url(key));
        const body = response.arrayBuffer();
        streams[0].fail(new Error("stream cut"));
        await assert.rejects(done);
        await assert.rejects(body);
    } finally {
        server.dispose();
    }
});

test("a real stream through the Vertex client is playable at its first event", async () => {
    let stream;
    const { synthesizer, job } = await setup(() => {
        stream = sseStream();
        return stream.response;
    });
    const preparing = synthesizer.prepare(job);
    await until(() => stream);
    stream.audio(Buffer.alloc(480));
    const playable = await preparing;
    stream.usage(10, 50);
    stream.end();
    await playable.done;
    assert.ok("file" in (await synthesizer.source(playable.key)));
});
