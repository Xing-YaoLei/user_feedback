// 核对页前端：载入卷录制（本机回放或本地目录）→ 调用共享核心核算 → 渲染证据与下载清单。
import {
  computeRoll,
  compareWithRecord,
  diffManifests,
  parsePosition,
} from '/src/core.js';

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

const BUDGET_BYTES = 21 * 1024; // 21 KiB
const state = {
  roll: null,        // {id,label,kind,inputUrl?,baseUrl?,rootName?}
  result: null,      // computeRoll 返回
  record: null,      // {added:cmp, retired:cmp}
  diffs: [],         // 与对照卷录制的差异
  meter: null,       // {reads,bytes}
  evidence: new Map(),
  tab: 'added',
  query: '',
  file: '',
};

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[c]));
const fmtBytes = (n) => `${n.toLocaleString('zh-CN')} 字节（${(n / 1024).toFixed(2)} KiB）`;
const newSession = () => (globalThis.crypto?.randomUUID ? crypto.randomUUID() : `s-${Date.now()}-${Math.random().toString(36).slice(2)}`);

function setStatus(msg, kind = '') {
  const el = $('#load-status');
  el.textContent = msg;
  el.className = `status${kind ? ` ${kind}` : ''}`;
}

// ---------------------------------------------------------------- 载入

async function loadServerRoll(roll) {
  const btn = $(`.roll-btn[data-roll="${CSS.escape(roll.id)}"]`);
  if (btn) btn.setAttribute('aria-busy', 'true');
  setStatus(`正在以独立冷开会话读入 ${roll.label} 的录制与分件正文…`);
  try {
    const session = newSession();
    const headers = { 'X-Replay-Session': session };
    const manifestResp = await fetch(roll.inputUrl, { headers, cache: 'no-store' });
    if (!manifestResp.ok) throw new Error(`录制读取失败：${roll.inputUrl} → HTTP ${manifestResp.status}`);
    const manifestText = await manifestResp.text();
    let manifest;
    try { manifest = JSON.parse(manifestText); } catch { throw new Error('input.json 不是合法 JSON'); }
    const manifestBytes = new TextEncoder().encode(manifestText).length;

    const readText = async (rel) => {
      const url = `${roll.baseUrl}/${rel.split('/').map(encodeURIComponent).join('/')}`;
      const r = await fetch(url, { headers, cache: 'no-store' });
      if (!r.ok) throw new Error(`分件正文读取失败：${rel} → HTTP ${r.status}`);
      return r.text();
    };

    const result = await computeRoll(manifest, readText, { manifestBytes });

    let meter = null;
    try { meter = await (await fetch('/meters', { headers })).json(); } catch { /* 计量仅展示用 */ }

    // 随题 A/B 卷：附带样机记录与另一卷录制，做差异/核对
    let record = null;
    let diffs = [];
    if (roll.kind === 'sample') {
      const [recAdd, recRet] = await Promise.all([
        fetch(`/sample/record-${roll.id}/added.json`, { cache: 'no-store' }).then((r) => (r.ok ? r.json() : null)).catch(() => null),
        fetch(`/sample/record-${roll.id}/retired.json`, { cache: 'no-store' }).then((r) => (r.ok ? r.json() : null)).catch(() => null),
      ]);
      if (Array.isArray(recAdd) && Array.isArray(recRet)) {
        record = {
          added: compareWithRecord(result.added, recAdd),
          retired: compareWithRecord(result.retired, recRet),
        };
      }
      const otherId = roll.id === 'A' ? 'B' : roll.id === 'B' ? 'A' : null;
      if (otherId) {
        const diffSession = newSession();
        const otherResp = await fetch(`/sample/${otherId}/input.json`, {
          headers: { 'X-Replay-Session': diffSession }, cache: 'no-store',
        });
        if (otherResp.ok) {
          const otherManifest = await otherResp.json();
          diffs = diffManifests(otherManifest, manifest); // before=对照卷，after=当前卷
        }
      }
    }

    state.roll = roll; state.result = result; state.record = record;
    state.diffs = diffs; state.meter = meter;
    state.tab = 'added'; state.query = ''; state.file = '';
    $('#list-search').value = ''; $('#file-filter').value = '';
    buildEvidence();
    renderAll();
    setStatus(`✅ ${roll.label} 核算完成：新增 ${result.added.length} 项、退出 ${result.retired.length} 项，两份清单已可下载。`, 'ok');
    $('#summary').scrollIntoView({ behavior: 'smooth', block: 'start' });
  } catch (err) {
    console.error(err);
    setStatus(`❌ 载入/核算失败：${err.message}`, 'error');
  } finally {
    if (btn) btn.removeAttribute('aria-busy');
  }
}

