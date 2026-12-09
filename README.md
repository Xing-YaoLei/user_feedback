# PRO-213 · 两路校准带收音台（A / B 双带 · Chrome）

在 Chrome 中接入随题回放包 `sample/` 里的 **A、B 两路校准带**，严格按 `sample/说明.md`
的速率（源 32kHz 双路整数 → 监听 48kHz/16-bit/立体声 PCM）与 17 格循环推子刻度
（首格 `phaseShift`，每 41 个输出帧进一格、16 后循环）实时渲染，并通过 `/air`
协议逐封完成“播端随回执放出下一封素材、监听端一次收齐截至两路共同封口的全部完整帧”。

核心结论（全部由 `npm test` 与真实 Chrome 冒烟断言）：

- 按规格实现的 DSP 对 **A 带六封累计 PCM 的 SHA-256 与 `sample/record-A/receipt.json`
  六枚指纹逐条一致**，最终 1536 帧 PCM 与 `sample/record-A/frame-01.wav` 的 data 块
  **逐字节相等**。
- B 带数据中每封都含有“封口前改录草稿 + 后到定版分块”的重叠写入；按
  **“同路同位置以封口前最后一次写入为准”**（按 writes 顺序覆盖）处理后，
  **B 的六封输出与 A 逐封、逐采样完全相同**，即题目要求的“同一份最终校准录音”。
- 旧样机 `sample/record-B/receipt.json` 的错误指纹可被“逆序/先写为准”语义逐封复现
  （测试中锁定该陷阱），本台不采用该错误语义。
- 六封累计帧数固定为 `[144, 369, 596, 930, 1211, 1536]`，本封新增帧
  `[144, 225, 227, 334, 281, 325]`，POST PCM 字节数
  `[576, 900, 908, 1336, 1124, 1300]`；六段拼接即完整 48kHz 录音，五个交界处
  均为同一条连续流的相邻切片。

## 目录结构

```
.
├── package.json            # npm start / npm test / npm run verify:chrome（零运行时依赖）
├── server.js               # 启动入口：npm start -- --port <端口> [--host 127.0.0.1]
├── lib/
│   ├── dsp.js              # 纯 ESM DSP：封口帧计数、17 格推子、线性插值+两次向负无穷取整、PCM/WAV
│   └── server.js           # Node HTTP 服务：静态页面 + /air 协议（与 sample/replay.py 同契约）
├── public/
│   ├── index.html           # 收音台页面（A/B 双 decks、推子、电平、封卡、比对表、回执、日志）
│   ├── styles.css
│   └── app.js              # 浏览器控制器：开台→逐封渲染→POST PCM→核对回执→WebAudio 监听
├── scripts/
│   └── chrome-smoke.mjs    # 零依赖 CDP 冒烟：启动本机 Chrome 跑全流程并做 35 项真实断言
├── test/
│   ├── dsp.test.js         # 10 项 DSP/金标/边界断言（node:test）
│   └── protocol.test.js    # 5 项真实 HTTP 端到端协议/安全断言
└── sample/                  # 随题提供的独立回放包（原样保留，未修改）
    ├── 说明.md  replay.py
    ├── A/input.json  A/take/0..5.json      # A 卷带头与六封 writes/sealed
    ├── B/input.json  B/take/0..5.json        # B 卷（含改录草稿与分块变化）
    ├── record-A/ receipt.json frame-01.wav # 旧样机 A 记录 = 规格金标
    └── record-B/ receipt.json frame-01.wav # 旧样机 B 错误记录（对照）
```

## 可复现的启动步骤

要求 Node.js ≥ 18（`npm start` 与 `npm test`；本机实测 Node v26.8.1 / npm 11.19.0）。
`npm run verify:chrome` 的 CDP 客户端使用全局 `WebSocket`，需 Node ≥ 22（本机 v26 已实测），
并需要本机 Chrome（脚本会自动查找 `/Applications/Google Chrome.app`）。
无需 `npm install`（项目不依赖任何第三方包）。

```bash
# 1) 启动本地收音台（端口由题目/评审指定；不传则默认 8123）
npm start -- --port 8123
#   终端打印： http://127.0.0.1:8123/

# 2) 用 Chrome 打开终端给出的地址
open -a "Google Chrome" http://127.0.0.1:8123/
```

页面打开后会**自动开台**：A、B 两带并行完成六封交换（无需点击），约毫秒级完成；
也可以点「▶ 一键开台 · A/B 六封全自动」手动重跑（已完成时会先重置）。页面提供：

- 每带：带头信息、session、六张封卡（封口 `[s0,s1]`、共同 S、累计帧 C、新帧/字节、
  累计 SHA-256、与金标/回执的核对徽标）、17 格推子动画、L/R 电平表、
  「▶ 试听 / 🔁 循环 / ⬇ WAV」（WebAudio 以 48kHz 播放，WAV 可下载）。
- 「🔊 开启监听声音」：在用户手势内恢复 AudioContext；若开台进行中则把后续封的
  PCM 按时间游标背靠背无缝调度，已完成则立即试听一遍。
