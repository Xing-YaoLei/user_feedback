# 铸字柜 · 格签制版页

把随题原格册（`sample/A/casting.html`、`sample/B/casting.html`，各为六柜 × 24 刻度 × 12 排、带 colspan/rowspan 的 HTML 表格）发行成**单份、可单独打开、离线可读、禁用脚本也能逐格查对**的静态 HTML。

变换严格按 `sample/说明.md` 的发行约定：只保留公开排（`tr[data-ed="open"]`）与公开刻度（`col[data-ed="open"]`），次序沿原册继承；每个公开格位用**原全格册中覆盖它的物理字模**认定归属，字模起印在哪一排/列不改变其公开状态；内校字模（`td[data-ed="desk"]`）覆盖的公开位置保留同形状的空合并格（无 `data-owner`、无文字）；colspan/rowspan 在缩减后的「公开排 × 公开刻度」网格上重新计算。

## 快速开始

环境：Node.js ≥ 18（本仓在 Node v26.8.1 / macOS 实测），**零第三方依赖**，无需 `npm install`。

```bash
# 1) 启动本地可操作的格签制版页（端口由 --port 指定）
npm start -- --port 8123
#    打开 http://127.0.0.1:8123/

# 2) 运行带真实断言的本地测试（pretest 会先重建 dist 成品）
npm test

# 3) 只重建两份六柜整册静态 HTML
npm run build

# 4) 命令行逐格校验 + 体积/泄漏报告
npm run verify

# 5) 用本机 Chrome、关闭 JavaScript 后 dump DOM 做端到端核对（可选）
npm run chrome-nojs

# 6) 启动服务并用真实 Chrome 冒烟制版页（截图 /tmp/cast-plate-workbench.png）
npm run smoke
```

也可以直接双击打开根目录的 `edition.html`（A 卷六柜整册）或 `dist/edition-a.html`、`dist/edition-b.html`——它们是无脚本、无外部引用的完整 UTF-8 HTML。

## 页面与路由

| 入口 | 说明 |
| --- | --- |
| `/` | 格签制版页：A/B 卷切换、发行表预览（点击合并格查看柜名/排头/刻度/合并范围/覆盖字模）、校验清单、字节与撤下计数、复现步骤 |
| `/edition/A.html`、`/edition/B.html` | 服务端即时生成的独立静态册（与 `dist/` 文件同一代码路径、逐字节一致）；加 `?download=1` 触发下载 |
| `/edition.html`（根目录文件） | A 卷规范成品的磁盘副本 |
| `/api/rolls` | 两卷统计（柜数、公开列/排、字节、校验状态） |
| `/api/source?roll=A|B` | 未改动的随题原格册 |
| `/api/edition?roll=A|B` | 生成的静态册 HTML（响应头含 `X-Edition-Bytes`） |
| `/api/verify?roll=A|B` | 结构化校验报告（读表矩阵一致性、泄漏扫描、契约检查） |

## 读表端契约（禁用脚本）

成品是一张静态表：列头为 `thead` 内带 `scope="col"` 的 `th`（20 个公开刻度，按原物理次序）；每柜一个带 `aria-label="柜N"` 的 `tbody`；每排一个带 `scope="row"` 的 `th`（排头 `排N.M`）；数据格为 `td`，公开字模号在 `data-owner`，格内文字为字模字样（如 `字模2536836`），私格为空。任何按 HTML 表格合并规则展开 colspan/rowspan 的读表端，都可用 `柜名 + 排头 + 刻度` 定位到唯一原字模号与文字。

## 数据里的关键情形（已被测试固定）

