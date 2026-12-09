# CODE-007　掩码修订分支上的轮廓 — C++ 掩码分析组件

本题在空目录中从零实现，`sample/` 为随题提供的离线外部材料（保持原样，未改动）。
组件、测试与调用示例全部位于 `sample/` 之外：

| 路径 | 内容 |
|---|---|
| `src/mask_core.h` / `src/mask_core.cpp` | 核心算法与两种输入契约的实现（C++17，无第三方依赖） |
| `src/main.cpp` | 命令行宿主：`mask7 base`（基础文本掩码）与 `mask7 rev`（修订 JSON） |
| `src/json_min.hpp` | 最小 JSON 解析器（仅测试预言机使用；修订路径走专用快速解析） |
| `run_tests.py` | **本地测试入口**：构建、黄金断言、全量对照、资源实测（标准库 only） |
| `tests/naive_oracle.cpp` | 独立的朴素逐像素 BFS 预言机（按版本重建掩码，与 `sample/native.cpp` 同款算法） |
| `examples/demo.sh` | 调用示例（手工掩码 + 随题生成器小样） |
| `Makefile` | `make` / `make test` / `make demo` |

## 1. 问题与契约

**基础输入（题 007 文本契约）**：首行 `H W MODE`（`MODE` 为 4 或 8），随后 `H` 行，
每行 `k l0 r0 l1 r1 ...`，给出按列排序、已合并相接的左闭右开区间 `[l,r)`。
像素编号按行优先 `id = y*W + x`。输出每个连通块一行：

```
<首像素编号> <面积> <外露单位边数>
```

块按首像素升序；末行为汇总 `components=.. area=.. perimeter=.. milliseconds=.. rss_bytes=..`。

**修订输入（扩展契约，单个 JSON）**：

```json
{"width":324,"runs":[[y,l,r], ...],"on":[运行于版本0的段号...],
 "versions":[[父版本, 翻转段号, 查询段号], ...]}
```

- `runs` 是行段目录，下标即段号；`versions` 数组第 `i` 项对应版本 `i+1`，
  父版本号总小于当前版本，**每个版本只继承指定父版本的状态**，再翻转一个目录段。
- 每个版本同时报告四邻接与八邻接的**全图块数**，以及查询段所属块的
  `首像素 面积 外露边数`；查询段在该版本为背景时输出 `-1 0 0`（块数仍为真实值）。
- stdout 每行协议：`R <版本> <4|8> <块数> <首像素> <面积> <外露边数>`，每版本两行（先 4 后 8）。
- 计时/RSS 报告写在 stderr：`mask7 rev: ... solve_format_ms=... rss_bytes=...`。

语义要点（均由测试固定）：

- 外露边只沿四个侧面计；**侧边共享减少外露边**，**仅角上接触只影响八邻接连通性**、
  不改变周长；孔洞边界与图像外缘都计入外露。
- 分支语义是本题核心：`sample/rounds.py 7 contrast` 中版本 2 与版本 3 都翻转同一段 3、
  查询同一段 0，但父版本分别为 0 与 1（父 1 已翻掉桥接段 2），查询像素从未移动，
  四邻接块面积分别为 **8 与 2**、八邻接为 **9 与 2**。`run_tests.py` 对该现象有显式断言。
- 负载生成器的目录中存在少量同行重叠/相接段（seed 29 load：49 对重叠、176 对边界相接），
  组件会把每版本生效的目录段先规范合并为极大水平行段，再做连通与统计，因此不依赖
  “目录段彼此分离”这一文字约定也能对实际负载给出精确结果。

## 2. 可复现运行

环境：Apple M4（arm64）、macOS 26、Apple clang 21（`clang++`）、
`/opt/homebrew/bin/python3` 为 Python 3.14（`run_tests.py` 仅用标准库，任意 Python 3.9+ 即可）。

### 一键测试入口

```sh
/opt/homebrew/bin/python3 run_tests.py
# 或：python3 run_tests.py
```

该入口会：

1. 用 `clang++ -std=c++17 -O3 -DNDEBUG` 构建组件、朴素像素预言机，并用题面指定选项
   编译 `sample/native.cpp` 作为外部逐像素基线；
2. 对 6 个手工黄金掩码（孔/外缘、角链 4/8、侧边共享、题给 ordinary/contrast）做精确断言，
   并与 `sample/native.cpp` 的逐像素结果逐块比对；
3. 对修订 ordinary/contrast 与两个自定义分支用例，断言**手工计算的完整表格**；
4. 在 3200 段 / 6800 版本的 seed-29 load 上，把全部 **13600 行**答案与独立像素 BFS
   预言机逐行比对（`tests/naive_oracle.cpp`，按分支状态逐版本重建 80×324 掩码）；
5. 实测资源：基础 4096×8192 对拍 `sample/native` 基线的 1/8 时限；修订批处理 110 ms 中位与
   32 MiB RSS；
6. 用 `sample/round_preview.py` 核对外部预览读数 `active_run_counts == [5,4,5]`。

资源门使用一个 PGO+LTO 发布宿主（用 seed-29 load 训练 profile；仅优化布局，语义不变；
PGO 步骤不可用时自动回退到普通 LTO 构建）。最近一次完整运行结果：

