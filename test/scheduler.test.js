const test = require("node:test");
const assert = require("node:assert/strict");
const { Scheduler, NotWantedError } = require("../out/reader/Scheduler.js");

/** A run whose units become playable (`resolve`) and end their stream (`finish`, `fail`) when the test says so. */
function controllable() {
    const pending = new Map();
    const calls = [];
    const run = (id, signal) =>
        new Promise((resolve, reject) => {
            calls.push(id);
            let finish;
            let fail;
            const done = new Promise((res, rej) => {
                finish = res;
                fail = rej;
            });
            done.catch(() => undefined);
            pending.set(id, { resolve: () => resolve({ key: `${id}-key`, done }), reject, finish, fail });
            signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
        });
    return { run, pending, calls };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

test("a unit dropped from the window rejects its waiters instead of leaving them hanging", async () => {
    const { run } = controllable();
    const scheduler = new Scheduler(() => 1, run);
    scheduler.want([
        "a",
        "b",
    ]);
    const waiting = scheduler.ready("b");
    scheduler.want(["c"]);
    await assert.rejects(waiting, NotWantedError);
});

test("units are prepared in window order, at most `concurrency` at a time", async () => {
    const { run, pending, calls } = controllable();
    const scheduler = new Scheduler(() => 2, run);
    scheduler.want([
        "a",
        "b",
        "c",
    ]);
    assert.deepEqual(calls, [
        "a",
        "b",
    ]);
    pending.get("a").resolve();
    assert.equal((await scheduler.ready("a")).key, "a-key");
    assert.ok(scheduler.isReady("a"));
    pending.get("a").finish();
    await tick();
    assert.deepEqual(calls, [
        "a",
        "b",
        "c",
    ]);
});

test("a unit plays as soon as its stream starts but holds its slot until the stream ends, so streams stay within `concurrency`", async () => {
    const { run, pending, calls } = controllable();
    const scheduler = new Scheduler(() => 1, run);
    scheduler.want([
        "a",
        "b",
    ]);
    pending.get("a").resolve();
    await scheduler.ready("a");
    await tick();
    assert.deepEqual(calls, ["a"], "b must not start while a still streams");
    pending.get("a").finish();
    await tick();
    assert.deepEqual(calls, [
        "a",
        "b",
    ]);
});

test("a stream that fails after it became playable is prepared again when wanted again", async () => {
    const { run, pending, calls } = controllable();
    const scheduler = new Scheduler(() => 1, run);
    scheduler.want(["a"]);
    pending.get("a").resolve();
    await scheduler.ready("a");
    pending.get("a").fail(new Error("stream cut"));
    await tick();
    assert.ok(!scheduler.isReady("a"));
    scheduler.want(["a"]);
    assert.deepEqual(calls, [
        "a",
        "a",
    ]);
});

test("a unit that failed is tried again when it is wanted again", async () => {
    const { run, pending, calls } = controllable();
    const scheduler = new Scheduler(() => 1, run);
    scheduler.want(["a"]);
    pending.get("a").reject(new Error("Vertex answered 500"));
    await assert.rejects(scheduler.ready("a"), /Vertex answered 500/);
    scheduler.want(["a"]);
    assert.deepEqual(calls, [
        "a",
        "a",
    ]);
});
