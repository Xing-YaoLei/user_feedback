# config_pack_loader —— 有限装载空间下的配置资源包加载模块（CODE-238）

给配置客户端用的资源包加载规划模块（Python 3.10+，仅标准库；在
macOS + Python 3.14 下验证）。配置版本引用**按内容身份区分的字典块**，
模块在给定块大小、启用版本、目标版本、已加载块和装载上限后，产出一份
**可执行的加载顺序（逐出 / 加载 / 切换）与全程峰值占用**；空间不足或
关键块仍被旧版本读者持有时，返回阻塞结果并**点名需要释放的读者引用**，
当前启用版本保持不变、继续服务。

## 需求与实现对照

| 题面要求 | 实现位置 | 测试覆盖 |
| --- | --- | --- |
| 版本引用按内容身份区分的字典块 | `identity.py`：`DictBlock.from_content` 用规范 JSON 的 sha256 生成 `block_id`，同内容与键顺序无关 | `tests/test_content_identity.py` |
| 输入：块大小、启用版本、目标版本、已加载块、装载上限 | `model.py: UpgradeRequest` | 全部测试 |
| 当前配置继续服务，目标块全部就绪才能切换 | 计划末步为 `SWITCH`；`store.execute_plan` 的切换门禁再次校验目标块全部驻留；BLOCKED 不产生操作、客户端不翻转版本 | `test_planner_success.py`、`test_planner_blocked.py`、`test_planner_edge_cases.py` |
| 旧版本读者持有的块要等释放才可移出 | `model.BlockHold` + `readers.ReaderRegistry`（含可控 `FakeClock`/TTL）；pinned 块不进可执行顺序，阻塞时输出 `PendingRelease` | `test_planner_blocked.py`、`test_reader_old_block.py`、`test_reader_registry.py` |
| 两个版本引用同一块只计一次 | 新旧引用取交集 `shared_block_ids`；目标工作集按去重 id 求和，共享块不加载、不逐出、峰值只计一次 | `test_content_identity.py::test_shared_content_block_counted_once_in_plan`、`test_planner_success.py` |
| 返回可执行加载顺序及峰值 | `planner.plan_upgrade` 返回带逐步容量快照的 `Operation` 序列与 `peak_usage`；`store.execute_plan` 用内存 `BlockStore` 真实执行并做容量校验 | `test_planner_success.py::test_execute_plan_against_in_memory_store` 等 |
| 空间不足时指出待释放引用并保持当前版本 | BLOCKED 计划含 `shortfall` 与 `pending_releases`（reader/version/block/size）；`ConfigClient.upgrade` 原样返回且 `active_version` 不变 | `test_planner_blocked.py`、`test_reader_old_block.py` |
| 用几块可清除缓存 + 一块新旧共享大字典核对两种结果 | `config_pack_loader/scenario.py` 标准合成场景（3 块缓存 + 120 的共享大字典 + 2 个新块） | `test_planner_success.py`（结果一，峰值 264/300）、`test_planner_blocked.py`（结果二，250 上限 + 读者持有 metrics，缺口 14；释放后峰值 240/250） |

## 目录结构

```
workspace/
├── config_pack_loader/        # 可调用的 Python 模块（包）
│   ├── __init__.py            # 公共 API 导出
│   ├── identity.py            # 内容身份、DictBlock（规范 JSON + sha256）
│   ├── model.py               # UpgradeRequest / UpgradePlan / Operation / ...
│   ├── planner.py             # 核心规划算法（纯函数，无外部状态）
│   ├── readers.py             # 旧版本读者租约注册表
│   ├── clock.py               # Clock 协议、SystemClock、FakeClock
│   ├── store.py               # BlockStore 适配器、execute_plan、ConfigClient
│   ├── report.py              # 中文文本报告 render_plan
│   ├── scenario.py            # 题面标准合成场景（演示与测试共用）
│   ├── demo.py / __main__.py  # `python3 -m config_pack_loader` 演示
│   └── errors.py              # 异常类型
└── tests/                     # 可重复的本地断言（unittest，44 个用例）
    ├── _support.py            # 路径引导与扩展夹具
    ├── test_content_identity.py
    ├── test_planner_success.py
    ├── test_planner_blocked.py
    ├── test_reader_old_block.py
    ├── test_reader_registry.py
    └── test_planner_edge_cases.py
```

## 验证入口

在项目根目录（本 README 所在目录）运行题面指定命令：

