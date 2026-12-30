import { homedir } from "node:os";
import * as vscode from "vscode";
import { AudioServer } from "./reader/AudioServer";
import { NativePlayer } from "./reader/NativePlayer";
import { ReaderPanel, type Deps } from "./reader/ReaderPanel";
import { Synthesizer } from "./reader/Synthesizer";
import { Telemetry, type TokenPrice } from "./telemetry/Telemetry";
import { AccessToken, LOCATIONS, readServiceAccount, ServiceAccountError, VertexClient, type Location } from "./tts/VertexClient";

/** Registers the commands; the reader's shared services are built on first use, so activation never waits on them. */
export function activate(context: vscode.ExtensionContext): void {
    // Metadata only, like telemetry: never document text, the key or tokens.
    const log = vscode.window.createOutputChannel("Markdown Reader", { log: true });
    context.subscriptions.push(log);
    let deps: Promise<Deps> | undefined;

    context.subscriptions.push(
        vscode.commands.registerCommand("markdownReader.open", async (uri?: vscode.Uri) => {
            const document = await markdownDocument(uri);
            if (!document) {
                void vscode.window.showWarningMessage("Open a Markdown file to read it aloud.");
                return;
            }
            ReaderPanel.show(context, document, await (deps ??= createDeps(context, log)));
        }),
        vscode.commands.registerCommand("markdownReader.chooseServiceAccount", () => chooseServiceAccount()),
        vscode.commands.registerCommand("markdownReader.clearCache", async () => clearCache((await (deps ??= createDeps(context, log))).synthesizer)),
        {
            dispose: () => void deps?.then((d) => d.server.dispose()),
        },
    );
}

/** Stops ffplay, which would otherwise outlive the extension host (frozen, if it was paused). */
export function deactivate(): void {
    activePlayer?.stop();
}

let activePlayer: Deps["player"];

async function createDeps(context: vscode.ExtensionContext, log: vscode.LogOutputChannel): Promise<Deps> {
    const settings = vscode.workspace.getConfiguration("markdownReader");
    const storage = context.globalStorageUri;
    const telemetry = new Telemetry(storage.fsPath);
    const client = new VertexClient(serviceAccountTokens(), () => {
        const location = config().get<string>("location", "global");
        return (LOCATIONS as readonly string[]).includes(location) ? (location as Location) : "global";
    });
    const synthesizer = new Synthesizer(vscode.Uri.joinPath(storage, "audio").fsPath, client, telemetry, () => config().get<Record<string, TokenPrice>>("pricePerMillionTokens", {}));
    const server = await AudioServer.start((key) => synthesizer.source(key));
    const output = settings.get<string>("audioOutput", "webview");
    const found = output === "ffplay" ? await NativePlayer.find() : { error: "webview selected" };
    const player = "player" in found ? found.player : undefined;
    activePlayer = player;
    log.info(player ? "Audio output: local ffplay" : `Audio output: local panel (${"error" in found ? found.error : ""}); PATH=${process.env.PATH ?? ""}`);
    if (output === "ffplay" && !player) {
        void vscode.window.showErrorMessage('Markdown Reader: local ffplay can\'t be used, so audio plays in the panel. See the "Markdown Reader" output for why; install FFmpeg on your computer, or set markdownReader.audioOutput to "webview".');
    }
    return { player, synthesizer, telemetry, server };
}

/**
 * The token source of the service account in `markdownReader.serviceAccountFile`, read again when the path changes.
 * A file that fails to load is read again on the next request, so fixing it needs no reload.
 */
function serviceAccountTokens(): () => Promise<AccessToken> {
    let loaded: { path: string; tokens: Promise<AccessToken> } | undefined;
    return () => {
        const path = expandHome(config().get<string>("serviceAccountFile", "").trim());
        if (!path) {
            return Promise.reject(new ServiceAccountError("No service account file. Choose the JSON key of a Google Cloud service account with the Vertex AI User role."));
        }
        if (loaded?.path !== path) {
            const entry = { path, tokens: readServiceAccount(path).then((account) => new AccessToken(account)) };
            entry.tokens.catch(() => {
                if (loaded === entry) {
                    loaded = undefined;
                }
            });
            loaded = entry;
        }
        return loaded.tokens;
    };
}

