export const DEFAULT_BASE_URL = "https://api.xingchiapi.com/v1"
export const DEFAULT_CODEX_UA = "codex_cli_rs/0.180.0"
export const MIN_CODEX_UA = "codex_cli_rs/0.178.0"

function intIn(value, fallback, min, max) {
  if (value === undefined || value === null || value === "") return fallback
  const n = Number(value)
  return Number.isSafeInteger(n) && n >= min && n <= max ? n : fallback
}

function cleanBaseUrl(value, fallback) {
  const raw = typeof value === "string" && value.trim() ? value.trim() : fallback
  const u = new URL(raw)
  if (u.protocol !== "https:" && u.protocol !== "http:") throw new Error(`Unsupported base URL protocol: ${u.protocol}`)
  return u.origin + u.pathname.replace(/\/+$/, "")
}

function safeJsonObject(raw) {
  try {
    const v = JSON.parse(raw)
    return v && typeof v === "object" && !Array.isArray(v) ? v : {}
  } catch {
    return {}
  }
}

function safeJsonArray(raw) {
  try {
    const v = JSON.parse(raw)
    return Array.isArray(v) && v.length ? v.map(Number).filter((n) => Number.isFinite(n) && n > 0) : null
  } catch {
    return null
  }
}

// Sub2API serves model windows via /backend-api/codex/models:
//   gpt-6.3-astra: context_window = 272000, effective_context_window_percent = 95
//   gpt-6.1-sol:   context_window = 500000, effective_context_window_percent = 95
// Verified against Codex logs (turn.rs post sampling token usage):
//   full_context_window_limit = context_window * 0.95  (272000*0.95 = 258400)
//   auto_compact_scope_limit  = context_window * 0.90  (272000*0.90 = 244800)
// Therefore compaction signal must sit strictly inside (0.90*context_window,
// 0.95*context_window) so Codex auto-compacts cleanly without hitting hard context errors.
export const DEFAULT_MODEL_WINDOWS = {
  "gpt-6.3-astra": 272000,
  "gpt-6.1-sol": 500000,
}

export function compactionSignalForWindow(windowTokens) {
  const w = Number(windowTokens)
  if (!Number.isFinite(w) || w <= 0) return 252001
  if (w === 272000) return 252001
  if (w === 500000) return 465001
  return Math.floor(w * 0.926) + 1
}

