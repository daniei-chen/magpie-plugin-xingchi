import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MARKER, compacting, generationSessionKey, optionsOf, signalTokensForModel
} from "../src/policy.js";
import { countResponsesModelTurns } from "../src/history-pack.js";
import { onRequest as hookRequest, onResponse as hookResponse } from "../src/counter.hooks.js";
import { onRequest, onProvider, onEvent } from "../src/guard.middleware.js";

const baseRaw = {
  enabled: true,
  agents: ["codex"],
  protocols: ["responses"],
  models: ["group/test-model"],
  roundLimit: 90,
  overflowAt: 999,
  contextWindowTokens: 272000,
  modelSignalTokens: { "gpt-6.3-astra": 258401, "gpt-6.1-sol": 475001 },
  sessionRequestLimit: 5,
  modelTurnLimit: 20,
  compactPackTurns: 18,
  repackQuantum: 5
};

function makeCtx(extra = {}) {
  return { agent: "codex", protocol: "responses", model: "group/test-model", path: "/v1/responses", state: {}, options: baseRaw, ...extra };
}

function makeBody({ replies = 0, window = "w1", pck = "thread-A", threadId } = {}) {
  const input = [{ role: "user", content: "start task" }];
  for (let i = 0; i < replies; i++) {
    input.push({ type: "reasoning", summary: [], encrypted_content: `enc-${i}` });
    input.push({ type: "function_call", call_id: `call_${i}`, name: "shell", arguments: `{"cmd":"echo ${i}"}` });
    input.push({ type: "function_call_output", call_id: `call_${i}`, output: `result ${i}` });
    input.push({ type: "message", role: "assistant", content: `step ${i}` });
  }
  input.push({ role: "user", content: "continue" });
  const metadata = { "x-codex-window-id": window };
  if (threadId) metadata.thread_id = threadId;
  return { model: "group/test-model", prompt_cache_key: pck, client_metadata: metadata, input };
}

function compactBody(window = "w1", pck = "thread-A", replies = 30) {
  const b = makeBody({ replies, window, pck });
  b.input[b.input.length - 1] = {
    role: "user",
    content: "You are performing a CONTEXT CHECKPOINT COMPACTION. Summarize the conversation."
  };
  return b;
}

function completedEvent(total = 12) {
  return { type: "response.completed", response: { status: "completed", usage: { input_tokens: 10, output_tokens: 2, total_tokens: total } } };
}

