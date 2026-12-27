import assert from "node:assert/strict"
import test from "node:test"

import { computeDesiredPriorities, PRIORITY_TIERS } from "../src/priority-plan.mjs"

function makeAccounts(n, prio = 10) {
  return Array.from({ length: n }, (_, i) => ({
    id: 14 + i,
    md5: String(i + 1).padStart(32, "0"),
    priority: prio,
  }))
}

test("priority planner: cold pool stays baseline (no churn, no pinning to single key)", () => {
  const accts = makeAccounts(9, 30)
  const plan = computeDesiredPriorities(accts, [])
  assert.equal(plan.batches.length, 0, "Already at baseline -> zero writes")
  assert.deepEqual(plan.summary, { hot: 0, warm: 0, baseline: 9, degraded: 0, quarantined: 0 })
})

test("priority planner: 2 hot accounts promoted to HOT=10, capped bucket prevents single-key pinning", () => {
  const accts = makeAccounts(9, 30)
  const now = Date.now()
  const rankings = [
    { key_md5: accts[3].md5, score: 140, consecPreflightFail: 0, lastSuccessAgeSec: 10, ok: 5 },
    { key_md5: accts[0].md5, score: 130, consecPreflightFail: 0, lastSuccessAgeSec: 30, ok: 3 },
    { key_md5: accts[5].md5, score: 120, consecPreflightFail: 0, lastSuccessAgeSec: 40, ok: 4 },
    { key_md5: accts[7].md5, score: 110, consecPreflightFail: 0, lastSuccessAgeSec: 50, ok: 2 },
  ]
  const plan = computeDesiredPriorities(accts, rankings, { now, maxHotBucket: 3 })
  assert.equal(plan.summary.hot, 3, "Hot bucket must cap at maxHotBucket=3 for load spreading")
  assert.ok(plan.changes.filter((c) => c.to === PRIORITY_TIERS.HOT).length === 3)
  const hotIds = plan.batches.find((b) => b.priority === PRIORITY_TIERS.HOT).account_ids
  assert.deepEqual(hotIds.sort(), [accts[3].id, accts[0].id, accts[5].id].sort())
})

test("priority planner: 429 rate-limited or repeated 503 accounts get DEGRADED=50, never disabled", () => {
  const accts = makeAccounts(5, 10)
  const now = Date.now()
  const rankings = [
    { key_md5: accts[0].md5, score: 120, consecPreflightFail: 0, lastSuccessAgeSec: 10, lastRateLimitAt: now - 5000, lastErrorCode: "rate_limit" },
    { key_md5: accts[1].md5, score: 5, consecPreflightFail: 3, lastSuccessAgeSec: null, ok: 0 },
    { key_md5: accts[2].md5, score: 40, consecPreflightFail: 1, lastSuccessAgeSec: 30, ok: 2 },
  ]
  const plan = computeDesiredPriorities(accts, rankings, { now })
  const degradedBatch = plan.batches.find((b) => b.priority === PRIORITY_TIERS.DEGRADED)
  assert.ok(degradedBatch, "Must have degraded batch")
  assert.deepEqual(degradedBatch.account_ids, [accts[0].id, accts[1].id])
  // Verify every batch ONLY touches `priority` field structure {priority, account_ids}
  for (const b of plan.batches) {
    assert.deepEqual(Object.keys(b).sort(), ["account_ids", "priority"])
  }
})

test("priority planner: recovers degraded accounts back to HOT/WARM after a success", () => {
  const accts = makeAccounts(3, 50)
  const now = Date.now()
  const rankings = [{ key_md5: accts[0].md5, score: 130, consecPreflightFail: 0, lastSuccessAgeSec: 5, ok: 5 }]
  const plan = computeDesiredPriorities(accts, rankings, { now })
  const toHot = plan.changes.find((c) => c.id === accts[0].id)
  assert.equal(toHot.to, PRIORITY_TIERS.HOT)
})
