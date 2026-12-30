# Specs

Plans, designs and decisions for this repo. Read this list before changing code, and open every spec whose `code` paths include files you will touch. Rules for writing and approving specs are in [0001](0001-repo-harness.md#d1-specs-system); new specs start from [`_template.md`](_template.md).

Newest first.

| ID                           | Title                                         | Status      | Governs                                                                                | Description                                                                                                                                                             |
| ---------------------------- | --------------------------------------------- | ----------- | -------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [0003](0003-gemini-tts.md)   | Gemini TTS, block units and streamed playback | implemented | `src/`, `media/`, `package.json`                                                       | Gemini 3.8 Flash-Lite TTS on Vertex with a service account file, a paragraph per request, audio played while it streams from 127.0.0.1, editable style, spend in tokens |
| [0002](0002-reader.md)       | Reader                                        | accepted    | `src/`, `media/`, `scripts/tts-bench.mjs`, `package.json`                              | Read-along panel for Markdown, text pipeline, Inworld TTS with language and voice selection, audio cache, local telemetry and spend tracking                            |
| [0001](0001-repo-harness.md) | Repo harness                                  | implemented | `AGENTS.md`, `docs/specs/`, `.github/`, `.claude/`, `.husky/`, `package.json`, `test/` | Specs, review workflow, agent instructions, local branch protection and the check gate                                                                                  |
