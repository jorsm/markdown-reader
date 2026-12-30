---
id: "0003"
title: Gemini TTS, block units and streamed playback
description: Replaces Inworld with Gemini 3.8 Flash-Lite TTS on Vertex AI (service account file), reads a paragraph or list item per request instead of a sentence, plays audio while it streams through a 127.0.0.1 server, adds an editable style, and bills spend in tokens.
status: implemented
date: 2026-12-30
supersedes: none
code:
    - src/
    - media/
    - package.json
---

# 0003 — Gemini TTS, block units and streamed playback

## Goal

The reader speaks with Gemini 3.8 Flash-Lite TTS instead of Inworld, whose Italian narration the owner found flat. Each paragraph or list item is one request, so the model reads it with the whole thought in view, and its audio plays while it streams, so the first sound comes about as fast as with one sentence per request. Spec 0002 still governs everything this spec does not replace.

## Context

Measured from the owner's machine in Italy on 30 Dec 2026 against `docs/02-prodotto.md` of another project (19.9 kB of Italian product notes, 194 sentence-level units: median 85 characters, longest 269), with the 0002 chunking:

- **Both ways in work.** `gemini-3.8-flash-lite-tts` answers on the Gemini API with an API key and on Vertex AI with a service account, same request body. The API key hit 429 at about 20 requests a minute and 4 times in a 15-unit section; Vertex answered about 70 requests, up to 47 a minute, with no 429.
- **Streaming.** `streamGenerateContent` sends the first audio in 0.28–0.53 s (median about 0.4 s) and finishes sooner than `generateContent` (0.5–2.9 s against 1.1–2.9 s per sentence). Synthesis runs 4.5–6× faster than 1× speech; speech is about 17 characters a second at 1×.
- **Blocks.** A 465-character paragraph sent whole: first audio 0.76 s, complete after 6.3 s, 28.2 s of audio. Sent sentence by sentence: 7.4 s of requests in all. Waiting for the complete file before playing would mean 3–6 s after a click on a paragraph. In this document, 16 paragraphs have three or more sentences, 205–490 characters each.
- **Progressive playback.** A WAV whose header declares an unknown length, served by a local HTTP server while the PCM arrives, plays in an `<audio>` element before the stream ends: in Chromium the sound started 1.5 s after the click while synthesis ended 3.4 s later, at 1.5× with pitch kept, to the end. In a VS Code 1.151 webview the same stream from `http://127.0.0.1` reached `canplaythrough` at 1.4 s, before synthesis ended at 4.3 s. Webview `play()` needs a user gesture; the reader starts on a click, as in 0002.
- **No timestamps.** The model's documentation gives no word or sentence timing, so the playing sentence inside a block can't be known.
- **Endpoints.** `global` against the `eu` multi-region, 12 requests each, alternating: first audio median 437 ms against 339 ms. The pricing page gives no TTS price by region.
- **Prices** (Vertex pricing page, "Gemini 3.8 TTS", per million): from 1 January 2027 Flash-Lite TTS $1 text input and $12 audio output, Flash TTS $1 and $18. Until 31 December 2026 half of that, as credits back. Audio output is about 25 tokens per second of speech, so one hour of listening is about $1.10 on Flash-Lite.

## Non-goals

- The Gemini API key and VS Code `SecretStorage`: the owner gives a path to a service account JSON file for now.
- Custom voices (voice design, remix), multi-speaker, inline tags such as `<short pause>`.
- Sentence-level highlighting inside a block, and seeking to a sentence inside a block.
- Keeping Inworld as a second engine. Its code, key command and voice list are removed.

## Considered options

### Unit of synthesis

| Option                                                           | Pros                                               | Cons                                                                                                    |
| ---------------------------------------------------------------- | -------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| One sentence per request (0002)                                  | Sentence highlight and click; shortest first audio | The model reads each sentence alone; Gemini has no equivalent of Inworld's synthesis context            |
| **One paragraph or list item per request** (chosen)              | Intonation across the sentences of one thought     | Highlight and click are per block; a long block must stream to start fast                               |
| Blocks with sentence boundaries guessed from pauses in the audio | Sentence highlight with block intonation           | Measured: the longest pauses were often after commas; off by hundreds of ms. Owner: "il blocco va bene" |

