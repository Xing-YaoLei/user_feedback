// Fetch layer for original materials. Every response body is counted as
// uncompressed bytes, including input.json and any repeated read.
"use strict";

class SourceClient {
  constructor(baseUrl) {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
    this.reads = 0;
    this.bytes = 0;
    this.files = [];
  }

  async getText(relPath) {
    const url = `${this.baseUrl}/${relPath}`;
    const res = await fetch(url, { cache: "no-store" });
    if (!res.ok) throw new Error(`读取失败 ${relPath}: HTTP ${res.status}`);
    const text = await res.text();
    this.reads += 1;
    this.bytes += new TextEncoder().encode(text).length;
    this.files.push({ path: relPath, bytes: new TextEncoder().encode(text).length });
    return text;
  }

  async getJson(relPath) {
    return JSON.parse(await this.getText(relPath));
  }
}

if (typeof module !== "undefined" && module.exports) module.exports = { SourceClient };
if (typeof globalThis !== "undefined") globalThis.SourceClient = SourceClient;
