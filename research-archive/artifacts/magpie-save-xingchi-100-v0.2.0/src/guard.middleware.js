import {
  MARKER, compacting, generationSessionKey, inScope, optionsOf,
  readMarker, signalTokensForModel, historyReplies
} from "./policy.js";
import { countResponsesModelTurns, packResponsesHistory } from "./history-pack.js";

export const events = ["response.completed"];

function positiveInt(value) {
  return Number.isSafeInteger(value) && value > 0 ? value : 0;
}

function quoteSummaryPrompt(body, ctx, options) {
  if (!options.summaryPreamble || !options.compactionPrompt) return;
  const saved = [];
  for (const item of Array.isArray(body.input) ? body.input : []) {
    if (item?.role !== "user") continue;
    const content = item.content;
    function shadow(text) {
      if (typeof text !== "string" || !text.startsWith(options.summaryPreamble) || !text.includes(options.compactionPrompt)) return text;
      let routed = text;
      while (routed.includes(options.compactionPrompt)) routed = routed.split(options.compactionPrompt).join("");
      saved.push({ routed, original: text });
      return routed;
    }
    if (typeof content === "string") item.content = shadow(content);
    else if (Array.isArray(content)) {
      for (const part of content) if (typeof part?.text === "string") part.text = shadow(part.text);
    }
  }
  if (saved.length) ctx.state.contextGuardSummaryQuotes = saved;
}

function restoreSummaryPrompt(body, ctx) {
  const saved = ctx.state.contextGuardSummaryQuotes;
  if (!Array.isArray(saved) || !saved.length) return;
  let changed = false;
  function restore(text) {
    const entry = saved.find((candidate) => candidate.routed === text);
    if (!entry) return text;
    changed = true;
    return entry.original;
  }
  for (const item of Array.isArray(body.input) ? body.input : []) {
    if (item?.role !== "user") continue;
    if (typeof item.content === "string") item.content = restore(item.content);
    else if (Array.isArray(item.content)) {
      for (const part of item.content) if (typeof part?.text === "string") part.text = restore(part.text);
    }
  }
  if (changed) return body;
}

function applyGenerationKey(body, mark, options) {
  if (!options.rotatePromptCacheKey) return false;
  const generation = positiveInt(mark?.sessionGeneration) || 1;
  if (generation <= 1) return false;
  const threadHash = typeof mark?.threadHash === "string" && mark.threadHash ? mark.threadHash : "";
  if (!threadHash) return false;
  const nextKey = generationSessionKey(threadHash, generation);
  let changed = false;
  if (body.prompt_cache_key !== nextKey) {
    body.prompt_cache_key = nextKey;
    changed = true;
  }
  // Keep client_metadata.thread_id untouched: Codex treats it as the stable logical
  // conversation identity. Sub2API derives upstream session_id/conversation_id from
  // prompt_cache_key, which is what Xingchi counts toward the 100-request wall.
  return changed;
}

function handleCompact(body, ctx, options) {
  const metadata = body.client_metadata || {};
  const hadMarker = Object.prototype.hasOwnProperty.call(metadata, MARKER);
  const mark = readMarker(body);
  if (hadMarker) delete metadata[MARKER];

  ctx.state.contextGuard = {
    requests: positiveInt(mark?.requests) || historyReplies(body),
    trigger: false,
    compact: true,
    sessionCount: positiveInt(mark?.sessionCount),
    sessionGeneration: positiveInt(mark?.sessionGeneration) || 1,
    rotated: Boolean(mark?.rotated)
  };

  let changed = false;
  // Protect the compaction call itself from the model-turn wall (105 replies):
  // /compact sends the full uncompressed history in input, which can exceed the
  // ceiling even though the model has not replied in this turn yet.
  // Never archive the compaction instruction itself: if it gets wrapped inside a
  // CURRENT_REQUEST_HEADER block or buried before the archive, Magpie's compact
  // routing rule and Xingchi's /compact handler would no longer recognize it.
  const inputArr = Array.isArray(body.input) ? body.input : [];
  let trailingIndex = -1;
  for (let i = inputArr.length - 1; i >= 0; i--) {
    if (inputArr[i]?.role === "user") { trailingIndex = i; break; }
  }
  const trailingItem = trailingIndex >= 0 ? inputArr[trailingIndex] : null;
  const historySlice = trailingItem ? inputArr.slice(0, trailingIndex) : inputArr;
  const modelTurns = countResponsesModelTurns(historySlice) + (trailingItem ? countResponsesModelTurns([trailingItem]) : 0);
  const packBudget = positiveInt(mark?.compactPackTurns) || options.compactPackTurns;
  if (options.protectCompact && modelTurns >= packBudget) {
    const packTarget = Math.max(1, packBudget - 1);
    const packed = packResponsesHistory(historySlice, 0, packTarget, options.repackQuantum);
    const nextInput = trailingItem ? [...packed, trailingItem] : packed;
    if (JSON.stringify(nextInput) !== JSON.stringify(body.input)) {
      body.input = nextInput;
      changed = true;
    }
  }
  // Move compaction onto a fresh generation if it is about to hit the session request wall.
  if (options.protectCompact && applyGenerationKey(body, mark, options)) changed = true;
  if (options.forceStatelessResponses) {
    if (body.store !== false || "previous_response_id" in body) changed = true;
    body.store = false;
    delete body.previous_response_id;
  }
  if (hadMarker || changed) return body;
  return undefined;
}