```bash
python3 -B -m unittest discover -s tests -v
```

预期结尾：`Ran 44 tests ... OK`，退出码 0。测试全部使用本地合成数据与
内存适配器，不访问网络，不依赖第三方包。

也可以直接运行内置演示，它会依次打印“空间充足”和“空间不足 → 点名释放
→ 释放后成功”两段完整过程：

```bash
python3 -B -m config_pack_loader
```

根目录的 `quickstart.py` 是同一条 API 路径的最小可运行脚本（两种结果 +
释放恢复），可直接 `python3 -B quickstart.py` 执行。

## 快速使用

下面的片段与 `quickstart.py` 一致（省略了部分负载字面量，完整可运行版本
见该脚本）。

### 1. 构造内容身份字典块与版本

```python
from config_pack_loader import DictBlock, ConfigVersion

# 相同字典内容（与键顺序无关）得到相同 block_id —— 内容身份
shared = DictBlock.from_content(
    {"name": "shared-big-dictionary",
     "entries": {f"k{i}": {"v": i} for i in range(96)}},
    block_id="blk:shared",   # 也可省略，由规范内容 sha256 生成
    size=120,                # 题面输入的块大小（单位自洽即可：字节/KiB/权重）
)
cache_catalog = DictBlock("cache:catalog", 40, {"catalog": {"sku-1": "x"}})
cache_prices = DictBlock("cache:prices", 40, {"prices": {"sku-1": 100}})
cache_metrics = DictBlock("cache:metrics", 24, {"metrics": {"qps": 1234}})
new_rules = DictBlock("blk:rules", 70, {"rules": [{"id": "r1"}]})
new_features = DictBlock("blk:features", 50, {"features": {"f1": True}})

blocks = {b.block_id: b for b in
          [shared, cache_catalog, cache_prices, cache_metrics, new_rules, new_features]}

versions = {
    "config-v1": ConfigVersion("config-v1", ("blk:shared",)),
    "config-v2": ConfigVersion(
        "config-v2", ("blk:shared", "blk:rules", "blk:features")),
}
```

### 2. 规划并执行（空间充足）

```python
from config_pack_loader import UpgradeRequest, plan_upgrade, render_plan
from config_pack_loader import BlockStore, execute_plan

request = UpgradeRequest(
    blocks=blocks,
    versions=versions,
    active_version="config-v1",
    target_version="config-v2",
    loaded_blocks=("blk:shared", "cache:catalog",
                   "cache:prices", "cache:metrics"),
    capacity=300,
    holds=(),                      # 当前没有旧版本读者持有额外块
)
plan = plan_upgrade(request)
print(render_plan(plan))
# [可行] config-v1 -> config-v2 | 峰值 264/300（初始 224，终态 264）
#   新旧共享块（只计一次，合计 120）: blk:shared
#   执行顺序: 逐出 cache:catalog -> 逐出 cache:prices
#             -> 加载 blk:rules -> 加载 blk:features -> 切换

if plan.ok:
    store = BlockStore.with_catalog(blocks, capacity=300,
                                    loaded_blocks=request.loaded_blocks)
    execute_plan(plan, store)     # 每步都做容量校验；switch 过门禁
    # 此时 store.usage == 264，且 v2 引用的块全部驻留
```

`Operation` 上带有 `usage_before / usage_after / peak_after`，
`plan.peak_usage` 是含初始状态在内的全程峰值；规划是纯计算，可重复调用、
结果确定（排序键为 `(-size, block_id)`）。

### 3. 空间不足：读取待释放引用，保持当前版本

```python
from config_pack_loader import BlockHold

holds = (BlockHold(block_id="cache:metrics",
                   reader_id="reader-old-9",
                   version_id="config-v1"),)
plan = plan_upgrade(UpgradeRequest(
    blocks=blocks, versions=versions,
    active_version="config-v1", target_version="config-v2",
    loaded_blocks=("blk:shared", "cache:catalog",
                   "cache:prices", "cache:metrics"),
    capacity=250, holds=holds,
))
assert plan.blocked
print(plan.shortfall)          # 14
for ref in plan.pending_releases:
    print(ref.reader_id, ref.version_id, ref.block_id,
          ref.block_size, ref.reclaimable_size)
# reader-old-9 config-v1 cache:metrics 24 24
# 此时不要执行 plan.operations（为空）；当前版本仍是 config-v1。
```