### Playing audio that is still arriving

| Option                                                                          | Pros                                                                     | Cons                                                                       |
| ------------------------------------------------------------------------------- | ------------------------------------------------------------------------ | -------------------------------------------------------------------------- |
| Wait for the complete file (0002)                                               | No change to the player                                                  | 3–6 s of silence after clicking a paragraph                                |
| **WAV served progressively from `127.0.0.1` to the `<audio>` element** (chosen) | Keeps the element's pitch-preserving speed; ffplay can play the same URL | A local port; the element buffers about 0.8 s of audio before it starts    |
| PCM chunks posted to the webview and played with WebAudio                       | No port                                                                  | WebAudio changes pitch with speed; keeping it needs a time-stretch worklet |

## Decisions

Made by the owner on 30 Dec 2026, in the session that ran the measurements above:

- Engine: `gemini-3.8-flash-lite-tts` on Vertex AI, default model; quality is traded for latency. `gemini-3.8-flash-tts` stays selectable.
- Credentials: a service account JSON file whose path is a setting. No secret storage for now.
- Requests stream (`streamGenerateContent`).
- Concurrency drops from 3 to 2: synthesis runs 4.5–6× faster than speech, so two requests keep ahead even at 3×.
- A paragraph or list item is one request; longer than 1,000 characters, it is split between sentences. The whole block is highlighted, and a click plays the block from its start.
- An editable **style** in the panel, prefilled for technical documentation.
- Spend uses the prices from 1 January 2027.
- Endpoint `global` by default; `eu` and `us` are a setting.
- Inworld is removed.

## Behavior and invariants

### Units

- A **unit** is a heading, a table row, or a **block**: the text of one paragraph, including a list item's paragraph. A block longer than 1,000 spoken characters is split into consecutive groups of whole sentences, each at most 1,000 characters unless one sentence alone is longer. 0002's sentence splitting, inline-code rules, link handling and abbreviations still decide what is spoken and where groups may break.
- In the panel each unit is one clickable, highlighted span. Clicking anywhere in a block plays the block from its start.
- Pauses inserted by the player after a unit, at 1× and divided by the speed: heading 650 ms, block 400 ms, table row 200 ms.

### Engine

- `POST https://{host}/v1/projects/{project}/locations/{location}/publishers/google/models/{model}:streamGenerateContent?alt=sse`, where `host` is `aiplatform.googleapis.com` for `global` and `aiplatform.{location}.rep.googleapis.com` for `eu` and `us`. Body: the unit's spoken text as the only part, the style as `speechMetadata.style` when not empty, `responseModalities: ["AUDIO"]` and the voice as `prebuiltVoiceConfig.voiceName`. No language code: the model detects the language.
- Audio arrives as 16-bit mono PCM at 24 kHz (`audio/l16`); a part that is a WAV has its header removed.
- Authentication: a JWT signed with the service account's private key (RS256, `node:crypto`) exchanged at `https://oauth2.googleapis.com/token` for an access token with the `cloud-platform` scope, kept until a minute before it expires and requested again after a 401. The project comes from the file. The token endpoint is fixed: the file's `token_uri` is not followed.
- A 429, a 5xx, a network failure, a request unanswered after 20 s or a stream silent for 30 s, before any audio, is retried after 1, 2 and 4 s; then the request fails. A failure after audio has started is not retried: what played stays played, nothing is cached and the error is shown.
- Settings: `markdownReader.serviceAccountFile` (path, `~` expanded), `markdownReader.location` (`global`, `eu`, `us`; default `global`), `markdownReader.model` (`gemini-3.8-flash-lite-tts` default, `gemini-3.8-flash-tts`), `markdownReader.style`, `markdownReader.concurrency` (default 2), `markdownReader.pricePerMillionTokens`.
- **Markdown Reader: Choose Service Account File** opens a file picker and writes the setting. A missing or unreadable file, or a file that is not a service account key, is reported with that button, before any request.
- 401 or 403 from Vertex is shown with the HTTP status and stops playback; it is not retried. Messages never contain the token, the key or document text.
- The service account file is read in the local UI extension host, so its path is a path on the client computer, also in Remote SSH windows: the picker opens on this computer and refuses a remote file.

