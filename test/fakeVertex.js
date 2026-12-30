// Test doubles for Vertex AI: a generated service account key, the token endpoint and streamed TTS responses.
const { generateKeyPairSync, createPublicKey, verify } = require("node:crypto");
const { mkdtempSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const { tmpdir } = require("node:os");

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PRIVATE_PEM = privateKey.export({ type: "pkcs8", format: "pem" });
const PUBLIC_KEY = createPublicKey(privateKey);

/** A service account JSON key on disk, as Google issues it, with a token_uri that must never be used. */
function serviceAccountFile(overrides = {}) {
    const file = join(mkdtempSync(join(tmpdir(), "markdown-reader-sa-")), "sa.json");
    writeFileSync(
        file,
        JSON.stringify({
            type: "service_account",
            project_id: "reader-project",
            client_email: "reader@reader-project.iam.gserviceaccount.com",
            private_key: PRIVATE_PEM,
            token_uri: "https://attacker.example/token",
            ...overrides,
        }),
    );
    return file;
}

/** True if `assertion` is a JWT signed by the test account's key. */
function signedByAccount(assertion) {
    const [
        header,
        payload,
        signature,
    ] = assertion.split(".");
    return verify("RSA-SHA256", Buffer.from(`${header}.${payload}`), PUBLIC_KEY, Buffer.from(signature, "base64url"));
}

/** A streamed TTS response the test feeds event by event. */
function sseStream() {
    let controller;
    const encoder = new TextEncoder();
    const body = new ReadableStream({
        start(c) {
            controller = c;
        },
    });
    const send = (message) => controller.enqueue(encoder.encode(`data: ${JSON.stringify(message)}\r\n\r\n`));
    return {
        response: new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } }),
        audio(pcm, rate = 24000) {
            send({ candidates: [{ content: { parts: [{ inlineData: { mimeType: `audio/l16; rate=${rate}; channels=1`, data: Buffer.from(pcm).toString("base64") } }] } }] });
        },
        usage(input, output) {
            send({ candidates: [{ content: { parts: [] } }], usageMetadata: { promptTokenCount: input, candidatesTokenCount: output } });
        },
        end() {
            controller.close();
        },
        fail(error) {
            controller.error(error);
        },
    };
}

/** A complete stream: `chunks` PCM buffers, then usage, then the end. */
function completeStream(
    chunks = [Buffer.alloc(4800, 1)],
    usage = [
        10,
        50,
    ],
) {
    const stream = sseStream();
    for (const chunk of chunks) {
        stream.audio(chunk);
    }
    stream.usage(...usage);
    stream.end();
    return stream.response;
}

/**
 * A fetch for Google: the token endpoint issues numbered tokens; TTS requests go to `tts(call)`, which returns a
 * Response (by default a complete stream). Every call is recorded with its parsed body.
 */
function fakeGoogle(tts = () => completeStream()) {
    const calls = [];
    let tokens = 0;
    const fetchImpl = async (url, init) => {
        if (url === TOKEN_URL) {
            const assertion = new URLSearchParams(init.body).get("assertion");
            calls.push({ kind: "token", url, assertion });
            tokens++;
            return new Response(JSON.stringify({ access_token: `token-${tokens}`, expires_in: 3600 }), { status: 200 });
        }
        const call = { kind: "tts", url, body: JSON.parse(init.body), auth: init.headers.authorization, signal: init.signal };
        calls.push(call);
        return tts(call);
    };
    return { calls, fetchImpl, ttsCalls: () => calls.filter((c) => c.kind === "tts"), tokenCalls: () => calls.filter((c) => c.kind === "token") };
}

/** A Vertex client of the test account talking to `google`, retrying at once; `timing` overrides the waits. */
async function vertexClient(google, { location = "global", ...timing } = {}) {
    const { AccessToken, VertexClient, readServiceAccount } = require("../out/tts/VertexClient.js");
    const tokens = new AccessToken(await readServiceAccount(serviceAccountFile()), google.fetchImpl);
    return new VertexClient(
        async () => tokens,
        () => location,
        google.fetchImpl,
        { wait: async () => undefined, ...timing },
    );
}

module.exports = { TOKEN_URL, serviceAccountFile, signedByAccount, sseStream, completeStream, fakeGoogle, vertexClient };
