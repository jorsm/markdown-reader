const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const { mkdtempSync } = require("node:fs");
const { join } = require("node:path");
const { tmpdir } = require("node:os");

let current;
class TabInputCustom {
    constructor(uri, viewType) {
        this.uri = uri;
        this.viewType = viewType;
    }
}
const vscode = {
    Uri: { joinPath: (base, ...parts) => ({ fsPath: join(base.fsPath, ...parts) }), file: (fsPath) => ({ scheme: "file", fsPath }) },
    TabInputCustom,
    ConfigurationTarget: { Global: 1 },
    window: {
        activeTextEditor: undefined,
        visibleTextEditors: [],
        tabGroups: { activeTabGroup: { activeTab: undefined } },
        createOutputChannel: () => ({ info() {}, dispose() {} }),
        showOpenDialog: async (options) => {
            current.dialog = options;
            return current.pick;
        },
        showInformationMessage: async (message) => {
            current.infos.push(message);
        },
        showErrorMessage: async (message) => {
            current.errors.push(message);
        },
        showWarningMessage: async (message) => {
            current.warnings.push(message);
        },
    },
    commands: {
        registerCommand: (name, run) => {
            current.commands.set(name, run);
            return { dispose() {} };
        },
    },
    workspace: {
        getConfiguration: () => ({
            get: (key, fallback) => current.settings[key] ?? fallback,
            update: async (key, value) => {
                current.settings[key] = value;
            },
        }),
        openTextDocument: async (uri) => {
            current.openedUris.push(uri);
            return current.document;
        },
    },
};
const resolveFilename = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) {
    return request === "vscode" ? "vscode" : resolveFilename.call(this, request, ...rest);
};
require.cache.vscode = { id: "vscode", filename: "vscode", loaded: true, exports: vscode };
const { activate } = require("../out/extension.js");
const { ReaderPanel } = require("../out/reader/ReaderPanel.js");
const { NativePlayer } = require("../out/reader/NativePlayer.js");
const { ServiceAccountError } = require("../out/tts/VertexClient.js");
const { serviceAccountFile } = require("./fakeVertex.js");

function setup(t) {
    current = { settings: {}, errors: [], warnings: [], infos: [], requests: [], openedUris: [], commands: new Map() };
    const state = current;
    t.mock.method(globalThis, "fetch", async (url) => {
        state.requests.push(url);
        throw new Error("no request is expected");
    });
    const context = { subscriptions: [] };
    activate(context);
    return { state, context, choose: () => state.commands.get("markdownReader.chooseServiceAccount")() };
}

test("desktop VS Code must run the reader in the local UI host, including for SSH workspaces", () => {
    const manifest = require("../package.json");
    assert.deepEqual(manifest.extensionKind, ["ui"], "allowing the workspace host would launch ffplay on the SSH server");
});

for (const platform of [
    "win32",
    "linux",
    "darwin",
]) {
    for (const output of [
        undefined,
        "webview",
        "auto",
    ]) {
        test(`${platform}/${output ?? "default"} opens webview audio without probing ffplay`, async (t) => {
            const manifest = require("../package.json");
            assert.equal(manifest.contributes.configuration.properties["markdownReader.audioOutput"].default, "webview");
            t.mock.property(process, "platform", platform);
            t.mock.method(NativePlayer, "find", async () => {
                assert.fail("webview playback must not probe or require ffplay");
            });
            const { state, context } = setup(t);
            state.settings.audioOutput = output;
            const uri = { scheme: "file", path: "/work/spec.md" };
            state.document = { uri, languageId: "markdown" };
            context.globalStorageUri = { fsPath: mkdtempSync(join(tmpdir(), "markdown-reader-output-")) };
            let opened = false;
            t.mock.method(ReaderPanel, "show", (_context, _document, deps) => {
                opened = true;
                assert.equal(deps.player, undefined, "the panel must use its own webview audio");
            });

            await state.commands.get("markdownReader.open")(uri);

            assert.ok(opened, `${platform}/${output ?? "default"} must open the reader`);
            assert.deepEqual(state.errors, []);
            assert.deepEqual(state.warnings, []);
        });
    }
}