- A/B 逐采样比对表 + 总判定横幅；`GET /air/receipt` 回执面板；全场事件日志。
- 机器可读接口（供自动化评审/CDP 驱动）：
  - `window.__RADIO_READY__ === true`
  - `await window.__RADIO_DONE__` → 完整快照（含每封哈希、状态、verdict）
  - `window.RadioConsole.getSnapshot()` / `startBand('A'|'B')` / `runAll()` /
    `reset()` / `getPcmBase64(band)` / `getPcmBytes(band)` / `playBand(band)` /
    `toggleLoop(band)` / `downloadWav(band)`

URL 参数：`?manual=1` 关闭自动开台；`?air=http://127.0.0.1:端口` 指定外部源站。

## 测试

```bash
npm test
```

使用 Node 内置 `node:test`，共 15 个测试、全部带真实断言：

- `test/dsp.test.js`：六封累计帧数/新帧/字节序列；推子格号与循环；负分数两次
  向负无穷取整；A 带六枚累计指纹逐条等于 `sample/record-A/receipt.json`；
  最终 PCM 等于参考 WAV data 块；B 修正后与 A 逐封相同并命中同一金标；
  反向/先写语义复现旧 B 错误指纹；六切片拼接与五个交界处逐字节核对；WAV 头。
- `test/protocol.test.js`：在随机端口启动真实服务器，用 fetch 完整跑 A/B 六封
  `/air` 交换，核对每封回执 `[字节数, sha256]`、`done`、409/404、CORS 预检、
  静态资源与目录穿越防护。

本机已实测：`npm test` → **15 pass / 0 fail**（约 0.16s）。

## Chrome 真机冒烟（可选但推荐）

```bash
npm run verify:chrome                 # 脚本自建临时服务器 + 系统 Chrome headless + CDP
node scripts/chrome-smoke.mjs http://127.0.0.1:8123   # 或测已运行的 npm start
```

脚本只使用 Node 内置模块与系统 Chrome（自动查找
`/Applications/Google Chrome.app/...`，也可用 `CHROME_BIN` 覆盖），完成 35 项
断言（金标哈希、A≡B、DOM、reset 重跑、WebAudio 48kHz 播放、无异常/console.error），
并把整页截图写到 `/tmp/pro213-analysis/chrome-console.png`。
本机实测两种方式均输出 `CHROME_SMOKE_OK`。

## 对接随题原始回放包 sample/replay.py（可选）

`sample/replay.py` 是题目提供的独立回放源站（根目录即 `sample/`，自带 `/air/*`
与 `/A/input.json`、`/B/input.json` 静态布局和 `Access-Control-Allow-Origin: *`）。
本项目的 Node 服务器实现了同一契约（并在 POST 响应的 `receipt` 中追加累计指纹，
不影响原字段），页面也可直接接 Python 源站：

```bash
python3 sample/replay.py --port 8124     # 终端打印 http://127.0.0.1:8124/
npm start -- --port 8123                  # 本台页面
# Chrome 打开 http://127.0.0.1:8123/?air=http://127.0.0.1:8124
# 或在页面“源站地址”框填入 http://127.0.0.1:8124 后点“应用并重开”
```

本台 Node 服务自身也把 `sample/` 以相同卷布局暴露在 `/A/...`、`/B/...`，
并把整个回放包挂在 `/sample/...`（含金标 receipt 与 WAV、说明文档），
因此默认同源即可完成全部流程，`sample/` 目录始终保持原样。

## DSP 口径备忘（与 sample/说明.md 一一对应）

1. 输出帧 `n`（从 0 开始，与源帧 0 同时刻）的源坐标 `x = 2n/3`；令
   `q = floor(2n/3)`、`r = (2n) mod 3 ∈ {0,1,2}`，相邻源帧为 `src[ch][q]`、
   `src[ch][q+1]`，直线插值为 `(a·(3−r) + b·r)/3`，**每路先 `floor` 向负无穷**。
2. 共同封口 `S = min(sealed[0], sealed[1])`（sealed 是各路第一个未封定帧位置）。
   按“右侧源帧也须封定”的字面规则，本封完整输出帧数
   `C = ceil(3(S−1)/2)`；六封恰为 144/369/596/930/1211/1536。
3. 推子格 `g(n) = (phaseShift + floor(n/41)) mod 17`（样本 phaseShift=3）。
   左 `L = floor(((16−g)·p0 + g·p1)/16)`；右
   `R = floor((g·p0 + (16−g)·p1)/16)`（方向相反），混合再向负无穷取整，
   按 16-bit 小端先左后右写出。
4. 每封只 POST 区间 `[C_{k-1}, C_k)` 的新增帧；因帧号是全局的，六段拼接与
   一次性渲染的前缀完全相同，交界处逐采样连续；已送出的封不重发、不可追回
   （重跑会开新 session，不影响旧回执）。

## 环境与实测

- 平台：macOS（Darwin 25.6.0），Node v26.8.1，npm 11.19.0，系统 Google Chrome。
- 测试与冒烟结论均来自上述命令的实际运行输出；未使用任何外部网络服务或第三方依赖。
