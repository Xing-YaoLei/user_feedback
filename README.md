# 两轮试印 · 新增/退出原稿位置核对页

试印员拿到的 A、B 两份**新版区段录制**只有一处不同（`B/input.json` 中 `e1/b4.js`
的中间嵌套区段命中次数由 `1` 改成 `0`），旧样机导出的 `record-A/added.json`、
`record-B/added.json` 以及两份 `retired.json` 却逐字节相同。本项目从空目录自建了一个
零第三方依赖的浏览器核对页：**不采信样机导出**，直接从录制 `input.json`、生成脚本
（`*.js`）和普通 SourceMap v3（`*.js.map`）重新核算，让接班人下载
**新增**与**退出**两份 `原文件@零基行.零基列` 的 UTF-8 JSON 清单，并逐位展示证据。

原随题回放包完整保留在 [`sample/`](sample/) 未改动；本应用代码在根目录与
`src/`、`public/`、`test/`、`tools/`。

## 实测结论（均由本仓库测试/浏览器冒烟实际测量）

| 卷 | 录制与数据 | 独立核算新增 | 独立核算退出 | 与随题样机记录核对 |
|---|---|---:|---:|---|
| A | 两轮 28 分件，ranges 全同设计 | **216** | **216** | 与 `sample/record-A/{added,retired}.json` 逐成员、逐顺序一致 |
| B | 仅 `e1/b4.js` 区段 `[64,879,1] → [64,879,0]` 一处不同 | **181** | **228** | 样机仍报 216/216：新增有 35 项 `plate-04.ts` 不再成立；退出多出 12 项 `plate-04.ts`（`@1.4 @2.4 @3.5 @4.4 @8.4 @9.5 @10.4 @11.4 @12.5 @13.4 @14.4 @15.5`） |

- A 卷冷开读取足迹：`input.json`（2036 B）+ 8 个含正命中区段的分件（`b1/b4/b7/b11`
  × 旧/新两轮，各读 script+map 两个响应体，共 16 个）= **19722 字节 / 17 次响应**，
  与 `sample/record-A/index.html` 抄录的“读取 19722 字节”吻合，且
  **19722 B = 19.26 KiB ≤ 21 KiB（21504 B）**。B 卷文件相同、足迹同为 19722 B。
- 其余 20 个分件的 ranges 只有全零外层区段，任何码元有效次数恒为 0，不可能录入位置，
  因此冷开时不读取其正文；页面④区仍逐件登记全部 28 个分件。
- 浏览器端到端冒烟（真实本机 Chrome + CDP，`tools/browser-smoke.mjs`）24 项断言全部通过，
  包括两个下载按钮落盘的 JSON 与核心核算逐字节一致。

## 快速开始

需要 Node.js ≥ 20（开发机实测 v26.8.1；**无第三方依赖，不需要 `npm install`**）。

```bash
npm start -- --port 4173
# 打开 http://127.0.0.1:4173/
#   点击「A 卷」「B 卷」开始核对；也可直接访问
#   http://127.0.0.1:4173/?roll=A
#   http://127.0.0.1:4173/?roll=B
#   http://127.0.0.1:4173/?roll=demo   # 自造同格式新试印夹具
```

页面操作：

1. **载入**：A/B 卷经本机 Node 回放服务器读取 `sample/A`、`sample/B`（带
   `X-Replay-Session` 冷开会话与字节计量，接口与 `sample/replay.py` 同构：
   `/meters`、`/reset`、`/wire`）；也可点「选择同格式新试印卷目录」或把目录拖入虚线区
   （含 `input.json`，文件仅在本机浏览器内读取）。
2. **核对**：概览卡显示 28 分件、源站实发字节与 21 KiB 预算条、旧/新轮命中数、
   新增/退出数；A/B 还会自动与 `record-A/B` 样机清单做集合比对，并把两卷录制的
   唯一 ranges 差异标红。
