const test = require("node:test");
const assert = require("node:assert/strict");
const { writeFileSync } = require("node:fs");
const { AccessToken, VertexClient, VertexError, ServiceAccountError, readServiceAccount, pcmOf, wavHeader } = require("../out/tts/VertexClient.js");
const { TOKEN_URL, serviceAccountFile, signedByAccount, sseStream, completeStream, fakeGoogle } = require("./fakeVertex.js");

const REQUEST = { text: "Ogni richiesta ha una scheda condivisa.", model: "gemini-3.8-flash-lite-tts", voice: "Algieba", style: "Calm technical narrator." };
const noWait = async () => undefined;

async function client(google, location = "global") {
    const tokens = new AccessToken(await readServiceAccount(serviceAccountFile()), google.fetchImpl);
    return new VertexClient(
        async () => tokens,
        () => location,
        google.fetchImpl,
        noWait,
    );
}

test("the request carries the text alone, the style as unspoken metadata and the voice, to the global endpoint of the file's project", async () => {
    const google = fakeGoogle();
    const chunks = [];
    const result = await (await client(google)).stream(REQUEST, (pcm) => chunks.push(pcm));
    const [call] = google.ttsCalls();
    assert.equal(call.url, "https://aiplatform.googleapis.com/v1/projects/reader-project/locations/global/publishers/google/models/gemini-3.8-flash-lite-tts:streamGenerateContent?alt=sse");
    assert.deepEqual(call.body.contents, [{ role: "user", parts: [{ text: REQUEST.text, speechMetadata: { style: REQUEST.style } }] }]);
    assert.deepEqual(call.body.generationConfig.speechConfig, { voiceConfig: { prebuiltVoiceConfig: { voiceName: "Algieba" } } });
    assert.equal(call.auth, "Bearer token-1");
    assert.equal(chunks.length, 1);
    assert.deepEqual(
        [
            result.inputTokens,
            result.outputTokens,
            result.sampleRate,
            result.audioMs,
        ],
        [
            10,
            50,
            24000,
            100,
        ],
    );
});

test("an empty style sends no metadata, so nothing can be read aloud by mistake", async () => {
    const google = fakeGoogle();
    await (await client(google)).stream({ ...REQUEST, style: "  " }, () => undefined);
    assert.deepEqual(google.ttsCalls()[0].body.contents[0].parts, [{ text: REQUEST.text }]);
});

