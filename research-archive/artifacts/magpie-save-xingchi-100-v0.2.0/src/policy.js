export const MARKER = "x-magpie-context-guard";
export const DEFAULTS = Object.freeze({
  enabled: false,
  agents: ["codex"],
  protocols: ["responses"],
  models: [],
  roundLimit: 90,
  overflowAt: 95,
  overflowModel: "",
  contextWindowTokens: 0,
  compactionRatio: 0.95,
  modelSignalTokens: {},
  sessionRequestLimit: 85,
  modelTurnLimit: 85,
  compactPackTurns: 75,
  repackQuantum: 15,
  protectCompact: true,
  rotatePromptCacheKey: true,
  forceStatelessResponses: false,
  learnFromResponses: true,
  summaryPreamble: "Another language model started to solve this problem and produced a summary of its thinking process.",
  compactionPrompt: "You are performing a CONTEXT CHECKPOINT COMPACTION."
});

function strings(value, fallback) {
  if (!Array.isArray(value)) return fallback;
  return value.filter((item) => typeof item === "string" && item.trim()).map((item) => item.trim());
}

function positiveInteger(value, fallback, maximum = <num>) {
  return Number.isSafeInteger(value) && value > 0 && value <= maximum ? value : fallback;
}

function tokenMap(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const out = {};
  for (const [key, val] of Object.entries(value)) {
    if (typeof key === "string" && key.trim() && Number.isSafeInteger(val) && val > 0 && val < Number.MAX_SAFE_INTEGER) {
      out[key.trim()] = val;
    }
  }
  return out;
}

export function optionsOf(options = {}) {
  if (!options || typeof options !== "object" || Array.isArray(options)) options = {};
  const roundLimit = positiveInteger(options.roundLimit, DEFAULTS.roundLimit, 100000);
  const contextWindowTokens = Number.isSafeInteger(options.contextWindowTokens) && options.contextWindowTokens > 0 && options.contextWindowTokens < Number.MAX_SAFE_INTEGER
    ? options.contextWindowTokens
    : 0;
  const ratio = typeof options.compactionRatio === "number" && options.compactionRatio > 0 && options.compactionRatio < 1
    ? options.compactionRatio
    : DEFAULTS.compactionRatio;
  const overflowAt = Math.max(roundLimit, positiveInteger(options.overflowAt, Math.max(roundLimit, DEFAULTS.overflowAt), 100000));
  return {
    enabled: options.enabled === true,
    agents: strings(options.agents, DEFAULTS.agents),
    protocols: strings(options.protocols, DEFAULTS.protocols),
    models: strings(options.models, DEFAULTS.models),
    roundLimit,
    overflowAt,
    overflowModel: typeof options.overflowModel === "string" ? options.overflowModel.trim() : "",
    contextWindowTokens,
    compactionRatio: ratio,
    modelSignalTokens: tokenMap(options.modelSignalTokens),
    sessionRequestLimit: positiveInteger(options.sessionRequestLimit, DEFAULTS.sessionRequestLimit, 100000),
    modelTurnLimit: positiveInteger(options.modelTurnLimit, DEFAULTS.modelTurnLimit, 100000),
    compactPackTurns: positiveInteger(options.compactPackTurns, DEFAULTS.compactPackTurns, 100000),
    repackQuantum: positiveInteger(options.repackQuantum, DEFAULTS.repackQuantum, 60),
    protectCompact: options.protectCompact !== false,
    rotatePromptCacheKey: options.rotatePromptCacheKey !== false,
    forceStatelessResponses: options.forceStatelessResponses === true,
    learnFromResponses: options.learnFromResponses !== false,
    summaryPreamble: typeof options.summaryPreamble === "string" ? options.summaryPreamble : DEFAULTS.summaryPreamble,
    compactionPrompt: typeof options.compactionPrompt === "string" && options.compactionPrompt
      ? options.compactionPrompt
      : DEFAULTS.compactionPrompt
  };
}

export function inScope(body, ctx, rawOptions) {
  const options = optionsOf(rawOptions);
  if (!options.enabled || options.models.length === 0) return false;
  if (!options.agents.includes(ctx.agent) || !options.protocols.includes(ctx.protocol)) return false;
  const requestedModel = ctx.model || body?.model;
  if (!options.models.includes(requestedModel) || body?.model !== requestedModel) return false;
  return true;
}

export function wanted(body, ctx, rawOptions) {
  const options = optionsOf(rawOptions);
  if (!options.contextWindowTokens) return false;
  return inScope(body, ctx, options);
}

function textParts(content) {
  if (typeof content === "string") return [{ text: content }];
  return Array.isArray(content) ? content.filter((part) => part && typeof part.text === "string") : [];
}

export function compacting(body, ctx, rawOptions) {
  const options = optionsOf(rawOptions);
  if ((ctx.path || "").includes("/compact")) return true;
  const metadata = body.client_metadata || {};
  let turn = metadata["x-codex-turn-metadata"];
  if (typeof turn === "string") {
    try { turn = JSON.parse(turn); } catch { turn = null; }
  }
  if (turn?.request_kind === "compaction") return true;
  const items = Array.isArray(body.input) ? body.input : [];
  if (items.some((item) => item?.type === "compaction_trigger")) return true;
  for (let i = items.length - 1; i >= 0; i--) {
    if (items[i]?.role !== "user") continue;
    return textParts(items[i].content).some((part) => part.text.trimStart().startsWith(options.compactionPrompt));
  }
  return false;
}

