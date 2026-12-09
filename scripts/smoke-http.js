// End-to-end smoke test against a running server: fetch app assets and source
// rolls exactly as the browser would, then run the engine on the fetched bodies.
const base = process.argv[2] || "http://127.0.0.1:8123";

async function get(rel, meter) {
  const res = await fetch(`${base}/${rel}`, { cache: "no-store" });
  if (!res.ok) throw new Error(`${rel} -> ${res.status}`);
  const text = await res.text();
  if (rel.startsWith("A/") || rel.startsWith("B/")) {
    meter.bytes += Buffer.byteLength(text);
    meter.reads += 1;
  }
  return text;
}

(async () => {
  // app shell and scripts are served
  for (const asset of ["", "engine.js", "source-client.js", "app.js"]) {
    const res = await fetch(`${base}/${asset}`);
    if (!res.ok) throw new Error(`asset ${asset} -> ${res.status}`);
    console.log(`asset /${asset || "(index)"}: ${res.status}`);
  }

  for (const roll of ["A", "B"]) {
    const meter = { bytes: 0, reads: 0 };
    const catalog = JSON.parse(await get(`${roll}/input.json`, meter));
    const engineMod = require("../app/engine.js");
    const plans = {};
    for (const c of engineMod.campaignsForWindows(catalog)) {
      plans[c.path] = JSON.parse(await get(`${roll}/${c.path}`, meter));
    }
    const { result } = engineMod.buildRun(catalog, plans);
    const pairs = result.reduce((n, w) => n + w.pairs.length, 0);
    const calls = result.reduce((n, w) => n + w.calls.length, 0);
    console.log(
      `roll ${roll}: reads=${meter.reads} bytes=${meter.bytes} ` +
      `within7KiB=${meter.bytes <= 7 * 1024} calls=${calls} pairs=${pairs}`
    );
    if (meter.bytes > 7 * 1024) throw new Error("budget exceeded");
  }
  console.log("SMOKE OK");
})().catch((e) => {
  console.error("SMOKE FAIL", e);
  process.exit(1);
});
