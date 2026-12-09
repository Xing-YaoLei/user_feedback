// Validate the receipt JSON the browser exports (captured from the Blob in app.js).
const path = require("path");
const vm = require("vm");
const fs = require("fs");
const APP = path.resolve(__dirname, "..", "app");

class El {
  constructor(t) { this.tagName = t.toUpperCase(); this.children = []; this.attributes = {}; this._innerHTML = ""; this.className = ""; this.textContent = ""; this.value = ""; this.listeners = {}; }
  set innerHTML(v) { this._innerHTML = v; }
  get innerHTML() { return this._innerHTML; }
  appendChild(c) { this.children.push(c); return c; }
  addEventListener(t, f) { this.listeners[t] = f; }
  setAttribute(k, v) { this.attributes[k] = v; }
}
const capturedBlobs = [];
const elements = {};
const getEl = (id) => (elements[id] ||= new El("div"));
const sandbox = {
  console, fetch, TextEncoder,
  Blob: class { constructor(parts) { this.parts = parts; capturedBlobs.push(parts.join("")); } },
  URL: { createObjectURL: () => "blob:x" },
  document: { getElementById: getEl, createElement: (t) => new El(t) },
  window: { addEventListener() {} },
};
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
const bundle = ["engine.js", "source-client.js", "app.js"]
  .map((r) => fs.readFileSync(path.join(APP, r), "utf8")).join("\n;\n");
vm.runInContext(bundle, sandbox, { filename: "bundle.js" });

(async () => {
  const base = process.argv[2] || "http://127.0.0.1:8123";
  getEl("rollA").value = `${base}/A`;
  getEl("rollB").value = `${base}/B`;
  await getEl("go").listeners.click();
  if (capturedBlobs.length !== 2) throw new Error("expected 2 exported receipts");
  for (const text of capturedBlobs) {
    const r = JSON.parse(text);
    if (!(r.sourceBytesRead <= r.budgetBytes)) throw new Error("budget field wrong");
    if (r.result.length !== 3) throw new Error("three windows required");
    for (const w of r.result) {
      if (!Array.isArray(w.calls) || !Array.isArray(w.pairs)) throw new Error("missing calls/pairs");
      for (const c of w.calls) if (c.length !== 4) throw new Error("call must be 4-tuple");
      for (const p of w.pairs) if (p.length !== 5) throw new Error("pair must be 5-tuple");
    }
  }
  const b = JSON.parse(capturedBlobs[1]); // B roll receipt
  const pairs = b.result.flatMap((w) => w.pairs);
  if (pairs.length !== 3) throw new Error("B must have 3 pairs");
  console.log("exported A receipt bytes field:", JSON.parse(capturedBlobs[0]).sourceBytesRead);
  console.log("exported B receipt bytes field:", b.sourceBytesRead);
  console.log("B pairs:", JSON.stringify(pairs));
  console.log("RECEIPT EXPORT OK");
})().catch((e) => { console.error("FAIL", e); process.exit(1); });