test("an unavailable explicit ffplay selection reports the problem and opens the webview fallback", async (t) => {
    const { state, context } = setup(t);
    state.settings.audioOutput = "ffplay";
    const uri = { scheme: "file", path: "/work/spec.md" };
    state.document = { uri, languageId: "markdown" };
    context.globalStorageUri = { fsPath: mkdtempSync(join(tmpdir(), "markdown-reader-output-")) };
    t.mock.method(NativePlayer, "find", async () => ({ error: "ffplay is not installed" }));
    let opened = false;
    t.mock.method(ReaderPanel, "show", (_context, _document, deps) => {
        opened = true;
        assert.equal(deps.player, undefined);
    });

    await state.commands.get("markdownReader.open")(uri);

    assert.ok(opened);
    assert.match(state.errors[0], /ffplay can't be used, so audio plays in the panel/);
});

test("Read Aloud opens the explicitly selected remote URI instead of an unrelated active editor", async (t) => {
    const { state, context } = setup(t);
    state.settings.audioOutput = "ffplay";
    const uri = {
        scheme: "vscode-remote",
        authority: "ssh-remote+test-host",
        path: "/work/spec.md",
        get fsPath() {
            throw new Error("a remote document path must never be read as a local file");
        },
    };
    state.document = { uri, languageId: "markdown", getText: () => "Unsaved remote document contents." };
    context.globalStorageUri = { fsPath: mkdtempSync(join(tmpdir(), "markdown-reader-local-")) };
    t.mock.property(vscode.window, "activeTextEditor", { document: { languageId: "markdown", getText: () => "An unrelated document." } });
    const player = { play: async () => "ended", pause() {}, resume() {}, stop() {} };
    t.mock.method(NativePlayer, "find", async () => ({ player }));
    let opened;
    t.mock.method(ReaderPanel, "show", (_context, document, deps) => {
        opened = { document, player: deps.player };
    });

    await state.commands.get("markdownReader.open")(uri);

    assert.deepEqual(state.openedUris, [uri]);
    assert.equal(opened.document, state.document);
    assert.equal(opened.document.getText(), "Unsaved remote document contents.");
    assert.equal(opened.player, player);
    assert.deepEqual(state.requests, []);
    assert.deepEqual(state.warnings, []);
});

test("Read Aloud keeps the active remote document when invoked without a URI", async (t) => {
    const { state, context } = setup(t);
    const document = { uri: { scheme: "vscode-remote", path: "/work/active.md" }, languageId: "markdown", getText: () => "Current unsaved text." };
    context.globalStorageUri = { fsPath: mkdtempSync(join(tmpdir(), "markdown-reader-local-")) };
    t.mock.property(vscode.window, "activeTextEditor", { document });
    t.mock.method(NativePlayer, "find", async () => ({ error: "No local ffplay in this test" }));
    let shown;
    t.mock.method(ReaderPanel, "show", (_context, selected) => {
        shown = selected;
    });

    await state.commands.get("markdownReader.open")();

    assert.equal(shown, document);
    assert.deepEqual(state.openedUris, [], "the active document must not be reopened through a local path");
    assert.deepEqual(state.requests, []);
});

for (const viewType of [
    "vscode.markdown.preview.editor",
    "vscode.markdown.editor",
]) {
    test(`Read Aloud from the palette reads the file shown in a ${viewType} tab, which has no text editor`, async (t) => {
        const { state, context } = setup(t);
        const uri = { scheme: "file", path: "/work/spec.md" };
        state.document = { uri, languageId: "markdown" };
        context.globalStorageUri = { fsPath: mkdtempSync(join(tmpdir(), "markdown-reader-tab-")) };
        t.mock.property(vscode.window.tabGroups.activeTabGroup, "activeTab", { input: new TabInputCustom(uri, viewType) });
        t.mock.method(NativePlayer, "find", async () => ({ error: "No local ffplay in this test" }));
        let shown;
        t.mock.method(ReaderPanel, "show", (_context, selected) => {
            shown = selected;
        });

        await state.commands.get("markdownReader.open")();

        assert.deepEqual(state.openedUris, [uri], "the tab's file must be opened through its URI");
        assert.equal(shown, state.document);
        assert.deepEqual(state.warnings, [], "the user must not be told to open a Markdown file they are already looking at");
    });
}

test("the Read Aloud title button follows the file's language, so it also shows in preview tabs that have no text editor", () => {
    const manifest = require("../package.json");
    const button = manifest.contributes.menus["editor/title"].find((item) => item.command === "markdownReader.open");
    assert.ok(
        button.when.split("||").some((term) => term.trim() === "resourceLangId == markdown"),
        "editorLangId alone hides the button when the file opens as a Markdown Preview",
    );
});

test("Read Aloud from the palette does not read a .txt file shown in the Markdown Editor", async (t) => {
    const { state } = setup(t);
    const uri = { scheme: "file", path: "/work/notes.txt" };
    state.document = { uri, languageId: "plaintext" };
    t.mock.property(vscode.window.tabGroups.activeTabGroup, "activeTab", { input: new TabInputCustom(uri, "vscode.markdown.editor") });
    t.mock.method(ReaderPanel, "show", () => assert.fail("plain text must not be rendered and billed as Markdown"));

    await state.commands.get("markdownReader.open")();

    assert.match(state.warnings[0], /Open a Markdown file/);
});

test("Read Aloud from the palette ignores a custom editor that is not a Markdown one", async (t) => {
    const { state } = setup(t);
    t.mock.property(vscode.window.tabGroups.activeTabGroup, "activeTab", { input: new TabInputCustom({ scheme: "file", path: "/work/diagram.png" }, "imagePreview.previewEditor") });
    t.mock.method(ReaderPanel, "show", () => assert.fail("an image must not be opened as a document to read"));

    await state.commands.get("markdownReader.open")();

    assert.deepEqual(state.openedUris, [], "a binary file must never be opened as text");
    assert.match(state.warnings[0], /Open a Markdown file/);
});

test("the settings' defaults and choices in package.json are the ones the code falls back to, so Reset and the panel agree with Settings", () => {
    const settings = require("../package.json").contributes.configuration.properties;
    const { DEFAULT_STYLE } = require("../out/reader/ReaderPanel.js");
    const { MODELS, DEFAULT_MODEL, LOCATIONS, DEFAULT_LOCATION } = require("../out/tts/VertexClient.js");
    assert.equal(settings["markdownReader.style"].default, DEFAULT_STYLE);
    assert.deepEqual(settings["markdownReader.model"].enum, Object.keys(MODELS));
    assert.equal(settings["markdownReader.model"].default, DEFAULT_MODEL);
    assert.deepEqual(settings["markdownReader.location"].enum, [...LOCATIONS]);
    assert.equal(settings["markdownReader.location"].default, DEFAULT_LOCATION);
    assert.deepEqual(Object.keys(settings["markdownReader.pricePerMillionTokens"].default), Object.keys(MODELS));
});

test("choosing a service account key checks it and saves its path for every workspace", async (t) => {
    const { state, choose } = setup(t);
    const file = serviceAccountFile();
    state.pick = [{ scheme: "file", fsPath: file }];
    await choose();
    assert.equal(state.dialog.defaultUri.scheme, "file", "in a remote window the dialog must open on this computer");
    assert.equal(state.settings.serviceAccountFile, file);
    assert.deepEqual(state.errors, []);
    assert.deepEqual(state.requests, [], "choosing the file must not call Google");
});

test("choosing a file that is not a service account key keeps the previous setting and says why", async (t) => {
    const { state, choose } = setup(t);
    state.settings.serviceAccountFile = "/previous/sa.json";
    state.pick = [{ scheme: "file", fsPath: serviceAccountFile({ type: "authorized_user" }) }];
    await choose();
    assert.equal(state.settings.serviceAccountFile, "/previous/sa.json");
    assert.match(state.errors[0], /not a Google service account key/);
});

test("a key picked on the remote machine of an SSH window is refused, since the local extension host can't read it", async (t) => {
    const { state, choose } = setup(t);
    state.pick = [{ scheme: "vscode-remote", fsPath: serviceAccountFile() }];
    await choose();
    assert.equal(state.settings.serviceAccountFile, undefined);
    assert.match(state.errors[0], /on this computer/);
});

test("without a service account file, synthesis fails with a setup error before any request", async (t) => {
    const { state, context } = setup(t);
    const uri = { scheme: "file", path: "/work/spec.md" };
    state.document = { uri, languageId: "markdown" };
    context.globalStorageUri = { fsPath: mkdtempSync(join(tmpdir(), "markdown-reader-sa-")) };
    let deps;
    t.mock.method(ReaderPanel, "show", (_context, _document, shared) => (deps = shared));
    await state.commands.get("markdownReader.open")(uri);
    const job = { text: "A paragraph.", voice: "Algieba", model: "gemini-3.8-flash-lite-tts", style: "", language: "en", doc: "spec.md" };
    await assert.rejects(deps.synthesizer.prepare(job), ServiceAccountError);
    assert.deepEqual(state.requests, []);
    deps.server.dispose();
});
