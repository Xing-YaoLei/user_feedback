// 格签制版页 front-end. All plate-making logic is the same shared core used
// by the Node builder, so the preview, the measured bytes and the served
// standalone edition are produced by one code path.
import { loadSource, buildPlan, renderTable } from '/src/plate.js';
import { parseHtml, findTables, readTable } from '/src/table.js';
import { renderEditionDocument } from '/src/document.js';

const $ = (sel) => document.querySelector(sel);
const preview = $('#preview');
const inspector = $('#inspector');
const checksEl = $('#checks');
const chipsEl = $('#chips');
const openBtn = $('#openEdition');
const downloadBtn = $('#downloadEdition');

const state = { roll: 'A', flatAnchors: [], selectedTd: null };

function esc(s) {
  return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

function chip(html, ok) {
  const span = document.createElement('span');
  span.className = 'chip' + (ok === true ? ' ok' : ok === false ? ' bad' : '');
  span.innerHTML = html;
  return span;
}

async function loadRoll(roll) {
  state.roll = roll;
  if (new URLSearchParams(location.search).get('roll') !== roll) {
    history.replaceState(null, '', `/?roll=${roll}`);
  }
  document.querySelectorAll('.roll-btn').forEach((b) => {
    const active = b.dataset.roll === roll;
    b.classList.toggle('is-active', active);
    b.setAttribute('aria-selected', active ? 'true' : 'false');
  });
  openBtn.href = `/edition/${roll}.html`;
  openBtn.textContent = `打开 ${roll} 卷独立静态册`;
  downloadBtn.href = `/edition/${roll}.html?download=1`;
  downloadBtn.setAttribute('download', `edition-${roll.toLowerCase()}.html`);

  inspector.innerHTML = '<p class="muted">制版中…</p>';
  checksEl.innerHTML = '<li class="pass"><span class="mark">…</span>正在运行读表校验</li>';

  try {
    const [sourceRes, verifyRes] = await Promise.all([
      fetch(`/api/source?roll=${roll}`),
      fetch(`/api/verify?roll=${roll}`),
    ]);
    if (!sourceRes.ok) throw new Error(`源数据读取失败 ${sourceRes.status}`);
    const sourceHtml = await sourceRes.text();
    const report = await verifyRes.json();

    const source = loadSource(sourceHtml);
    const plan = buildPlan(source);
    const tableHtml = renderTable(plan);
    const rowCount = plan.cabinets.reduce((n, c) => n + c.KR, 0);
    const physicalRows = plan.cabinets.reduce((n, c) => n + c.physicalRows, 0);
    const doc = renderEditionDocument({
      rollKey: roll,
      rollLabel: `${roll}卷`,
      tableHtml,
      scaleCount: plan.keepScales.length,
      rowCount,
    });
    const bytes = new TextEncoder().encode(doc).length;

    // Parse the emitted table back with the script-disabled reader model.
    const reader = readTable(findTables(parseHtml(tableHtml))[0]);
    const readerRows = reader.cabinets.reduce((n, c) => n + c.rows.length, 0);

    preview.innerHTML = tableHtml;
    const tableEl = preview.querySelector('table');

    // Flat anchor order matches document order of <tbody><td> emission.
    state.flatAnchors = [];
    for (const cab of plan.cabinets) {
      for (let i = 0; i < cab.KR; i += 1) {
        for (let j = 0; j < cab.KC; j += 1) {
          const a = cab.anchorAt[i][j];
          if (a) state.flatAnchors.push({ cab, anchor: a });
        }
      }
    }
    const tdEls = [...tableEl.querySelectorAll('tbody td')];
    if (tdEls.length !== state.flatAnchors.length) {
      console.warn('锚点数与 td 数不一致', tdEls.length, state.flatAnchors.length);
    }
    state.tdEls = tdEls;
    state.tableEl = tableEl;
    state.selectedTd = null;
    inspector.innerHTML = '<p class="muted">点击左侧表格中的任意格签（含斜纹留空格），这里显示柜名、排头、刻度、合并范围与覆盖它的原字模。</p>';

    renderChips({ roll, plan, rowCount, physicalRows, bytes, report, readerRows });
    renderChecks(report);
  } catch (err) {
    chipsEl.innerHTML = '';
    chipsEl.appendChild(chip(`制版失败：${esc(err.message)}`, false));
    checksEl.innerHTML = '';
    inspector.innerHTML = `<p style="color:var(--bad)">${esc(err.message)}</p>`;
  }
}

function renderChips({ roll, plan, rowCount, physicalRows, bytes, report, readerRows }) {
  chipsEl.innerHTML = '';
  const scaleTotal = plan.cabinets[0].physicalScales;
  const removedRows = physicalRows - rowCount;
  const blankAnchors = plan.cabinets.reduce((n, c) => n + c.anchors.filter((a) => a.mold.ed === 'desk').length, 0);
  chipsEl.append(
    chip(`卷别 <b>${roll}</b> · 六柜整册`),
    chip(`公开刻度 <b>${plan.keepScales.length}/${scaleTotal}</b>（撤 ${scaleTotal - plan.keepScales.length} 个内校刻度）`),
    chip(`公开排 <b>${rowCount}/${physicalRows}</b>（撤 ${removedRows} 条内校排）`),
    chip(`静态册 <b>${bytes}</b> B / 10240 B`, bytes <= 10240),
    chip(`读表展开 <b>${readerRows}</b> 排 × ${plan.keepScales.length} 刻度`, true),
    chip(`内校占位合并格 <b>${blankAnchors}</b>（成品留空）`),
    chip(report.ok ? '校验 <b>全部通过</b>' : '校验 <b>存在失败</b>', report.ok),
  );
}

function renderChecks(report) {
  checksEl.innerHTML = '';
  for (const c of report.checks ?? []) {
    const li = document.createElement('li');
    li.className = c.ok ? 'pass' : 'fail';
    li.innerHTML = `<span class="mark">${c.ok ? '✓' : '✗'}</span><span>${esc(c.name)}${c.detail ? `<span class="detail">${esc(c.detail)}</span>` : ''}</span>`;
    checksEl.appendChild(li);
  }
}

preview.addEventListener('click', (e) => {
  const td = e.target.closest('td');
  if (!td || !state.tableEl || !state.tableEl.contains(td)) return;
  const idx = state.tdEls.indexOf(td);
  const item = state.flatAnchors[idx];
  if (!item) return;
  if (state.selectedTd) state.selectedTd.classList.remove('is-selected');
  td.classList.add('is-selected');
  state.selectedTd = td;
  showInspector(item);
});

function showInspector({ cab, anchor }) {
  const m = anchor.mold;
  const rowHeads = [];
  for (let i = anchor.ri; i < anchor.ri + anchor.rowspan; i += 1) rowHeads.push(cab.keepRows[i].name);
  const scaleNames = [];
  for (let j = anchor.ci; j < anchor.ci + anchor.colspan; j += 1) scaleNames.push(cab.keepScales[j].name);
  const isPublicMold = m.ed === 'open';
  inspector.innerHTML = `
    <dl>
      <dt>柜名</dt><dd>${esc(cab.name)}</dd>
      <dt>排头范围</dt><dd>${rowHeads.map(esc).join('、')}</dd>
      <dt>刻度范围</dt><dd>${scaleNames.map(esc).join('、')}</dd>
      <dt>缩减后合并</dt><dd>colspan=${anchor.colspan} × rowspan=${anchor.rowspan}</dd>
      <dt>原字模号</dt><dd>${isPublicMold ? esc(m.owner) : `<span style="color:var(--bad)">${esc(m.owner)}（内校，不发行）</span>`}</dd>
      <dt>字模字样</dt><dd>${isPublicMold ? esc(m.text) : `<span style="color:var(--bad)">${esc(m.text)}（内校正文，不发行）</span>`}</dd>
    </dl>
    <div class="verdict ${isPublicMold ? 'public' : 'private'}">
      ${isPublicMold
        ? '公开字模：该合并格以 data-owner 与字样写入静态册，禁脚本读表端可直接读到。'
        : '内校字模覆盖位：成品仅保留同形状的空合并格（无号、无字），内校信息不随文件流出。'}
    </div>`;
}

document.querySelectorAll('.roll-btn').forEach((btn) => {
  btn.addEventListener('click', () => loadRoll(btn.dataset.roll));
});
$('#rerunBtn').addEventListener('click', () => loadRoll(state.roll));

const startRoll = new URLSearchParams(location.search).get('roll') === 'B' ? 'B' : 'A';
loadRoll(startRoll);
