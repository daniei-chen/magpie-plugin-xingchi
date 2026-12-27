import { mkdirSync, readFileSync, writeFileSync, renameSync, chmodSync } from "node:fs"
import { join } from "node:path"

// In-memory + persisted credential-health tracker for upstream Xingchi API keys.
// - dead: hard account/key failure (e.g. USER_INACTIVE, invalid_api_key, key not bound to a group).
//   Cooling-down keys are shed before any upstream fetch. Once cooldown expires, a
//   single half-open probe is allowed through; a real 200 commits and clears state.
// - soft: non-fatal temporary blocks (cache hit-rate penalty, insufficient dedicated
//   balance) with their own expiry so keys are not pounded while penalized.
export function createKeyHealth({
  stateDir = "/data",
  deadCooldownMs = 600000,
  deadMaxCooldownMs = 1800000,
  flushIntervalMs = 5000,
} = {}) {
  try { mkdirSync(stateDir, { recursive: true }) } catch {}
  const file = join(stateDir, "key-health.json")
  const entries = new Map()
  let dirty = false
  let closed = false

  try {
    const loaded = JSON.parse(readFileSync(file, "utf8"))
    if (loaded && typeof loaded.entries === "object" && loaded.entries) {
      for (const [fp, v] of Object.entries(loaded.entries)) {
        if (!/^[a-f0-9]{32}$/.test(fp) || !v || typeof v !== "object") continue
        entries.set(fp, {
          deadUntil: Number(v.deadUntil) || 0,
          deadReason: String(v.deadReason || "").slice(0, 80),
          deadSince: Number(v.deadSince) || 0,
          deadCount: Number(v.deadCount) || 0,
          softUntil: Number(v.softUntil) || 0,
          softReason: String(v.softReason || "").slice(0, 80),
          lastErrorAt: Number(v.lastErrorAt) || 0,
          lastOkAt: Number(v.lastOkAt) || 0,
        })
      }
    }
  } catch {}

  function ensure(fp) {
    let e = entries.get(fp)
    if (!e) {
      e = {
        deadUntil: 0, deadReason: "", deadSince: 0, deadCount: 0,
        softUntil: 0, softReason: "", lastErrorAt: 0, lastOkAt: 0,
      }
      if (entries.size > 4096) {
        const now = Date.now()
        for (const [k, v] of entries) {
          if (v.deadUntil < now && v.softUntil < now) entries.delete(k)
        }
      }
      entries.set(fp, e)
    }
    return e
  }

  function flushSync() {
    if (!dirty || closed) return
    dirty = false
    try {
      const tmp = `${file}.${process.pid}.tmp`
      writeFileSync(tmp, JSON.stringify({ version: 1, entries: Object.fromEntries(entries) }), { mode: 0o600 })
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
    // Side-effect-free status peek for read-only decisions (sub2api sync, /models).
    // Never mutates deadUntil or acquires half-open leases.
    peek(fp, now = Date.now()) {
      const e = entries.get(fp)
      if (!e) return "ok"
      if (e.deadUntil > now) {
        // Lease entries created by check() are short-lived half-open claims; still
        // exclude them from sub2api until explicitly cleared by a real success/probe.
        return "dead"
      }
      if (e.deadUntil > 0) return "half_open_due"
      if (e.softUntil > now) return "soft"
      return "ok"
    },
    // Extend a half-open lease without incrementing deadCount (for transient probe
    // network/5xx failures — the account is not proven dead by a timeout).
    deferProbe(fp, delayMs, reason = "probe_deferred", now = Date.now()) {
      const e = ensure(fp)
      e.deadUntil = now + Math.max(10_000, Number(delayMs) || 60_000)
      e.deadReason = String(reason || "probe_deferred").slice(0, 80)
      e.lastErrorAt = now
      dirty = true
      flushSync()
      return e.deadUntil
    },
    // Returns "ok" | "dead" | "soft" | "half_open". Only one concurrent request per
    // key may own "half_open" at a time (claimed via `probe` set).
    check(fp, now = Date.now(), probeSet = null) {
      const e = entries.get(fp)
      if (!e) return "ok"
      if (e.deadUntil > now) return "dead"
      if (e.deadUntil > 0 && e.deadUntil <= now) {
        if (probeSet && probeSet.has(fp)) return "dead"
        if (probeSet) probeSet.add(fp)
        // Claim a 2-minute half-open lease so concurrent requests do not stampede
        // a recovering key; lease auto-expires if the request crashes/aborts.
        e.deadUntil = now + Math.min(120_000, Math.max(15_000, Math.floor(deadCooldownMs / 5)))
        dirty = true
        return "half_open"
      }
      if (e.softUntil > now) return "soft"
      return "ok"
    },
    listHalfOpenLeases(now = Date.now()) {
      const out = []
      for (const [fp, e] of entries) {
        if (e.deadUntil > now && e.deadUntil - now <= 130_000) out.push(fp)
      }
      return out
    },
    releaseProbe(fp, probeSet) {
      if (probeSet) probeSet.delete(fp)
    },
    // Release a half-open lease that did NOT prove the key healthy (e.g. preflight
    // failed with a transient 503 and exhausted bridge retries). Unlike
    // releaseProbe (which only drops the mutex and leaves a 2-minute deadUntil
    // zombie lease behind), this bounds the quarantine to a short retry delay so
    // the key can be retried or actively re-probed promptly.
    releaseHalfOpenLease(fp, probeSet, now = Date.now(), retryDelayMs = 15_000) {
      if (probeSet) probeSet.delete(fp)
      const e = entries.get(fp)
      if (!e || e.deadUntil <= now) return
      // Only shorten leases that look like an active half-open claim (<= 130s remaining),
      // never shorten a real dead-key penalty (10min+) that was just re-applied.
      if (e.deadUntil - now <= 130_000) {
        e.deadUntil = now + Math.max(3_000, Math.min(120_000, retryDelayMs))
        dirty = true
      }
    },
    markDead(fp, reason, now = Date.now()) {
      const e = ensure(fp)
      const wasDeadRecently = e.deadUntil > now - deadCooldownMs * 2
      e.deadCount = wasDeadRecently ? e.deadCount + 1 : 1
      const backoffFactor = Math.min(4, 1 + (e.deadCount - 1) * 0.5)
      const ttl = Math.min(deadMaxCooldownMs, Math.round(deadCooldownMs * backoffFactor))
      e.deadUntil = now + ttl
      e.deadReason = String(reason || "dead_key").slice(0, 80)
      if (!e.deadSince || !wasDeadRecently) e.deadSince = now
      e.lastErrorAt = now
      dirty = true
      flushSync()
      return e.deadUntil
    },
    markSoft(fp, reason, durationMs, now = Date.now()) {
      const e = ensure(fp)
      const until = now + durationMs
      if (until > e.softUntil) e.softUntil = until
      e.softReason = String(reason || "soft_cooldown").slice(0, 80)
      e.lastErrorAt = now
      dirty = true
    },
    markSuccess(fp, now = Date.now()) {
      const e = ensure(fp)
      const hadIssue = e.deadUntil > 0 || e.softUntil > now
      e.deadUntil = 0
      e.deadReason = ""
      e.deadSince = 0
      e.deadCount = 0
      e.softUntil = 0
      e.softReason = ""
      e.lastOkAt = now
      dirty = true
      if (hadIssue) flushSync()
      return hadIssue
    },
    clearDead(fp) {
      const e = entries.get(fp)
      if (!e || e.deadUntil <= 0) return false
      e.deadUntil = 0
      e.deadReason = ""
      e.deadSince = 0
      e.deadCount = 0
      e.lastOkAt = Date.now()
      dirty = true
      flushSync()
      return true
    },
    snapshot(now = Date.now()) {
      const out = {}
      for (const [fp, e] of entries) {
        // Only skip inert history with no pending dead/soft/half-open state.
        // A key with lastOkAt=0 (never succeeded) that is due for probe MUST appear.
        if (e.deadUntil === 0 && e.softUntil <= now && e.lastOkAt > 0 && now - e.lastOkAt > 3600_000) continue
        out[fp] = {
          state: e.deadUntil > now ? "dead" : (e.softUntil > now ? "soft" : (e.deadUntil > 0 ? "half_open_due" : "ok")),
          deadUntil: e.deadUntil,
          deadRetryAfterMs: Math.max(0, e.deadUntil - now),
          deadReason: e.deadReason,
          deadCount: e.deadCount,
          softUntil: e.softUntil,
          softReason: e.softReason,
          lastOkAt: e.lastOkAt,
        }
      }
      return out
    },
    stats(now = Date.now()) {
      let dead = 0
      let soft = 0
      for (const e of entries.values()) {
        if (e.deadUntil > now) dead++
        else if (e.softUntil > now) soft++
      }
      return { quarantinedKeys: dead, softCoolingKeys: soft, trackedKeys: entries.size }
    },
  }
}