async function sendHook(body, rawOpts = baseRaw) {
  const hookCtx = { ...makeCtx({ options: rawOpts }), model: body.model, state: {} };
  await hookRequest(body, hookCtx);
  return hookCtx;
}
async function withTempConfig(fn) {
  const root = await mkdtemp(join(tmpdir(), "guard-v2-"));
  const old = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = root;
  try { return await fn(join(root, "magpie", "plugins", "context-guard", "state.json")); }
  finally {
    if (old === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = old;
    await rm(root, { recursive: true, force: true });
  }
}

test("generationSessionKey is deterministic, UUID v4 shaped, and differs per generation", () => {
  const a = generationSessionKey("abc123", 2);
  assert.equal(a, generationSessionKey("abc123", 2));
  assert.match(a, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.notEqual(a, generationSessionKey("abc123", 3));
  assert.notEqual(a, generationSessionKey("def456", 2));
});

test("session request budget rotates prompt_cache_key once and stays stable across windows in same generation", async () => {
  await withTempConfig(async () => {
    const keysByGen = new Map();
    for (let i = 1; i <= 13; i++) {
      // Window changes at request 4 to prove thread counter spans across native compactions.
      const win = i <= 3 ? "w1" : i <= 8 ? "w2" : "w3";
      const body = makeBody({ window: win, pck: i <= 3 ? "thread-A" : (keysByGen.get(2) || "thread-A") });
      const c = makeCtx();
      const hookCtx = { ...c, state: {} };
      await hookRequest(body, hookCtx);
      onRequest(body, c);
      assert.equal(body.client_metadata[MARKER], undefined, "private marker never leaks");
      const pck = body.prompt_cache_key;
      const gen = c.state.contextGuard.sessionGeneration;
      if (!keysByGen.has(gen)) keysByGen.set(gen, pck);
      assert.equal(pck, keysByGen.get(gen), `generation ${gen} must keep a stable prompt_cache_key (cache affinity)`);
      onProvider(body, c);
      onEvent(completedEvent(), c);
    }
    assert.ok(keysByGen.size >= 3, `expected at least 3 generations across 13 requests with budget 5, got ${keysByGen.size}`);
  });
});

test("echoed rewritten prompt_cache_key from client still maps back to original logical thread", async () => {
  await withTempConfig(async () => {
    let lastGen = 1;
    let lastPck = "thread-A";
    for (let i = 1; i <= 12; i++) {
      // Simulate client preserving the prompt_cache_key seen on the wire.
      const body = makeBody({ pck: lastPck, threadId: lastPck === "thread-A" ? undefined : lastPck });
      // Force threadKeyOf to use thread_id when present by keeping thread_id aligned with prompt_cache_key.
      const c = makeCtx();
      const hookCtx = { ...c, state: {} };
      await hookRequest(body, hookCtx);
      onRequest(body, c);
      lastPck = body.prompt_cache_key;
      lastGen = c.state.contextGuard.sessionGeneration;
      assert.ok(lastGen <= 3, `alias mapping prevents runaway generation increments, got gen=${lastGen} at req=${i}`);
    }
    assert.equal(lastGen, 3);
  });
});

test("history packing compresses long model history losslessly below modelTurnLimit and preserves open tool calls", () => {
  const body = makeBody({ replies: 30 });
  // Append an unfinished tool call at the very end after a user message.
  body.input.push({ type: "function_call", call_id: "open_call", name: "shell", arguments: "{}" });
  body.input.push({ role: "user", content: "latest question" });
  const c = makeCtx();
  const mark = { requests: 1, trigger: false, sessionCount: 1, sessionGeneration: 1, threadHash: "h", modelTurnBudget: 20, compactPackTurns: 18 };
  body.client_metadata[MARKER] = JSON.stringify(mark);
  assert.equal(onRequest(body, c), body);
  const packedTurns = countResponsesModelTurns(body.input);
  assert.ok(packedTurns < 20, `packed model turns ${packedTurns} must be below 20`);
  const serialized = JSON.stringify(body.input);
  assert.ok(serialized.includes("open_call"), "unfinished tool call stays native");
  assert.ok(serialized.includes("latest question"), "latest user message preserved");
  // Re-running on already-packed history at same count should not infinitely nest archives
  const beforeLen = serialized.length;
  const again = structuredClone(body);
  again.client_metadata = { ...again.client_metadata, [MARKER]: JSON.stringify(mark) };
  const c2 = makeCtx();
  onRequest(again, c2);
  assert.ok(JSON.stringify(again.input).length <= beforeLen * 1.2, "packing boundary alignment prevents exponential nesting");
});

test("compact request pre-packs history to avoid the 105-reply wall and still runs onRequest", () => {
  const body = compactBody("w1", "thread-A", 30);
  const c = makeCtx();
  body.client_metadata[MARKER] = JSON.stringify({ requests: 0, sessionCount: 40, sessionGeneration: 1, threadHash: "h", compactPackTurns: 18, sessionRequestLimit: 85 });
  const out = onRequest(body, c);
  assert.equal(out, body);
  assert.ok(countResponsesModelTurns(body.input) < 18);
  const lastUser = body.input[body.input.length - 1];
  assert.equal(lastUser.role, "user");
  assert.equal(lastUser.content, "You are performing a CONTEXT CHECKPOINT COMPACTION. Summarize the conversation.");
  assert.equal(compacting(body, c, baseRaw), true, "compact is still recognized as compact after packing");
  assert.equal(body.client_metadata[MARKER], undefined);
  // Signal is never emitted for compact requests.
  assert.equal(onEvent(completedEvent(), c), undefined);
});

test("compact near session request wall moves onto next generation so compact itself succeeds", async () => {
  await withTempConfig(async () => {
    // Consume 3 requests of budget 5 (limit - 2 = 3).
    for (let i = 0; i < 3; i++) {
      const b = makeBody({ window: `w${i}` });
      await sendHook(b);
    }
    const cb = compactBody("w-compact", "thread-A", 30);
    const hookCtx = { state: {} };
    await sendHook(cb);
    assert.ok(cb.client_metadata[MARKER], "compact near session wall receives marker");
    const c = makeCtx();
    onRequest(cb, c);
    assert.notEqual(cb.prompt_cache_key, "thread-A", "compact moved to fresh prompt_cache_key");
    assert.ok(c.state.contextGuard.sessionGeneration >= 2);
    assert.equal(onEvent(completedEvent(), c), undefined, "compact never triggers compaction signal");

    // A subsequent normal request after compact's generation bump stays on that same generation.
    const nextBody = makeBody({ window: "w-next" });
    await sendHook(nextBody);
    onRequest(nextBody, makeCtx());
    assert.ok(nextBody.prompt_cache_key !== "thread-A");
  });
});

test("reasoning effort and service_tier are passed through completely untouched", () => {
  for (const effort of ["persistent", "max", "xhigh", "high", "medium", "low"]) {
    const body = makeBody({ replies: 2 });
    body.reasoning = { effort, summary: "auto" };
    body.service_tier = "ultrafast";
    const beforeReasoning = structuredClone(body.reasoning);
    const mark = { requests: 1, trigger: false, sessionCount: 1, sessionGeneration: 1, threadHash: "h" };
    body.client_metadata[MARKER] = JSON.stringify(mark);
    onRequest(body, makeCtx());
    assert.deepEqual(body.reasoning, beforeReasoning, `effort ${effort} must not be modified`);
    assert.equal(body.service_tier, "ultrafast", "service_tier must not be modified");
    onProvider(body, makeCtx());
    assert.deepEqual(body.reasoning, beforeReasoning);
  }
});
test("modelSignalTokens maps per model with suffix fallback and contextWindow fallback", () => {
  assert.equal(signalTokensForModel("group/gpt-6.3-astra", baseRaw), 258401);
  assert.equal(signalTokensForModel("gpt-6.1-sol", baseRaw), 475001);
  // Unknown model falls back to contextWindowTokens * ratio + 1
  assert.equal(signalTokensForModel("group/unknown", baseRaw), Math.floor(272000 * 0.95) + 1);
  const rawAstra = { ...baseRaw, models: ["group/gpt-6.3-astra"] };
  const c = makeCtx({ model: "group/gpt-6.3-astra", options: rawAstra });
  const body = { ...makeBody(), model: "group/gpt-6.3-astra" };
  body.client_metadata[MARKER] = JSON.stringify({ requests: 90, trigger: true, sessionCount: 10, sessionGeneration: 1 });
  body.client_metadata[MARKER] = JSON.stringify({ requests: 90, trigger: true, sessionCount: 10, sessionGeneration: 1 });
  onRequest(body, c);
  const ev = completedEvent();
  assert.equal(onEvent(ev, c), ev);
  assert.equal(ev.response.usage.total_tokens, 258401);
  assert.equal(ev.response.usage.input_tokens, 10);
  assert.equal(ev.response.usage.output_tokens, 2);
});

test("corrupted state.json is quarantined and rebuilt without throwing or blocking requests", async () => {
  await withTempConfig(async (path) => {
    const { mkdir } = await import("node:fs/promises");
    await mkdir(join(path, ".."), { recursive: true });
    await writeFile(path, "{ broken json !!!", "utf8");
    const body = makeBody();
    const markBefore = body.client_metadata[MARKER];
    assert.equal(markBefore, undefined);
    await sendHook(body);
    assert.ok(body.client_metadata[MARKER], "request still counted after self-heal");
    const repaired = JSON.parse(await readFile(path, "utf8"));
    assert.equal(repaired.version, 2);
  });
});

test("learns real turn ceilings from upstream rejection messages and tightens budgets automatically", async () => {
  await withTempConfig(async (path) => {
    const ctx = { options: baseRaw, state: { contextGuardScope: { model: "group/test-model", compact: false } }, status: 400 };
    await hookResponse({ error: { code: "session_turn_limit_exceeded", message: "当前会话模型已回复 100 轮，达到上限。Codex 请输入 /compact 压缩上下文后继续" } }, ctx);
    await hookResponse({ error: { message: "当前会话已达到 100 次请求上限，请新开一个会话后继续（Codex 输入 /new）" } }, ctx);
    const state = JSON.parse(await readFile(path, "utf8"));
    assert.equal(state.limits.modelTurns, 100);
    assert.equal(state.limits.sessionRequests, 100);
    // With learned 100 session limit and SESSION_MARGIN 12, effective budget drops to 88 (or lower if configured lower).
    const low = { ...baseRaw, sessionRequestLimit: 95, modelTurnLimit: 98 };
    for (let i = 0; i < 89; i++) {
      const b = makeBody({ window: `lw${i}` });
      await sendHook(b, low);
      onRequest(b, makeCtx({ options: low }));
    }
    // Check last request's session count never exceeded 88 without rotating.
    const b = makeBody({ window: "lw-last" });
    await sendHook(b);
    const mark = JSON.parse(b.client_metadata[MARKER]);
    assert.ok(mark.sessionCount <= 88 || mark.rotated, `learned budget caps sessionCount at 88, got ${mark.sessionCount}`);

    // Cache hit rate message is recognized but does NOT shrink turn budgets.
    await hookResponse({ error: { message: "当前账号近期 GPT 缓存命中率过低（低于 55%），已暂停调度" } }, ctx);
    const state2 = JSON.parse(await readFile(path, "utf8"));
    assert.equal(state2.limits.modelTurns, 100);
    assert.equal(state2.limits.sessionRequests, 100);
  });
});

test("feedback learning ignores unrelated model scopes and non-error replies", async () => {
  await withTempConfig(async (path) => {
    await hookResponse({ error: { message: "当前会话模型已回复 100 轮，达到上限" } }, {
      options: baseRaw,
      state: { contextGuardScope: { model: "other/unrelated", compact: false } },
      status: 400
    });
    await hookResponse({ status: "completed", usage: { total_tokens: 12 } }, {
      options: baseRaw,
      state: { contextGuardScope: { model: "group/test-model", compact: false } },
      status: 200
    });
    await assert.rejects(readFile(path, "utf8"), { code: "ENOENT" });
  });
});

test("compact protection can be disabled explicitly for legacy pass-through behavior", () => {
  const raw = { ...baseRaw, protectCompact: false, contextWindowTokens: 0 };
  const body = compactBody("w1", "thread-A", 40);
  const before = structuredClone(body);
  onRequest(body, makeCtx({ options: raw }));
  assert.deepEqual(body, before);
});

test("session rotation determinism survives independent stateless middleware VMs (no cross-request memory)", async () => {
  // Simulate two completely separate VM global scopes by calling pure generationSessionKey.
  const threadHash = "<hex32>";
  const k2a = generationSessionKey(threadHash, 2);
  const k2b = generationSessionKey(threadHash, 2);
  const k3 = generationSessionKey(threadHash, 3);
  assert.equal(k2a, k2b);
  assert.notEqual(k2a, k3);
  // Two independent client bodies in the same generation get identical keys via middleware.
  await withTempConfig(async () => {
    const pcks = [];
    for (let i = 0; i < 7; i++) {
      const b = makeBody({ window: `win-${i}` });
      await sendHook(b);
      // Brand new ctx.state for every request (fresh VM per request).
      const freshState = {};
      onRequest(b, makeCtx({ state: freshState }));
      pcks.push(b.prompt_cache_key);
    }
    assert.equal(pcks[0], "thread-A");
    assert.notEqual(pcks[5], "thread-A");
    assert.equal(pcks[5], pcks[6]);
  });
});