test("the eu location goes to the eu multi-region host", async () => {
    const google = fakeGoogle();
    await (await client(google, "eu")).stream(REQUEST, () => undefined);
    assert.match(google.ttsCalls()[0].url, /^https:\/\/aiplatform\.eu\.rep\.googleapis\.com\/v1\/projects\/reader-project\/locations\/eu\//);
});

test("audio reaches the caller chunk by chunk while the stream is still open", async () => {
    const stream = sseStream();
    const google = fakeGoogle(() => stream.response);
    const chunks = [];
    const done = (await client(google)).stream(REQUEST, (pcm) => chunks.push(pcm));
    stream.audio(Buffer.alloc(480, 1));
    while (!chunks.length) await new Promise(setImmediate);
    assert.equal(chunks.length, 1, "the first chunk must arrive before the stream ends");
    stream.audio(Buffer.alloc(480, 2));
    stream.usage(5, 20);
    stream.end();
    const result = await done;
    assert.equal(chunks.length, 2);
    assert.equal(result.outputTokens, 20);
});

test("the token is signed with the file's key, sent to Google's fixed token URL, and reused until it nears expiry", async () => {
    const google = fakeGoogle();
    let now = Date.parse("2026-12-30T10:00:00Z");
    const tokens = new AccessToken(await readServiceAccount(serviceAccountFile()), google.fetchImpl, () => now);
    assert.equal(await tokens.get(), "token-1");
    assert.equal(await tokens.get(), "token-1");
    const [call] = google.tokenCalls();
    assert.equal(call.url, TOKEN_URL, "the key file's token_uri must not be followed");
    assert.ok(signedByAccount(call.assertion));
    now += 3600_000 - 30_000;
    assert.equal(await tokens.get(), "token-2", "a token within a minute of expiry is renewed");
});

test("a 401 renews the token once and retries; a 403 is reported with the role to check and not retried", async () => {
    let answers = [
        401,
        200,
    ];
    const google = fakeGoogle(() => (answers.shift() === 401 ? new Response("{}", { status: 401 }) : completeStream()));
    await (await client(google)).stream(REQUEST, () => undefined);
    assert.deepEqual(
        google.ttsCalls().map((c) => c.auth),
        [
            "Bearer token-1",
            "Bearer token-2",
        ],
    );
    const forbidden = fakeGoogle(() => new Response(JSON.stringify({ error: { status: "PERMISSION_DENIED" } }), { status: 403 }));
    await assert.rejects(
        (await client(forbidden)).stream(REQUEST, () => undefined),
        (error) => error instanceof VertexError && error.status === 403 && /PERMISSION_DENIED/.test(error.message) && /Vertex AI User/.test(error.message),
    );
    assert.equal(forbidden.ttsCalls().length, 1);
});

test("a 429 before any audio is retried; a failure after audio has started is not, since it may already be playing", async () => {
    let first = true;
    const google = fakeGoogle(() => {
        if (first) {
            first = false;
            return new Response("{}", { status: 429 });
        }
        return completeStream();
    });
    await (await client(google)).stream(REQUEST, () => undefined);
    assert.equal(google.ttsCalls().length, 2);

    const cut = fakeGoogle(() => {
        const stream = sseStream();
        stream.audio(Buffer.alloc(480));
        setImmediate(() => stream.fail(new TypeError("terminated")));
        return stream.response;
    });
    await assert.rejects(
        (await client(cut)).stream(REQUEST, () => undefined),
        /terminated/,
    );
    assert.equal(cut.ttsCalls().length, 1);
});

test("a request Vertex never answers times out and is retried, instead of waiting forever with its slot taken", async () => {
    const google = fakeGoogle((call) => (google.ttsCalls().length === 1 ? new Promise((_resolve, reject) => call.signal.addEventListener("abort", () => reject(call.signal.reason))) : completeStream()));
    const tokens = new AccessToken(await readServiceAccount(serviceAccountFile()), google.fetchImpl);
    const vertex = new VertexClient(
        async () => tokens,
        () => "global",
        google.fetchImpl,
        noWait,
        50,
    );
    const result = await vertex.stream(REQUEST, () => undefined);
    assert.equal(google.ttsCalls().length, 2);
    assert.equal(result.outputTokens, 50);
});

test("the answer timeout does not cut a stream that answered and keeps sending audio", async () => {
    let stream;
    const google = fakeGoogle(() => {
        stream = sseStream();
        return stream.response;
    });
    const tokens = new AccessToken(await readServiceAccount(serviceAccountFile()), google.fetchImpl);
    const vertex = new VertexClient(
        async () => tokens,
        () => "global",
        google.fetchImpl,
        noWait,
        20,
    );
    const chunks = [];
    const streaming = vertex.stream(REQUEST, (pcm) => chunks.push(pcm));
    while (!stream) await new Promise(setImmediate);
    await new Promise((resolve) => setTimeout(resolve, 60));
    stream.audio(Buffer.alloc(480));
    stream.usage(10, 50);
    stream.end();
    await streaming;
    assert.equal(chunks.length, 1);
    assert.equal(google.ttsCalls()[0].signal.aborted, false);
});

test("errors never contain the request text, the token or the key", async () => {
    const google = fakeGoogle(() => new Response(JSON.stringify({ error: { status: "INVALID_ARGUMENT", message: REQUEST.text } }), { status: 400 }));
    const error = await (await client(google)).stream(REQUEST, () => undefined).catch((e) => e);
    assert.ok(error instanceof VertexError);
    assert.ok(!error.message.includes(REQUEST.text));
    assert.ok(!error.message.includes("token-1"));
    assert.ok(!error.message.includes("PRIVATE KEY"));
});

test("a file that is not a service account key is refused before any request", async () => {
    const notAccount = serviceAccountFile({ type: "authorized_user" });
    await assert.rejects(readServiceAccount(notAccount), ServiceAccountError);
    const broken = serviceAccountFile();
    writeFileSync(broken, "{ not json");
    await assert.rejects(readServiceAccount(broken), ServiceAccountError);
});

test("a WAV part loses its header, and a streaming WAV header declares an unknown length", () => {
    const samples = Buffer.alloc(100, 7);
    const wav = Buffer.concat([
        wavHeader(24000, samples.length),
        samples,
    ]);
    assert.deepEqual(pcmOf(wav, "audio/wav"), { samples, sampleRate: 24000 });
    assert.equal(wavHeader(24000).readUInt32LE(4), 0xffffffff);
});
