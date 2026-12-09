// 零依赖 Chrome 冒烟验证：启动系统 Chrome（headless + CDP），打开收音台页面，
// 等待自动开台的 A/B 六封交换完成，然后用真实断言核对：
//   * 两带各 6 封、状态 done、六枚累计 sha256 命中 sample/record-A/receipt.json
//   * A/B 输出 PCM 逐字节相同且等于参考 WAV 金标
//   * 页面 verdict=pass、12 张封卡、6 行比对全绿、无未捕获异常/console.error
//   * reset + runAll 再次运行仍成立（按钮同路径）
//   * 截图保存到 /tmp/pro213-analysis/chrome-console.png
//
// 用法：
//   npm run verify:chrome                     # 自建临时服务器
//   SMOKE_BASE_URL=http://127.0.0.1:8123 npm run verify:chrome   # 测已运行的 npm start
//   CHROME_BIN=/path/to/Chrome npm run verify:chrome

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

import { createServer } from '../lib/server.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SAMPLE = path.join(ROOT, 'sample');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');

const failures = [];
function check(name, cond, detail = '') {
  if (cond) {
    console.log(`  ✅ ${name}`);
  } else {
    failures.push(`${name} ${detail}`);
    console.log(`  ❌ ${name} ${detail}`);
  }
}

function findChrome() {
  const candidates = [
    process.env.CHROME_BIN,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    'google-chrome',
  ].filter(Boolean);
  for (const c of candidates) {
    if (c === 'google-chrome') return c; // 交给 PATH
    try { if (fs.statSync(c).isFile()) return c; } catch { /* next */ }
  }
  return null;
}

// ---- 最小 CDP 客户端（Node 26 全局 WebSocket） ----
function cdpClient(wsUrl) {
  const ws = new WebSocket(wsUrl);
  let nextId = 0;
  const pending = new Map();
  const eventListeners = new Set();
  const opened = new Promise((resolve, reject) => {
    ws.addEventListener('open', () => resolve());
    ws.addEventListener('error', (e) => reject(new Error(`WebSocket error: ${e?.message || 'unknown'}`)));
  });
  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id != null && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(`${msg.method || 'CDP'}: ${msg.error.message}`));
      else resolve(msg.result);
    } else if (msg.method) {
      for (const fn of eventListeners) fn(msg);
    }
  });
  return {
    opened,
    send(method, params = {}) {
      const id = ++nextId;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        ws.send(JSON.stringify({ id, method, params }));
      });
    },
    onEvent(fn) { eventListeners.add(fn); },
    close() { try { ws.close(); } catch { /* noop */ } },
  };
}

async function evaluate(cdp, expression) {
  const r = await cdp.send('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true,
    timeout: 30000,
  });
  if (r.exceptionDetails) {
    throw new Error(`页面表达式异常: ${JSON.stringify(r.exceptionDetails.exception?.description || r.exceptionDetails.text)}`);
  }
  return r.result.value;
}