调用方让旧读者结束读取后，用 `ReaderRegistry.release(reader_id)`
（或推进注入的 `FakeClock` 使 TTL 租约到期）更新持有快照，再次
`plan_upgrade` 即可得到可执行顺序——标准场景中释放后峰值为
`240/250`，三块缓存全部逐出、两个新块加载后切换到 v2。

### 4. 用 ConfigClient 串起完整生命周期

```python
from config_pack_loader import ConfigClient, FakeClock

clock = FakeClock(start=1000.0)          # 可控时钟，测试中可 advance
client = ConfigClient(
    blocks, versions, capacity=250,
    active_version="config-v1",
    loaded_blocks=("blk:shared", "cache:catalog",
                   "cache:prices", "cache:metrics"),
    clock=clock,
)
client.acquire_reader("reader-old-9", version_id="config-v1",
                      block_ids=("cache:metrics",), ttl=30)

result = client.upgrade("config-v2")      # 阻塞：返回 BLOCKED，v1 保持
assert result.blocked and client.is_serving("config-v1")

client.release_reader("reader-old-9")     # 旧读者释放引用
result = client.upgrade("config-v2")      # 规划 + 执行 + 翻转启用版本
assert result.ok and client.is_serving("config-v2")
```

## 算法与语义约定

1. **去重**：版本引用按 `block_id` 去重；新旧版本交集即共享块，
   在初始驻留、回收核算、目标工作集与峰值中都只算一个物理块。
2. **缺口公式**：设初始驻留 `U0`、目标缺失块大小之和 `L`、上限 `C`，
   则至少需回收 `R = max(0, U0 + L - C)`。
3. **候选与持有**：可逐出候选 = 已加载且目标不需要的块（可清除缓存、
   被取代的旧块）；带活动 `BlockHold` 的块为 pinned，不进入当前可执行
   顺序。选择策略为确定性的“大小降序、id 升序贪心”，直到回收量覆盖 R；
   选择结果再经逐步模拟验证容量。
4. **顺序与峰值**：固定“先全部逐出、再按版本声明顺序加载、最后切换”。
   逐出单调降占用、加载单调升占用，因此模拟出的最大占用就是可达到的
   峰值；执行器在真实存储上逐拍校验，越界会抛 `CapacityExceeded`。
5. **阻塞与待释放**：无持有候选的最大回收量仍小于 R 时，按同样的
   确定性顺序挑选足以补齐 `shortfall` 的 pinned 块，并对这些块的每条
   读者引用生成一个 `PendingRelease`（同一块被多个读者持有时逐条列出，
   必须全部释放）。若连 pinned 候选都不够，则 `pending_releases` 为空，
   原因明确说明只能调大上限或精简目标。
6. **切换门禁**：`SWITCH` 是唯一的切换点，执行前校验目标版本所有块
   均驻留；BLOCKED 计划不允许执行。规划器本身是纯函数，不触碰存储或
   版本指针；状态翻转由 `ConfigClient.upgrade` 在执行成功后完成。

## 接入真实环境

- 块目录中的 `DictBlock.payload` 可携带真实字典数据；也可以实现
  `BlockSource.get_block(block_id) -> DictBlock`（例如从配置包仓库或
  本地磁盘按内容 id 读取），传给 `BlockStore(source, capacity)`，
  规划算法与测试无需改动。
- `Clock` 协议只有一个 `now() -> float`；生产用默认的 `SystemClock`
  （`time.monotonic`），测试注入 `FakeClock` 确定性地驱动租约到期。
- 所有合成数据都在本工作区内（`config_pack_loader/scenario.py` 与
  `tests/`），运行测试与演示不产生网络访问。

## 测试说明

`python3 -B -m unittest discover -s tests -v` 共 44 个用例，覆盖：

- 内容身份的稳定性与去重计数（6）；
- 题面主场景成功路径的精确顺序、逐步快照、峰值 264、存储执行与客户端
  切换（5）；
- 主场景阻塞路径的精确 `PendingRelease`、客户端保持 v1 与存储零变更、
  显式释放 / FakeClock TTL 到期两条恢复路径、纯容量不足分支（5）；
- 旧版本独有块被单个 / 两个读者持有的释放规则（4）；
- 租约注册表与可控时钟（6）；
- 同版本无操作、目标块预载、峰值恰好等于上限、单缓存恰好补缺口、
  非法输入（含启用版本块未驻留）、容量/切换门禁、BLOCKED 计划拒执行、
  事件回调与报告渲染（18）。
