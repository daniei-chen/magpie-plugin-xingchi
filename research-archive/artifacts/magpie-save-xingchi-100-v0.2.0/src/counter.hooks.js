import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { mkdir, readFile, rename, writeFile, copyFile } from "node:fs/promises";
import {
  MARKER, compacting, generationSessionKey, historyReplies, inScope, optionsOf,
  parseTurnLimitMessage, threadKeyOf, windowIdentity
} from "./policy.js";
import { countResponsesModelTurns } from "./history-pack.js";

let queue = Promise.resolve();
const STATE_VERSION = 2;
const SESSION_MARGIN = 12;
const MODEL_MARGIN = 8;

function statePath() {
  const configHome = process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
  return join(configHome, "magpie", "plugins", "context-guard", "state.json");
}

function hashKey(text) {
  return createHash("sha256").update(String(text)).digest("hex");
}

function shortHash(text) {
  return hashKey(text).slice(0, 32);
}

function emptyState() {
  return { version: STATE_VERSION, windows: {}, threads: {}, aliases: {}, limits: { modelTurns: 0, sessionRequests: 0 } };
}

function normalizeState(raw) {
  const base = emptyState();
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return base;
  if (raw.version === 1 && raw.windows && typeof raw.windows === "object") {
    return { ...base, windows: raw.windows, aliases: {} };
  }
  if (raw.version !== STATE_VERSION) return base;
  return {
    version: STATE_VERSION,
    windows: raw.windows && typeof raw.windows === "object" ? raw.windows : {},
    threads: raw.threads && typeof raw.threads === "object" ? raw.threads : {},
    aliases: raw.aliases && typeof raw.aliases === "object" ? raw.aliases : {},
    limits: {
      modelTurns: Number.isSafeInteger(raw.limits?.modelTurns) && raw.limits.modelTurns > 0 ? raw.limits.modelTurns : 0,
      sessionRequests: Number.isSafeInteger(raw.limits?.sessionRequests) && raw.limits.sessionRequests > 0 ? raw.limits.sessionRequests : 0
    }
  };
}

async function loadState(path) {
  let text;
  try {
    text = await readFile(path, "utf8");
  } catch {
    return emptyState();
  }
  try {
    return normalizeState(JSON.parse(text));
  } catch {
    // Corrupted state must never break user traffic: quarantine and rebuild.
    try {
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      await copyFile(path, `${path}.corrupt-${Date.now()}`).catch(() => {});
    } catch {}
    return emptyState();
  }
}

