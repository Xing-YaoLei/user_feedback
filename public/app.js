/*
 * 浏览器读片台主控：
 *  - 通过同源原件口冷开 input.json 与各盘，逐次响应计入服务端计量；
 *  - 盘字节用 Web Crypto 计算 SHA-256，与目录登记指纹比对，不符即判旧块、不参与接片；
 *  - 复用 lib/solver.js 的 GF(2) 消元逐带复原 甲/乙/丙，按条带次序拼整幅面阵；
 *  - 用 lib/png.js 渲染灰度片，并支持导出无文件头的连续原始字节。
 */
'use strict';
const S = window.DarkField;
const PNG = window.DarkFieldPNG;

const state = {
  roll: null,
  catalog: null,
  session: crypto.randomUUID(),
  frame: null,          // Uint8Array 整幅原始面阵
  frameSha: null,
  report: null,
  stoppedAt: null,
  logs: [],
  dataPrefix: '/data',  // 由 /config 告知，兼容 --data 自定义数据根
};

const $ = (id) => document.getElementById(id);
const dataBase = () => state.dataPrefix + '/' + encodeURIComponent(state.roll);

async function sha256Hex(bytes) {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// 冷开一个原件：响应即计量（服务端 no-store），返回 ArrayBuffer。
async function coldFetch(relPath) {
  const res = await fetch(dataBase() + '/' + relPath, {
    cache: 'no-store',
    headers: { 'X-Replay-Session': state.session },
  });
  if (!res.ok) throw new Error('原件口返回 ' + res.status + '：' + relPath);
  return res.arrayBuffer();
}

async function getMeters() {
  const res = await fetch('/meters', { headers: { 'X-Replay-Session': state.session }, cache: 'no-store' });
  return res.json();
}

async function resetMeter() {
  await fetch('/reset', { method: 'POST', headers: { 'X-Replay-Session': state.session } });
  state.session = crypto.randomUUID();
  state.logs = [];
}

async function loadRolls() {
  // 卷目与原件口挂载点来自服务端（避免在浏览器里猜目录，兼容自定义 --data 根）。
  const cfg = await (await fetch('/config', { cache: 'no-store' })).json();
  state.dataPrefix = cfg.dataPrefix;
  const res = await fetch('/rolls', { cache: 'no-store' });
  const rolls = await res.json();
  const sel = $('rollSelect');
  sel.innerHTML = '';
  for (const r of rolls) {
    const opt = document.createElement('option');
    opt.value = r; opt.textContent = r + ' 卷';
    sel.appendChild(opt);
  }
  state.roll = sel.value;
  sel.addEventListener('change', () => { state.roll = sel.value; });
}

function maskLabel(mask) {
  const names = [];
  if (mask & 1) names.push('甲');
  if (mask & 2) names.push('乙');
  if (mask & 4) names.push('丙');
  return mask + '（' + names.join('⊕') + '）';
}

async function run() {
  $('runBtn').disabled = true;
  try {
    await resetMeter();
    state.frame = null; state.frameSha = null; state.report = null; state.stoppedAt = null;
    $('stripes').innerHTML = '<p class="muted">正在冷开盘目…</p>';

    const inputBuf = await coldFetch('input.json');
    state.logs.push({ path: state.roll + '/input.json', bytes: inputBuf.byteLength, note: '卷目录' });
    state.catalog = JSON.parse(new TextDecoder().decode(inputBuf));

    // reader：读盘 → 验指纹 → 旧块返回 null（同样已产生读取量）。
    const reader = async (plate) => {
      const buf = await coldFetch(plate.path);
      const bytes = new Uint8Array(buf);
      const sha = await sha256Hex(bytes);
      const ok = sha === plate.sha;
      state.logs.push({
        path: state.roll + '/' + plate.path, bytes: bytes.length,
        note: ok ? 'mask ' + plate.mask + ' 本场指纹符合' : '旧块：实际 ' + sha.slice(0, 12) + '… ≠ 目录 ' + plate.sha.slice(0, 12) + '…',
      });
      return ok ? bytes : null;
    };

    const result = await S.reconstruct(state.catalog, reader);
    state.report = result.report;
    state.stoppedAt = result.stoppedAt;
    if (result.stoppedAt === null) {
      state.frame = result.frame;
      state.frameSha = await sha256Hex(result.frame);
    }
    render();
  } catch (err) {
    $('stripes').innerHTML = '<p class="bad">接片失败：' + String(err.message || err) + '</p>';
  } finally {
    $('runBtn').disabled = false;
  }
}

function statusTag(entry) {
  const map = {
    valid: ['valid', '有效·已用'],
    missing: ['missing', '缺盘'],
    stale: ['stale', '旧块'],
    unread: ['unread', '未读'],
    pending: ['unread', '未读'],
  };
  let [cls, text] = map[entry.status] || ['unread', entry.status];
  if (entry.status === 'valid' && !entry.used) { cls = 'used'; text = '有效·未用'; }
  return '<span class="tag ' + cls + '">' + text + '</span>';
}

function render() {
  const cat = state.catalog;
  const rows = [];
  for (const r of state.report) {
    const stopped = r.index === state.stoppedAt;
    rows.push('<div class="stripe' + (stopped ? ' stop' : '') + '">');
    rows.push('<h3>第 ' + r.index + ' 带（0 基序号）' +
      (r.complete ? '<span class="tag valid">秩 ' + r.rank + '，已复原甲/乙/丙</span>'
                  : '<span class="tag stale">秩 ' + r.rank + '，无法唯一确定，接片在此中止</span>') + '</h3>');
    rows.push('<table class="grid"><tr><th>盘路径</th><th>换槽 mask</th><th>目录 available</th><th>本场判定</th></tr>');
    for (const e of r.plates) {
      rows.push('<tr><td class="path"><code>' + e.path + '</code></td>' +
        '<td>' + maskLabel(e.mask) + '</td>' +
        '<td>' + (e.available ? 'true' : '<b>false</b>') + '</td>' +
        '<td>' + statusTag(e) + '</td></tr>');
    }
    rows.push('</table></div>');
  }
  $('stripes').innerHTML = rows.join('');

  // 计量卡
  getMeters().then((m) => {
    $('mReads').textContent = m.reads + ' 次';
    $('mBytes').innerHTML = m.bytes + ' B' + (m.overQuota ? ' <span class="bad">已超额</span>' : '');
    $('mQuota').textContent = m.bytes + ' / ' + m.quotaBytes + ' B（余 ' + m.remaining + '）';
    const pct = Math.min(100, 100 * m.bytes / m.quotaBytes);
    const fill = $('quotaFill');
    fill.style.width = pct + '%';
    fill.className = 'quota-fill' + (m.overQuota ? ' over' : pct > 90 ? ' near' : '');
    $('log').textContent = state.logs.map((l) =>
      l.bytes + ' B  ' + l.path + '  — ' + l.note).join('\n') || '（空）';
  });

  if (state.stoppedAt === null && state.frame) {
    const g = S.frameGeometry(cat);
    $('mStatus').innerHTML = '<span class="ok">18 带全部接片完成</span>';
    $('mFrame').textContent = g.width + ' × ' + g.height + '，' + g.bytes + ' B';
    $('mSha').textContent = state.frameSha;
    const png = PNG.encodeGray(state.frame, g.width, g.height);
    const blob = new Blob([png], { type: 'image/png' });
    const url = URL.createObjectURL(blob);
    $('frameFigure').innerHTML = '<img alt="复原整幅灰度片" src="' + url + '">' +
      '<figcaption>整幅 8 位灰度片 ' + g.width + '×' + g.height + '（与曝光同序，连续字节按 width 逐行）</figcaption>';
    $('exportRaw').disabled = false;
    $('exportPng').disabled = false;
  } else {
    $('mStatus').innerHTML = '<span class="bad">在第 ' + state.stoppedAt + ' 带中止（0 基），无整幅面阵</span>';
    $('mFrame').textContent = '未产出';
    $('mSha').textContent = 'null';
    $('frameFigure').innerHTML = '<div class="bad">有效片不足以唯一确定整幅暗场，按约定不输出画面。</div>';
    $('exportRaw').disabled = true;
    $('exportPng').disabled = true;
  }
}

function download(bytes, name, mime) {
  const blob = new Blob([bytes], { type: mime });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
}

$('runBtn').addEventListener('click', run);
$('resetBtn').addEventListener('click', async () => {
  await resetMeter();
  $('mReads').textContent = '—'; $('mBytes').textContent = '—'; $('mQuota').textContent = '—';
  $('quotaFill').style.width = '0%'; $('log').textContent = '（空）';
});
$('exportRaw').addEventListener('click', () => {
  if (state.frame) download(state.frame, state.roll + '-frame.raw', 'application/octet-stream');
});
$('exportPng').addEventListener('click', () => {
  if (state.frame) {
    const g = S.frameGeometry(state.catalog);
    download(PNG.encodeGray(state.frame, g.width, g.height), state.roll + '-frame.png', 'image/png');
  }
});

loadRolls().then(() => {
  // 支持 ?roll=A&autorun=1 直达并自动冷开接片，便于复现与无头浏览器核验。
  const q = new URLSearchParams(location.search);
  const want = q.get('roll');
  if (want && [...$('rollSelect').options].some((o) => o.value === want)) {
    $('rollSelect').value = want;
    state.roll = want;
  }
  if (q.get('autorun') === '1') return run();
}).catch((e) => { $('stripes').innerHTML = '<p class="bad">卷目加载失败：' + e + '</p>'; });
