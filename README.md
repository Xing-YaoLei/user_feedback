# CODE-009 最优沿用簇名时的样本证据 —— 训练集簇归属复核组件

对应随题材料 `sample/本题.md`（材料第 9 号）与 `sample/材料说明.md` 的第 9 节。
本组件在 `sample/` 之外从空目录实现，**仅使用 Python 标准库**（题 9 不需要
NumPy），确定性整数算法，无浮点。

- 标定机：Apple Silicon arm64（10 核，与材料标定环境 Apple M4 同档），
  macOS 26.6.2（Darwin 25.6.0）。
- 解释器：`/opt/homebrew/bin/python3` = **Python 3.14.5**；PATH 中的
  `python3` 即该解释器。

---

## 1. 可复现运行入口

所有命令均在本仓库根目录（`run_tests.py` 所在目录）执行。

```sh
# 1) 本地测试入口：真实断言 + 独立暴力预言机 + 不变性 + 计时预算
python3 run_tests.py
# 期望末行：结果：24 项断言组通过，0 项失败；进程退出码 0。
# （已额外验证 /opt/homebrew/bin/python3 -I run_tests.py 同样 24/24 通过。）

# 2) 同机性能标定（材料口径：输入已在内存，三次调用取中位；
#    样本生成、磁盘读入、终端打印不计）
python3 code009/bench.py
python3 code009/bench.py --runs 7 --json   # 更多次稳定性读数

# 3) 命令行复核：输入为 JSON 文件或标准输入（自动识别基础/扩展两种契约）
python3 code009/cli.py code009/data/ext_ordinary.json
python3 code009/cli.py code009/data/base_contrast.json --compact

# 与 sample/本题.md 给出的取数命令直接衔接的管道：
python3 sample/samples.py 9 contrast | python3 code009/cli.py -
python3 sample/rounds.py 9 contrast | python3 code009/cli.py -
python3 sample/rounds.py 9 ordinary | python3 code009/cli.py -

# 4) API 调用示例（直接复用 sample/ 生成器取 seed=29 材料）
python3 examples/demo.py
```

`code009/data/` 中附有已生成的输入（`base_*.json`、`ext_*.json`，均由
`sample/samples.py`、`sample/rounds.py` 默认种子 29 产出）、两份完整结果
（`result_base_load.json`、`result_ext_load.json`）、测试日志与 bench JSON。
`sample/` 材料保持原样；测试/示例以 `sys.dont_write_bytecode` 方式加载，
不会在 `sample/` 下留下 `__pycache__`。

---

## 2. 输入契约（两种形态）

| 形态 | 来源 | JSON 结构 |
|---|---|---|
| 基础复核 | `sample/samples.py 9 {ordinary,contrast,load}` | 行数组 `[[样本编号, 旧簇编号, 新簇编号], ...]`；样本编号唯一非负，簇编号为任意非负整数；行物理次序无业务含义 |
| 扩展命名复核 | `sample/rounds.py 9 {ordinary,contrast,load}` | 对象 `{"k": K, "rows": [[sid,old,new],...], "focus": [old,new]}`；旧版、新版各有编号 `0..k-1` 的一套名字，**允许没有样本的名字**；`focus` 是实际指定的一对旧新编号 |

组件的统一入口 `code009.analyze(payload)` 按类型/字段自动分派；
`code009.cli` 读取 JSON 后调用同一入口。

---

## 3. 输出内容

### 3.1 基础形态（`mode: "base"`）

```json
{
  "case": "CODE-009", "mode": "base",
  "sample_count": 4, "pair_total": 6,
  "same_old_pairs": 2, "same_new_pairs": 2,
  "same_in_both_pairs": 0, "different_in_both_pairs": 2,
  "split_pairs":  {"count": 2, "lex_min_pair": [2, 100]},
  "merged_pairs": {"count": 2, "lex_min_pair": [2, 9]},
  "interchangeable": false,
  "used_old_labels": 2, "used_new_labels": 2
}
```

- `split_pairs`：两版之间**拆开**的样本对——同一旧簇、不同新簇。
- `merged_pairs`：**新并在一起**的样本对——不同旧簇、同一新簇。
- `lex_min_pair`：该类中按原始样本编号字典序最小的归一化编号对 `[u,v]`
  （`u<v`）；计数为 0 时为 `null`。
- `interchangeable`：两种分区在“仅改簇名”意义下完全相同，即存在 used 标签间
  的双射使每个样本归属一致（等价于拆开数与并合数都为 0）。

