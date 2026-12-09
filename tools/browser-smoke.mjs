// 浏览器端到端冒烟（真实本机 Chrome + CDP，零依赖）：
//  启动 headless Chrome → 打开核对页 ?roll=A / ?roll=B / ?roll=demo →
//  断言渲染计数、设备核对徽标、表格行数、控制台无异常 →
//  点击两个下载按钮，校验落盘 JSON 的内容与核心核算一致。
// 用法：先启动 `npm start -- --port 4180`，再 `node tools/browser-smoke.mjs`
// 可选环境变量：SMOKE_BASE（默认 http://127.0.0.1:4180）、CHROME_BIN。
import { spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { computeRoll } from '../src/core.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BASE = process.env.SMOKE_BASE || 'http://127.0.0.1:4180';
const CHROME = process.env.CHROME_BIN || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
function check(name, cond, detail = '') {
  results.push({ name, ok: !!cond, detail });
  console.log(`${cond ? '  ✔' : '  ✖'} ${name}${detail ? ` — ${detail}` : ''}`);
}

async function waitForFetch(url, ms = 15000) {
  const t0 = Date.now();
  for (;;) {
    try {
      const r = await fetch(url);
      if (r.ok) return await r.json().catch(() => ({}));
    } catch { /* 等待 */ }
    if (Date.now() - t0 > ms) throw new Error(`等待 ${url} 超时`);
    await sleep(200);
  }
}

class CDP {
  constructor(ws) {
    this.ws = ws; this.id = 0; this.pending = new Map(); this.events = [];
    ws.addEventListener('message', (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id && this.pending.has(m.id)) {
        const { resolve, reject } = this.pending.get(m.id);
        this.pending.delete(m.id);
        if (m.error) reject(new Error(`${m.error.message} (${JSON.stringify(m.error.data || {})})`));
        else resolve(m.result);
      } else if (m.method) this.events.push(m);
    });
  }
  static async connect(url) {
    const ws = new WebSocket(url);
    await new Promise((res, rej) => { ws.addEventListener('open', res, { once: true }); ws.addEventListener('error', rej, { once: true }); });
    return new CDP(ws);
  }
  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async eval(expr) {
    const r = await this.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) {
      throw new Error(`页面异常: ${r.exceptionDetails.text} ${r.exceptionDetails.exception?.description || ''}`);
    }
    return r.result.value;
  }
  async waitTrue(expr, timeout = 15000) {
    const t0 = Date.now();
    for (;;) {
      const v = await this.eval(expr);
      if (v) return v;
      if (Date.now() - t0 > timeout) throw new Error(`等待页面条件超时: ${expr}`);
      await sleep(250);
    }
  }
  close() { this.ws.close(); }
}

async function expectedLists(roll) {
  const dir = path.join(root, 'sample', roll);
  const manifest = JSON.parse(readFileSync(path.join(dir, 'input.json'), 'utf8'));
  const result = await computeRoll(manifest, (rel) => readFileSync(path.join(dir, rel), 'utf8'));
  return result;
}

async function waitDownload(dlDir, name, timeout = 15000) {
  const t0 = Date.now();
  for (;;) {
    const p = path.join(dlDir, name);
    if (existsSync(p)) {
      const buf = readFileSync(p, 'utf8');
      if (buf.trim().length > 0) return JSON.parse(buf.replace(/\n$/, ''));
    }
    if (Date.now() - t0 > timeout) throw new Error(`下载文件未出现: ${name}（目录内容: ${readdirSync(dlDir).join(',')}）`);
    await sleep(200);
  }
}

