"use strict";

// 无头 Chrome 真实选区测试（零依赖：内置 WebSocket/fetch + CDP）。
// 关键生命周期处理：Chrome 以独立进程组启动并 unref，结束时杀整个进程组，
// 既不残留 helper，也不会让子进程句柄把 node:test 挂住。
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");

const ROOT = path.join(__dirname, "..");
const SAMPLE = path.join(ROOT, "sample");
const { createServer } = require(path.join(ROOT, "server.js"));
const CHROME = process.env.CHROME_BIN || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function cdpConnect(wsUrl) {
  const ws = new WebSocket(wsUrl);
  let nextId = 0;
  const pending = new Map();
  const events = [];
  const waiters = [];
  ws.addEventListener("message", (ev) => {
    const msg = JSON.parse(ev.data);
    if (typeof msg.id === "number") {
      const key = msg.sessionId ? msg.id + "#" + msg.sessionId : String(msg.id);
      const p = pending.get(key);
      if (p) {
        pending.delete(key);
        msg.error ? p.reject(new Error(JSON.stringify(msg.error))) : p.resolve(msg.result);
      }
      return;
    }
    if (msg.method) {
      events.push(msg);
      for (let i = waiters.length - 1; i >= 0; i -= 1) {
        if (waiters[i].pred(msg)) waiters.splice(i, 1)[0].resolve(msg);
      }
    }
  });
  function send(method, params, sessionId) {
    const id = ++nextId;
    const msg = { id, method, params: params || {} };
    const key = sessionId ? id + "#" + sessionId : String(id);
    if (sessionId) msg.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      pending.set(key, { resolve, reject });
      ws.send(JSON.stringify(msg));
    });
  }
  function waitEvent(pred) {
    const found = events.find(pred);
    if (found) return Promise.resolve(found);
    return new Promise((resolve) => waiters.push({ pred, resolve }));
  }
  return new Promise((resolve, reject) => {
    ws.addEventListener("open", () => resolve({ send, waitEvent, close: () => ws.close() }));
    ws.addEventListener("error", reject);
  });
}

function launchChrome() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "proof-chrome-"));
  const chrome = spawn(CHROME, [
    "--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
    "--remote-debugging-port=0", "--user-data-dir=" + tmp, "about:blank",
  ], { stdio: "ignore", detached: true });
  chrome.unref(); // 子进程句柄不阻止 node 退出
  async function wsUrl() {
    const portFile = path.join(tmp, "DevToolsActivePort");
    for (let i = 0; i < 100; i += 1) {
      try {
        const port = fs.readFileSync(portFile, "utf8").split("\n")[0].trim();
        const ver = await fetch("http://127.0.0.1:" + port + "/json/version").then((r) => r.json());
        return ver.webSocketDebuggerUrl;
      } catch {
        await sleep(100);
      }
    }
    throw new Error("Chrome DevTools 端口未就绪");
  }
  async function stop() {
    try { process.kill(-chrome.pid, "SIGTERM"); } catch { try { chrome.kill(); } catch { /* ignore */ } }
    // Chrome 助手进程可能仍在写用户目录，重试若干次；最终失败也不抛错，避免阻断测试收尾。
    for (let i = 0; i < 20; i += 1) {
      try { fs.rmSync(tmp, { recursive: true, force: true }); return; } catch { await sleep(50); }
    }
  }
  return { wsUrl, stop };
}

test("无头 Chrome：点击跨片/连字/emoji 命中产生真实文本选区", { skip: !fs.existsSync(CHROME) }, async () => {
  const svr = createServer(SAMPLE);
  await new Promise((r) => svr.listen(0, "127.0.0.1", r));
  const base = "http://127.0.0.1:" + svr.address().port;
  const launched = launchChrome();
  let cdp;
  try {
    cdp = await cdpConnect(await launched.wsUrl());
    // 先开空白 target，附加并启用域后再导航，避免错过 load 事件。
    const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank" });
    const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
    await cdp.send("Page.enable", {}, sessionId);
    await cdp.send("Runtime.enable", {}, sessionId);
    await cdp.send("Page.navigate", { url: base + "/" }, sessionId);
    await cdp.waitEvent((m) => m.method === "Page.loadEventFired" && m.sessionId === sessionId);

    const evalJs = async (expression) => {
      const r = await cdp.send("Runtime.evaluate", {
        expression, awaitPromise: true, returnByValue: true,
      }, sessionId);
      if (r.exceptionDetails) {
        throw new Error(r.exceptionDetails.exception ? r.exceptionDetails.exception.description : JSON.stringify(r.exceptionDetails));
      }
      return r.result.value;
    };

    for (const roll of ["A", "B"]) {
      const summary = await evalJs(`(async () => {
        document.getElementById('rollSelect').value = '${roll}';
        document.getElementById('runBtn').click();
        await new Promise((res, rej) => {
          let n = 0;
          const t = setInterval(() => {
            if (!document.getElementById('exportBtn').disabled) { clearInterval(t); res(); }
            if (++n > 200) { clearInterval(t); rej(new Error('run timeout')); }
          }, 50);
        });
        return {
          counts: [...document.querySelectorAll('#queryTabs li')].map((li) => li.textContent),
          bytes: Number(document.getElementById('mBytes').textContent),
          rows: document.querySelectorAll('#hitRows tr.hit').length,
        };
      })()`);
      assert.equal(summary.rows, 36, roll + " qfi 应有 36 条");
      assert.ok(summary.bytes <= 13312, roll + " 页面实测字节超预算: " + summary.bytes);

      // qé(跨片)、👩‍🔧z(星平面 ZWJ)、f(只命中连字一部分，定位扩展为整个 ﬃ/ﬁ)
      const cases = [
        { tab: 1, row: 0, expectCross: true },
        { tab: 3, row: 0, expectCross: true },
        { tab: 4, row: 0, expectCross: false },
      ];
      for (const c of cases) {
        const sel = await evalJs(`(async () => {
          document.querySelectorAll('#queryTabs li')[${c.tab}].click();
          const tr = document.querySelectorAll('#hitRows tr.hit')[${c.row}];
          const expect = tr.children[4].textContent;
          const cross = tr.children[5].textContent;
          tr.click();
          await new Promise((r) => setTimeout(r, 30));
          const s = window.getSelection();
          return { selected: s.toString(), expect, cross, rangeCount: s.rangeCount };
        })()`);
        assert.equal(sel.rangeCount, 1, roll + " 应有一个选区");
        assert.equal(sel.selected, sel.expect, roll + " 选区文字与登记不符");
        assert.ok(sel.selected.length > 0);
        if (roll === "B") assert.equal(sel.cross, c.expectCross ? "是" : "否");
      }
    }
    cdp.close();
  } finally {
    if (cdp) { try { cdp.close(); } catch { /* 已关闭 */ } }
    // Chrome 的 keep-alive 连接会让 server.close 永不回调，先强制断开活动连接并关服务器。
    if (typeof svr.closeAllConnections === "function") svr.closeAllConnections();
    await new Promise((r) => svr.close(r));
    await launched.stop(); // 异步重试清理临时目录，且不抛错
  }
});
