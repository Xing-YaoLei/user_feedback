"use strict";

/* 校读页交互：冷开取卷、按 alphabet 剪枝读取、引擎登记、真实浏览器选区。 */

const SESSION = "proof-" + Date.now() + "-" + Math.random().toString(36).slice(2);
const BUDGET = 13 * 1024; // 13 KiB
const PIECE_COLORS = ["#e9e2d0", "#dde6ef", "#e3ddf0", "#dcefe1", "#f4e0dd", "#e6eee2"];

const state = {
  roll: "A",
  input: null,
  results: null,          // 每个检字串一组 [lineId,start,end,text]
  eligible: [],
  skipped: [],
  shardRows: new Map(),   // path -> 原始行数组（已读取的 shard）
  pieceRanges: new Map(), // lineId -> 各片 UTF-16 区间 [{start,end,el}]
  lineEls: new Map(),     // lineId -> 行容器
  activeQuery: 0,
};

const $ = (id) => document.getElementById(id);

function apiUrl(endpoint, params) {
  const u = new URL(endpoint, window.location.href);
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  return u;
}

async function apiFetch(u, options) {
  const res = await fetch(u, Object.assign({
    headers: { "X-Replay-Session": SESSION },
  }, options || {}));
  if (!res.ok) throw new Error("HTTP " + res.status + " " + res.url);
  return res;
}

async function getJson(u) {
  return (await apiFetch(u)).json();
}

async function refreshMeters() {
  const m = await getJson(apiUrl("/api/meters", {}));
  $("mReads").textContent = m.reads;
  $("mBytes").textContent = m.bytes;
  const line = $("budgetLine");
  if (m.bytes <= BUDGET) {
    line.textContent = "预算内：" + (BUDGET - m.bytes) + " B 余量（" + (m.bytes / 1024).toFixed(2) + " / 13 KiB）";
    line.className = "budget ok";
  } else {
    line.textContent = "超出预算 " + (m.bytes - BUDGET) + " B";
    line.className = "budget over";
  }
}

function setStatus(msg, isErr) {
  const el = $("status");
  el.textContent = msg;
  el.className = "status" + (isErr ? " err" : "");
}

// 计算每行各文字片在整行连读文本中的 UTF-16 区间。
function computePieceRanges(pieces) {
  const ranges = [];
  let cursor = 0;
  for (const piece of pieces) {
    ranges.push({ start: cursor, end: cursor + piece.length });
    cursor += piece.length;
  }
  return ranges;
}

function isCrossPiece(lineId, start, end) {
  const ranges = state.pieceRanges.get(lineId) || [];
  // 统计真正被命中覆盖内部（非仅边界相接）的文字片数。
  let touched = 0;
  for (const r of ranges) {
    if (r.start < end && r.end > start && Math.max(r.start, start) < Math.min(r.end, end)) touched += 1;
  }
  return touched > 1;
}

async function run() {
  state.roll = $("rollSelect").value;
  setStatus("冷开中…");
  $("exportBtn").disabled = true;
  await apiFetch(apiUrl("/api/reset", {}), { method: "POST" });

  state.input = await getJson(apiUrl("/api/input", { roll: state.roll }));
  state.shardRows.clear();

  const readShard = async (relPath) => {
    const rows = await getJson(apiUrl("/api/shard", { roll: state.roll, path: relPath }));
    state.shardRows.set(relPath, rows);
    return rows;
  };

  const out = await window.ProofEngine.scanRoll(state.input, readShard);
  state.results = out.results;
  state.eligible = out.eligibleShards;
  state.skipped = out.skippedShards;

  buildPageView();
  renderQueryTabs();
  selectQuery(0);
  $("exportBtn").disabled = false;
  setStatus("登记完成：读取 " + state.eligible.length + " 个 shard，跳过 " +
    state.skipped.length + " 个（alphabet 剪枝）。");
  await refreshMeters();
}

// 原排版视图：保留每个文字片（着色区分），仅渲染被读取 shard 的行（命中只可能在这些行）。
function buildPageView() {
  const page = $("pageView");
  page.textContent = "";
  state.lineEls.clear();
  state.pieceRanges.clear();

  for (const shardPath of state.eligible) {
    const rows = state.shardRows.get(shardPath) || [];
    for (const [lineId, pieces] of rows) {
      const line = document.createElement("div");
      line.className = "line";
      line.dataset.line = lineId;

      const idEl = document.createElement("span");
      idEl.className = "lineid";
      idEl.textContent = lineId;

      const textEl = document.createElement("span");
      textEl.className = "linetext";
      pieces.forEach((piece, i) => {
        const span = document.createElement("span");
        span.className = "piece";
        span.style.background = PIECE_COLORS[i % PIECE_COLORS.length];
        span.textContent = piece;
        textEl.appendChild(span);
      });

      line.appendChild(idEl);
      line.appendChild(textEl);
      page.appendChild(line);
      state.lineEls.set(lineId, textEl);
      state.pieceRanges.set(lineId, computePieceRanges(pieces));
    }
  }
}