```
ASSERTIONS: 35 passed, 0 failed
revision 6800 versions [PGO+LTO mask7_pgo] internal median 104.281 ms (budget 110 ms)
subprocess wall median 117.74 ms ; peak RSS 6.23 MiB (limit 32 MiB)
base 4096x8192: mask7 analyze median 1.0170 ms ; pixel baseline median 29.559 ms
ratio baseline/mask7 = 28.9x ; 1/8 cap = 3.671 ms ; RSS 12.42 MiB
load exhaustive: 13600/13600 lines match pixel oracle ; background-query versions=810
```

普通 `-O3 -DNDEBUG -flto` 构建（无 PGO）同负载中位约 **111 ms**；
纯 `-O3`（无 LTO）约 **122 ms**。基础路径无论哪种构建都远低于 1/8 上限。
所有数字为同机三次（PGO 门为三次新进程中位；调优期另有 9–11 次复测）实测，
随机器负载有小幅波动。

### 手动构建与调用

```sh
# 标准发布构建
clang++ -std=c++17 -O3 -DNDEBUG src/main.cpp src/mask_core.cpp -o build/mask7

# 基础小样（ordinary = 3x6 mode 4；contrast = mode 8）
python3 sample/samples.py 7 ordinary | build/mask7 base
python3 sample/samples.py 7 contrast | build/mask7 base

# 基础 load（4096x8192，对拍题面基线）
python3 sample/samples.py 7 load | build/mask7 base | tail -1
python3 sample/samples.py 7 load | build/native_ref 7 baseline   # 需先编译 sample/native.cpp

# 修订小样与 load
python3 sample/rounds.py 7 contrast | build/mask7 rev
python3 sample/rounds.py 7 load     | build/mask7 rev > work/rev_out.txt

# 调用示例
bash examples/demo.sh
# 或 make demo
```

编译外部基线与像素预言机：

```sh
clang++ -std=c++17 -O3 -DNDEBUG sample/native.cpp -o build/native_ref
clang++ -std=c++17 -O3 -DNDEBUG tests/naive_oracle.cpp -o build/naive_oracle
```

## 3. 算法概要

- **区间表示**：不物化最大 1 亿像素的基础掩码；每个行段 `[l,r)` 是一个节点，
  首像素号 `y*W+l`，面积 `r-l`。
- **规范合并**：修订路径每版本把生效目录段按行扫描，合并同行重叠/边界相接的段，
  得到极大水平行段（面积无重复计数）。
- **接触扫描**：相邻两行的有序区间用双指针枚举接触对；严格列重叠 `ov>0` 既是
  四邻接侧边关系，也按 `2*ov` 从两侧毛周长中扣除共享边；仅边界相接（`ov==0`）是角接触。
- **两级并查集**：四邻接在规范行段上跑带统计的 DSU（面积/周长/首像素聚合）；
  八邻接 = 四邻接分量经角接触合并，故第二层 DSU 只在约两百个四邻接根上处理数百个角对。
- **分支状态**：版本状态用扁平位集保存，`state[v] = state[parent]` 后翻转一段，
  严格实现“只继承选中父版本”；每版本复用全部工作数组，无逐版本堆分配。
- **复杂度**：每版本约 O(R + E)（R≤3200、接触对约 2.7k），批处理 6800 版本单线程完成；
  基础静态分析 O(R log R)（仅排序），4096×8192 load 约 1.0 ms。
- **内存**：修订批处理进程峰值 RSS 约 6–7 MiB（预算 32 MiB）；基础路径不分配像素网格，
  峰值约 12 MiB。

## 4. 验证与对照

- 手工黄金用例（`run_tests.py` 内硬编码期望值）：题给 ordinary/contrast、
  5×5 环（面积 16、周长 32，含孔洞+外缘）、3×4 角链（mode4 三块各 `1 4`；
  mode8 一块 `0 3 12`）、侧边共享（`0 6 12`）、自定义分支/背景查询、
  同行重叠规范化（`0 5 12` 等）。
- 基础契约全部用 `sample/native.cpp`（题面提供的逐像素 BFS 宿主，按文档选项编译）
  逐块比对，包括 4096×8192 load 的全部 3203 个块（面积 2,578,457、周长 715,398 一致）。
- 修订 load 的 13600 行答案与 `tests/naive_oracle.cpp`（独立像素实现、逐版本重建掩码、
  4/8 两次洪泛）**逐行完全一致**；其中 810 个版本查询段为背景，均正确报 `-1 0 0`。
- 外部预览 `sample/round_preview.py 7 contrast` 的 `active_run_counts=[5,4,5]` 作为
  起始现象对照（注意它是顺序翻转计数，不是分支连通答案；真正的分支语义以本组件与
  像素预言机为准）。

## 5. 备注

- `run_tests.py` 会在 `build/` 与 `work/` 下生成产物（已在 `.gitignore`）；
  `sample/` 目录全程只读使用，未修改任何随题材料。
- 资源数字为同机实测；更换机器/负载会有差异，复测命令见上。
- 组件接受满足同一契约的新输入（不同 `--seed` 只改变版本树与查询选择，
  load 几何不变；小样与其它档位同样支持）。