async function saveState(path, state) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.${Math.random().toString(36).slice(2, 10)}.next`;
  const payload = `${JSON.stringify(state, null, 2)}\n`;
  await writeFile(temporary, payload, { mode: 0o600 });
  try {
    await rename(temporary, path);
  } catch {
    await writeFile(path, payload, { mode: 0o600 }).catch(() => {});
  }
}

function prune(map, keep) {
  const keys = Object.keys(map).sort((a, b) => (map[b]?.seenAt || 0) - (map[a]?.seenAt || 0));
  for (const old of keys.slice(keep)) delete map[old];
}

export function budgetsFor(options, limits = {}) {
  const normalized = optionsOf(options);
  const sessionLimit = limits.sessionRequests > 0
    ? Math.max(10, Math.min(normalized.sessionRequestLimit, limits.sessionRequests - SESSION_MARGIN))
    : normalized.sessionRequestLimit;
  const modelTurnLimit = limits.modelTurns > 0
    ? Math.max(10, Math.min(normalized.modelTurnLimit, limits.modelTurns - MODEL_MARGIN))
    : normalized.modelTurnLimit;
  const compactPackTurns = Math.max(8, Math.min(normalized.compactPackTurns, modelTurnLimit));
  return { sessionLimit, modelTurnLimit, compactPackTurns };
}

async function updateState(path, mutator) {
  const job = queue.then(async () => {
    const state = await loadState(path);
    const result = mutator(state);
    prune(state.windows, 512);
    prune(state.threads, 512);
    prune(state.aliases, 1024);
    try { await saveState(path, state); } catch {}
    return result;
  });
  queue = job.catch(() => {});
  return job;
}

export function reserve(body, ctx, options, path = statePath()) {
  return updateState(path, (state) => {
    const normalized = optionsOf(options);
    const key = hashKey(windowIdentity(body, ctx));
    const previous = state.windows[key];
    const seed = Math.max(previous?.requests || 0, historyReplies(body));
    const requests = seed + 1;
    state.windows[key] = {
      requests,
      seenAt: Date.now(),
      bootstrap: previous ? previous.bootstrap : seed
    };
    return { requests, trigger: requests >= normalized.roundLimit };
  });
}

export function reserveSession(body, ctx, options, isCompact, path = statePath()) {
  return updateState(path, (state) => {
    const normalized = optionsOf(options);
    const key = hashKey(windowIdentity(body, ctx));
    const previousWindow = state.windows[key];
    const historyRepliesNow = historyReplies(body);
    let requests;
    let bootstrap;
    if (isCompact) {
      requests = previousWindow?.requests || 0;
      bootstrap = previousWindow ? previousWindow.bootstrap : 0;
    } else {
      const seed = Math.max(previousWindow?.requests || 0, historyRepliesNow);
      requests = seed + 1;
      bootstrap = previousWindow ? previousWindow.bootstrap : seed;
    }
    state.windows[key] = { requests, seenAt: Date.now(), bootstrap };

    let threadHash = shortHash(threadKeyOf(body, ctx));
    const pckAlias = typeof body.prompt_cache_key === "string" && body.prompt_cache_key
      ? hashKey(`pck:${body.prompt_cache_key}`)
      : "";
    const aliasEntry = pckAlias ? state.aliases[pckAlias] : null;
    const aliasedThread = typeof aliasEntry === "string" ? aliasEntry : aliasEntry?.threadHash;
    if (aliasedThread && state.threads[aliasedThread]) threadHash = aliasedThread;
    const now = Date.now();
    const thread = state.threads[threadHash] || { count: 0, generation: 1, seenAt: now };
    if (!Number.isSafeInteger(thread.generation) || thread.generation < 1) thread.generation = 1;
    if (!Number.isSafeInteger(thread.count) || thread.count < 0) thread.count = 0;

    const budgets = budgetsFor(normalized, state.limits);
    let sessionCount;
    let rotated = false;
    if (isCompact) {
      // Compact itself counts as a request on Xingchi's session wall. If the current
      // generation is nearly full, move the compact onto a fresh generation so the
      // compaction request cannot be rejected with the 100-request wall.
      if (normalized.rotatePromptCacheKey && thread.count >= Math.max(1, budgets.sessionLimit - 2)) {
        thread.generation += 1;
        thread.count = 1;
        sessionCount = 1;
        rotated = true;
      } else {
        thread.count += 1;
        sessionCount = thread.count;
      }
    } else {
      if (normalized.rotatePromptCacheKey && thread.count >= budgets.sessionLimit) {
        thread.generation += 1;
        thread.count = 1;
        sessionCount = 1;
        rotated = true;
      } else {
        thread.count += 1;
        sessionCount = thread.count;
      }
    }
    thread.seenAt = now;
    state.threads[threadHash] = thread;
    if (thread.generation > 1) {
      const genKey = generationSessionKey(threadHash, thread.generation);
      const aliasKey = hashKey(`pck:${genKey}`);
      state.aliases[aliasKey] = { threadHash, seenAt: now };
    }

    const trigger = !isCompact && (requests >= normalized.roundLimit || rotated || sessionCount >= budgets.sessionLimit);
    return {
      requests,
      trigger,
      sessionCount,
      sessionGeneration: thread.generation,
      threadHash,
      rotated,
      modelTurnBudget: budgets.modelTurnLimit,
      compactPackTurns: budgets.compactPackTurns,
      sessionRequestLimit: budgets.sessionLimit
    };
  });
}

function extractErrorPayload(reply, ctx) {
  if (!reply || typeof reply !== "object") return null;
  if (reply.error || reply.response?.error) return reply;
  if (reply.status && reply.status !== "failed" && ctx?.status && ctx.status < 400) return null;
  if (typeof reply.message === "string") return reply;
  return null;
}

export function learnFromFailure(reply, ctx, options, path = statePath()) {
  const normalized = optionsOf(options);
  if (!normalized.learnFromResponses) return Promise.resolve(null);
  const payload = extractErrorPayload(reply, ctx);
  if (!payload) return Promise.resolve(null);
  const feedback = parseTurnLimitMessage(payload);
  if (!feedback || feedback.kind === "cache_hit_rate") return Promise.resolve(feedback);
  return updateState(path, (state) => {
    const now = Date.now();
    if (feedback.kind === "model_turns") {
      const observed = Number.isSafeInteger(feedback.rejectedAt) && feedback.rejectedAt > 0 ? feedback.rejectedAt : 100;
      state.limits.modelTurns = state.limits.modelTurns > 0 ? Math.min(state.limits.modelTurns, observed) : observed;
      state.limits.modelTurnsAt = now;
    } else if (feedback.kind === "session_requests") {
      const observed = Number.isSafeInteger(feedback.limit) && feedback.limit > 0 ? feedback.limit : 100;
      state.limits.sessionRequests = state.limits.sessionRequests > 0 ? Math.min(state.limits.sessionRequests, observed) : observed;
      state.limits.sessionRequestsAt = now;
    }
    return { ...state.limits };
  });
}

export async function onRequest(body, ctx) {
  const options = optionsOf(ctx.options);
  if (!inScope(body, ctx, options)) return;
  const isCompact = compacting(body, ctx, options);
  if (isCompact && !options.protectCompact && !options.contextWindowTokens) return;
  const mark = await reserveSession(body, ctx, options, isCompact);
  if (ctx.state && typeof ctx.state === "object") {
    ctx.state.contextGuardScope = { model: ctx.model || body.model, compact: isCompact };
  }
  // Keep legacy behavior for ordinary unprotected compact calls far below budgets:
  // only attach a marker when the middleware actually needs to act.
  const needsCompactAction = isCompact && (
    mark.rotated ||
    mark.sessionCount >= mark.sessionRequestLimit - 3 ||
    countResponsesModelTurns(body.input) >= mark.compactPackTurns
  );
  if (isCompact && !needsCompactAction) return;
  body.client_metadata = { ...(body.client_metadata || {}), [MARKER]: JSON.stringify({ ...mark, compact: isCompact }) };
  return body;
}

export async function onResponse(reply, ctx) {
  const options = optionsOf(ctx?.options);
  if (!options.enabled || !options.learnFromResponses) return;
  // Prefer exact scope captured in onRequest when available; fall back to in-scope
  // model check only when Magpie invokes onResponse on a separately reconstructed ctx.
  const scope = ctx?.state?.contextGuardScope;
  if (scope && scope.model && !options.models.includes(scope.model)) return;
  try { await learnFromFailure(reply, ctx, options); } catch {}
}