/** Picks the service account JSON key and saves its path in the user settings. */
async function chooseServiceAccount(): Promise<void> {
    const [file] =
        (await vscode.window.showOpenDialog({
            title: "Google Cloud service account key (JSON) on this computer",
            // The key is read by the local extension host: in a remote window the dialog must still show this computer's files.
            defaultUri: vscode.Uri.file(homedir()),
            openLabel: "Use for Markdown Reader",
            canSelectMany: false,
            filters: { "Service account key": ["json"] },
        })) ?? [];
    if (!file) {
        return;
    }
    if (file.scheme !== "file") {
        void vscode.window.showErrorMessage("Markdown Reader: choose the key on this computer (Show Local in the dialog), not on the remote machine: the reader calls Vertex AI from here.");
        return;
    }
    try {
        await readServiceAccount(file.fsPath);
    } catch (error) {
        void vscode.window.showErrorMessage(`Markdown Reader: ${error instanceof Error ? error.message : String(error)}`);
        return;
    }
    await config().update("serviceAccountFile", file.fsPath, vscode.ConfigurationTarget.Global);
    void vscode.window.showInformationMessage("Markdown Reader: service account saved. Click a paragraph to read it.");
}

/** Deletes all cached audio after confirmation; listening again re-synthesizes, and Vertex bills it again. */
async function clearCache(synthesizer: Synthesizer): Promise<void> {
    const { files, bytes } = await synthesizer.stats();
    if (!files) {
        void vscode.window.showInformationMessage("Markdown Reader: the audio cache is already empty.");
        return;
    }
    const answer = await vscode.window.showWarningMessage(`Delete ${files} cached audio files (${(bytes / 1_048_576).toFixed(1)} MB)?`, { modal: true, detail: "Every paragraph you listen to again is synthesized again, and Vertex AI bills it again." }, "Delete");
    if (answer === "Delete") {
        await synthesizer.clear();
        void vscode.window.showInformationMessage(`Markdown Reader: deleted ${files} cached audio files.`);
    }
}

function config(): vscode.WorkspaceConfiguration {
    return vscode.workspace.getConfiguration("markdownReader");
}

/** `~` at the start of a path is the home directory, as in a shell. */
function expandHome(path: string): string {
    return path === "~" || path.startsWith("~/") || path.startsWith("~\\") ? homedir() + path.slice(1) : path;
}

/** VS Code's built-in editors that show a Markdown file without a text editor: the preview chosen with "Open With…" and the rich Markdown editor. Other custom editors may hold binary files, which must not be opened as text. */
const MARKDOWN_CUSTOM_EDITORS = new Set([
    "vscode.markdown.preview.editor",
    "vscode.markdown.editor",
]);

/** The document to read: the clicked file, the active Markdown editor, the file in an active Markdown preview tab, or the one behind the active Markdown preview. */
async function markdownDocument(uri?: vscode.Uri): Promise<vscode.TextDocument | undefined> {
    if (uri) {
        return vscode.workspace.openTextDocument(uri);
    }
    const active = vscode.window.activeTextEditor?.document;
    if (active?.languageId === "markdown") {
        return active;
    }
    const tab = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
    if (tab instanceof vscode.TabInputCustom && MARKDOWN_CUSTOM_EDITORS.has(tab.viewType)) {
        // The Markdown Editor also opens .txt files, which are not read.
        const shown = await vscode.workspace.openTextDocument(tab.uri);
        if (shown.languageId === "markdown") {
            return shown;
        }
    }
    return vscode.window.visibleTextEditors.map((e) => e.document).find((d) => d.languageId === "markdown");
}
