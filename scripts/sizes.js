// Measure byte sizes of original materials in a roll.
const fs = require("fs");
const path = require("path");

const roll = process.argv[2];
const input = path.join(roll, "input.json");
const inputBytes = fs.statSync(input).size;
console.log("input.json", inputBytes);

let total = inputBytes;
const dir = path.join(roll, "shift");
const rows = [];
for (const f of fs.readdirSync(dir).filter((x) => x.endsWith(".json"))) {
  const size = fs.statSync(path.join(dir, f)).size;
  rows.push([f, size]);
  total += size;
}
rows.sort((a, b) => parseInt(a[0]) - parseInt(b[0]));
for (const [f, size] of rows) console.log(f, size);
console.log("all 25 shifts:", rows.reduce((s, r) => s + r[1], 0));
console.log("input + all shifts:", total, "bytes;", (total / 1024).toFixed(2), "KiB");

const catalog = JSON.parse(fs.readFileSync(input, "utf8"));
const windows = catalog.windows;
// campaigns whose extent overlaps any window
let overlap = 0;
const overlapFiles = [];
for (const c of catalog.campaigns) {
  const hit = windows.some((w) => c.extent[0] < w[1] && c.extent[1] > w[0]);
  if (hit) {
    const size = fs.statSync(path.join(roll, c.path)).size;
    overlap += size;
    overlapFiles.push([c.path, c.extent.join(","), size]);
  }
}
console.log("\nextent-overlapping campaigns:");
for (const r of overlapFiles) console.log(" ", r.join("  "));
console.log("overlap shift bytes:", overlap);
console.log("input + overlap:", inputBytes + overlap, (inputBytes + overlap) / 1024, "KiB");
