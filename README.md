# AI-003 全遮挡注意力行夹在有效查询之间 —— 交付说明

## 交付文件

| 文件 | 作用 |
| --- | --- |
| `solution.py` | 本题实现。入口 `solve(data)`（别名 `run` / `acoustic_readout`），输入 `data=(r, c, z)`，返回 `(m, 3)` float64 CPU 张量，行序与输入一致；`python solution.py` 可打印随题公开样例。 |
| `run_tests.py` | 本题本地验收入口（也是题库配置的 verification 命令）：`/Users/yaoleyxing/Desktop/feedback-studio/outputs/ai-infra-pro231-290-20261211/runtime/bin/python run_tests.py`。205 项断言，全部通过时退出码 0；同时写出 `test_report.json`（机器可读结果）与 `test_run.log`（完整文字日志）。 |
| `fixture.py` / `question.json` | 随题原始材料，未修改。 |
| `test_report.json` / `test_run.log` | 最近一次实际运行的覆盖、逐项误差与 profiler 资源读数证据。 |

无需编译 C++、无需下载任何模型或数据；仅使用 Python 3.11 + PyTorch 2.2.2 CPU。

## 语义与契约映射

`fixture.reference` 的计算为：

```text
mask = ((c + z) % 7 != 0) & (z % 11 != 0)
s    = (r*18 + c % 9).masked_fill(~mask, -inf)
p    = softmax(s, dim=1).nan_to_num()
out  = stack([(p*(c%13-6)).sum(1), (p*(c%5)).sum(1), mask.any(1).double()], dim=1)
```

`solution.solve` 严格复现该语义，但改为**逐行 + 列分块的在线 softmax**：

1. 逐行处理 `r[i]` 与行 ID `z[i]`，掩码仍用 PyTorch 取模/比较算子在小块上计算，
   与参考同 dtype、同广播语义；
2. 每行按 `CHUNK_COLS = 256` 列切块。每个块只产生长度 ≤ 256 的一维张量：
   float64/int64 tile ≤ 2048 字节，bool tile ≤ 256 字节；
3. 在线维护 `running_max`、指数和 `L`、两个加权分子 `A1/A2`
   （权重分别为 `c%13-6` 与 `c%5`）。新块到来时按 `exp(old_max-new_max)`
   重标定旧累加器，再并入相对新最大值的块贡献；结束时读数为 `A1/L`、`A2/L`；
4. `z % 11 == 0` 的行在行级直接返回精确 `[0.0, 0.0, 0.0]`（标志 0）；
   对 `n=1` 等由 `mod 7` 单独造成全遮挡的边界行，由“块内无获准位置”的
   防御分支同样返回精确零；有效行标志为 `1.0`；
5. 计算只依赖每行自己的 `(r[i], z[i])` 与共享 `c`，因此行重排、任意子批、
   超长行三行分开/逆序到达后，按 `z` 中的原始 ID 回配即可得到相同结果。

## 资源约束（≤ 32768 字节/单算子）

题面计量口径是 PyTorch CPU profiler（`profile_memory=True`）中单个算子事件的
正向 `self_cpu_memory_usage`。该读数由 profiler 把时间区间内的 `[memory]`
分配/释放事件按时间重叠归属到算子；微秒级时间戳下，相邻短算子边界上的同一块
分配可能被多个事件计入，实测会使个别叶子算子读数达到其真实 tile 字节数的
约 2~3 倍。因此把 tile 压到 2048 字节，为归属噪声留出数量级余量。

`run_tests.py` 对全部 4 种 `(A,B)` 组合 × 复核种子 `13/61/97`（外加
`7/42/2026` 冗余种子）、`long_row`、三个超长单行、同步重排样本、子批样本，
分别用 `torch.profiler.profile` 与（最重两例）`torch.autograd.profiler.profile`
两条读取路径实测；每次调用前先预热一次，正式计量包裹 `solution.solve(data)`
（输入在 profiler 外预先构造，符合“输入先构造；从接收张量到返回结果”）。

