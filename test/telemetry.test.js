const test = require("node:test");
const assert = require("node:assert/strict");
const { mkdtempSync, readdirSync, readFileSync, writeFileSync, appendFileSync } = require("node:fs");
const { join } = require("node:path");
const { tmpdir } = require("node:os");
const { Telemetry } = require("../out/telemetry/Telemetry.js");

const now = () => new Date("2026-10-25T12:00:00Z");
const synthesis = { type: "synth", model: "gemini-3.8-flash-lite-tts", voice: "Algieba", language: "en", doc: "spec.md", charsSent: 100, inputTokens: 30, outputTokens: 150, costUsd: 1, cacheHit: false, firstAudioMs: 1, totalMs: 1, audioMs: 1 };

test("two windows retain each other's spend before and after restarting", () => {
    const dir = mkdtempSync(join(tmpdir(), "markdown-reader-"));
    const first = new Telemetry(dir, now);
    const second = new Telemetry(dir, now);
    first.record(synthesis);
    assert.equal(second.monthSpend().costUsd, 1);
    second.record(synthesis);
    first.record(synthesis);
    assert.deepEqual(first.monthSpend(), { costUsd: 3, requests: 3, cacheHits: 0 });
    assert.deepEqual(second.monthSpend(), first.monthSpend(), "a previously read writer file must be refreshed after it grows");
    assert.deepEqual(new Telemetry(dir, now).monthSpend(), first.monthSpend());
    assert.equal(first.sessionSpend().requests, 2);
    assert.equal(second.sessionSpend().requests, 1);
    assert.equal(readdirSync(join(dir, "spend")).length, 2, "each writer owns its own dated journal");
});

test("new spend journals retain the legacy ledger as an unchanged baseline", () => {
    const dir = mkdtempSync(join(tmpdir(), "markdown-reader-"));
    const baseline = JSON.stringify({ "2026-10-01": { oldModel: { charsBilled: 400, costUsd: 4, requests: 4, cacheHits: 2 } } });
    writeFileSync(join(dir, "spend.json"), baseline);
    const telemetry = new Telemetry(dir, now);
    telemetry.record(synthesis);
    telemetry.record({ ...synthesis, inputTokens: 0, outputTokens: 0, costUsd: 0, cacheHit: true });
    assert.deepEqual(new Telemetry(dir, now).monthSpend(), { costUsd: 5, requests: 5, cacheHits: 3 });
    assert.equal(readFileSync(join(dir, "spend.json"), "utf8"), baseline);
});

test("month selection uses dated journals and diagnostic retention never deletes spend", () => {
    const dir = mkdtempSync(join(tmpdir(), "markdown-reader-"));
    let date = new Date("2026-09-01T12:00:00Z");
    const telemetry = new Telemetry(dir, () => date);
    telemetry.record(synthesis);
    date = now();
    telemetry.record({ ...synthesis, costUsd: 2 });
    const restarted = new Telemetry(dir, () => date);
    assert.equal(restarted.monthSpend().costUsd, 2);
    assert.ok(!readdirSync(join(dir, "telemetry")).some((file) => file.startsWith("2026-09")));
    assert.ok(readdirSync(join(dir, "spend")).some((file) => file.startsWith("2026-09")));
    date = new Date("2026-09-02T12:00:00Z");
    assert.equal(restarted.monthSpend().costUsd, 1);
});

test("an interrupted journal append does not hide completed records", () => {
    const dir = mkdtempSync(join(tmpdir(), "markdown-reader-"));
    const writer = new Telemetry(dir, now);
    writer.record(synthesis);
    const path = join(dir, "spend", readdirSync(join(dir, "spend"))[0]);
    appendFileSync(path, '{"model":');
    const reader = new Telemetry(dir, now);
    assert.equal(reader.monthSpend().costUsd, 1);
    assert.equal(reader.monthSpend().costUsd, 1);
    // An Inworld-era record shape, with characters billed, still counts.
    appendFileSync(path, '"recovered","charsBilled":50,"costUsd":0.5,"requests":1,"cacheHits":0}\n');
    assert.equal(reader.monthSpend().costUsd, 1.5);
});

test("cost is input and output tokens at their own prices, and an unpriced model costs nothing rather than failing", () => {
    const { costUsd } = require("../out/telemetry/Telemetry.js");
    const prices = { "gemini-3.8-flash-lite-tts": { input: 1, output: 12 } };
    assert.equal(costUsd({ inputTokens: 1_000_000, outputTokens: 1_000_000 }, "gemini-3.8-flash-lite-tts", prices), 13);
    assert.equal(costUsd({ inputTokens: 40, outputTokens: 0 }, "unknown-model", prices), 0);
});