export function createConfig(env = process.env) {
  return {
    port: intIn(env.PORT, 18790, 1, 65535),
    host: env.HOST || "0.0.0.0",
    baseUrl: cleanBaseUrl(env.XINGCHI_BASE_URL, DEFAULT_BASE_URL),
    codexUa: env.XINGCHI_CODEX_UA || DEFAULT_CODEX_UA,
    minCodexUa: env.XINGCHI_MIN_CODEX_UA || MIN_CODEX_UA,
    modelAliasMap: {
      "xingchi/gpt-6.3-astra": "gpt-6.3-astra",
      "xingchiapi/gpt-6.3-astra": "gpt-6.3-astra",
      "gpt/gpt-6.3-astra": "gpt-6.3-astra",
      "xingchi/gpt-6.1-sol": "gpt-6.1-sol",
      "xingchiapi/gpt-6.1-sol": "gpt-6.1-sol",
      "gpt/gpt-6.1-sol": "gpt-6.1-sol",
      "gpt-6-astra": "gpt-6.3-astra",
      "gpt-6-3-astra": "gpt-6.3-astra",
      "gpt-6.2-sol": "gpt-6.1-sol",
      "gpt-6.2-astra": "gpt-6.3-astra",
      ...(env.XINGCHI_MODEL_ALIASES_JSON ? safeJsonObject(env.XINGCHI_MODEL_ALIASES_JSON) : {}),
    },
    // Preserve native Codex service_tier semantics: never inject service_tier
    // into requests that did not specify one, strip "auto" (native Codex behavior).
    defaultServiceTier: env.XINGCHI_DEFAULT_SERVICE_TIER !== undefined ? env.XINGCHI_DEFAULT_SERVICE_TIER : "",
    serviceTierModels: (env.XINGCHI_SERVICE_TIER_MODELS || "gpt-6.3-astra")
      .split(",").map((s) => s.trim()).filter(Boolean),
    presetModelTurns: intIn(env.XINGCHI_PRESET_MODEL_TURNS, 100, 0, 10000),
    repackQuantum: intIn(env.XINGCHI_REPACK_QUANTUM, 15, 1, 100),
    coldTtfbMs: intIn(env.XINGCHI_COLD_TTFB_MS, 20000, 100, 300000),
    warmTtfbMs: intIn(env.XINGCHI_WARM_TTFB_MS, 25000, 100, 300000),
    hotTtfbMs: intIn(env.XINGCHI_HOT_TTFB_MS, 35000, 100, 300000),
    preflightBudgetMs: intIn(env.XINGCHI_PREFLIGHT_BUDGET_MS, 28000, 0, 300000),
    attemptTimeoutMs: intIn(env.XINGCHI_ATTEMPT_TIMEOUT_MS, 300000, 1000, 900000),
    nonStreamTimeoutMs: intIn(env.XINGCHI_NONSTREAM_TIMEOUT_MS, 180000, 1000, 900000),
    streamIdleTimeoutMs: intIn(env.XINGCHI_STREAM_IDLE_TIMEOUT_MS, 180000, 5000, 1800000),
    compactTtfbMs: intIn(env.XINGCHI_COMPACT_TTFB_MS, 120000, 1000, 280000),
    compactPreflightMs: intIn(env.XINGCHI_COMPACT_PREFLIGHT_MS, 150000, 1000, 285000),
    compactAttemptTimeoutMs: intIn(env.XINGCHI_COMPACT_ATTEMPT_TIMEOUT_MS, 240000, 5000, 290000),
    maxRecoveryBudgetMs: intIn(env.XINGCHI_MAX_RECOVERY_BUDGET_MS, 105000, 500, 600000),
    maxLoopRetries: intIn(env.XINGCHI_MAX_LOOP_RETRIES, 2, 0, 5),
    loopRetryDelayMs: intIn(env.XINGCHI_LOOP_RETRY_DELAY_MS, 300, 10, 5000),
    loopRotateCacheKey: env.XINGCHI_LOOP_ROTATE_CACHE_KEY !== "false",
    loopTotalBudgetMs: intIn(env.XINGCHI_LOOP_TOTAL_BUDGET_MS, 30000, 500, 120000),
    rateLimitMode: ["retry", "failover", "balanced"].includes(env.XINGCHI_RATE_LIMIT_MODE) ? env.XINGCHI_RATE_LIMIT_MODE : "balanced",
    maxRateLimitRetries: intIn(env.XINGCHI_MAX_RATE_LIMIT_RETRIES, 2, 0, 6),
    maxTransientRetries: intIn(env.XINGCHI_MAX_TRANSIENT_RETRIES, 10, 0, 20),
    transientRetryDelaysMs: safeJsonArray(env.XINGCHI_TRANSIENT_RETRY_DELAYS_JSON) || [300, 600, 900, 1200, 1500, 1800, 2200, 2500, 3000],
    maxStallRetries: intIn(env.XINGCHI_MAX_STALL_RETRIES, 2, 0, 6),
    maxTtfbRetries: intIn(env.XINGCHI_MAX_TTFB_RETRIES, 0, 0, 4),
    stallRotateAfter: intIn(env.XINGCHI_STALL_ROTATE_AFTER, 1, 1, 6),
    rateLimitRetryDelayMs: intIn(env.XINGCHI_RATE_LIMIT_RETRY_DELAY_MS, 1500, 100, 15000),
    rateLimitRetryDelaysMs: safeJsonArray(env.XINGCHI_RATE_LIMIT_RETRY_DELAYS_JSON) || [1200, 2800, 4500],
    routeRateLimitMaxRetries: intIn(env.XINGCHI_ROUTE_RATE_LIMIT_MAX_RETRIES, 0, 0, 2),
    rateLimitSwitchRetryAfterSec: intIn(env.XINGCHI_RL_SWITCH_RETRY_AFTER_SEC, 2, 1, 30),
    rateLimitExhaustedRetryAfterSec: intIn(env.XINGCHI_RL_EXHAUSTED_RETRY_AFTER_SEC, 8, 2, 60),
    maxInFlightRetries: intIn(env.XINGCHI_MAX_IN_FLIGHT_RETRIES, 2, 0, 5),
    deadKeyEnabled: env.XINGCHI_DEAD_KEY_ENABLED !== "false",
    deadKeyCooldownMs: intIn(env.XINGCHI_DEAD_KEY_COOLDOWN_MS, 600000, 10000, 3600000),
    deadKeyMaxCooldownMs: intIn(env.XINGCHI_DEAD_KEY_MAX_COOLDOWN_MS, 1800000, 60000, 7200000),
    cachePenaltyCooldownMs: intIn(env.XINGCHI_CACHE_PENALTY_COOLDOWN_MS, 120000, 5000, 600000),
    uaRetryEnabled: env.XINGCHI_UA_RETRY !== "false",
    keyPoolStateEnabled: env.XINGCHI_KEY_POOL_STATE !== "false",
    perKeyMaxInFlight: intIn(env.XINGCHI_PER_KEY_MAX_IN_FLIGHT, 4, 1, 50),
    perKeyQueueWaitMs: intIn(env.XINGCHI_PER_KEY_QUEUE_WAIT_MS, 800, 0, 10000),
    maxBodyBytes: intIn(env.XINGCHI_MAX_BODY_BYTES, 32 * 1024 * 1024, 1024, 128 * 1024 * 1024),
    maxPreflightBytes: intIn(env.XINGCHI_MAX_PREFLIGHT_BYTES, 4 * 1024 * 1024, 65536, 32 * 1024 * 1024),
    maxPreflightEventBytes: intIn(env.XINGCHI_MAX_PREFLIGHT_EVENT_BYTES, 2 * 1024 * 1024, 65536, 16 * 1024 * 1024),
    maxErrorBytes: intIn(env.XINGCHI_MAX_ERROR_BYTES, 512 * 1024, 4096, 4 * 1024 * 1024),
    maxNonStreamResponseBytes: intIn(env.XINGCHI_MAX_NONSTREAM_BYTES, 32 * 1024 * 1024, 1024 * 1024, 128 * 1024 * 1024),
    maxInFlight: intIn(env.XINGCHI_MAX_IN_FLIGHT, 80, 1, 1000),
    compactionGuardEnabled: env.XINGCHI_COMPACTION_GUARD !== "false",
    compactionRoundLimit: intIn(env.XINGCHI_COMPACTION_ROUND_LIMIT, 90, 5, 100),
    compactionSignalTokens: intIn(
      env.XINGCHI_COMPACTION_SIGNAL_TOKENS,
      compactionSignalForWindow(DEFAULT_MODEL_WINDOWS["gpt-6.3-astra"]),
      1000,
      <num>,
    ),
    compactionModelSignalTokens: Object.fromEntries(
      Object.entries({
        "gpt-6.3-astra": compactionSignalForWindow(DEFAULT_MODEL_WINDOWS["gpt-6.3-astra"]),
        "gpt-6.1-sol": compactionSignalForWindow(DEFAULT_MODEL_WINDOWS["gpt-6.1-sol"]),
        ...safeJsonObject(env.XINGCHI_COMPACTION_MODEL_SIGNALS_JSON || "{}"),
      }).filter(([, v]) => Number.isFinite(Number(v)) && Number(v) >= 1000).map(([k, v]) => [k, Math.floor(Number(v))]),
    ),
    compactionModelWindows: {
      ...DEFAULT_MODEL_WINDOWS,
      ...safeJsonObject(env.XINGCHI_COMPACTION_MODEL_WINDOWS_JSON || "{}"),
    },
    compactionModels: (env.XINGCHI_COMPACTION_MODELS || "gpt-6.3-astra,gpt-6.1-sol")
      .split(",").map((s) => s.trim()).filter(Boolean),
    compactionMaxWindows: intIn(env.XINGCHI_COMPACTION_MAX_WINDOWS, 1024, 64, 20000),
    stateDir: env.STATE_DIR || "/data",
    turnLimitCacheEnabled: env.XINGCHI_TURN_LIMIT_CACHE !== "false",
    sub2apiSyncEnabled: env.SUB2API_SYNC_ENABLED === "true",
    sub2apiAdminUrl: (env.SUB2API_ADMIN_URL || "http://sub2api:8080").replace(/\/+$/, ""),
    sub2apiAdminApiKey: env.SUB2API_ADMIN_API_KEY || "",
    sub2apiSyncGroupId: intIn(env.SUB2API_SYNC_GROUP_ID, 8, 1, 100000),
    sub2apiSyncIntervalMs: intIn(env.SUB2API_SYNC_INTERVAL_MS, 10000, 3000, 120000),
    deadKeyProbeEnabled: env.XINGCHI_DEAD_KEY_PROBE !== "false",
    deadKeyProbeIntervalMs: intIn(env.XINGCHI_DEAD_KEY_PROBE_INTERVAL_MS, 15000, 5000, 120000),
    sub2apiAccountIds: (env.SUB2API_ACCOUNT_IDS || "")
      .split(",").map((s) => Number(s.trim())).filter((n) => Number.isSafeInteger(n) && n > 0),
  }
}
