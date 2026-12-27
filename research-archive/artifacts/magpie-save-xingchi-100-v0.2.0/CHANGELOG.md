# Changelog

## 0.2.0

- Dual-wall protection backed by 92,700 real-request telemetry samples:
  - **Model-turn wall** (`当前会话模型已回复 100 轮`, compact itself hitting `已回复 105 轮`): lossless history packing (`src/history-pack.js`, MIT derived from `magpie-plugin-xingchi`) with `quantum`-aligned cut boundaries so upstream prefix cache stays warm between boundary moves. Unfinished tool calls, native `compaction` blocks and encrypted reasoning bundles are never broken.
  - **Session request-count wall** (`当前会话已达到 100 次请求上限`, which `/compact` CANNOT reset because compact itself counts as a request): persistent per-logical-thread counter across windows (`threads` in `state.json`), rotating `prompt_cache_key` at `sessionRequestLimit` (default 85). New keys are derived by a pure deterministic UUID-v4-shaped hash from `(threadHash, generation)`, so every request in the same generation computes the exact same key without cross-request memory inside Magpie's per-request VM sandbox (preserving 55%+ cache-hit-rate discipline). Alias map handles clients echoing rotated `prompt_cache_key`.
- **Compact requests are no longer blindly skipped** (v0.1.0 deadlock root cause):
  - Pre-pack compact history when model output items reach `compactPackTurns` (default 75) to prevent `已回复 105 轮` failures.
  - Compact instruction message is extracted and re-appended **verbatim** at the tail so Magpie's `compact: true` routing rule and upstream `/compact` handling still recognize it.
  - Compact near the session request budget moves onto a fresh generation first so the compaction request itself does not get rejected with the 100-request wall.
- Per-model compaction signal mapping (`modelSignalTokens`, e.g. Astra 272k context vs Sol 500k context) with automatic fallback to `contextWindowTokens * compactionRatio + 1`. `input_tokens`/`output_tokens` are never modified (real billing untouched).
- `reasoning.effort` and `service_tier` are left **completely untouched** (v0.1 behavior preserved verbatim). Verified across full logs: `effort=persistent` has 81.7% success (22,105/27,061); `service_tier=ultrafast` has 92.7% success vs 81.8% on `priority`.
- Passive limit learning from real upstream error responses (`learnFromResponses`): tightens effective budgets with safety margins when actual limits differ, without ever sending probe requests.
- Resilient state persistence: corrupted `state.json` is quarantined and rebuilt instead of throwing; unique temp file + atomic rename; legacy `version: 1` state auto-migrated.
- Tests: 28 unit tests (`test/guard.test.js` + `test/guard-v2.test.js`) and 28 end-to-end checks in an isolated real Magpie host with local mock providers (`scripts/verify-magpie.mjs`), zero external network traffic.

## 0.1.0

- Publish the GitHub source as `magpie-save-xingchi-100`, with bilingual setup instructions and Xingchi-only example configuration.
- Initial provider-scoped request counter and Codex Responses compaction signal.
- Configurable exact model scope, request threshold, context size, compaction ratio and optional rescue model.
- Preserve compaction-request classification and restore summary text before each provider attempt.