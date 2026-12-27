// Pure, deterministic priority planner for Xingchi pool accounts.
// Works WITH sub2api's native scheduler:
//  - sub2api checks lowest `priority` first (filterByMinPriority), then load rate, then LRU.
//  - Within one request failover, failed accounts are excluded and remaining ones re-picked by priority.
//  - Sticky sessions on healthy accounts are preserved (good for prompt cache).
//  - We ONLY assign tier priorities (small buckets), never a unique rank per key (which would pin all traffic to 1 key).

export const PRIORITY_TIERS = Object.freeze({
  HOT: 10,
  WARM: 20,
  BASELINE: 30,
  DEGRADED: 50,
  QUARANTINED: 70,
})

export function computeDesiredPriorities(accounts, rankings, { now = Date.now(), maxHotBucket = 3, healthSnapshot = {} } = {}) {
  const byMd5 = new Map()
  for (const r of rankings || []) {
    const key = r.key_md5 || r.md5 || ""
    if (typeof key === "string" && key.length >= 16) byMd5.set(key.toLowerCase(), r)
  }

  const classified = accounts.map((acct) => {
    const md5 = String(acct.md5 || "").toLowerCase()
    const r = byMd5.get(md5)
    const h = healthSnapshot && typeof healthSnapshot === "object" ? healthSnapshot[md5] : undefined
    return { acct, r, md5, h }
  })

  const eligibleHot = []
  for (const item of classified) {
    const r = item.r
    const consecFail = r?.consecPreflightFail ?? 0
    const okAgeSec = r?.lastSuccessAgeSec ?? null
    const score = typeof r?.score === "number" ? r.score : 50
    item._score = score
    item._consecFail = consecFail
    item._okAgeSec = okAgeSec

    const quarantined = Boolean(
      (r && r.quarantined) ||
      (item.h && (item.h.state === "dead" || item.h.state === "half_open_due")),
    )
    if (quarantined) {
      item.desired = PRIORITY_TIERS.QUARANTINED
      item.tier = "quarantined"
      continue
    }

    item._recentRateLimit = false
    if (r && r.lastRateLimitAt && now - r.lastRateLimitAt < 60_000) item._recentRateLimit = true
    if (r && !r.lastRateLimitAt && r.lastErrorCode === "rate_limit" && r.lastAttemptAgeSec != null && r.lastAttemptAgeSec < 60) {
      item._recentRateLimit = true
    }

    if (consecFail >= 2 || item._recentRateLimit) {
      item.desired = PRIORITY_TIERS.DEGRADED
      item.tier = "degraded"
      continue
    }
    if (okAgeSec !== null && okAgeSec <= 180 && consecFail === 0) {
      eligibleHot.push(item)
      continue
    }
    if ((okAgeSec !== null && okAgeSec <= 900 && consecFail === 0) || (r && r.ok >= 2 && consecFail === 0)) {
      item.desired = PRIORITY_TIERS.WARM
      item.tier = "warm"
      continue
    }
    item.desired = PRIORITY_TIERS.BASELINE
    item.tier = "baseline"
  }

  eligibleHot.sort((a, b) => b._score - a._score || Number(a.acct.id) - Number(b.acct.id))
  for (let i = 0; i < eligibleHot.length; i++) {
    if (i < maxHotBucket) {
      eligibleHot[i].desired = PRIORITY_TIERS.HOT
      eligibleHot[i].tier = "hot"
    } else {
      eligibleHot[i].desired = PRIORITY_TIERS.WARM
      eligibleHot[i].tier = "warm"
    }
  }

  const changes = []
  const byPriority = new Map()
  const summary = { hot: 0, warm: 0, baseline: 0, degraded: 0, quarantined: 0 }
  for (const item of classified) {
    summary[item.tier]++
    const cur = Number(item.acct.priority)
    if (cur !== item.desired) {
      changes.push({ id: Number(item.acct.id), from: Number.isFinite(cur) ? cur : null, to: item.desired, tier: item.tier })
      if (!byPriority.has(item.desired)) byPriority.set(item.desired, [])
      byPriority.get(item.desired).push(Number(item.acct.id))
    }
  }
  const batches = [...byPriority.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([priority, ids]) => ({ priority, account_ids: ids.sort((x, y) => x - y) }))

  return { changes, batches, summary }
}