最近一次完整运行（Python 3.11.16 / torch 2.2.2 / 单线程 / macOS arm64）：

- 205/205 检查通过，退出码 0，套件耗时约 3.3 s；
- 本实现所有被计量调用的最大 `self_cpu_memory_usage = 4104 B`
  （门限 32768 B，余量约 8 倍）；
- 另做过 64 次 profiler 重复会话压力（4 个代表负载 × torch 10 次 +
  autograd 6 次），两条路径的最坏读数均为 4104 B；
- 对照：未分块的原始 `fixture.reference` 在同一 profiler 口径下最重批为
  513624 B、`long_row` 为 396264 B（与题库“出题校准”记录的
  505232~515120 / 16511 列长行量级一致），其越界由测试中的对照断言记录。

## 数值精度

全程 binary64。分块在线求和与整行 softmax 仅有求和顺序/重标定带来的 ulp 差异：

- 24 个 `make(A,B,seed)` 网格 + `long_row` 对 `fixture.reference` 的
  最大绝对误差约 `5.3e-15`，最大相对误差约 `2e-14`，远严于
  `atol=rtol=1e-9`（题面“绝对误差和相对误差各取 1e-9，按二者之和判定”，
  测试同时给出 `torch.allclose(atol=1e-9, rtol=1e-9)` 与逐元素
  `max(|Δ| + |Δ|/|ref|)`）；
- 随题样例 `make(False,False,13)` 前四项与 `question.json` 公布字面量的
  最大差为 `8.9e-16`（最后 1 ulp 级），首行精确为 `[0,0,0]`。

## 覆盖的验收条件

- 数值：四种组合 × 种子 13/61/97（题库使用说明指明 13 为公开小例、61/97
  列入复核）+ 额外种子；`long_row(103)`；逐项形状/dtype/误差；
- 零行与邻行：网格内 118 个 `z%11==0` 行逐行断言输出严格等于三个 0；
  专门构造 ID `[10,11,12]`（ID=11 全遮挡夹在两个有效行之间）与
  `n=1, z=[7,1,0]` 的 mod7 全遮挡边界；
- 顺序/ID：12 个复核网格的同步行重排（`r` 与 `z` 同一排列），既直接对照
  重排数据上的 `fixture.reference`，又按 `z` 中 ID 映射回原序比对；
- 子批：3 行/4 行分组拼回；重负载批分组乱序到达后按 ID 装配；
  `long_row` 三行分开正序与逆序（ID 7/12/17）到达；
- 资源：见上；另断言输出始终为 CPU float64、torch 2.2.x；
- 确定性：同一输入两次调用 `torch.equal` 逐位一致。

## 运行条件与复现

```bash
/Users/yaoleyxing/Desktop/feedback-studio/outputs/ai-infra-pro231-290-20261211/runtime/bin/python run_tests.py
# 隔离模式同样通过：
.../runtime/bin/python -I run_tests.py
# 单独看样例：
.../runtime/bin/python solution.py
```

环境：macOS（Darwin 25.6 / arm64），Python 3.11.16，PyTorch 2.2.2 CPU，
`torch.set_num_threads(1)`；无网络访问、无外部工作区、无磁盘中间文件
（`run_tests.py` 自身的报告/日志除外）。

## 设计取舍说明

- 采用纯 PyTorch  eager 分块算子而非 C++ 扩展：所有数值张量运算都走
  PyTorch CPU 算子，无需编译即可在验证副本中直接运行，内存行为与题面
  profiler 口径直接对应；题目给出的 clang++ 工具链对本题 Python 材料非必需。
- 跨块的在线状态用 Python float（binary64）标量累加，不引入随行宽增长的
  张量工作区；块内的 max/exp/乘加/归约全部仍是 PyTorch float64 算子。
- `CHUNK_COLS` 可通过 `solve(data, chunk=...)` 调整；默认 256 是在
  “单算子计量余量”与“算子数量/耗时”之间的保守选择（整套 205 项约 3 s）。