### 3.2 扩展形态（`mode: "extended"`）

在基础字段之外增加：

- `naming.mapping`：一个使沿用旧名样本数最大的一一对应，
  `mapping[i] = 指派给旧名 i 的新名`（长度 `k`，`0..k-1` 的排列）；
  `naming.kept` 为最优保留样本数 `OPT`。
- `conclusions`：**每个实际出现的旧新组合** `(i,j)` 一条记录
  `{old, new, samples, status, in_canonical_mapping}`，`status` 取：
  - `always_kept`（必定保留）：每一份最优对照表都满足 `mapping[old]=new`；
  - `possible`（可能保留）：既有匹配该组合、也有不匹配的最优对照表；
  - `always_renamed`（必定改名）：没有任何最优对照表匹配该组合。
- `status_counts`：三类计数。
- `focus_conclusion`：指定 `focus` 的状态、是否被 canonical 表匹配、观测样本数。
- `focus_witnesses`：仅当 `focus` 状态为 `possible` 时非空，给出两份**完整
  旧→新对照表**：
  - `retain.mapping`：最优且对 focus 作出“保留/匹配”决定；
  - `rename.mapping`：最优且对 focus 作出“改名/不匹配”决定；
  两者 `kept` 均等于 `OPT`，均为合法排列，且对 focus 决定相反。

---

## 4. 算法与正确性要点

1. **单趟汇总** `scan_rows`：`cells[(old,new)] = [样本数, 该单元最小样本编号]`，
   以及两侧簇大小计数。复杂度 O(n)，与行序无关。
2. **样本对计数（精确整数）**。设 `O_a`、`N_b` 为两侧簇大小，
   `W_{ab}` 为交叉单元计数：
   - `same_old = Σ_a C(O_a,2)`，`same_new = Σ_b C(N_b,2)`，
     `same_both = Σ_{a,b} C(W_{ab},2)`；
   - `拆开 = same_old − same_both`；`新并 = same_new − same_both`；
   - 校验恒等式 `pair_total = C(n,2) = same_old + same_new − same_both
     + different_in_both`。
   无需枚举 O(n²) 样本对（12 万行时对数达 72 亿）。
3. **字典序最小编号对**：对任一旧簇，取簇内全局最小样本编号 `m` 及其所在
   单元的新名 `c`；其余各交叉单元按“单元最小编号”升序，第一个新名 ≠ `c`
   的单元最小编号 `q` 即该簇最小拆开对 `(m,q)`；跨簇取元组最小。并合类
   对称地按新簇处理。该结论由“归一化对先比第一编号”直接推出。
4. **最优命名 = 最大权完美匹配**：权矩阵 `W[i][j]` 为旧名 i、新名 j 的
   实际样本数；目标 `max_{p∈S_k} Σ_i W[i][p[i]]`。用整数
   Kuhn–Munkres（O(k³)）求一个最优排列及其对偶标号 `lx,ly`，满足
   `lx[i]+ly[j] ≥ W[i][j]`、匹配边取等、`OPT = Σ lx + Σ ly`；
   实现内置全部不变量自检。
5. **所有最优命名的精确分类**：由对偶不等式，任意排列得分不超过
   `Σ(lx+ly)=OPT`，等号成立当且仅当其每条边都落在**等号图**
   `G_eq = {(i,j): lx[i]+ly[j]=W[i][j]}` 中。因此最优命名恰为 `G_eq` 的
   全部完美匹配。
6. **交替有向图 + SCC**：节点为旧名 `L_i`（`0..k-1`）与新名 `R_j`
   （`k+j`）；非匹配等号边定向 `L_i→R_j`，匹配边定向 `R_j→L_i`。
   由交替环定理：
   - 所选匹配边 `(i,p[i])`：`L_i` 与 `R_{p[i]}` 同 SCC ⇔ 存在换出它的
     交替环 ⇒ `possible`，否则它属于所有完美匹配 ⇒ `always_kept`；
   - 非匹配等号边 `(i,j)`：`L_i` 与 `R_j` 同 SCC ⇔ 它位于某个交替环上、
     存在使用它的最优表；当前 canonical 表不使用它 ⇒ `possible`，否则
     `always_renamed`；
   - 非等号边不可能进入任何最优表 ⇒ `always_renamed`。
   SCC 用 Kosaraju（O(k²)）。
7. **见证构造**：对 `possible` 的 focus，在交替有向图上 BFS 取一条闭合
   交替环路径，沿环翻转匹配（环上每条 `L→R` 弧改写对应旧名的指派），
   即得到对 focus 作出相反决定的另一份最优完整表；两份见证在组件内再次
   校验“是排列、得分=OPT、focus 决定正确”。
