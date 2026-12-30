# Changelog

All notable changes to the **Markdown Reader** extension will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/).

## [Unreleased]

### Added

- Draft reader: **Read Aloud** in the editor title bar of Markdown files opens a panel beside the editor. Click a sentence to hear the document from there, highlighted as it goes, with Inworld TTS. Speed from 1× to 2.5× (Space, ← →, + −), language, voice and model (Flash or TTS-2) selectors, double-click or `E` to jump to the source line, estimated spend for the session and the month. Audio plays through the panel's webview by default; `markdownReader.audioOutput` can select ffplay (FFmpeg) on Linux and macOS if webview audio is silent. A "Markdown Reader" output channel says which output is used. Speed from 0.75× to 3× with a slider, or `+`/`−` in steps of 0.1. **Markdown Reader: Clear Audio Cache** deletes all cached audio after confirmation.
- A **Style** section in the panel: how the voice reads (sent with every request, never spoken), prefilled for technical documentation and saved in `markdownReader.style`.

### Changed

- Webview audio is now the default on every platform, with immediate speed changes during a sentence. Existing `auto` settings also use the webview; ffplay remains an optional manual fallback on Linux and macOS.
- The extension's identity and display name now match Markdown Reader (`jorsm.markdown-reader`).
- The reader toolbar groups playback and voice controls, labels selectors and gives play/pause a clear icon. Compact dropdowns have consistent chevrons and thin borders; play/pause uses the theme's filled primary button style, and `+`/`−` use secondary buttons. It follows the VS Code theme, shows keyboard focus and wraps in narrow editor columns; status and estimated spend use a secondary row.
- The current speed readout, immediately to the right of `+`, opens presets for 1×, 1.25×, 1.5× and 2×. Slider and button adjustments still show intermediate speeds without adding extra menu choices or controls.
- Speech now comes from **Gemini 3.8 Flash-Lite TTS on Google Cloud Vertex AI** instead of Inworld. Set it up with **Markdown Reader: Choose Service Account File** (a service account with the Vertex AI User role); `markdownReader.model` can select Gemini 3.8 Flash TTS for better quality, and `markdownReader.location` the `eu` or `us` endpoint.
- A paragraph or list item is read in one request and highlighted as a whole, so the voice reads it with its full meaning; a paragraph over 1,000 characters is split between sentences. Clicking anywhere in a paragraph reads it from its start.
- Audio plays while it is still being generated, from a local server on `127.0.0.1`, so a long paragraph starts in under a second instead of after it is complete. Two requests run at a time by default (`markdownReader.concurrency`).
- The voice selector lists Gemini's 30 voices (Algieba by default); the language selector now only sets the text rules, since the voice detects the language.
- Estimated spend is computed from the input and output tokens Vertex reports, at the prices in `markdownReader.pricePerMillionTokens` (Flash-Lite $1 and $12 per million, Flash $1 and $18, from 1 January 2027).

### Removed

- Inworld TTS, the **Set API Key** command, the Inworld key in secret storage, and `markdownReader.pricePerMillionCharacters`. Audio already cached from Inworld is no longer played; **Clear Audio Cache** removes it.

### Fixed

- **Read Aloud** works when a Markdown file is open in VS Code's Markdown Preview or Markdown Editor tab instead of as text: the title bar button appears, and the command reads that file instead of saying "Open a Markdown file to read it aloud."
- Inline code identifiers such as `billings_consumption_daily_usage` are read as separate words, without saying "underscore" or "trattino basso". Their displayed spelling is unchanged, and cached audio with the old pronunciation is not reused.
- Hyphens that join words in inline code, as in `markdown-reader` or `--no-verify`, separate words instead of being read as "dash" or "trattino". Minus signs and ranges such as `-1` and `1-10` are still read.
- Reader previews refresh after saved changes from external programs, including atomic file replacements and sources no longer loaded in the editor. File watching uses VS Code's URI APIs for local and Remote SSH files, preserves unsaved editor changes and stops when the reader closes.
- Remote SSH workspaces play audio on the client computer: the reader runs as a local UI extension and opens remote documents through VS Code. Selecting a remote Markdown file in the Explorer reads that file even when another editor is active.
- Reopening the reader after closing its panel works again: it no longer fails with "Webview is disposed". Stopping while a sentence is being loaded no longer plays it anyway.
- Invalid or rejected replacement Inworld keys keep the previous working key. New keys are checked with the free voice-list request, and accepted keys refresh open panels.
- Truncated synthesis responses and empty audio are rejected before caching, allowing the sentence to be retried.
- Pausing while webview audio loads prevents it from starting until playback is resumed.
- Windows uses webview playback rather than selecting ffplay, whose native pause controls require POSIX signals.
- Concurrent requests for identical audio share one synthesis in a window; independent windows use separate temporary cache files.
- Starting playback in another reader stops the previous panel and updates its controls. Opening or closing an idle panel leaves playback running.
- Spend history is appended to dated files per window, so windows cannot overwrite each other's totals; existing history is preserved.
- Sentence splitting preserves Markdown formatting and reference links, speaks link labels without their destinations, and handles locale-specific sentence boundaries.