async function loadFileMap(fileMap, rollMeta) {
  setStatus(`正在从本地目录 ${rollMeta.label} 读入录制…`);
  try {
    const manifestFile = fileMap.get('input.json');
    if (!manifestFile) throw new Error('目录根下缺少 input.json');
    const manifestText = await manifestFile.text();
    const manifest = JSON.parse(manifestText);
    const manifestBytes = new TextEncoder().encode(manifestText).length;
    const readText = async (rel) => {
      const f = fileMap.get(rel);
      if (!f) throw new Error(`目录中缺少录制引用的文件：${rel}`);
      return f.text();
    };
    const result = await computeRoll(manifest, readText, { manifestBytes });
    state.roll = rollMeta; state.result = result; state.record = null; state.diffs = []; state.meter = null;
    state.tab = 'added'; state.query = ''; state.file = '';
    $('#list-search').value = ''; $('#file-filter').value = '';
    buildEvidence();
    renderAll();
    setStatus(`✅ 本地新试印「${rollMeta.label}」核算完成：${result.componentCount} 个分件，新增 ${result.added.length}、退出 ${result.retired.length}。`, 'ok');
    $('#summary').scrollIntoView({ behavior: 'smooth', block: 'start' });
  } catch (err) {
    console.error(err);
    setStatus(`❌ 本地目录核算失败：${err.message}`, 'error');
  }
}

function mapDirectoryInput(input) {
  const files = [...input.files || []];
  const map = new Map();
  let rootName = '本地卷';
  for (const f of files) {
    const relPath = f.webkitRelativePath || f.name;
    const parts = relPath.split('/');
    if (parts.length > 1) rootName = parts[0];
    const rel = parts.length > 1 ? parts.slice(1).join('/') : relPath;
    map.set(rel, f);
  }
  return { map, rootName };
}

function entryFile(entry) {
  return new Promise((resolve, reject) => entry.file(resolve, reject));
}
async function walkEntry(entry, prefix, out) {
  const reader = entry.createReader();
  // readEntries 单次最多返回 100 条，需循环到空批
  for (;;) {
    const batch = await new Promise((resolve, reject) => reader.readEntries(resolve, reject));
    if (!batch.length) break;
    for (const e of batch) {
      const p = prefix ? `${prefix}/${e.name}` : e.name;
      if (e.isDirectory) await walkEntry(e, p, out);
      else out.push({ rel: p, file: await entryFile(e) });
    }
  }
}
async function collectDropped(dt) {
  const out = [];
  let rootName = '拖入卷';
  const entries = [...(dt.items || [])].map((i) => (i.webkitGetAsEntry ? i.webkitGetAsEntry() : null)).filter(Boolean);
  for (const entry of entries) {
    if (entry.isDirectory) {
      rootName = entry.name;
      await walkEntry(entry, '', out); // 相对卷根的路径
    } else if (entry.isFile) {
      out.push({ rel: entry.name, file: await entryFile(entry) });
    }
  }
  const map = new Map(out.map((x) => [x.rel, x.file]));
  return { map, rootName };
}

// ---------------------------------------------------------------- 渲染

function buildEvidence() {
  const ev = new Map();
  for (const br of state.result.buildResults) {
    for (const [key, hits] of br.provenance) {
      if (!ev.has(key)) ev.set(key, []);
      ev.get(key).push(...hits);
    }
  }
  state.evidence = ev;
}

function renderAll() {
  $('#summary').classList.remove('hidden');
  $('#lists').classList.remove('hidden');
  $('#components').classList.remove('hidden');
  renderSummary();
  renderDeviceCheck();
  renderTabsAndFilters();
  renderList();
  renderComponents();
}

