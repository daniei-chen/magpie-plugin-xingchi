const fs = require("fs");
const path = require("path");
const zlib = require("zlib");
const dir = "<user-home>/.config/magpie";
const files = [];
if (fs.existsSync(path.join(dir, "usage-archive"))) {
  for (const f of fs.readdirSync(path.join(dir, "usage-archive")).filter(x => x.endsWith(".gz")).sort()) files.push(path.join(dir, "usage-archive", f));
}
files.push(path.join(dir, "usage.jsonl"));
const byEffort = {}, byCombo = {}, tierField = {}, sampleKeys = new Set();
for (const f of files) {
  const raw = f.endsWith(".gz") ? zlib.gunzipSync(fs.readFileSync(f)).toString("utf8") : fs.readFileSync(f, "utf8");
  for (const line of raw.split("\n")) {
    if (!line.includes("xingchi")) continue;
    let j; try { j = JSON.parse(line); } catch { continue; }
    if (j.provider !== "xingchi" && j.provider !== "xingchiapi") continue;
    for (const k of Object.keys(j)) if (/tier|effort|reason/i.test(k)) sampleKeys.add(k);
    const eff = j.effort || "(unset)";
    const tier = j.tier_sent || j.service_tier || j.tier || "(none)";
    for (const [map, key] of [[byEffort, eff], [byCombo, `${eff} | tier=${tier}`], [tierField, tier]]) {
      map[key] = map[key] || { total: 0, ok: 0, s503: 0, s429: 0, s403: 0 };
      const e = map[key]; e.total++;
      if (j.status === 200) e.ok++;
      if (j.status === 503) e.s503++;
      if (j.status === 429) e.s429++;
      if (j.status === 403) e.s403++;
    }
  }
}
const sortObj = o => Object.fromEntries(Object.entries(o).sort((a,b) => b[1].total - a[1].total));
console.log(JSON.stringify({ sampleKeys: [...sampleKeys], byEffort: sortObj(byEffort), byComboTop: sortObj(byCombo), tierField: sortObj(tierField) }, null, 2));