# Markdown Reader

A VS Code extension for listening to a Markdown file while you follow it with your eyes. Click a paragraph and it is read aloud from there, highlighted as it goes, so you can re-read long specs fast and stop to edit where needed.

Speech comes from Gemini 3.8 Flash-Lite TTS on Google Cloud Vertex AI. Each paragraph or list item is one request, so the voice reads it as one thought, and its audio plays while it still streams. The reader is a working draft; see [`docs/specs/0002-reader.md`](docs/specs/0002-reader.md) and [`docs/specs/0003-gemini-tts.md`](docs/specs/0003-gemini-tts.md).

## Build and install

With Node.js 24 or newer and desktop VS Code 1.110 or newer:

```sh
npm ci
npm run check
npx --yes @vscode/vsce package --no-dependencies --out markdown-reader.vsix
```

Packaging runs the production bundle automatically. Install the VSIX in VS Code through **Extensions: Install from VSIX...**, or run this in a terminal on your local computer:

```sh
code --install-extension ./markdown-reader.vsix --force
```

Reload the window, run **Markdown Reader: Choose Service Account File**, open a Markdown file and click **Read Aloud** in the editor title bar.

## Google Cloud setup

The reader needs the JSON key of a Google Cloud service account with the **Vertex AI User** role (`roles/aiplatform.user`) on a project with the Vertex AI API enabled. That project is billed for speech: from 1 January 2027, Flash-Lite costs $1 per million text tokens and $12 per million audio tokens, about $1.10 per hour of listening; audio you listen to again comes from a local cache and costs nothing. The key file stays on your computer: the reader only stores its path (`markdownReader.serviceAccountFile`) and sends nothing but the paragraph's text and the style to Vertex AI.

Settings worth knowing: `markdownReader.model` (Flash-Lite or Flash), `markdownReader.location` (`global`, `eu`, `us`), `markdownReader.style` (also editable in the panel's **Style** section) and `markdownReader.pricePerMillionTokens` for the spend estimate.

## Remote SSH and audio

Install Markdown Reader on your **local computer**, including when you use Remote SSH. When building on an SSH host, download the generated VSIX and install it from a local VS Code window, then reconnect. The extension runs in the local UI extension host: VS Code provides the remote document while Vertex AI requests, the service account file, audio caching and playback run on the client. Source-line navigation still opens the remote document.

Audio uses the local panel's **webview by default on Windows, Linux and macOS**, without FFmpeg. The panel fetches each paragraph from a small server the extension runs on `127.0.0.1`, so playback starts before the paragraph has finished arriving. Speed changes take effect immediately, including during a sentence. Existing `markdownReader.audioOutput: "auto"` settings also select the webview.

If webview audio is silent, Linux and macOS users can install FFmpeg with `ffplay` on the **client computer**, make it available on `PATH`, and select the manual fallback in VS Code settings:

```json
"markdownReader.audioOutput": "ffplay"
```

Reload the VS Code window after changing the setting. FFmpeg is not bundled or downloaded automatically. With ffplay, speed changes apply from the next sentence; Windows uses the webview because native pause requires POSIX signals. Some builds, including the Linux snap tested during development, may have silent webview audio. The **Markdown Reader** output channel reports the selected player; if an explicitly selected ffplay cannot run, the reader reports the problem and uses the webview.

An old remote installation's audio cache and spend history are not copied to the local computer. This extension requires desktop VS Code; browser-only VS Code has no local Node.js host for ffplay.
