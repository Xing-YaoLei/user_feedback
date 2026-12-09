// Standalone edition document shell. Pure string function so the Node build,
// the HTTP route and the browser workbench emit byte-identical files.
// Kept deliberately compact: the six-cabinet table itself is ~8 KiB and the
// whole UTF-8 document must stay within 10 KiB.

export const EDITION_CSS =
  'body{font:14px/1.55 system-ui,"Songti SC","SimSun",serif;margin:0;background:#f7f5ef;color:#20302d}' +
  'main{max-width:1160px;margin:auto;padding:14px 12px 26px}' +
  'h1{font-size:18px;margin:0 0 6px;color:#1e4a45}' +
  'p{font-size:12px;color:#4c5d59;margin:0 0 10px;line-height:1.65}' +
  'table{border-collapse:collapse;width:100%;background:#fff}' +
  'th,td{border:1px solid #9fada8;padding:2px 3px;font-size:12px;text-align:center;vertical-align:middle;word-break:break-all}' +
  'thead th{background:#2e504c;color:#fff}' +
  'tbody th[scope=row]{background:#e6ebe8}' +
  'td[data-owner]{font-family:ui-monospace,Menlo,monospace;font-size:11.5px}' +
  'td:empty{background:repeating-linear-gradient(45deg,#f1ede2,#f1ede2 4px,#e7e1d2 4px,#e7e1d2 8px)}' +
  '.foot{margin-top:10px}';

export function renderEditionDocument({ rollKey, rollLabel, tableHtml, scaleCount, rowCount }) {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>铸字柜公开格签册 ${rollLabel}</title>
<style>${EDITION_CSS}</style>
</head>
<body>
<main>
<h1>铸字柜格签制版 · 公开格册（${rollLabel}）</h1>
<p>六柜整册：公开刻度 ${scaleCount} 列、公开排 ${rowCount} 排。离线静态表按<b>柜名</b>（tbody 的 aria-label）→<b>排头</b>（行首 th[scope=row]）→<b>刻度</b>（列头 th[scope=col]）逐格查对；合并格归属于覆盖它的原字模，data-owner 为原字模号、格内文字为字模字样；内校字模覆盖的位置留空（斜纹底）。</p>
${tableHtml}
<p class="foot">格签制版页依随题原格册 sample/${rollKey.toLowerCase()}/casting.html 发行；已剔除内校字模号、字模正文与撤下表头，断网可开、禁用脚本可读。</p>
</main>
</body>
</html>
`;
}