function renderQueryTabs() {
  const ol = $("queryTabs");
  ol.textContent = "";
  state.input.queries.forEach((q, i) => {
    const li = document.createElement("li");
    li.dataset.index = String(i);
    li.textContent = q;
    const count = document.createElement("span");
    count.className = "count";
    count.textContent = "×" + state.results[i].length;
    li.appendChild(count);
    li.addEventListener("click", () => selectQuery(i));
    ol.appendChild(li);
  });
}

function selectQuery(i) {
  state.activeQuery = i;
  document.querySelectorAll("#queryTabs li").forEach((li) => {
    li.classList.toggle("active", Number(li.dataset.index) === i);
  });
  $("hitsTitle").textContent = "命中（按卷内顺序）— 检字串 " + state.input.queries[i];
  renderHitTable(state.results[i]);
}

function renderHitTable(hits) {
  const tbody = $("hitRows");
  tbody.textContent = "";
  $("emptyNote").hidden = hits.length > 0;
  hits.forEach((hit, idx) => {
    const [lineId, start, end, text] = hit;
    const tr = document.createElement("tr");
    tr.className = "hit";
    tr.dataset.index = String(idx);
    const cells = [
      String(idx + 1),
      lineId,
      String(start),
      String(end),
      text,
      isCrossPiece(lineId, start, end) ? "是" : "否",
    ];
    cells.forEach((c, ci) => {
      const td = document.createElement("td");
      td.textContent = c;
      if (ci === 4) td.className = "sel-text";
      if (ci === 5) td.className = isCrossPiece(lineId, start, end) ? "cross-yes" : "cross-no";
      tr.appendChild(td);
    });
    tr.addEventListener("click", () => selectHit(tr, hit));
    tbody.appendChild(tr);
  });
}

// 在行容器内按全局 UTF-16 偏移定位文本节点与局部偏移（可跨多个文字片 span）。
function locatePosition(root, target) {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let acc = 0;
  let node = walker.nextNode();
  while (node) {
    const len = node.data.length;
    if (target <= acc + len) return { node, offset: target - acc };
    acc += len;
    node = walker.nextNode();
  }
  throw new Error("offset " + target + " 超出本行文本");
}

function clearFlash() {
  document.querySelectorAll("mark.flash").forEach((m) => {
    const parent = m.parentNode;
    while (m.firstChild) parent.insertBefore(m.firstChild, m);
    parent.removeChild(m);
    parent.normalize();
  });
}

function selectHit(tr, hit) {
  const [lineId, start, end, text] = hit;
  document.querySelectorAll("tr.hit.active").forEach((r) => r.classList.remove("active"));
  tr.classList.add("active");

  const root = state.lineEls.get(lineId);
  if (!root) throw new Error("行未渲染：" + lineId);
  root.scrollIntoView({ block: "center", behavior: "smooth" });

  const s = locatePosition(root, start);
  const e = locatePosition(root, end);
  const range = document.createRange();
  range.setStart(s.node, s.offset);
  range.setEnd(e.node, e.offset);

  const sel = window.getSelection();
  sel.removeAllRanges();
  sel.addRange(range);

  clearFlash();
  const selected = range.toString();
  $("selInfo").innerHTML = "";
  $("selInfo").append(
    "已选中行 ",
    bold(lineId),
    " UTF-16 [", bold(String(start)), ",", bold(String(end)), ") ，",
    isCrossPiece(lineId, start, end) ? "跨标色片，" : "",
    "浏览器真实选区文字：", bold(selected),
    "，与登记", selected === text ? "一致。" : "不一致（异常）。"
  );
}

function bold(s) {
  const b = document.createElement("b");
  b.textContent = s;
  return b;
}

function exportJson() {
  const payload = { result: state.results };
  const blob = new Blob([JSON.stringify(payload)], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = "receipt-" + state.roll + ".json";
  a.click();
  URL.revokeObjectURL(a.href);
}

$("rollSelect").value = new URLSearchParams(location.search).get("roll") || "A";
$("runBtn").addEventListener("click", run);
$("resetBtn").addEventListener("click", async () => {
  await apiFetch(apiUrl("/api/reset", {}), { method: "POST" });
  await refreshMeters();
  setStatus("计量已复位。");
});
$("exportBtn").addEventListener("click", exportJson);
refreshMeters();