export function historyReplies(body) {
  const items = Array.isArray(body.input) ? body.input : [];
  let count = 0;
  let reasoningOnly = 0;
  for (const item of items) {
    const kind = item?.type || "message";
    if (kind === "reasoning") { reasoningOnly++; continue; }
    if ((kind === "message" && item.role === "assistant") || /_call$/.test(kind) || kind === "computer_call") {
      count++;
      reasoningOnly = 0;
    } else if (item?.role || /_output$/.test(kind)) {
      if (reasoningOnly) { count += reasoningOnly; reasoningOnly = 0; }
    }
  }
  return count + reasoningOnly;
}

export function threadKeyOf(body, ctx = {}) {
  const metadata = body?.client_metadata || {};
  const thread = typeof metadata.thread_id === "string" && metadata.thread_id
    ? metadata.thread_id
    : typeof body?.prompt_cache_key === "string" && body.prompt_cache_key
      ? body.prompt_cache_key
      : "";
  if (thread) return `${ctx.agent || ""}:${ctx.protocol || ""}:thread:${thread}`;
  return `window:${windowIdentity(body, ctx)}`;
}

export function windowIdentity(body, ctx = {}) {
  const metadata = body.client_metadata || {};
  const thread = body.prompt_cache_key || metadata.thread_id || "";
  const window = metadata["x-codex-window-id"];
  if (typeof window === "string" && window) return `${ctx.agent || ""}:${ctx.protocol || ""}:${ctx.model || body.model || ""}:${thread}:${window}`;
  const prefix = [];
  for (const item of Array.isArray(body.input) ? body.input : []) {
    if (item?.role === "assistant" || /_call$/.test(item?.type || "") || item?.type === "reasoning") break;
    prefix.push(item);
  }
  return `${ctx.agent || ""}:${ctx.protocol || ""}:${ctx.model || body.model || ""}:${thread}:prefix:${JSON.stringify(prefix)}`;
}

export function signalTokensForModel(model, rawOptions) {
  const options = optionsOf(rawOptions);
  const map = options.modelSignalTokens;
  if (model && typeof model === "string") {
    if (Number.isSafeInteger(map[model]) && map[model] > 0) return map[model];
    const bare = model.includes("/") ? model.slice(model.lastIndexOf("/") + 1) : model;
    for (const [key, val] of Object.entries(map)) {
      const keyBare = key.includes("/") ? key.slice(key.lastIndexOf("/") + 1) : key;
      if (key === bare || keyBare === bare) return val;
    }
  }
  if (!options.contextWindowTokens) return 0;
  return Math.floor(options.contextWindowTokens * options.compactionRatio) + 1;
}

export function compactionSignalTokens(rawOptions) {
  return signalTokensForModel("", rawOptions);
}

// Deterministic UUID-shaped session key derived purely from (threadHash, generation).
// Pure JS 32-bit mixing only: runs inside Magpie's Go JS sandbox without node:crypto.
function mix32(text, seed) {
  let h = (<num> ^ seed) >>> 0;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, <num>) >>> 0;
    h ^= h >>> 13;
  }
  h = Math.imul(h ^ (h >>> 16), <num>) >>> 0;
  h = Math.imul(h ^ (h >>> 13), <num>) >>> 0;
  return (h ^ (h >>> 16)) >>> 0;
}

export function generationSessionKey(threadHash, generation) {
  const seed = `context-guard:${String(threadHash || "anon")}:gen:${Number.isSafeInteger(generation) ? generation : 1}`;
  const hex = [mix32(seed, 1), mix32(seed, 2), mix32(seed, 3), mix32(seed, 4)]
    .map((n) => n.toString(16).padStart(8, "0")).join("").split("");
  hex[12] = "4";
  hex[16] = ((parseInt(hex[16], 16) & 0x3) | 0x8).toString(16);
  const s = hex.join("");
  return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20, 32)}`;
}

export function readMarker(body) {
  const raw = body?.client_metadata?.[MARKER];
  if (typeof raw !== "string") return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function parseTurnLimitMessage(payload) {
  const error = payload?.response?.error ?? payload?.error ?? payload;
  const message = typeof error?.message === "string" ? error.message : typeof payload === "string" ? payload : "";
  if (!message) return null;
  if (error?.code === "session_turn_limit_exceeded" || /已回复\s*\d+\s*轮|模型.{0,12}\d+\s*轮.{0,10}上限|\/compact/i.test(message)) {
    const m = message.match(/已回复\s*(\d+)\s*轮/) || message.match(/(?:上限|限制)\s*(?:为|是|[:：])?\s*(\d+)\s*轮/);
    const rejectedAt = m ? Number(m[1]) : undefined;
    return { kind: "model_turns", rejectedAt: Number.isSafeInteger(rejectedAt) && rejectedAt > 0 ? rejectedAt : 100 };
  }
  if (/已达到\s*\d+\s*次请求上限|新开一个会话/.test(message)) {
    const m = message.match(/已达到\s*(\d+)\s*次请求上限/);
    const limit = m ? Number(m[1]) : 100;
    return { kind: "session_requests", limit: Number.isSafeInteger(limit) && limit > 0 ? limit : 100 };
  }
  if (/缓存命中率过低|命中率.{0,10}低于\s*55/.test(message)) {
    return { kind: "cache_hit_rate" };
  }
  return null;
}
