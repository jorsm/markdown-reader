const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { runInNewContext } = require("node:vm");
const { WebviewOutput } = require("../out/reader/AudioOutput.js");

const URL_OF_UNIT = "http://127.0.0.1:41234/secret/unit.wav";

/** Resolves with the promise's result, or "pending" if it has not settled within 50 ms. */
async function settled(promise) {
    let timer;
    const timeout = new Promise((resolve) => (timer = setTimeout(resolve, 50, "pending")));
    return Promise.race([
        promise,
        timeout,
    ]).finally(() => clearTimeout(timer));
}

test("the panel is sent the unit's stream URL at once, and a stop ends the unit as stopped and stops the panel's audio", async () => {
    const posted = [];
    const output = new WebviewOutput(async (message) => {
        posted.push(message);
        return true;
    });
    const playing = output.play(URL_OF_UNIT, 1.5);
    assert.deepEqual(
        posted.map((m) => [
            m.type,
            m.url,
            m.speed,
        ]),
        [
            [
                "stopAudio",
                undefined,
                undefined,
            ],
            [
                "play",
                URL_OF_UNIT,
                1.5,
            ],
        ],
    );
    output.stop();
    assert.equal(await settled(playing), "stopped");
    assert.equal(posted.at(-1).type, "stopAudio");
});

test("pause and resume during a unit reach the panel in order, and the unit ends when the panel says so", async () => {
    const posted = [];
    const output = new WebviewOutput(async (message) => {
        posted.push(message);
        return true;
    });
    const playing = output.play(URL_OF_UNIT, 1);
    const message = posted.find((m) => m.type === "play");
    output.pause();
    output.resume();
    assert.deepEqual(
        posted.slice(-2).map((m) => m.type),
        [
            "pauseAudio",
            "resumeAudio",
        ],
    );
    assert.equal(await settled(playing), "pending", "a paused and resumed unit is still playing");
    output.settle(message.token);
    assert.equal(await playing, "ended");
});

/** Runs the panel script with fake DOM and audio; returns its message handler and what it did. */
function panel({ playResult = () => Promise.resolve() } = {}) {
    const elements = new Map();
    const element = () => ({ addEventListener() {}, options: [], setAttribute() {}, dataset: {} });
    const sent = [];
    const audio = { playCalls: 0, src: undefined };
    let receive;
    runInNewContext(readFileSync(join(__dirname, "../media/reader.js"), "utf8"), {
        acquireVsCodeApi: () => ({ postMessage: (message) => sent.push(message) }),
        document: {
            getElementById: (id) => {
                if (!elements.has(id)) {
                    elements.set(id, element());
                }
                return elements.get(id);
            },
            addEventListener() {},
        },
        window: {
            addEventListener: (_name, handler) => {
                receive = handler;
            },
        },
        Audio: class {
            addEventListener() {}
            set src(value) {
                audio.src = value;
            }
            play() {
                audio.playCalls++;
                return playResult();
            }
            pause() {}
            removeAttribute() {}
            load() {}
            getAttribute() {
                return audio.src;
            }
        },
    });
    return { receive: (data) => receive({ data }), sent, audio };
}

test("the panel plays the stream URL it is given, and paused audio waits for resume", () => {
    const { receive, audio } = panel();
    receive({ type: "play", token: 1, url: URL_OF_UNIT, paused: true });
    assert.equal(audio.src, URL_OF_UNIT);
    assert.equal(audio.playCalls, 0, "preparing paused audio must not start sound");
    receive({ type: "resumeAudio" });
    assert.equal(audio.playCalls, 1, "only an explicit resume starts sound");
});

test("a play() interrupted by a pause is not reported as a playback error, a real failure is", async () => {
    const abort = Object.assign(new Error("The play() request was interrupted by a call to pause()."), { name: "AbortError" });
    const interrupted = panel({ playResult: () => Promise.reject(abort) });
    interrupted.receive({ type: "play", token: 1, url: URL_OF_UNIT, paused: false });
    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(!interrupted.sent.some((m) => m.type === "playError"));
    const broken = panel({ playResult: () => Promise.reject(new Error("no supported source")) });
    broken.receive({ type: "play", token: 2, url: URL_OF_UNIT, paused: false });
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(
        broken.sent.filter((m) => m.type === "playError").map((m) => m.token),
        [2],
    );
});