8. **不变性**：全部结论只依赖分区等价关系与权矩阵，不依赖行物理次序，也
   不依赖两侧编号的具体取值；行重排与各自独立换名后，把映射/状态映回原
   编号空间必须完全一致（测试组 5 对全部 6 个材料档含两个 load 做了断言）。

复杂度：时间 O(n + k³ + k²)，空间 O(n_cells + k²)；负载下 `n=120000`、
`k=80`。

---

## 5. 本机实测读数（2026-12-09，同机实测）

计时方法与《材料说明》资源口径一致：输入 JSON 已生成并解析入内存，计时只
覆盖组件索引/预处理/计算/结果物化；`perf_counter` 计时，默认三次取中位；
每次调用均为全新业务状态（组件为纯函数）。

| 负载（seed 29） | 规模 | 题面预算 | 三次中位 `analyze` | 中位 `analyze+json.dumps` | 结论 |
|---|---|---:|---:|---:|---|
| 基础 `samples.py 9 load` | 120,000 行；460 个旧名 / 580 个新名 | ≤ 300 ms | **39.3 ms**（三次 47.1/39.3/37.7） | 39.4 ms | 达标，余量约 7.6× |
| 扩展 `rounds.py 9 load` | k=80；70,240 行；640 个实际组合 | ≤ 230 ms | **19.0 ms**（三次 22.0/19.0/18.8） | 19.2 ms | 达标，余量约 12× |

`run_tests.py` 第 7 组内联同口径三次计时并直接断言预算；最终一次
（24 组全绿，日志 `code009/data/run_tests_output.log`）读数为
base 三次 `[37.9, 49.1, 51.9]` 中位 **49.1 ms**、ext 三次
`[22.3, 27.7, 25.5]` 中位 **25.5 ms**。多次重复的典型区间：
base 约 38–52 ms；ext（重构后单趟扫描）稳态约 19–42 ms。
`bench.py --runs 7` 的读数存于 `code009/data/bench_runs7.json`；
其中扩展首轮受机器调度影响出现单次 145 ms 的冷调用，仍低于 230 ms 预算。
完整结果 JSON 约 63 KB（含 640 条结论与两份 80 长见证）。

### 5.1 基础小样真实读数与对照

| 输入 | 拆开数 | 拆开最小对 | 并合数 | 并合最小对 | 可互换 |
|---|---:|---|---:|---|---|
| `samples.py 9 ordinary` | 0 | `null` | 0 | `null` | `true` |
| `samples.py 9 contrast` | 2 | `[2,100]`（两对为 `(2,100),(7,9)`） | 2 | `[2,9]`（两对为 `(2,9),(7,100)`） | `false` |

随包外部预览 `sample/replay.py` 的 `partition_preview` 只比较两侧簇大小
多重集，两档都输出 `true`；本组件的 `interchangeable` 是更强的“分区等价
（存在标签双射）”判定，因此 contrast 档为 `false`——这正是该对照档要暴露
的差异。测试中同时断言了外部弱预览读数与本组件强判定。

### 5.2 扩展小样与外部预览逐字对照

`rounds.py 9 ordinary`（矩阵 `[[4,4,0],[4,4,0],[0,0,2]]`，focus `[0,1]`）：

- 本组件 `naming = [0,1,2]`、`kept = 10`，与随包
  `round_preview.py` 对同一输入的外部读数
  `{"one_naming": (0,1,2), "kept": 10}` **完全一致**
  （外部预览用 `permutations` 暴力取字典序首个最优表）。
- 结论：`(0,0),(0,1),(1,0),(1,1)` 均 `possible`；`(2,2)` 为
  `always_kept`；focus `(0,1)=possible`。
- 两份相反最优见证：保留方 `[1,0,2]`（`p(0)=1`），改名方 `[0,1,2]`
  （`p(0)=0`），保留总数均为 10。
- 自带基础对复核：拆开 32（最小对 `[1,13]`），并合 32（最小对 `[1,25]`），
  与逐对暴力枚举一致。

`rounds.py 9 contrast`（矩阵 `[[5,3,0],[4,4,0],[0,0,2]]`，focus `[0,1]`）：

- `naming=[0,1,2]`、`kept=11`，同样与外部 `round_preview` 读数一致；
  暴力确认该最优表**唯一**。