export function onRequest(body, ctx) {
  const options = optionsOf(ctx.options);
  if (!inScope(body, ctx, options)) return;
  const isCompact = compacting(body, ctx, options);
  if (isCompact) {
    if (!options.protectCompact) {
      // Still never leak a private marker upstream.
      const metadata = body.client_metadata || {};
      if (Object.prototype.hasOwnProperty.call(metadata, MARKER)) {
        delete metadata[MARKER];
        return body;
      }
      return;
    }
    return handleCompact(body, ctx, options);
  }

  const metadata = body.client_metadata || {};
  const hadMarker = Object.prototype.hasOwnProperty.call(metadata, MARKER);
  const mark = readMarker(body);
  if (hadMarker) delete metadata[MARKER];

  const requests = positiveInt(mark?.requests) || historyReplies(body) + 1;
  const sessionCount = positiveInt(mark?.sessionCount) || requests;
  const sessionGeneration = positiveInt(mark?.sessionGeneration) || 1;
  const modelTurnBudget = positiveInt(mark?.modelTurnBudget) || options.modelTurnLimit;

  ctx.state.contextGuard = {
    requests,
    trigger: Boolean(mark?.trigger) || requests >= options.roundLimit,
    sessionCount,
    sessionGeneration,
    modelTurnBudget,
    rotated: Boolean(mark?.rotated)
  };

  let changed = hadMarker;
  // Preserve v0.1 summary-quote routing trick only when we already have a reason to return body
  // or when quoting is needed; quoteSummaryPrompt stores originals for onProvider restore.
  const beforeQuotes = Array.isArray(body.input) ? body.input.length : 0;
  quoteSummaryPrompt(body, ctx, options);
  const overflow = requests >= options.overflowAt && Boolean(options.overflowModel);
  if (overflow) body.model = options.overflowModel;

  // Model-turn wall: pack earlier model replies losslessly once we reach the budget.
  const modelTurns = countResponsesModelTurns(body.input);
  if (modelTurns >= modelTurnBudget) {
    const packed = packResponsesHistory(body.input, 0, modelTurnBudget, options.repackQuantum);
    if (packed !== body.input) {
      body.input = packed;
      changed = true;
    }
  }

  if (applyGenerationKey(body, mark, options)) changed = true;
  if (options.forceStatelessResponses) {
    if (body.store !== false || "previous_response_id" in body) changed = true;
    body.store = false;
    delete body.previous_response_id;
  }

  if (changed || overflow || ctx.state.contextGuardSummaryQuotes || beforeQuotes !== (Array.isArray(body.input) ? body.input.length : 0)) {
    return body;
  }
}

export function onProvider(body, ctx) {
  return restoreSummaryPrompt(body, ctx);
}

function signal(response, ctx) {
  const guard = ctx.state.contextGuard;
  const model = ctx.model || guard?.model || "";
  const signalTokens = signalTokensForModel(model, ctx.options);
  if (!guard?.trigger || !signalTokens || response?.status !== "completed" || !response.usage) return;
  const actualTotal = response.usage.total_tokens;
  if (typeof actualTotal !== "number" || actualTotal >= signalTokens) return;
  response.usage.total_tokens = signalTokens;
  response.usage.x_magpie_context_guard = {
    reason: guard.rotated ? "session_generation_rotation" : "configured_request_limit",
    requests: guard.requests,
    session_count: guard.sessionCount,
    session_generation: guard.sessionGeneration,
    actual_total_tokens: actualTotal,
    compaction_signal_tokens: signalTokens
  };
  return response;
}

export function onEvent(event, ctx) {
  if (event.type === "response.completed" && signal(event.response, ctx)) return event;
}

export function onResponse(response, ctx) {
  if (ctx.status >= 200 && ctx.status < 300) return signal(response, ctx);
}
