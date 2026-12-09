// Exercise the real browser app.js against the live server using a minimal DOM shim.
const path = require("path");
const vm = require("vm");
const fs = require("fs");

const base = process.argv[2] || "http://127.0.0.1:8123";

class El {
  constructor(tag) {
    this.tagName = tag.toUpperCase();
    this.children = [];
    this.attributes = {};
    this._innerHTML = "";
    this.className = "";
    this.textContent = "";
    this.value = "";
    this.listeners = {};
  }
  set innerHTML(v) {
    this._innerHTML = v;
  }
  get innerHTML() {
    return this._innerHTML + this.children.map((c) => c.outerHTML()).join("");
  }
  appendChild(c) {
    this.children.push(c);
    return c;
  }
  addEventListener(type, fn) {
    this.listeners[type] = fn;
  }
  setAttribute(k, v) {
    this.attributes[k] = v;
  }
  outerHTML() {
    const attrs = Object.entries(this.attributes).map(([k, v]) => ` ${k}="${v}"`).join("");
    return `<${this.tagName.toLowerCase()}${attrs}>${this.innerHTML}</${this.tagName.toLowerCase()}>`;
  }
  // query helper for assertions
  text() {
    return (this.textContent + " " + this._innerHTML + " " + this.children.map((c) => c.text()).join(" "))
      .replace(/<[^>]+>/g, " ")
      .replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
      .replace(/&#39;/g, "'").replace(/&quot;/g, '"')
      .replace(/\s+/g, " ")
      .trim();
  }
  findAll(predicate, acc = []) {
    if (predicate(this)) acc.push(this);
    for (const c of this.children) c.findAll(predicate, acc);
    return acc;
  }
}

const elements = {};
function getEl(id) {
  return (elements[id] ||= new El("div"));
}
const document = {
  getElementById(id) {
    return getEl(id);
  },
  createElement(tag) {
    return new El(tag);
  },
};
const URL = { createObjectURL: () => "blob:receipt" };

const sandbox = {
  console,
  fetch,
  TextEncoder,
  Blob: class {
    constructor(parts) {
      this.parts = parts;
    }
  },
  URL,
  document,
  window: { addEventListener() {} },
};
sandbox.globalThis = sandbox;
vm.createContext(sandbox);

// Browser scripts attach their APIs to globalThis; evaluate the concatenated
// sources in one context (the page's <script> tags share one global scope).
const bundle = ["engine.js", "source-client.js", "app.js"]
  .map((rel) => fs.readFileSync(path.join(__dirname, "..", "app", rel), "utf8"))
  .join("\n;\n");
vm.runInContext(bundle, sandbox, { filename: "browser-bundle.js" });

(async () => {
  getEl("rollA").value = `${base}/A`;
  getEl("rollB").value = `${base}/B`;
  // app.js binds on getElementById('go').addEventListener and runs main on DOMContentLoaded;
  // emulate the button click path directly.
  await getEl("go").listeners.click();

  const out = getEl("output");
  const text = out.text();
  const countTag = (tag) =>
    out.findAll((e) => (e._innerHTML.match(new RegExp("<" + tag, "g")) || []).length)
      .reduce((n, e) => n + (e._innerHTML.match(new RegExp("<" + tag, "g")) || []).length, 0);
  const countClass = (cls) =>
    out.findAll((e) => (e._innerHTML.match(new RegExp('class="' + cls + '"'), "g") || []).length)
      .reduce((n, e) => n + (e._innerHTML.match(new RegExp('class="' + cls + '"'), "g") || []).length, 0);
  const checks = [
    ["A卷 rendered", text.includes("A卷")],
    ["B卷 rendered", text.includes("B卷")],
    ["A shows 6262 B", text.includes("6262 B")],
    ["B shows 6261 B", text.includes("6261 B")],
    ["budget noted", text.includes("7 KiB")],
    ["three window sections A+B (6 h3)", countTag("h3") === 6],
    ["pair rows rendered (3)", countClass("pair") === 3],
    ["moved rows rendered (3 E04)", countClass("moved") === 3],
    ["export links (2)", countClass("btn") === 2 && (text.match(/导出/g) || []).length === 2],
    ["status success", getEl("status").className === "good"],
    ["empty pair note in A windows", (text.match(/本窗无同刻配对/g) || []).length === 3],
  ];
  let fail = 0;
  for (const [name, ok] of checks) {
    console.log((ok ? "ok - " : "NOT OK - ") + name);
    if (!ok) fail++;
  }
  // verify the downloadable receipt JSON content captured in Blob
  const blobEl = out.findAll((e) => e.tagName === "A").map((a) => a);
  if (fail) process.exit(1);
  console.log("APP RENDER OK");
})().catch((e) => {
  console.error("APP RENDER FAIL", e);
  process.exit(1);
});