- `(0,0),(1,1),(2,2)` 为 `always_kept`；focus `(0,1)` 与 `(1,0)` 为
  `always_renamed`；`focus_witnesses=null`。
- 对计数：拆开 31（最小对 `[1,16]`），并合 32（最小对 `[1,25]`）。

### 5.3 80 簇负载的结构读数（seed 29）

`rounds.py 9 load` 生成器在 80×80 矩阵上放置了 160 条权 430 的重边
（每个旧名的自环 `(i,i)` 与循环前移边 `(i,(i+1) mod 80)`）和 480 条权 3
的轻边。实测：

- 最优保留 `OPT = 80×430 = 34400`；恰有两个全重边最优命名：恒等
  `[0,1,…,79]` 与循环前移 `[1,2,…,79,0]`（组件 canonical 取恒等；
  两份 focus 见证正是这两个表）。
- 640 个实际组合的结论计数：`possible=160`（恰为 160 条重边，每条只属于
  两个最优表之一）、`always_renamed=480`（全部轻边）、`always_kept=0`。
- focus `[0,1]`（权 430 的前移重边）为 `possible`：保留见证为循环前移表
  （`mapping[0]=1`），改名见证为恒等表（`mapping[0]=0`），均 kept=34400。
- 样本对：拆开 16,041,254（最小对 `[1,2151]`），新并 16,041,254
  （最小对 `[1,57071]`），`interchangeable=false`。

基础 12 万负载实测：`pair_total=7,199,940,000`，
`same_old=133,079,572`、`same_new=130,815,202`、`same_in_both=128,426,879`；
拆开 4,652,693（最小对 `[2,194]`），新并 2,388,323（最小对 `[2,3494]`）。

---

## 6. 测试与对照覆盖（`run_tests.py`，24 组断言）

1. 基础 ordinary/contrast 黄金读数 + 与 4 行全对暴力枚举一致；记录外部
   弱预览与强可互换判定的差异。
2. 扩展 ordinary/contrast：与 `round_preview` 外部读数逐字段对照；focus
   三态、双见证、唯一最优表；自带对计数与暴力一致。
3. **120 组随机基础输入**（0–25 行、标签取自含 10/42/100 等非连续值的集合、
   编号唯一、行序打乱）：计数、最小对、可互换标志全部与
   `itertools` 全样本对枚举一致；另含空输入/单行/干净对应等边界。
4. **269 组随机与结构化扩展矩阵**（k=1..7，含全零、完全等权、唯一对角、
   唯一循环、题给两小样等）：最优值、每个观测单元的三态、canonical 表、
   focus 状态与两份见证（若有）全部与 `k!` 排列暴力预言机一致；其中
   44 个 `possible` focus 的见证均被验证属于暴力最优集合且决定相反。
5. **不变性**：6 个材料档（base/ext × ordinary/contrast/load）在固定种子
   打乱行序并对两版标签分别施加独立随机双射后，计数/最小对不变，全部结论
   与 canonical 映射、双见证映回原编号空间后一致且仍最优。
6. 两个 load 的字典序最小对另用“分组排序扫描”的独立实现交叉核验，并直接
   核验报出编号对的簇归属事实。
7. 两个 load 的三次中位耗时断言（300 ms / 230 ms）。
8. CLI 子进程经 stdin 与文件两种路径、`--compact`、两种形态分派与 JSON
   可解析性。
9. `analyze` / `analyze_json_text` 分派与非法输入 `ValueError`。

测试日志：`code009/data/run_tests_output.log`（常规运行）、
`code009/data/run_tests_isolated.log`（`-I` 运行）。

---

## 7. 目录结构

```
workspace/
├── run_tests.py            # 本地测试入口（python3 run_tests.py）
├── README.md               # 本文件
├── .gitignore
├── sample/                 # 随题离线材料（原样保留，仅读取/按题面运行）
│   ├── 本题.md  材料说明.md  samples.py  rounds.py
│   ├── round_preview.py  replay.py  native.cpp
├── examples/
│   └── demo.py             # API + 生成器调用示例
└── code009/
    ├── __init__.py
    ├── core.py             # 扫描/配对计数/最小对/Hungarian/SCC 分类/见证/分派
    ├── cli.py              # JSON 命令行入口
    ├── bench.py            # 三次中位性能标定与 --json 读数
    └── data/               # 生成输入、完整结果产物、测试与 bench 日志
```

组件接受满足同一契约的新输入：基础形态簇编号可为任意非负整数；扩展形态
要求标签在 `0..k-1`（越界会给出明确 `ValueError`），权矩阵允许全零与
零样本名字。