function renderSummary() {
  const r = state.result;
  $('#roll-title').textContent = `核对结果 · ${state.roll.label}`;
  const badge = $('#roll-badge');
  badge.textContent = state.roll.kind === 'folder' ? '本机目录 · 未走源站' : state.roll.kind === 'fixture' ? '自造同格式新试印' : '随题真实回放数据';
  badge.className = `badge kind-${state.roll.kind || 'sample'}`;

  $('#stat-components').textContent = r.componentCount;
  const measuredBytes = state.meter?.bytes ?? r.totalBytes;
  $('#stat-bytes').textContent = measuredBytes.toLocaleString('zh-CN');
  $('#stat-bytes-ki').textContent = `${(measuredBytes / 1024).toFixed(2)} KiB / 预算 21 KiB`;
  $('#stat-old').textContent = r.oldKeys.length;
  $('#stat-new').textContent = r.newKeys.length;
  $('#stat-added').textContent = r.added.length;
  $('#stat-retired').textContent = r.retired.length;

  const pct = Math.min(100, (measuredBytes / BUDGET_BYTES) * 100);
  const fill = $('#meter-fill');
  fill.style.width = `${pct}%`;
  fill.classList.toggle('over', measuredBytes > BUDGET_BYTES);
  const reads = state.meter?.reads;
  $('#meter-line').textContent = reads != null
    ? `源站计量（冷开会话）：${reads} 次响应 · ${fmtBytes(measuredBytes)}`
    : `本次读入正文合计：${fmtBytes(measuredBytes)}（本地读取，无源站计量）`;

  // 录制差异横幅
  const db = $('#diff-banner');
  if (state.diffs.length) {
    const lines = state.diffs.map((d) => {
      if (d.kind === 'rangeChanged') {
        return `<li>${esc(d.buildLabel)}轮 <code>${esc(d.script)}</code> 第 ${d.rangeIndex + 1} 个区段：
          <code>[${(d.before || []).join(', ')}]</code> → <code>[${(d.after || []).join(', ')}]</code></li>`;
      }
      return `<li>${esc(d.buildLabel)}轮分件结构差异：${esc(JSON.stringify(d))}</li>`;
    }).join('');
    db.className = 'banner banner-warn';
    db.innerHTML = `<b>两份新版区段录制的实际差异（与对照卷逐 ranges 比对，共 ${state.diffs.length} 处）：</b><ul style="margin:6px 0 0;padding-left:22px">${lines}</ul>`;
    db.classList.remove('hidden');
  } else {
    db.classList.add('hidden');
    db.innerHTML = '';
  }

  // 总判定横幅
  const vb = $('#device-banner');
  if (state.record) {
    const a = state.record.added, t = state.record.retired;
    if (a.match && t.match) {
      vb.className = 'banner banner-good';
      vb.innerHTML = `<b>与样机记录一致：</b>本卷独立核算的新增 ${a.actualCount} 项、退出 ${t.actualCount} 项，
        与 <code>record-${state.roll.id}/added.json</code>、<code>retired.json</code> 按集合逐成员相同（顺序亦为字典序）。`;
    } else {
      const parts = [];
      if (!a.match) parts.push(`<b>新增</b>：核算 ${a.actualCount} / 样机 ${a.expectedCount}（样机多出 ${a.missing.length}、核算多出 ${a.extra.length}）`);
      if (!t.match) parts.push(`<b>退出</b>：核算 ${t.actualCount} / 样机 ${t.expectedCount}（样机多出 ${t.missing.length}、核算多出 ${t.extra.length}）`);
      vb.className = 'banner banner-bad';
      vb.innerHTML = `<b>样机导出与本次录制实际覆盖不符：</b>${parts.join('；')}。
        样机把两份不同录制报成了同一份清单；请以下方两份可下载清单为准，差异明细见下。`;
    }
    vb.classList.remove('hidden');
  } else {
    vb.className = 'banner banner-info';
    vb.innerHTML = '<b>新试印核对：</b>该卷没有随附样机记录；以下清单完全由本次录制与映射响应体现的实际覆盖独立核算。';
    vb.classList.remove('hidden');
  }

  $('#download-added').textContent = `⬇ 下载新增（${state.roll.id}.added.json · ${r.added.length} 项）`;
  $('#download-retired').textContent = `⬇ 下载退出（${state.roll.id}.retired.json · ${r.retired.length} 项）`;
}

function diffListHtml(title, list, cls) {
  if (!list.length) return '';
  return `<details><summary>${title}（${list.length}）</summary>
    <ul class="diff-list ${cls}">${list.map((k) => `<li>${esc(k)}</li>`).join('')}</ul></details>`;
}

function renderDeviceCheck() {
  const el = $('#device-check');
  if (!state.record) { el.innerHTML = ''; return; }
  const card = (kind, title, cmp) => `
    <div class="dc-card ${cmp.match ? 'ok' : 'bad'}">
      <div class="dc-head">${title}清单
        <span class="dc-pill ${cmp.match ? 'ok' : 'bad'}">${cmp.match ? '一致' : '不一致'}</span>
      </div>
      <div class="dc-counts">独立核算 <b>${cmp.actualCount}</b> 项 ｜ 样机记录 <b>${cmp.expectedCount}</b> 项</div>
      ${diffListHtml('样机记录有、本次核算未录入', cmp.missing, 'missing')}
      ${diffListHtml('本次核算录入、样机记录漏报', cmp.extra, 'extra')}
    </div>`;
  el.innerHTML = card('added', '新增', state.record.added) + card('retired', '退出', state.record.retired);
}

