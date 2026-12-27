import { readFileSync, writeFileSync, renameSync, mkdirSync, chmodSync } from "node:fs"
import { join } from "node:path"
import crypto from "node:crypto"

export function keyMd5(key) {
  return crypto.createHash("md5").update(String(key)).digest("hex")
}

export function createPoolStats(stateDir, { maxRecords = 2000, flushIntervalMs = 5000 } = {}) {
  try { mkdirSync(stateDir, { recursive: true }) } catch {}
  const file = join(stateDir, "pool-stats.json")
  const records = new Map()
  let dirty = false
  let closed = false

  try {
    const loaded = JSON.parse(readFileSync(file, "utf8"))
    const src = loaded && typeof loaded.records === "object" ? loaded.records : loaded
    if (src && typeof src === "object" && !Array.isArray(src)) {
      for (const [fp, r] of Object.entries(src)) {
        if (!/^[a-f0-9]{32}$/.test(fp) || !r || typeof r !== "object") continue
        records.set(fp, sanitizeRecord(r))
      }
    }
  } catch {}

  function ensure(fp) {
    let r = records.get(fp)
    if (!r) {
      if (records.size >= maxRecords) pruneStale(records, maxRecords)
      r = sanitizeRecord({})
      records.set(fp, r)
    }
    return r
  }

  function flushSync() {
    if (!dirty || closed) return
    dirty = false
    try {
      const snapshot = Object.fromEntries(records)
      const tmp = `${file}.${process.pid}.tmp`
      writeFileSync(tmp, JSON.stringify({ version: 2, records: snapshot }), { mode: 0o600 })
      renameSync(tmp, file)
      try { chmodSync(file, 0o600) } catch {}
    } catch {}
  }

  const timer = flushIntervalMs > 0 ? setInterval(flushSync, flushIntervalMs) : null
  timer?.unref?.()

  return {
    flushSync,
    close() {
      flushSync()
      closed = true
      if (timer) clearInterval(timer)
    },
    snapshot() {
      return Object.fromEntries([...records.entries()].map(([k, v]) => [k, { ...v }]))
    },
    get(fp) {
      const r = records.get(fp)
      return r ? { ...r } : undefined
    },
    temperature(fp, now = Date.now()) {
      const r = records.get(fp)
      if (!r) return { tier: "cold", isHot: false, isWarm: false }
      const age = r.lastSuccessAt ? now - r.lastSuccessAt : Infinity
      if (age < 10 * 60_000 && r.consecPreflightFail < 2) return { tier: "hot", isHot: true, isWarm: true }
      if (r.ok > 0 && age < 60 * 60_000 && r.consecPreflightFail < 2) return { tier: "warm", isHot: false, isWarm: true }
      return { tier: "cold", isHot: false, isWarm: false }
    },
    startAttempt(fp) {
      ensure(fp).lastAttemptAt = Date.now()
      dirty = true
    },
    recordCommit(fp, firstOutputMs) {
      const r = ensure(fp)
      r.ok++
      r.consecPreflightFail = 0
      r.consec503 = 0
      r.lastSuccessAt = Date.now()
      r.lastTtftMs = firstOutputMs
      r.avgTtftMs = r.avgTtftMs == null ? firstOutputMs : Math.round(r.avgTtftMs * 0.7 + firstOutputMs * 0.3)
      r.lastErrorCode = ""
      dirty = true
    },
    recordPreflightFailure(fp, reason, httpStatus = 503) {
      const r = ensure(fp)
      const now = Date.now()
      r.lastAttemptAt = now
      r.lastErrorCode = reason || `http_${httpStatus}`
      if (httpStatus === 429 || reason === "rate_limit") {
        r.lastRateLimitAt = now
        dirty = true
        return
      }
      r.failPreflight++
      r.consecPreflightFail++
      if (httpStatus >= 500 || httpStatus === 0 || httpStatus === undefined) r.consec503++
      dirty = true
    },
    // Rate limits on one key do NOT increment consecPreflightFail (otherwise a
    // healthy key that hit a 2s RPM window is punished for 15m as "warm/cold broken").
    recordRateLimit(fp, reason = "rate_limit", softUntilMs = 0) {
      const r = ensure(fp)
      const now = Date.now()
      r.lastRateLimitAt = now
      r.lastAttemptAt = now
      r.lastErrorCode = String(reason || "rate_limit").slice(0, 80)
      r.rateLimitSoftUntil = softUntilMs > now ? softUntilMs : 0
      dirty = true
    },
    recentRateLimitCount(now = Date.now(), windowMs = 60_000) {
      let n = 0
      for (const r of records.values()) {
        if (r.lastRateLimitAt && now - r.lastRateLimitAt < windowMs) n++
      }
      return n
    },
    ranking(now = Date.now()) {
      return [...records.entries()]
        .map(([fp, r]) => ({ key_md5: fp, ...scoreRecord(r, now) }))
        .sort((a, b) => b.score - a.score || a.key_md5.localeCompare(b.key_md5))
    },
  }
}