### Voices, language, style

- The voice selector lists the 30 prebuilt Gemini voices with their documented trait as tooltip; the default is Algieba for every language. Language and voice are remembered per document as in 0002.
- The language selector stays: it chooses the text rules (sentence splitting, inline-code words, code-block cue), not the voice.
- A **Style** section in the panel holds a text field with the style. Saving it writes `markdownReader.style` (global) and drops the prepared units; the cache keeps audio of other styles. **Reset** restores the default: "Calm technical narrator reading specifications aloud: neutral and steady, fairly brisk, clear on terms, names and numbers, no dramatic emphasis."

### Audio, streaming and scheduling

- The cache key is a hash of engine, model, voice, style, processor id and spoken text. Audio is cached as WAV in the extension's global storage, written to a unique temporary file and renamed when the stream ends. A stream that fails or is aborted leaves no cache entry.
- From the playing unit, the next N units (default 6) are prepared with up to C requests in flight (default 2). A unit is **playable** as soon as its first audio chunk has arrived or it is cached; a request holds its slot until its stream ends.
- A local HTTP server, started on first use, listens on `127.0.0.1` on a free port. It serves `GET /{secret}/{key}.wav`, where `secret` is random per extension host: a cached file as a normal WAV, or a unit still streaming as a WAV of unknown length, first the audio received so far and then the rest as it arrives. Anything else is 404. The webview's content security policy allows media from that origin only.
- The panel's audio element and ffplay both play that URL. Speed, pause, resume and the single owner of playback work as in 0002.
- Requests for the same cache key share one stream, as in 0002; the stream is aborted when the last unit wanting it is dropped.

### Spend

- **Tokens** are the `usageMetadata` of the stream's last event: `promptTokenCount` as input, `candidatesTokenCount` as audio output.
- **Estimated cost** = input tokens × input price + output tokens × output price, per million, from `markdownReader.pricePerMillionTokens`. Defaults: Flash-Lite $1 and $12, Flash $1 and $18.
- `synth` events record input and output tokens instead of characters billed. The spend ledger keeps cost, requests and cache hits; earlier Inworld records still count in month totals.

## Deliverables

- [x] D1. Block units: paragraphs and list items as one unit, split above 1,000 characters between sentences; block highlight and click; tests on the chunking.
- [x] D2. Vertex client: service account token, streaming request with style and retries, PCM extraction, token usage; tests with a fake `fetch`.
- [x] D3. Streaming synthesizer and the 127.0.0.1 audio server: shared streams, WAV cache, playable-on-first-chunk scheduling; tests.
- [x] D4. Panel: Gemini voices, model selector, Style section; settings, the service account command, token spend; Inworld removed.

## Acceptance checks

- [x] `npm run check` passes. Catches type, lint, format and test failures.
- [x] A paragraph of three sentences becomes one unit and one span; a 2,500-character paragraph becomes three units that break only between sentences. Catches sentence-level units surviving and mid-sentence splits.
- [x] A fake stream that sends audio in three events is served to an HTTP client before the third event arrives, and the cached WAV has the three chunks after a correct header. Catches playback that waits for the whole file and truncated cache entries.
- [x] A stream that fails after its first chunk leaves no cache file. Catches cached partial audio.
- [x] The token request signs with the file's key and goes to the fixed token URL; the access token is reused until near expiry and requested again after a 401. Catches token per request and tokens sent elsewhere.
- [x] Synthesis telemetry and errors contain no document text, token or key. Catches leaks into local files and notifications.
- [ ] Owner: clicking a paragraph of `docs/02-prodotto.md` starts sound within about 1.5 s and the whole section reads through at 1.5× without stalls. Catches a player that does not stream in VS Code.

## Open questions

- The webview's audio element buffers about 0.8 s of audio before it starts. Whether a smaller first response or a different container brings the first sound closer to the 0.4 s of the first chunk is deferred.
- Whether the `eu` endpoint costs the same as `global` for TTS is not stated on the pricing page; `global` stays the default until it is.