async function main() {
  const profile = mkdtempSync(path.join(tmpdir(), 'pro215-chrome-'));
  const dlDir = path.join(profile, 'downloads');
  mkdirSync(dlDir, { recursive: true });
  const chrome = spawn(CHROME, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank',
  ], { stdio: ['ignore', 'pipe', 'pipe'] });
  let chromeErr = '';
  chrome.stderr.on('data', (d) => { chromeErr += d.toString(); });

  try {
    const portFile = path.join(profile, 'DevToolsActivePort');
    const t0 = Date.now();
    while (!existsSync(portFile) && Date.now() - t0 < 15000) await sleep(100);
    if (!existsSync(portFile)) throw new Error(`Chrome DevTools 端口文件未出现: ${chromeErr.slice(-500)}`);
    const port = readFileSync(portFile, 'utf8').split('\n')[0].trim();
    const version = await waitForFetch(`http://127.0.0.1:${port}/json/version`);
    const browser = await CDP.connect(version.webSocketDebuggerUrl);
    await browser.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: dlDir, eventsEnabled: true });
    const list = await waitForFetch(`http://127.0.0.1:${port}/json/list`);
    const pageTarget = list.find((t) => t.type === 'page');
    const page = await CDP.connect(pageTarget.webSocketDebuggerUrl);
    await page.send('Page.enable');
    await page.send('Runtime.enable');
    await page.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
    const pageErrors = [];
    page.ws.addEventListener('message', (ev) => {
      const m = JSON.parse(ev.data);
      if (m.method === 'Runtime.exceptionThrown') {
        pageErrors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
      }
    });

    // ---------- 场景 A ----------
    console.log('\n[场景 A] ?roll=A');
    await page.send('Page.navigate', { url: `${BASE}/?roll=A` });
    await page.waitTrue(`document.querySelector('#stat-added')?.textContent.trim() === '216'`);
    check('A 新增计数 216', await page.eval(`document.querySelector('#stat-added').textContent.trim()`) === '216');
    check('A 退出计数 216', await page.eval(`document.querySelector('#stat-retired').textContent.trim()`) === '216');
    check('A 分件总数 28', await page.eval(`document.querySelector('#stat-components').textContent.trim()`) === '28');
    check('A 计量字节 19,722', await page.eval(`document.querySelector('#stat-bytes').textContent.trim()`) === '19,722');
    check('A 新增表行数 216', await page.eval(`document.querySelectorAll('#position-tbody > tr').length`) === 216);
    check('A 分件表行数 28', await page.eval(`document.querySelectorAll('#component-tbody tr').length`) === 28);
    const aBadges = await page.eval(`[...document.querySelectorAll('#device-check .dc-card')].map(c=>c.classList.contains('ok'))`);
    check('A 两张设备核对卡均为一致', Array.isArray(aBadges) && aBadges.length === 2 && aBadges.every(Boolean), JSON.stringify(aBadges));
    await page.eval(`document.querySelector('#tab-retired').click()`);
    await sleep(300);
    check('A 切到退出标签后行数 216', await page.eval(`document.querySelectorAll('#position-tbody > tr').length`) === 216);
    await page.eval(`document.querySelector('#tab-added').click()`);
    await sleep(200);
    await page.eval(`document.querySelector('#download-added').click()`);
    const dlAadd = await waitDownload(dlDir, 'A.added.json');
    const expA = await expectedLists('A');
    check('下载 A.added.json 为 216 项且与核心/样机顺序一致', dlAadd.length === 216 && JSON.stringify(dlAadd) === JSON.stringify(expA.added),
      `got ${dlAadd.length}`);
    await page.eval(`document.querySelector('#download-retired').click()`);
    const dlAret = await waitDownload(dlDir, 'A.retired.json');
    check('下载 A.retired.json 与核心核算一致', JSON.stringify(dlAret) === JSON.stringify(expA.retired));

    // ---------- 场景 B ----------
    console.log('\n[场景 B] ?roll=B');
    await page.send('Page.navigate', { url: `${BASE}/?roll=B` });
    await page.waitTrue(`document.querySelector('#stat-added')?.textContent.trim() === '181'`);
    check('B 新增计数 181（样机误报 216）', await page.eval(`document.querySelector('#stat-added').textContent.trim()`) === '181');
    check('B 退出计数 228（样机误报 216）', await page.eval(`document.querySelector('#stat-retired').textContent.trim()`) === '228');
    check('B 录制差异横幅指出 e1/b4 次数 1→0', await page.eval(`document.querySelector('#diff-banner')?.textContent.includes('e1/b4.js') && document.querySelector('#diff-banner')?.textContent.includes('[64, 879, 0]')`) === true);
    const bBadgeText = await page.eval(`[...document.querySelectorAll('#device-check .dc-pill')].map(e=>e.textContent.trim()).join('|')`);
    check('B 两张核对卡均标为不一致', bBadgeText === '不一致|不一致', bBadgeText);
    const shot = await page.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
    writeFileSync(path.join(root, 'tools', 'smoke-b.png'), Buffer.from(shot.data, 'base64'));
    check('B 页面截图已保存 tools/smoke-b.png', existsSync(path.join(root, 'tools', 'smoke-b.png')));
    check('B 默认新增表行数 181', await page.eval(`document.querySelectorAll('#position-tbody > tr').length`) === 181);
    check('B 默认列表首行是字典序首项 plate-01.ts@0.4',
      await page.eval(`document.querySelector('#position-tbody > tr:first-child td.pos-key').textContent.trim()`) === 'plate-01.ts@0.4');
    // 高分辨率视口截图：滚动到清单表格顶部
    await page.eval(`(()=>{document.documentElement.style.scrollBehavior='auto'; document.querySelector('#lists').scrollIntoView({block:'start'}); window.scrollBy(0,150);})()`);
    await sleep(400);
    const shot2 = await page.send('Page.captureScreenshot', { format: 'png' });
    writeFileSync(path.join(root, 'tools', 'smoke-b-list.png'), Buffer.from(shot2.data, 'base64'));
    // 筛选 plate-04
    await page.eval(`(()=>{const i=document.querySelector('#list-search'); i.value='plate-04'; i.dispatchEvent(new Event('input',{bubbles:true}));})()`);
    await sleep(200);
    const filtered = await page.eval(`[...document.querySelectorAll('#position-tbody > tr td.pos-key')].map(e=>e.textContent)`);
    check('B 筛选 plate-04 全部为 plate-04 位置', filtered.length > 0 && filtered.every((k) => k.startsWith('plate-04.ts@')), `${filtered.length} 行`);
    await page.eval(`(()=>{const i=document.querySelector('#list-search'); i.value=''; i.dispatchEvent(new Event('input',{bubbles:true}));})()`);
    await page.eval(`document.querySelector('#download-added').click()`);
    const dlBadd = await waitDownload(dlDir, 'B.added.json');
    const expB = await expectedLists('B');
    check('下载 B.added.json 为真实 181 项', dlBadd.length === 181 && JSON.stringify(dlBadd) === JSON.stringify(expB.added), `got ${dlBadd.length}`);
    await page.eval(`document.querySelector('#tab-retired').click()`);
    await sleep(200);
    await page.eval(`document.querySelector('#download-retired').click()`);
    const dlBret = await waitDownload(dlDir, 'B.retired.json');
    check('下载 B.retired.json 为真实 228 项且含 12 个 plate-04 转回位置',
      dlBret.length === 228 && JSON.stringify(dlBret) === JSON.stringify(expB.retired)
      && dlBret.includes('plate-04.ts@1.4') && dlBret.includes('plate-04.ts@9.5'));

    // ---------- 场景 demo（同格式新试印，服务器夹具） ----------
    console.log('\n[场景 demo] ?roll=demo');
    await page.send('Page.navigate', { url: `${BASE}/?roll=demo` });
    await page.waitTrue(`document.querySelector('#stat-added')?.textContent.trim() === '2'`);
    check('demo 新增 2 / 退出 4',
      await page.eval(`document.querySelector('#stat-added').textContent.trim()`) === '2'
      && await page.eval(`document.querySelector('#stat-retired').textContent.trim()`) === '4');
    check('demo 分件表 6 行（两轮×3）', await page.eval(`document.querySelectorAll('#component-tbody tr').length`) === 6);
    check('demo 显示无样机记录提示', (await page.eval(`document.querySelector('#device-banner')?.textContent.includes('新试印核对')`)) === true);

    await sleep(300);
    check('浏览器运行期间无未捕获异常', pageErrors.length === 0, pageErrors.slice(0, 3).join(' || '));
    page.close?.(); browser.close();
  } finally {
    chrome.kill();
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\n浏览器冒烟：${results.length - failed.length}/${results.length} 通过`);
  if (failed.length) { console.error('失败项：', failed.map((f) => f.name)); process.exit(1); }
}

main().catch((err) => { console.error('冒烟脚本异常：', err); process.exit(2); });
