# service_discovery — 分片服务发现的解析与负结果缓存

针对 CODE-229（并行查询时避免缓存虚假的空服务）的实现。当服务发现查不到实例时，
客户端可以在短 TTL 内复用“确定为空”的结果；但**只有当查询范围涉及的每个相关分片
都在同一个分片目录版本上明确返回空结果时，该范围才允许被缓存为空**。任何分片不可用、
超时、响应迟到、版本不一致或分片身份不匹配，都会把对应范围标记为**未知**，而不是空。

## 核心语义（不变量）

1. **同版本全分片空才缓存**：一次查询 `(范围 S, 目录版本 V)` 先由 `ShardDirectory`
   计算每个相关分片及其覆盖片段；只有所有片段都收到**及时、已解析、`dir_version == V`、
   明确为空**的响应，才写入一张 `EmptyCertificate`（负缓存证书）。
2. **部分失败必须注明未知范围**：超时 / 不可用 / 协议错误 / 迟到 / 版本不一致 /
   无分配，都会在 `QueryResult.unknown` 中给出片段、分片与机器可读原因
   （`UnknownReason`），`unknown_ranges` 返回合并后的区间列表。
3. **实例与未覆盖范围同时返回**：部分分片返回实例时，`QueryResult.instances`
   （及带证据来源的 `observations`）照常返回，其余无证据片段列入 `unknown_ranges`。
4. **旧缓存按“对应证据”沿用**：缓存证书保存每个分片的证据片段
   `(shard_id, range, dir_version)`。重分配或查询范围变化后，当前片段
   `(shard, R)` 只有在某张未过期证书中存在**同一 shard 身份**且其证据区间覆盖 `R`
   时才可复用；范围的其余残段或换了新分片的区间必须重新查询。TTL 由可注入时钟驱动。

调用方通过 `QueryResult.status` 直接区分四种结果：

| status | 含义 | `confirmed_empty` |
| --- | --- | --- |
| `empty_confirmed` | 整个范围都有合格的明确空证据 | `True` |
| `instances` | 全部片段有证据且至少一个实例 | `False` |
| `partial` | 部分片段有证据（实例或空），其余未知 | `False` |
| `unknown` | 没有任何片段获得合格证据 | `False` |

> 关键场景：旧分片的空响应迟到（例如载荷还是旧目录版本 `v1`、到达时间超过截止时刻），
> 同时新分片在截止时刻超时。聚合结果是 `unknown` + 合并未知区间 `[0, 200)`，
> 旧空响应进入 `late`/`discarded` 诊断但**不会写入缓存**。

## 运行验证

```bash
# 项目根目录（本文件所在目录）执行
python3 -B -m unittest discover -s tests -v
```

当前共 61 个可重复断言（纯内存、无网络、无真实 sleep；时间与故障均由
`FakeClock` / `ScriptedTransport` / `InMemoryShardTransport` 控制）。

内置确定性场景演示（包含题面的迟到旧分片 + 新分片超时，以及缓存复用/重分配/TTL）：

```bash
python3 -B -m service_discovery demo
```

解析 CLI（也可作为解析模块的命令行入口）：

```bash
python3 -B -m service_discovery parse '{"shard_id":"a","dir_version":1,"status":"empty"}'
echo '{"shard_id":"a","dir_version":1,"instances":[]}' | python3 -B -m service_discovery parse
```

## 目录结构

```
service_discovery/
  ranges.py        # KeyRange 半开区间、交集/差集/合并
  clock.py         # Clock 协议、SystemClock、FakeClock（可控时钟）
  errors.py        # ParseError / ShardTimeout / ShardUnavailable / ...
  model.py         # Instance、ShardResponse、QueryStatus、UnknownReason、QueryResult 相关类型
  parsing.py       # parse_response / parse_instance：线协议严格解析与校验
  directory.py     # ShardDirectory（目录版本+分片归属）、build_plan、parse_directory
  cache.py         # NegativeResultCache、EmptyCertificate、PieceEvidence（TTL + 对应证据复用）
  transport.py     # ShardTransport 协议、ScriptedTransport、ScriptedCall、InMemoryShardTransport
  aggregator.py    # DiscoveryClient.query：缓存规划 -> 扇出 -> 资格判定 -> 聚合/写缓存
  demo.py          # 题面场景的确定性复现（run_demo）
  __main__.py      # python -m service_discovery [demo|parse]
tests/             # 6 个 unittest 模块，61 个断言
README.md
pyproject.toml
```

## 快速上手

```python
from service_discovery import (
    DiscoveryClient, FakeClock, ScriptedTransport, ScriptedCall,
    parse_directory, KeyRange, QueryStatus,
)

# 1) 一次分片目录快照（版本 1：alpha 管 [0,100)，beta 管 [100,200)）
directory = parse_directory({
    "version": 1,
    "shards": {"alpha": [[0, 100]], "beta": [[100, 200]]},
})

# 2) 适配器：测试/模拟用脚本化传输；生产环境实现 ShardTransport 协议即可
transport = ScriptedTransport({
    "alpha": [ScriptedCall.empty("alpha", 1, at=0.5)],
    "beta":  [ScriptedCall.empty("beta", 1, at=0.5)],
})

# 3) 可控时钟 + 30 秒负缓存 TTL
clock = FakeClock(0.0)
client = DiscoveryClient(transport, clock=clock, timeout=5.0, cache_ttl=30.0)

result = client.query(KeyRange(0, 200), directory)
assert result.status is QueryStatus.EMPTY_CONFIRMED
assert result.confirmed_empty
assert len(client.cache) == 1

# 4) TTL 内同样的查询直接命中缓存，不再调用任何分片
again = client.query((0, 200), directory)
assert again.confirmed_empty
assert len(transport.calls) == 2  # 只有第一次的两次调用
```

