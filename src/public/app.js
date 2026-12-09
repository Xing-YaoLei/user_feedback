'use strict';
/*
 * 浏览器看样台主控。
 * 流程：选作业 -> 冷开读取取景单 -> 按格依次只取相交底片（去重复用）->
 *       纯像素合成 -> 屏幕取景（与成片同一缓冲，保证所见即所导出）->
 *       导出原尺寸 PNG。
 * 原件读取全部带 X-Replay-Session，服务器据此统计未压缩响应体字节。
 *
 * 整个主控包在 IIFE 内，避免与 src/lib/*.js 的全局词法声明（engine/png）冲突。
 */
(() => {
const engine = globalThis.LightTableEngine;
const pngEncoder = globalThis.LightTablePNG;

const state = {
  rolls: [],
  rollName: null,
  manifest: null,
  plan: null,          // planColdReads 结果
  cache: new Map(),    // 资源地址 -> Uint8Array
  frames: [],          // 每格 { gray, width, height, hash, edition, crop }
  session: 'sess-' + Math.random().toString(36).slice(2),
  activeView: 0,
};

const $ = (sel) => document.querySelector(sel);
const els = {
  rollSelect: $('#rollSelect'),
  loadBtn: $('#loadBtn'),
  runBtn: $('#runBtn'),
  exportAll: $('#exportAll'),
  status: $('#status'),
  meter: $('#meter'),
  filmstrip: $('#filmstrip'),
  stage: $('#stage'),
  canvas: $('#frameCanvas'),
  meta: $('#frameMeta'),
  budgetBar: $('#budgetBar'),
};

function setStatus(text, kind = 'info') {
  els.status.textContent = text;
  els.status.className = 'status ' + kind;
}

async function getJSON(url) {
  const res = await fetch(url, { headers: { 'X-Replay-Session': state.session } });
  if (!res.ok) throw new Error(url + ' -> ' + res.status);
  return res.json();
}

async function getBytes(url) {
  const res = await fetch(url, { headers: { 'X-Replay-Session': state.session }, cache: 'no-store' });
  if (!res.ok) throw new Error(url + ' -> ' + res.status);
  return new Uint8Array(await res.arrayBuffer());
}

async function refreshMeter() {
  const m = await getJSON('/api/meters');
  const limit = m.limit || 56 * 1024;
  const pct = Math.min(100, Math.round((m.bytes / limit) * 100));
  els.meter.textContent = `冷开读取 ${m.bytes} B（${(m.bytes / 1024).toFixed(2)} KiB）/ 上限 56 KiB · ${m.reads} 次响应`;
  els.budgetBar.style.width = pct + '%';
  els.budgetBar.className = 'bar ' + (m.bytes > limit ? 'over' : m.bytes > limit * 0.85 ? 'warn' : 'ok');
  return m;
}

async function listRolls() {
  state.rolls = await getJSON('/api/rolls');
  els.rollSelect.innerHTML = '';
  for (const roll of state.rolls) {
    const opt = document.createElement('option');
    opt.value = roll.name;
    opt.textContent = `${roll.name}（${roll.tiles} 片位 · ${roll.views.length} 格）`;
    els.rollSelect.appendChild(opt);
  }
}

async function resetSession() {
  await fetch('/api/reset', { method: 'POST', headers: { 'X-Replay-Session': state.session } });
  state.cache.clear();
  state.frames = [];
}

async function loadRoll() {
  const name = els.rollSelect.value;
  if (!name) return;
  await resetSession();
  state.rollName = name;
  setStatus('正在冷开读取取景单…');
  state.manifest = await getJSON(`/api/roll/${encodeURIComponent(name)}/input.json`);
  state.plan = engine.planColdReads(state.manifest);
  state.frames = [];
  renderFilmstripPlaceholders();
  await refreshMeter();
  setStatus(`已载入 ${name}：${state.manifest.tiles.length} 个片位，${state.manifest.views.length} 格；冷开读取计划含 ${state.plan.resources.length} 个去重底片。`, 'ok');
}

function renderFilmstripPlaceholders() {
  els.filmstrip.innerHTML = '';
  state.manifest.views.forEach((view, i) => {
    const btn = document.createElement('button');
    btn.className = 'frame-thumb pending';
    btn.dataset.index = String(i);
    btn.innerHTML = `<span class="ph">格 ${i + 1}</span><span class="ed">edition ${view.edition}</span>`;
    btn.addEventListener('click', () => showFrame(i));
    els.filmstrip.appendChild(btn);
  });
}

/**
 * 一次冷开走完四格：按 planColdReads 的 newPerView 顺序，每格只新发本格首次
 * 用到的资源请求，历史资源走内存缓存（不产生响应体、不计字节）。
 */
async function runAll() {
  if (!state.manifest) {
    setStatus('请先选择并载入作业。', 'err');
    return;
  }
  els.runBtn.disabled = true;
  try {
    for (let i = 0; i < state.manifest.views.length; i++) {
      setStatus(`冷开第 ${i + 1} 格：读取 ${state.plan.newPerView[i].length} 个新底片…`);
      for (const resource of state.plan.newPerView[i]) {
        if (!state.cache.has(resource)) {
          const bytes = await getBytes(`/api/roll/${encodeURIComponent(state.rollName)}/${resource}`);
          state.cache.set(resource, bytes);
        }
      }
      await composeFrame(i);
      await refreshMeter();
      markThumb(i);
    }
    const m = await refreshMeter();
    const ok = m.bytes <= m.limit;
    setStatus(ok
      ? `四格全部完成，冷开未压缩响应体合计 ${m.bytes} B，未超过 56 KiB（57344 B）。`
      : `冷开读取 ${m.bytes} B 超出 56 KiB 上限！`, ok ? 'ok' : 'err');
    showFrame(0);
  } catch (err) {
    setStatus('运行失败：' + err.message, 'err');
    console.error(err);
  } finally {
    els.runBtn.disabled = false;
  }
}

async function composeFrame(i) {
  const manifest = state.manifest;
  const view = manifest.views[i];
  const edition = view.edition | 0;
  const local = new Map();
  for (const resource of state.plan.perView[i]) {
    const bytes = state.cache.get(resource);
    if (!bytes) throw new Error('缺少已缓存资源：' + resource);
    local.set(resource, bytes);
  }
  const roll = engine.composeRoll(manifest, local, edition);
  const gray = engine.cropView(roll, view.crop);
  const hash = await engine.sha256Gray(gray, crypto.subtle);
  state.frames[i] = {
    gray,
    width: view.crop[2],
    height: view.crop[3],
    hash,
    edition,
    crop: view.crop,
  };
}

function markThumb(i) {
  const btn = els.filmstrip.querySelector(`.frame-thumb[data-index="${i}"]`);
  if (!btn) return;
  const f = state.frames[i];
  btn.classList.remove('pending');
  btn.classList.add('ready');
  const dataUrl = previewDataURL(f);
  btn.innerHTML = `<img src="${dataUrl}" alt="格 ${i + 1} 预览"><span class="ed">格${i + 1} · ed${f.edition}</span>`;
}

// 缩略图同步预览：用 canvas 直接画灰度，避免为缩略图再走一次异步 PNG 编码
function previewDataURL(f) {
  const c = document.createElement('canvas');
  c.width = f.width;
  c.height = f.height;
  const ctx = c.getContext('2d');
  const rgba = engine.grayToRGBA(f.gray);
  ctx.putImageData(new ImageData(rgba, f.width, f.height), 0, 0);
  // 转 dataURL 供缩略图 img 使用
  const dataUrl = c.toDataURL('image/png');
  return dataUrl;
}

function showFrame(i) {
  const f = state.frames[i];
  state.activeView = i;
  document.querySelectorAll('.frame-thumb').forEach((b) => b.classList.toggle('active', Number(b.dataset.index) === i));
  if (!f) {
    els.meta.textContent = '该格尚未合成。';
    return;
  }
  const ctx = els.canvas.getContext('2d');
  els.canvas.width = f.width;
  els.canvas.height = f.height;
  const rgba = engine.grayToRGBA(f.gray);
  ctx.putImageData(new ImageData(rgba, f.width, f.height), 0, 0);
  els.meta.innerHTML =
    `第 ${i + 1} 格 · edition=${f.edition} · 原尺寸 <code>${f.width}×${f.height}</code> · ` +
    `裁剪 <code>[${f.crop.join(', ')}]</code><br>灰度 SHA-256：<code>${f.hash}</code>`;
}

async function exportFrame(i) {
  const f = state.frames[i];
  if (!f) return;
  const bytes = await pngEncoder.encodePNG(f.gray, f.width, f.height);
  const blob = new Blob([bytes], { type: 'image/png' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `${state.rollName}-frame-${String(i + 1).padStart(2, '0')}.png`;
  a.click();
  URL.revokeObjectURL(a.href);
}

async function exportAllFrames() {
  if (state.frames.length === 0) {
    setStatus('没有可导出的格子，请先冷开走四格。', 'err');
    return;
  }
  for (let i = 0; i < state.frames.length; i++) {
    if (state.frames[i]) await exportFrame(i);
  }
  setStatus(`已导出 ${state.frames.filter(Boolean).length} 张原尺寸 PNG。`, 'ok');
}

async function main() {
  await listRolls();
  await refreshMeter();
  els.loadBtn.addEventListener('click', loadRoll);
  els.runBtn.addEventListener('click', runAll);
  els.exportAll.addEventListener('click', exportAllFrames);
  $('#exportOne').addEventListener('click', () => exportFrame(state.activeView));
  setStatus('就绪：选择一卷作业并载入。');
}

document.addEventListener('DOMContentLoaded', main);
})();