async function main() {
  console.log('PRO-213 Chrome 冒烟验证');

  // 1) 准备被测 URL（位置参数或 SMOKE_BASE_URL 可指向已运行的 npm start）
  let server = null;
  let baseUrl = process.argv[2] || process.env.SMOKE_BASE_URL || '';
  if (!baseUrl) {
    server = createServer();
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  }
  baseUrl = baseUrl.replace(/\/+$/, '');
  console.log(`  目标页面: ${baseUrl}/`);

  const goldenA = JSON.parse(fs.readFileSync(path.join(SAMPLE, 'record-A', 'receipt.json'), 'utf8')).result;
  const goldenB = JSON.parse(fs.readFileSync(path.join(SAMPLE, 'record-B', 'receipt.json'), 'utf8')).result;

  // 2) 启动 Chrome
  const chromeBin = findChrome();
  check('找到本机 Chrome', !!chromeBin, chromeBin || '未找到 Chrome，可用 CHROME_BIN 指定');
  if (!chromeBin) {
    if (server) await new Promise((r) => server.close(r));
    process.exit(2);
  }

  const userDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pro213-chrome-'));
  const chrome = spawn(chromeBin, [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--disable-background-networking',
    '--autoplay-policy=no-user-gesture-required',
    '--remote-debugging-port=0',
    `--user-data-dir=${userDir}`,
    'about:blank',
  ], { stdio: ['ignore', 'pipe', 'pipe'] });
  let chromeStderr = '';
  chrome.stderr.on('data', (d) => { chromeStderr += d.toString(); });
  chrome.on('exit', (code) => { if (code !== 0 && code !== null) console.log(`  [chrome exited ${code}] ${chromeStderr.slice(-500)}`); });

  try {
    // 3) 读取 CDP 端口
    const portFile = path.join(userDir, 'DevToolsActivePort');
    let cdpPort = null;
    for (let i = 0; i < 120; i++) {
      try {
        const txt = fs.readFileSync(portFile, 'utf8');
        cdpPort = Number(txt.split('\n')[0].trim());
        if (cdpPort) break;
      } catch { /* 等待 */ }
      await sleep(250);
    }
    check('Chrome 远程调试端口就绪', !!cdpPort, chromeStderr.slice(-300));
    if (!cdpPort) throw new Error('无法获取 DevToolsActivePort');

    const list = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json();
    const pageTarget = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl) || list.find((t) => t.webSocketDebuggerUrl);
    check('找到 page 调试目标', !!pageTarget);
    if (!pageTarget) throw new Error('no page target');

    const cdp = cdpClient(pageTarget.webSocketDebuggerUrl);
    await cdp.opened;

    const problems = [];
    cdp.onEvent((msg) => {
      if (msg.method === 'Runtime.exceptionThrown') {
        problems.push(`exception: ${msg.params.exceptionDetails?.exception?.description || msg.params.exceptionDetails?.text}`);
      }
      if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
        const text = msg.params.args.map((a) => a.value || a.description || '').join(' ');
        problems.push(`console.error: ${text}`);
      }
    });
    await cdp.send('Runtime.enable');
    await cdp.send('Page.enable');

    // 4) 导航并等待自动开台完成
    await cdp.send('Page.navigate', { url: `${baseUrl}/?smoke=1` });
    for (let i = 0; i < 80; i++) {
      const ready = await evaluate(cdp, 'window.__RADIO_READY__ === true');
      if (ready) break;
      await sleep(250);
    }
    const snapshot = await evaluate(cdp, 'window.__RADIO_DONE__');
    check('页面自动开台 Promise 已 resolve', !!snapshot);
    await sleep(800); // 等比对表/动画渲染稳定

    const snap = await evaluate(cdp, 'window.RadioConsole.getSnapshot()');
    check('window.RadioConsole API 存在且 ready', snap?.ready === true);
    check('A 带六封全部 done', snap?.bands?.A?.status === 'done', snap?.bands?.A?.status);
    check('B 带六封全部 done', snap?.bands?.B?.status === 'done', snap?.bands?.B?.status);
    check('A 带 6 条封记录', snap?.bands?.A?.seals?.length === 6);
    check('B 带 6 条封记录', snap?.bands?.B?.seals?.length === 6);
    check('页面 verdict=pass', snap?.verdict === 'pass', snap?.verdict);

    const aHashes = snap.bands.A.seals.map((s) => s.cumHash);
    const bHashes = snap.bands.B.seals.map((s) => s.cumHash);
    check('A 六枚累计指纹 == record-A 金标', JSON.stringify(aHashes) === JSON.stringify(goldenA));
    check('B 六枚累计指纹 == record-A 金标（修正改录陷阱）', JSON.stringify(bHashes) === JSON.stringify(goldenA));
    check('A/B 六封指纹逐封相同', JSON.stringify(aHashes) === JSON.stringify(bHashes));
    check('页面内服务端回执指纹全部与本地一致',
      snap.bands.A.seals.every((s) => s.serverHashMatch) && snap.bands.B.seals.every((s) => s.serverHashMatch));
    check('累计帧数序列 [144,369,596,930,1211,1536]',
      JSON.stringify(snap.bands.A.seals.map((s) => s.cumFrames)) === JSON.stringify([144, 369, 596, 930, 1211, 1536]));
    check('每封新帧序列 [144,225,227,334,281,325]',
      JSON.stringify(snap.bands.B.seals.map((s) => s.newFrames)) === JSON.stringify([144, 225, 227, 334, 281, 325]));

    // 5) 直接取页面导出的 PCM base64，在 Node 侧哈希核对
    const aB64 = await evaluate(cdp, 'window.RadioConsole.getPcmBase64("A")');
    const bB64 = await evaluate(cdp, 'window.RadioConsole.getPcmBase64("B")');
    const aPcm = Buffer.from(aB64, 'base64');
    const bPcm = Buffer.from(bB64, 'base64');
    check('A 页面 PCM 为 6144 字节（1536 立体声帧）', aPcm.length === 6144, String(aPcm.length));
    check('B 页面 PCM 为 6144 字节', bPcm.length === 6144);
    check('A 页面 PCM sha256 == 参考 WAV 金标', sha256(aPcm) === goldenA[5], sha256(aPcm));
    check('B 页面 PCM sha256 == 参考 WAV 金标', sha256(bPcm) === goldenA[5]);
    check('A/B 页面 PCM 逐字节相同', aPcm.equals(bPcm));
    check('B 页面 PCM 不等于旧 record-B 错误录音', sha256(bPcm) !== goldenB[5]);

    // 6) DOM 断言（自动化评审通常也走 DOM）
    const dom = await evaluate(cdp, `(() => ({
      cards: document.querySelectorAll('.seal-card').length,
      okRows: document.querySelectorAll('#compare-rows tr.row-ok').length,
      badRows: document.querySelectorAll('#compare-rows tr.row-bad').length,
      verdictClass: document.getElementById('verdict').className,
      pill: document.getElementById('run-status-pill').textContent,
      receiptA: document.getElementById('receipt-A').textContent.includes('9cc70eed23ca'),
      receiptBGood: document.getElementById('receipt-B').textContent.includes('9cc70eed23ca'),
      receiptBOld: document.getElementById('receipt-B').textContent.includes('fb1fb7d4f94c'),
      faderCells: document.querySelectorAll('.fader-cell').length,
      title: document.title,
    }))()`);
    check('DOM 中 12 张封卡（A/B 各 6）', dom.cards === 12, String(dom.cards));
    check('比对表 6 行全绿', dom.okRows === 6 && dom.badRows === 0, JSON.stringify(dom));
    check('verdict 横幅为 pass 样式', /verdict-pass/.test(dom.verdictClass), dom.verdictClass);
    check('状态药丸显示完成', /相符|完成/.test(dom.pill), dom.pill);
    check('A 回执面板含最终累计金标指纹', dom.receiptA === true);
    check('B 回执面板显示修正后的金标指纹', dom.receiptBGood === true);
    check('B 回执面板不含旧样机错误录音指纹', dom.receiptBOld === false);
    check('推子 17 格 × 2 带 = 34 个刻度', dom.faderCells === 34, String(dom.faderCells));
    check('页面标题正确', dom.title.includes('两路校准带收音台'), dom.title);

    // 7) reset + runAll（与“一键开台”按钮同一代码路径）再跑一遍
    const rerun = await evaluate(cdp, `(async () => {
      window.RadioConsole.reset();
      const s = await window.RadioConsole.runAll();
      return { verdict: s.verdict, a: s.bands.A.seals.length, b: s.bands.B.seals.length,
               aLast: s.bands.A.seals[5]?.cumHash, bLast: s.bands.B.seals[5]?.cumHash };
    })()`, );
    check('reset 后 runAll 重跑仍 6+6 且指纹正确',
      rerun.verdict === 'pass' && rerun.a === 6 && rerun.b === 6 &&
      rerun.aLast === goldenA[5] && rerun.bLast === goldenA[5], JSON.stringify(rerun));

    // 7b) WebAudio：以 48kHz 创建立体声缓冲并实际调度播放，同时走页面自带播放器
    const audioCheck = await evaluate(cdp, `(async () => {
      try {
        const AC = window.AudioContext || window.webkitAudioContext;
        const ctx = new AC({ sampleRate: 48000 });
        await ctx.resume();
        const pcm = window.RadioConsole.getPcmBytes('A');
        const frames = pcm.length / 4;
        const buf = ctx.createBuffer(2, frames, 48000);
        const dv = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
        const L = new Float32Array(frames), R = new Float32Array(frames);
        for (let i = 0; i < frames; i++) {
          L[i] = dv.getInt16(i * 4, true) / 32768;
          R[i] = dv.getInt16(i * 4 + 2, true) / 32768;
        }
        buf.copyToChannel(L, 0); buf.copyToChannel(R, 1);
        const src = ctx.createBufferSource();
        src.buffer = buf; src.connect(ctx.destination); src.start();
        await new Promise((r) => setTimeout(r, 150));
        const info = { state: ctx.state, rate: ctx.sampleRate, duration: buf.duration };
        ctx.close();
        window.RadioConsole.playBand('B');
        return info;
      } catch (e) { return { error: String(e && e.message || e) }; }
    })()`);
    check('Chrome WebAudio 可按 48kHz 播放 0.032s 立体声校准段',
      audioCheck && audioCheck.rate === 48000 && audioCheck.state === 'running' &&
      Math.abs(audioCheck.duration - 0.032) < 1e-6, JSON.stringify(audioCheck));

    // 8) 截图（整页）
    const shot = await cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
    const shotPath = '/tmp/pro213-analysis/chrome-console.png';
    fs.mkdirSync(path.dirname(shotPath), { recursive: true });
    fs.writeFileSync(shotPath, Buffer.from(shot.data, 'base64'));
    console.log(`  📸 截图: ${shotPath}`);

    check('浏览器无未捕获异常、无 console.error', problems.length === 0, problems.slice(0, 3).join(' | '));
    cdp.close();
  } finally {
    try { chrome.kill('SIGTERM'); } catch { /* noop */ }
    await sleep(400);
    try { chrome.kill('SIGKILL'); } catch { /* noop */ }
    try { fs.rmSync(userDir, { recursive: true, force: true }); } catch { /* noop */ }
    if (server) await new Promise((r) => server.close(r));
  }

  console.log('');
  if (failures.length) {
    console.error(`CHROME_SMOKE_FAILED: ${failures.length} 项断言失败`);
    for (const f of failures) console.error(`  - ${f}`);
    process.exit(1);
  }
  console.log('CHROME_SMOKE_OK: 真实 Chrome 中 A/B 六封交换、DSP 金标、A≡B、DOM 与重跑全部通过。');
}

main().catch((err) => {
  console.error('CHROME_SMOKE_ERROR:', err);
  process.exit(2);
});