3. **下载**：「⬇ 下载新增（`<卷>.added.json`）」「⬇ 下载退出（`<卷>.retired.json`）」
   生成 UTF-8 JSON 字符串数组（字典序，与样机记录同序；成员按集合核对）。
   表格支持按位置/原文件筛选，每行可展开命中证据（轮次、分件、映射段生成列、
   段管理区间、命中码元偏移与最内层次数）；同一位置被多个分件/映射段命中时
   只占一行、证据合并展示（例如 `plate-01.ts@1.7` 同时来自 `e1/b1` 与 `e1/b7`
   的第二个 source）。
4. **证据表**：全部 28 个分件的 ranges、是否读取、带源映射段数、命中段数与录入清单。

### 测试

```bash
npm test          # 先重建 fixtures/demo 夹具，再运行 node:test 全套（24 个测试）
```

`npm test` 包含**真实断言**：VLQ/SourceMap 解码、UTF-16 与 😀 非基本平面行列对齐、
嵌套区段最内层覆盖、未映射（仅生成列）间隙、段内任一码元命中、跨构建去重；
用 `sample/A`、`sample/B` 真实数据断言 A 清单与样机记录逐顺序一致、B 为 181/228
且差异全在 `plate-04.ts`、A/B 唯一 ranges 差异可被 `diffManifests` 定位、
冷开足迹 19722 B ≤ 21 KiB；并启动真实 HTTP 服务器验证静态页、MIME、
会话计量/重置/`/wire`、目录穿越拒绝，以及经 HTTP 的完整冷开流程计量为 17 次/19722 B。

可选的真实浏览器冒烟（先在另一个终端启动 `npm start -- --port 4180`）：

```bash
npm run smoke     # 或 SMOKE_BASE=http://127.0.0.1:4180 node tools/browser-smoke.mjs
```

可选的随题原始回放包（与本应用互不依赖，`sample/` 原样保留）：

```bash
python3 sample/replay.py          # Python 3.9+，打印 http://127.0.0.1:<端口>/
```

## 核算规则（与 `sample/说明.md` 一致）

- `input.json` 的 `builds` 按**旧版、新版**排列；每个分件含 `script`、`map`、`ranges`，
  三元组 `[起点, 终点, 命中次数]` 的偏移是脚本文件开头起算的 **UTF-16 码元**数，
  左闭右开，换行占一个码元（故行首 `😀` 按两个码元参与列/偏移计算）。
- 嵌套 ranges：任一码元取包住它的**跨度最小（最内层）**区段的次数；区段之外计 0。
- SourceMap v3：每个带原位置的映射段管理
  `[本段生成列, 本行下一段生成列)`，行末止于该行 UTF-16 行长度（不含行尾换行）；
  只有生成列的段是未映射间隙，不产生原稿位置。
- 段管理区间内**任一**码元有效次数 `> 0`，即录入该段**起点**指向的
  `sources[src]@sourceLine.sourceColumn`（零基）。
- 每轮内部跨分件去重；`新增 = 新版集合 − 旧版集合`，`退出 = 旧版集合 − 新版集合`，
  结果再按位置字符串字典序输出。

## 目录结构

```
server.js                 # 零依赖 Node 服务器：页面/静态文件 + sample、fixtures 回放 + /meters 等
src/core.js               # 共享核算引擎（Node 测试与浏览器 <script type=module> 同一份）
public/index.html         # 核对页结构
public/styles.css         # 样式
public/app.js             # 页面交互、载入、渲染、下载
test/core.test.js         # 核心语义 + sample/A、sample/B 真实数据 + demo 夹具断言
test/server.test.js       # HTTP 服务器与计量接口、经 HTTP 冷开全流程断言
tools/make-fixture.mjs    # 生成并自校验 fixtures/demo 同格式新试印（npm test 自动运行）
tools/analyze.mjs         # 命令行核算/比对工具：node tools/analyze.mjs A|B
tools/browser-smoke.mjs   # 本机 Chrome CDP 端到端冒烟（含下载落盘校验）
fixtures/demo/            # 自造同格式新试印卷（含嵌套区段、未映射间隙、😀 行）
sample/                   # 用户随题提供的独立回放包（原样保留，未修改）
```
