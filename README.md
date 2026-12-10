# AI-015 梯度刚好抵消的嵌入行还算触碰过吗

两个独立 CPU 进程（rank 0 / rank 1）经 Gloo 后端汇总嵌入行的整数梯度。
每个进程只生成、只持有自己 rank 的样本分片；rank 1 将本地聚合结果一次性
应用到 rank 0，rank 0 输出与 `fixture.reference` 逐笔回放逐项相同的全表。

## 文件

- `fixture.py`：随题原始材料，未改动（`make` 造两片样本、`reference` 逐笔回放）。
- `question.json`：题面与公开验收条件，未改动。
- `solution.py`：分布式实现，单文件、无第三方依赖（仅 torch 标准库）。
- `run_tests.py`：本地测试入口。

## 运行

```bash
# 两个独立 OS 进程，Gloo  rendezvous 走 127.0.0.1 本机端口
python solution.py --rank 0 --a 0 --b 0 --seed 13 --master-port 59076 --out-dir out
python solution.py --rank 1 --a 0 --b 0 --seed 13 --master-port 59076 --out-dir out

# 本地测试（用题目指定解释器）
/Users/.../runtime/bin/python -I run_tests.py
```

实测环境：Python 3.11、PyTorch 2.2.2 CPU、`dist.is_gloo_available() == True`、
单线程（`torch.set_num_threads(1)`、`OMP_NUM_THREADS=1`），平台 macOS（Gloo CPU）。

## 聚合语义

- 每条样本为 `[row, grad, clock]`，同一行在一次更新中可被多次触碰。
- 按行聚合：整数梯度做**精确整数加法**（int64，无浮点误差），
  最近逻辑时刻取 `max(clock)`。
- 行只要被触碰过就进入聚合表；梯度贡献恰好抵消（和为 0）的行仍然保留
  `[row, 0, clock]`，而从未触碰的行根本不在表中——两者记录天然不同。
  真实数据示例：`make(False, False, 0)` 中行 2、3 即自然抵消，
  全表为 `[[0,-1,100002],[1,7,100007],[2,0,100012],[3,0,100013]]`。
- 输出按行号升序，格式 `[row, grad_sum, last_clock]`，与 `fixture.reference` 一致。

## 分片隔离与 RNG 对齐

行号由公开约定 `(i + j // 3) % 11` 得到（全表至多 11 行）。`make_shard` 每 rank
只构造自己那一片：rank 1 在取数前先丢弃 rank 0 会消耗的 `m*n` 个
`rng.randrange(-2, 3)`，使两片各自的随机数序列与 `fixture.build` 对应分片
逐笔相同（测试 test_05 逐元素断言），两端不存在任何共享样本。

## 通信协议与 8192 字节预算

单批、rank 1 → rank 0，仅两条 Gloo 消息，均为 int64 张量：

| 消息 | 内容 | 元素数 | 字节 |
|---|---|---:|---:|
| 1 | 长度字 `k`（rank1 触碰行数） | 1 | 8 |
| 2 | 扁平三元组 `[row,sum,clock, ...]`，row 升序 | 3k | 24k |

应用数据有效载荷（含约定的 int64 长度通知）合计 `8 + 24k` 字节。
`k ≤ 11`，理论最坏 `8 + 24×11 = 272` 字节 ≤ 8192。100 组参数实测最大值即 272。
`k=0` 时消息 2 为零长度张量，Gloo 收发已验证。

反向通道（rank 0 → rank 1）只有一个 int64 同步确认字（8 字节），
不承载任何样本数据。实际字节读数由 rank 1 写入 `stats_rank1.json`，
测试同时核对读数与协议公式、预算及反向通道用途。

## 测试覆盖（run_tests.py，6 个用例）

1. 题面样例总项数与前四项逐项相同，且与完整参考一致；
2. 8 组 `(a,b,seed)` 双独立进程端到端与逐笔回放逐项相同、行号有序；
3. 抵消行保留记录（合成用例 + seed=0 真实抵消行端到端），未触碰行缺席；
4. 载荷预算：长度字 8B、数据 24k B、合计公式核对、≤8192、反向通道仅同步；
5. 分片隔离与 RNG 对齐：每 rank 只持自己的片，且与参考对应分片逐笔相同；
6. 确认为两个独立 OS 进程（subprocess 启动、各自退出码与工件文件）。

另做过 25 种子 × 4 形状 = 100 组双进程扫描，0 失败。
