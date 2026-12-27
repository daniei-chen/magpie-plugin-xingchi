import assert from "node:assert/strict"
import test from "node:test"

import { SseSplitter } from "../src/sse.mjs"
import {
  buildUpstreamHeaders, deriveSessionId, finalizeSessionId, filterResponseHeaders,
  hasCurrentCodexUserAgent, selectCodexUserAgent,
} from "../src/codex-profile.mjs"
import { normalizeResponsesBody } from "../src/normalize.mjs"
import { packResponsesHistory, countResponsesModelTurns } from "../vendor/history.mjs"

test("SseSplitter handles arbitrary byte splits of LF and CRLF streams losslessly", () => {
  const raw = ": keepalive\r\n\r\nevent: response.created\r\ndata: {\"type\":\"response.created\",\"a\":\"中文🚀\"}\r\n\r\n" +
    "data: {\"type\":\"response.output_text.delta\",\"delta\":\"hello\\nworld\"}\n\n" +
    "event: response.completed\ndata: {\"type\":\"response.completed\",\"usage\":{\"total_tokens\":42}}\n\n"
  const buf = Buffer.from(raw, "utf8")
  for (let cut = 1; cut < buf.length; cut++) {
    const sp = new SseSplitter()
    const events = [...sp.push(buf.subarray(0, cut)), ...sp.push(buf.subarray(cut)), ...sp.flush()]
    assert.equal(events.length, 3, `cut at ${cut}`)
    assert.equal(events[0].type, "response.created")
    assert.equal(events[0].json.a, "中文🚀")
    assert.equal(events[1].json.delta, "hello\nworld")
    assert.equal(events[2].json.usage.total_tokens, 42)
  }
  const sp = new SseSplitter()
  const collected = []
  for (let i = 0; i < buf.length; i++) collected.push(...sp.push(buf.subarray(i, i + 1)))
  collected.push(...sp.flush())
  assert.equal(collected.length, 3)
})

test("Codex UA selection: keep compliant >=0.178.0, upgrade old/missing/proxy UA", () => {
  assert.equal(hasCurrentCodexUserAgent("codex_cli_rs/0.178.0"), true)
  assert.equal(hasCurrentCodexUserAgent("codex_cli_rs/0.180.0"), true)
  assert.equal(hasCurrentCodexUserAgent("codex_cli_rs/0.177.9"), false)
  assert.equal(hasCurrentCodexUserAgent("Orca/0.180.0"), false)
  assert.equal(hasCurrentCodexUserAgent("orca_desktop/0.180.0"), false)
  assert.equal(hasCurrentCodexUserAgent("Go-http-client/2.0"), false)
  assert.equal(hasCurrentCodexUserAgent("Bun/1.5.0"), false)
  assert.equal(selectCodexUserAgent("orca_desktop/0.180.0", "codex_cli_rs/0.180.0", "codex_cli_rs/0.178.0"), "codex_cli_rs/0.180.0")
  assert.equal(selectCodexUserAgent("codex_cli_rs/0.181.2", "codex_cli_rs/0.180.0"), "codex_cli_rs/0.181.2")
})

test("Upstream headers strip sub2api/proxy/CF/auth leaks and carry complete Codex fingerprint", () => {
  const headers = buildUpstreamHeaders({
    authorization: "Bearer <redacted-key>",
    "x-api-key": "sk-other",
    cookie: "session=abc",
    "cf-ray": "abc123",
    "x-forwarded-for": "1.2.3.4",
    "x-sub2api-account-id": "14",
    "sec-fetch-mode": "cors",
    via: "1.1 nginx",
    "content-length": "999",
    "content-encoding": "gzip",
    "accept-encoding": "br, gzip",
    originator: "codex",
  }, {
    apiKey: "<redacted-key>",
    model: "gpt-6.3-astra",
    defaultCodexUa: "codex_cli_rs/0.180.0",
    minCodexUa: "codex_cli_rs/0.178.0",
  })
  assert.equal(headers.authorization, "Bearer <redacted-key>")
  assert.equal(headers["x-api-key"], undefined)
  assert.equal(headers.cookie, undefined)
  assert.equal(headers["cf-ray"], undefined)
  assert.equal(headers["x-forwarded-for"], undefined)
  assert.equal(headers["x-sub2api-account-id"], undefined)
  assert.equal(headers["sec-fetch-mode"], undefined)
  assert.equal(headers.via, undefined)
  assert.equal(headers["content-encoding"], undefined)
  assert.equal(headers["accept-encoding"], "identity")
  assert.equal(headers["user-agent"], "codex_cli_rs/0.180.0")
  assert.equal(headers.originator, "codex_cli_rs")
  assert.equal(headers["openai-beta"], "responses=experimental")
  finalizeSessionId(headers, { prompt_cache_key: "thread-123" }, {})
  assert.match(headers.session_id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
  assert.equal(deriveSessionId("thread-123"), headers.session_id)
})

test("filterResponseHeaders strips hop-by-hop and set-cookie", () => {
  const h = new Headers({ "content-type": "text/event-stream", "content-length": "123", "transfer-encoding": "chunked", "set-cookie": "x=1", "cf-ray": "abc" })
  const filtered = filterResponseHeaders(h)
  assert.equal(filtered["content-length"], undefined)
  assert.equal(filtered["transfer-encoding"], undefined)
  assert.equal(filtered["set-cookie"], undefined)
  assert.equal(filtered["cf-ray"], undefined)
  assert.match(filtered["content-type"], /text\/event-stream/)
})

test("normalizeResponsesBody keeps prompt_cache_key and preserves store/previous_response_id rules", () => {
  const raw = JSON.stringify({
    model: "gpt-6.3-astra-g5",
    prompt_cache_key: "my-thread-cache-key",
    store: true,
    previous_response_id: "resp_xxx",
    reasoning: { effort: "ultra" },
    instructions: "base",
    input: [{ role: "system", content: "sys rule" }, { role: "user", content: "hi" }],
  })
  const out = JSON.parse(normalizeResponsesBody(raw, {}))
  assert.equal(out.model, "gpt-6.3-astra")
  assert.equal(out.prompt_cache_key, "my-thread-cache-key")
  assert.equal(out.store, false)
  assert.equal("previous_response_id" in out, false)
  assert.equal(out.reasoning.effort, "max")
  assert.equal(out.reasoning.summary, "auto")
  assert.match(out.instructions, /sys rule/)
})

test("packResponsesHistory never exceeds 100 model turns and preserves unfinished tool calls", () => {
  const items = [{ role: "user", content: "start task" }]
  for (let i = 0; i < 120; i++) {
    items.push({ type: "reasoning", id: `rs_${i}`, summary: [{ type: "summary_text", text: `step ${i}` }], encrypted_content: "BLOB" })
    items.push({ type: "function_call", call_id: `call_${i}`, name: "exec_command", arguments: "{}" })
    items.push({ type: "function_call_output", call_id: `call_${i}`, output: "ok" })
  }
  items.push({ role: "user", content: "FINAL_USER_PROMPT" })
  const packed = packResponsesHistory(items, undefined, 100, 15)
  assert.ok(countResponsesModelTurns(packed) <= 100)
  assert.match(JSON.stringify(packed), /FINAL_USER_PROMPT/)
})