function renderTabsAndFilters() {
  $('#tab-added-count').textContent = state.result.added.length;
  $('#tab-retired-count').textContent = state.result.retired.length;
  $$('.tab').forEach((t) => {
    const active = t.dataset.tab === state.tab;
    t.classList.toggle('active', active);
    t.setAttribute('aria-selected', String(active));
  });
  const list = state.result[state.tab];
  const files = [...new Set(list.map((k) => parsePosition(k).file))].sort();
  const sel = $('#file-filter');
  const current = state.file;
  sel.innerHTML = '<option value="">全部原文件</option>' + files.map((f) => `<option value="${esc(f)}">${esc(f)}</option>`).join('');
  sel.value = files.includes(current) ? current : '';
  state.file = sel.value;
}

function evidenceCell(key) {
  const hits = state.evidence.get(key) || [];
  if (!hits.length) return '<span class="muted">—</span>';
  const chips = hits.slice(0, 4).map((h) =>
    `<span class="chip ${h.buildIndex === 0 ? 'build-old' : 'build-new'}" title="${esc(`${h.buildLabel} · ${h.script} · 映射段生成列 ${h.generatedCol}（行 ${h.generatedLine}）；命中码元偏移 ${h.firedAt}，次数 ${h.count}`)}">${esc(`${h.buildLabel}·${pathBase(h.script)}`)}@g${h.generatedCol}</span>`
  ).join('');
  const more = hits.length > 4 ? `<span class="chip">+${hits.length - 4}</span>` : '';
  const rows = hits.map((h) => `
    <tr><td>${esc(h.buildLabel)}</td><td>${esc(h.script)}</td><td>行 ${h.generatedLine} / 列 ${h.generatedCol}</td>
    <td>管理区间 [${h.span[0]}, ${h.span[1]}) → 偏移 [${h.absSpan[0]}, ${h.absSpan[1]})</td>
    <td>偏移 ${h.firedAt} 命中，最内层次数 ${h.count}</td></tr>`).join('');
  return `<div>${chips}${more}</div>
    <details class="ev-details"><summary>证据明细（${hits.length} 条映射段命中）</summary>
      <table class="ev-table"><thead><tr><th>轮次</th><th>分件</th><th>映射段</th><th>段覆盖</th><th>命中</th></tr></thead>
      <tbody>${rows}</tbody></table></details>`;
}

function pathBase(p) { return p.split('/').pop(); }

function renderList() {
  const tbody = $('#position-tbody');
  const q = state.query.trim().toLowerCase();
  const file = state.file;
  const list = state.result[state.tab].filter((k) => {
    if (file && parsePosition(k).file !== file) return false;
    if (q && !k.toLowerCase().includes(q)) return false;
    return true;
  });
  $('#list-empty').hidden = list.length !== 0;
  // 分块渲染避免超长字符串节点压力（数据量小，直接渲染）
  tbody.innerHTML = list.map((k, i) => {
    const p = parsePosition(k);
    return `<tr>
      <td class="num">${i + 1}</td>
      <td class="pos-key">${esc(k)}</td>
      <td>${esc(p.file)}</td>
      <td class="num">${p.row}</td>
      <td class="num">${p.col}</td>
      <td>${evidenceCell(k)}</td>
    </tr>`;
  }).join('');
}

function rangeChip(r, buildIndex, script) {
  const [s, e, c] = r;
  let cls = c > 0 ? 'range-hit' : 'range-zero';
  let title = `ranges 三元组：脚本 UTF-16 偏移 [${s}, ${e})，命中次数 ${c}`;
  const flagged = state.diffs.some((d) => d.kind === 'rangeChanged' && d.buildIndex === buildIndex && d.script === script
    && JSON.stringify(d.after) === JSON.stringify(r));
  if (flagged) { cls = 'range-bad'; title += '；本处是两份录制的唯一差异点（次数被改）'; }
  return `<span class="range-chip ${cls}" title="${esc(title)}">[${s}, ${e}, ${c}]</span>`;
}