- **A 卷**：每柜被撤的内校排只有空的 `排N.4`、`排N.8` 两条；首排 `排N.0` 为公开排。我方生成的发行表与随题录制的样机金样 `sample/record-A/sample.html` **逐字节相同（8194 B 表格）**；禁脚本读表结果与 `sample/record-A/receipt.json` 的 60 排 × 20 刻度回执 **1200 格零差异**。
- **B 卷**：与 A 卷的全部字模/刻度相同，唯一结构差异是六柜首排 `排N.0` 的 `tr[data-ed]` 由 `open` 变为 `desk`——即题述「抽掉每柜首排的内校格签后，后面几排还压着同一块长字模」。旧设备录制的 `record-B/sample.html` 在这种情形下把起印于被撤首排、却跨排压到公开排的**公开长字模**（如柜3 `g3x0y0` 字模4812576，rowspan=0 到柜末）误留成空格（回执中 447 格错误）。本实现按覆盖归属修正：B 卷 54 个公开排中，`柜3/排3.1/刻度00` 等坐标正确读到原字模；而内校字模（如柜5 `g5x0y0` 字模9485067）覆盖的 `柜5/排5.1/刻度00-01` 仍留空。测试同时断言旧 B 回执在该坐标确为空，锁定这一修复。
- **跨列**：如 `g0x2y0` 原跨 `刻度02(desk)/03/04`，撤刻度后发行为 `colspan=2` 落在 `刻度03/04`；`g0x5y0` 跨含 `刻度09(desk)` 的 5 列重算为 `colspan=4`。跨行同理（跨过被撤的 `.4/.8` 内校排后 rowspan 按剩余公开排计数，如 `g0x5y2` 原 rowspan=7 → 发行 rowspan=5）。

## 合规与实测数据

| 文件 | UTF-8 字节数（实测） | 上限 | 校验 |
| --- | --- | --- | --- |
| `edition.html` / `dist/edition-a.html`（A 卷，60 排 × 20 刻度） | 9762 | 10240 (10 KiB) | 8 项检查全过 |
| `dist/edition-b.html`（B 卷，54 排 × 20 刻度） | 9534 | 10240 | 8 项检查全过 |

- 泄漏扫描对每卷收集全部被撤刻度名、被撤排头名、每个 `td[data-ed="desk"]` 的 `data-owner` 与正文，断言均不出现在成品字节中（如 `字模8447027`、`g0x20y0`、`刻度02`、B 卷的 `排5.0` 等）。
- 真实 Chrome（`/Applications/Google Chrome.app`，`--headless --disable-javascript --dump-dom`）对两份成品的 DOM 解析断言全部通过：列数、排数、关键坐标、空占位、零 `<script>`、无敏感串。
- `npm test`：18 个测试全部通过（源数据结构、A 金样逐字节、A 回执逐格、两卷计划矩阵一致、体积、防泄漏、无脚本契约、B 修复场景与旧回执对照、dist 一致性、HTTP 路由、CLI 启动）。

## 目录结构

```
.
├── package.json            # start/build/test/verify/chrome-nojs/smoke 脚本（零依赖）
├── server.js               # 本地 HTTP 服务：页面、共享核心、sample 只读数据、发行路由/API
├── edition.html            # 根目录规范成品（A 卷，可直接双击打开）
├── src/
│   ├── table.js            # 极简 HTML 解析器 + 禁脚本表格展开/坐标读取器
│   ├── plate.js            # 原格册模型、物理覆盖网格、缩减网格合并重算、表格序列化
│   ├── document.js         # 独立成品文档外壳（紧凑样式，浏览器与 Node 共用，字节一致）
│   ├── verify.js           # 矩阵一致性 + 泄漏扫描 + 契约/体积检查
│   └── build.js            # 读 sample 数据、构建两卷、写 dist 与根 edition.html
├── public/                 # 格签制版页（index.html / styles.css / app.js，逻辑复用 src/）
├── test/                   # node:test 真实断言（plate.test.js、server.test.js）
├── scripts/build-editions.js
├── tools/                  # verify.js、chrome-nojs-check.mjs、browser-smoke.mjs、shot-editions.mjs
├── dist/                   # 构建产物 edition-a.html / edition-b.html
└── sample/                 # 随题独立回放包（原样保留，未修改；含说明.md、A/B 原格册、record-A/B 录制与 replay.py）
```

## 附：随题回放包

`sample/说明.md` 是契约原文；`python3 sample/replay.py --port <端口>` 可启动随题的被动回放服务（Python 3.9+），`record-A/`、`record-B/` 是旧设备当时的页面、静态成品与接收回执。本实现的测试直接以其中的真实回执作为金标准/反例。