function sanitizeRecord(raw) {
  const num = (v, d = 0) => (Number.isFinite(Number(v)) && Number(v) >= 0 ? Number(v) : d)
  return {
    ok: num(raw.ok),
    failPreflight: num(raw.failPreflight ?? raw.fail503),
    consecPreflightFail: num(raw.consecPreflightFail),
    consec503: num(raw.consec503),
    lastSuccessAt: num(raw.lastSuccessAt ?? raw.lastOkAt),
    lastAttemptAt: num(raw.lastAttemptAt),
    lastRateLimitAt: num(raw.lastRateLimitAt),
    rateLimitSoftUntil: num(raw.rateLimitSoftUntil),
    lastErrorCode: typeof raw.lastErrorCode === "string" ? raw.lastErrorCode.slice(0, 80) : "",
    lastTtftMs: raw.lastTtftMs != null && Number.isFinite(Number(raw.lastTtftMs)) ? Number(raw.lastTtftMs) : null,
    avgTtftMs: raw.avgTtftMs != null && Number.isFinite(Number(raw.avgTtftMs)) ? Number(raw.avgTtftMs) : null,
  }
}

function pruneStale(map, max) {
  const entries = [...map.entries()].sort((a, b) => (b[1].lastSuccessAt || b[1].lastAttemptAt) - (a[1].lastSuccessAt || a[1].lastAttemptAt))
  for (let i = Math.floor(max * 0.8); i < entries.length; i++) map.delete(entries[i][0])
}

function scoreRecord(r, now) {
  let score = 50
  const okAge = r.lastSuccessAt ? now - r.lastSuccessAt : Infinity
  if (okAge < 5 * 60_000) score += 60 * (1 - okAge / (5 * 60_000))
  if (okAge < 60_000) score += 30 * (1 - okAge / 60_000)
  score -= Math.min(50, r.consecPreflightFail * 15)
  if (r.lastRateLimitAt && now - r.lastRateLimitAt < 60_000) score -= 25
  if (r.avgTtftMs != null) score += Math.max(-10, 10 - (r.avgTtftMs / 1000) * 1.0)
  return {
    score: Math.round(Math.max(0, score) * 10) / 10,
    tier: okAge < 10 * 60_000 && r.consecPreflightFail < 2 ? "hot" : (r.ok > 0 ? "warm" : "cold"),
    ok: r.ok,
    consecPreflightFail: r.consecPreflightFail,
    lastSuccessAgeSec: r.lastSuccessAt ? Math.round(okAge / 1000) : null,
    lastRateLimitAt: r.lastRateLimitAt || 0,
    lastAttemptAgeSec: r.lastAttemptAt ? Math.max(0, Math.round((now - r.lastAttemptAt) / 1000)) : null,
    avgTtftMs: r.avgTtftMs,
    lastErrorCode: r.lastErrorCode,
  }
}