function renderComponents() {
  const tbody = $('#component-tbody');
  const rows = [];
  for (const br of state.result.buildResults) {
    for (const c of br.components) {
      const keyList = c.keys.length
        ? `<details class="comp-keys"><summary>录入 ${c.keys.length} 项</summary><ul class="comp-key-list">${c.keys.map((k) => `<li>${esc(k)}</li>`).join('')}</ul></details>`
        : '<span class="muted">无</span>';
      rows.push(`<tr>
        <td><span class="chip ${br.index === 0 ? 'build-old' : 'build-new'}">${esc(br.label)}</span></td>
        <td><div class="pos-key">${esc(c.script)}</div><div class="muted" style="font-family:var(--mono);font-size:11.5px">${esc(c.map)}</div></td>
        <td class="ranges">${(c.ranges || []).map((r) => rangeChip(r, br.index, c.script)).join('')}</td>
        <td>${c.read
          ? `<span class="pill read">已读取 ${c.bytes} B</span>`
          : `<span class="pill skip">跳过（零覆盖）</span>`}</td>
        <td class="num">${c.mappedSegments}</td>
        <td class="num">${c.firedSegments}</td>
        <td>${keyList}</td>
      </tr>`);
    }
  }
  tbody.innerHTML = rows.join('');
}

// ---------------------------------------------------------------- 下载

function downloadJson(kind) {
  if (!state.result) return;
  const list = state.result[kind];
  const blob = new Blob([JSON.stringify(list, null, 2) + '\n'], { type: 'application/json;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `${state.roll.id}.${kind}.json`;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

// ---------------------------------------------------------------- 接线

function wire() {
  $$('.tab').forEach((t) => t.addEventListener('click', () => {
    state.tab = t.dataset.tab;
    renderTabsAndFilters();
    renderList();
  }));
  $('#list-search').addEventListener('input', (e) => { state.query = e.target.value; renderList(); });
  $('#file-filter').addEventListener('change', (e) => { state.file = e.target.value; renderList(); });
  $('#download-added').addEventListener('click', () => downloadJson('added'));
  $('#download-retired').addEventListener('click', () => downloadJson('retired'));

  $('#folder-input').addEventListener('change', (e) => {
    const { map, rootName } = mapDirectoryInput(e.target);
    if (map.size) loadFileMap(map, { id: `folder-${rootName}`, label: rootName, kind: 'folder' });
    e.target.value = '';
  });

  const dz = $('#dropzone');
  dz.addEventListener('click', () => $('#folder-input').click());
  dz.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); $('#folder-input').click(); } });
  ['dragenter', 'dragover'].forEach((ev) => dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.add('drag'); }));
  ['dragleave', 'drop'].forEach((ev) => dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.remove('drag'); }));
  dz.addEventListener('drop', async (e) => {
    try {
      const { map, rootName } = await collectDropped(e.dataTransfer);
      if (map.size) await loadFileMap(map, { id: `folder-${rootName}`, label: rootName, kind: 'folder' });
      else setStatus('拖入的内容里没有可用文件。', 'error');
    } catch (err) {
      setStatus(`拖放读取失败：${err.message}`, 'error');
    }
  });

  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', (e) => e.preventDefault());
}

async function init() {
  wire();
  let rolls = [];
  try {
    const r = await fetch('/api/rolls', { cache: 'no-store' });
    if (r.ok) rolls = (await r.json()).rolls || [];
  } catch { /* 服务器静态模式下仍可用内置 A/B 描述 */ }
  const byId = new Map(rolls.map((x) => [x.id, x]));
  const fallback = {
    A: { id: 'A', kind: 'sample', label: 'A 卷 · 随题真实录制（两轮 28 分件）', inputUrl: '/sample/A/input.json', baseUrl: '/sample/A' },
    B: { id: 'B', kind: 'sample', label: 'B 卷 · 随题真实录制（两轮 28 分件）', inputUrl: '/sample/B/input.json', baseUrl: '/sample/B' },
  };
  $$('#server-rolls .roll-btn[data-roll]').forEach((btn) => {
    const id = btn.dataset.roll;
    btn.addEventListener('click', () => loadServerRoll(byId.get(id) || fallback[id]));
  });
  const extra = $('#extra-rolls');
  for (const r of rolls) {
    if (r.id === 'A' || r.id === 'B') continue;
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'roll-btn'; b.dataset.roll = r.id;
    b.innerHTML = `<span class="roll-id">${esc(r.id)}</span><span class="roll-desc">${esc(r.label)}</span>`;
    b.addEventListener('click', () => loadServerRoll(r));
    extra.appendChild(b);
  }
  const wanted = new URLSearchParams(location.search).get('roll');
  if (wanted) {
    const desc = byId.get(wanted) || fallback[wanted];
    if (desc) setTimeout(() => loadServerRoll(desc), 50);
    else setStatus(`未找到 ?roll=${encodeURIComponent(wanted)} 对应的卷；可点击上方 A/B 或选择本地目录。`, 'error');
  }
}

init();