### 题面竞赛场景：迟到的旧空响应 + 新分片超时

```python
v2 = parse_directory({
    "version": 2,
    "shards": {"old-shard": [[0, 100]], "new-shard": [[100, 200]]},
})
transport = ScriptedTransport({
    # 旧分片的 v1 空响应在 12s 才到（截止 10s）：既迟到又版本不一致
    "old-shard": [ScriptedCall.raw(
        {"shard_id": "old-shard", "dir_version": 1, "status": "empty"}, at=12.0)],
    # 新分片在 10s 超时
    "new-shard": [ScriptedCall.timeout(at=10.0)],
})
client = DiscoveryClient(transport, clock=FakeClock(0.0), timeout=10.0)
result = client.query(KeyRange(0, 200), v2)

assert result.status is QueryStatus.UNKNOWN          # 调用方明确区分未知 vs 确定为空
assert not result.confirmed_empty
assert result.unknown_ranges == (KeyRange(0, 200),)
assert len(client.cache) == 0                        # 虚假的空服务没有被缓存
old = next(u for u in result.unknown if u.shard_id == "old-shard")
assert "late_response" in old.reason_codes()
assert "version_mismatch" in old.reason_codes()
new = next(u for u in result.unknown if u.shard_id == "new-shard")
assert new.reason_codes() == ("timeout",)
```

### 重分配 / 范围变化后的缓存沿用

```python
# 第一次：v1 下 alpha[0,100]、beta[100,200] 全空 -> 证书 C1（v1）
# 重分配到 v2：alpha[0,120]（保留）、gamma[120,200]（替换 beta）
v2 = parse_directory({"version": 2,
                      "shards": {"alpha": [[0, 120]], "gamma": [[120, 200]]}})
result = client.query(KeyRange(0, 200), v2)
# alpha 的 [0,100) 与 C1 中同一 shard 证据对应 -> 复用；
# [100,120) 残段和 gamma 的 [120,200) 无对应证据 -> 实时查询。
assert result.confirmed_empty
assert [(c.shard_id, str(c.range), c.dir_version) for c in transport.calls] == \
       [("alpha", "[100, 120)", 2), ("gamma", "[120, 200)", 2)]
```

规则细节见 `service_discovery/cache.py` 模块文档与 `tests/test_cache.py`、
`tests/test_aggregator.py::TestCacheReuseAcrossTopologyAndScope`。

## 线协议

分片响应（JSON 对象或 JSON 字符串/字节均可解析）：

```json
{
  "shard_id": "shard-a",
  "dir_version": 3,
  "status": "ok",
  "instances": [
    {"id": "inst-1", "address": "10.0.0.1:8080", "labels": {"zone": "a"}}
  ]
}
```

- `status` 可选，取值 `ok` / `empty`；缺省时按 `instances` 推断。
- `status: "ok"` 且 `instances: []` 是**明确空**；`status: "empty"` 也是明确空。
- `status: "empty"` 与非空 `instances` 同时出现、版本不是非负整数、缺少
  `shard_id`/`id`、JSON 非法等情况一律抛 `ParseError`，不会被当作空。

分片目录：

```json
{"version": 2, "shards": {"old-shard": [[0, 100]], "new-shard": [[100, 200]]}}
```

每个分片的范围还支持 `[{"start": 0, "end": 100}]`、`[0, 100]` 单对、
`{"ranges": [[0, 100]]}` 等形式，见 `parse_directory`。

## 接入真实分片后端

实现 `service_discovery.transport.ShardTransport` 协议即可，无需改动聚合/缓存：

```python
class HttpShardTransport:
    def __init__(self, http_client, clock): ...
    def fetch(self, call: ShardCall) -> CallOutcome:
        started = self.clock.now()
        try:
            raw = self.http_client.get(
                f"http://{call.shard_id}/discover",
                params={"range_start": call.range.start, "range_end": call.range.end,
                        "dir_version": call.dir_version, "timeout": call.timeout},
                timeout=call.timeout,
            )
            response = parse_response(raw.json())   # 解析失败 -> 让 ParseError 包成 CallFailure
            return CallResponse(response, at=self.clock.now() - started)
        except TimeoutError as exc:
            return CallFailure(ShardTimeout(str(exc)), at=call.timeout)
        except (ConnectionError, OSError) as exc:
            return CallFailure(ShardUnavailable(str(exc)), at=self.clock.now() - started)
```

注意 `CallResponse.at` 是相对查询起点的逻辑耗时（秒），聚合器用它与
`timeout` 比较判定迟到；测试中可用 `FakeClock` 与脚本化 `at` 完全确定性地复现竞态。

## 测试覆盖

- `tests/test_ranges.py`：区间运算、合并、强制转换、非法参数。
- `tests/test_parsing.py`：响应/目录解析、JSON 文本、全部校验失败路径。
- `tests/test_directory.py`：相关分片计算、裁剪、未分配区间、重分配。
- `tests/test_cache.py`：命中/缩小/扩大/换分片/TTL 过期/清理/统计。
- `tests/test_aggregator.py`：全空缓存、TTL 复用与刷新、超时/不可用/协议错误/
  版本不一致、题面迟到竞态、实例+未知范围、重分配与范围变化的对应证据规则。
- `tests/test_scenarios.py`：`run_demo()` 进程内断言与 `python -m service_discovery`
  CLI 子进程验证。
