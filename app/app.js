// Browser scheduling console: cold-start a roll, meter source bytes, render.
"use strict";

const BUDGET_BYTES = 7 * 1024; // 7 KiB cap on total uncompressed source body

async function runRoll(baseUrl, label) {
  const client = new SourceClient(baseUrl);
  const catalog = await client.getJson("input.json");
  const needed = engine.campaignsForWindows(catalog);
  const plansByPath = {};
  for (const campaign of needed) {
    plansByPath[campaign.path] = await client.getJson(campaign.path);
  }
  const run = engine.buildRun(catalog, plansByPath);
  return {
    label,
    baseUrl,
    catalog,
    reads: client.files,
    totalBytes: client.bytes,
    readCount: client.reads,
    withinBudget: client.bytes <= BUDGET_BYTES,
    result: run.result,
  };
}

function esc(s) {
  return String(s).replace(/[&<>"']/g, (ch) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
}

function cameraOf(code) {
  return code.split(".")[0];
}

function renderRoll(report, anchor) {
  const over = report.totalBytes > BUDGET_BYTES;
  const pairCounts = report.result.map((w) => w.pairs.length);
  const totalPairs = pairCounts.reduce((a, b) => a + b, 0);
  const totalCalls = report.result.reduce((a, w) => a + w.calls.length, 0);

  const head = document.createElement("section");
  head.className = "roll";
  head.innerHTML = `
    <h2>${esc(report.label)}</h2>
    <p class="meta">
      源站 <code>${esc(report.baseUrl)}</code> ·
      冷启动读取 <b class="${over ? "bad" : "good"}">${report.totalBytes} B</b>
      / 上限 ${BUDGET_BYTES} B（7 KiB）·
      ${report.readCount} 次原件响应（input.json + ${report.readCount - 1} 份计划）·
      额度${report.withinBudget ? "内" : "超限"}
    </p>
    <p class="meta">
      科学机 <code>${esc(report.catalog.science)}</code> ·
      参考机 <code>${esc(report.catalog.reference)}</code> ·
      三窗执行项 ${totalCalls} 条 ·
      同刻配对 <b class="${totalPairs ? "good" : "warn"}">${totalPairs}</b> 对
      （${pairCounts.join("、")}）
    </p>
    <details><summary>读取明细（按响应计字节）</summary>
      <table class="reads"><thead><tr><th>原件</th><th>未压缩字节</th></tr></thead>
      <tbody>${report.reads.map((f) => `<tr><td>${esc(f.path)}</td><td>${f.bytes}</td></tr>`).join("")}
      <tr class="sum"><td>合计</td><td>${report.totalBytes}</td></tr></tbody></table>
    </details>`;
  anchor.appendChild(head);

  report.result.forEach((win, i) => {
    const card = document.createElement("section");
    card.className = "window";
    card.innerHTML = `<h3>时窗 ${i + 1} · UTC [${win.window[0]}, ${win.window[1]})</h3>`;

    const callTable = [`<table><thead><tr>
        <th>实际UTC分钟</th><th>规则代号</th><th>原UTC分钟</th><th>刻度</th><th>相机</th><th>状态</th>
      </tr></thead><tbody>`];
    for (const c of win.calls) {
      const moved = c[0] !== c[2];
      callTable.push(`<tr${moved ? ' class="moved"' : ""}>
        <td>${c[0]}</td><td>${esc(c[1])}</td><td>${c[2]}</td><td>${c[3]}</td>
        <td>${esc(cameraOf(c[1]))}</td>
        <td>${moved ? "跨窗/改期移入" : "原场次"}</td></tr>`);
    }
    callTable.push("</tbody></table>");

    const pairTable = [`<table><thead><tr>
        <th>实际UTC分钟</th><th>科学机代号</th><th>科学机原分钟</th>
        <th>参考机代号</th><th>参考机原分钟</th>
      </tr></thead><tbody>`];
    if (win.pairs.length === 0) {
      pairTable.push('<tr><td colspan="5" class="empty">本窗无同刻配对</td></tr>');
    } else {
      for (const p of win.pairs) {
        pairTable.push(`<tr class="pair"><td>${p[0]}</td><td>${esc(p[1])}</td>
          <td>${p[2]}</td><td>${esc(p[3])}</td><td>${p[4]}</td></tr>`);
      }
    }
    pairTable.push("</tbody></table>");

    card.innerHTML += `<div class="grid">
      <div><h4>执行单 calls（${win.calls.length}）</h4>${callTable.join("")}</div>
      <div><h4>同刻配对 pairs（${win.pairs.length}）</h4>${pairTable.join("")}</div>
    </div>`;
    anchor.appendChild(card);
  });

  const exportWrap = document.createElement("div");
  exportWrap.className = "exports";
  const receipt = {
    label: report.label,
    source: report.baseUrl,
    science: report.catalog.science,
    reference: report.catalog.reference,
    budgetBytes: BUDGET_BYTES,
    sourceBytesRead: report.totalBytes,
    reads: report.reads,
    result: report.result.map((w) => ({ window: w.window, calls: w.calls, pairs: w.pairs })),
  };
  const blob = new Blob([JSON.stringify(receipt, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  exportWrap.innerHTML = `<a class="btn" href="${url}" download="receipt-${esc(report.label)}.json">导出 ${esc(report.label)} 执行单与配对表（JSON）</a>`;
  anchor.appendChild(exportWrap);
}

async function main() {
  const out = document.getElementById("output");
  const status = document.getElementById("status");
  const rollA = document.getElementById("rollA").value.replace(/\/+$/, "");
  const rollB = document.getElementById("rollB").value.replace(/\/+$/, "");
  out.innerHTML = "";
  status.textContent = "冷启动中：逐份读取原件并计量未压缩正文…";

  try {
    const reportA = await runRoll(rollA, "A卷");
    renderRoll(reportA, out);
    const reportB = await runRoll(rollB, "B卷");
    renderRoll(reportB, out);
    const ok = reportA.withinBudget && reportB.withinBudget;
    status.innerHTML = `完成。A卷 ${reportA.totalBytes} B、B卷 ${reportB.totalBytes} B，均${ok ? "在 7 KiB 额度内" : "<b>超出额度</b>"}。`;
    status.className = ok ? "good" : "bad";
  } catch (err) {
    status.textContent = "作业失败：" + err.message;
    status.className = "bad";
  }
}

document.getElementById("go").addEventListener("click", main);
window.addEventListener("DOMContentLoaded", main);
