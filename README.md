# catalog-resolver — 服务目录版本解析模块

启动一组互相调用的中间服务前，需要从发现目录取出一套**能互相调用的版本**。
本模块在零依赖（仅 Python 3.14 标准库）前提下实现该解析器。

## 解析规则（与需求对应）

1. **目录即数据**：目录按「服务 → 版本」列出端点，以及该版本依赖的服务与版本范围。
2. **单修订快照**：一次解析开始时钉选一个不可变的目录修订（`CatalogRevision`）。
   解析期间发生的端点发布/下线对本次解析不可见——同一次解析只用一个修订。
3. **每服务一个共享版本**：同一次解析中，每个逻辑服务最多选定一个版本，
   供整组调用方共享；依赖环也按此规则处理。
4. **优先高版本**：候选版本按版本号降序尝试（贪心偏好）。
5. **局部最优冲突时回溯**：高版本选择导致共享依赖无法满足时，
   解析器在同版快照内继续搜索下一组可行组合，而不是直接失败。
6. **可达性门槛**：只有至少有一个**可达端点**的版本才能被选定，
   可达性通过注入的适配器（`ReachabilityProbe`）判断，便于测试与替换。
7. **无解时给出冲突路径**：返回结构化冲突报告——对每个卡住的服务列出
   依赖路径（如 `root -> a -> x`）、各路径要求的版本范围、允许版本，
   以及每个候选版本被排除的具体原因（范围不满足 / 不在允许版本 / 无可达端点 / 目录缺失）。

## 目录结构

```
catalog_resolver/
  __init__.py      # 公共 API 再导出
  errors.py        # VersionError / CatalogError / ResolutionError ...
  clock.py         # Clock 协议、SystemClock、可控 ManualClock
  versions.py      # Version、Constraint、VersionRange（范围交集、空区间检测）
  catalog.py       # Endpoint / Dependency / ServiceVersion / CatalogRevision / DiscoveryCatalog
  reachability.py  # ReachabilityProbe 协议、StaticReachability、ScriptedReachability
  resolver.py      # CatalogResolver、ResolutionRequest、ResolutionResult、冲突模型
tests/             # 45 个可重复的本地断言（unittest，无第三方依赖）
examples/demo.py   # 端到端可运行演示
```

## 快速开始

```python
from datetime import datetime, timezone

from catalog_resolver import (
    CatalogResolver, CatalogRevision, Dependency, Endpoint,
    ManualClock, ResolutionRequest, ServiceVersion, Version, VersionRange,
)

clock = ManualClock(datetime(2026, 12, 2, tzinfo=timezone.utc))

revision = CatalogRevision.build(
    [
        ServiceVersion("gateway", Version.parse("1.0.0"),
                       (Endpoint("http://gateway/1"),),
                       (Dependency("auth", VersionRange.parse(">=1.0.0,<2.0.0")),)),
        ServiceVersion("auth", Version.parse("1.0.0"), (Endpoint("http://auth/1"),)),
        ServiceVersion("auth", Version.parse("2.0.0"), (Endpoint("http://auth/2"),)),
    ],
    revision_id=1,
    published_at=clock.now(),
)

resolver = CatalogResolver()                      # 默认所有端点可达
request = ResolutionRequest.create("gateway", {"gateway": "*"})
result = resolver.resolve(request, revision=revision)

result.raise_if_unsatisfied()                    # 无解时抛 UnsatisfiableResolutionError
print(result.selected_versions)                  # {'gateway': '1.0.0', 'auth': '1.0.0'}
print(result.explain())                          # 中文可读报告（成功/冲突两种形态）
```

### 配合可发布的目录（自动钉选最新修订）

```python
catalog = DiscoveryCatalog(clock=ManualClock(...))
catalog.publish([...])                 # 修订 #1
catalog.publish_changes(               # 修订 #2：滚动发布端点变更
    upsert=[ServiceVersion(...)],
    remove=[("auth", "2.0.0")],
)
resolver = CatalogResolver(catalog)    # resolve() 开始时钉选 catalog.current
```

### 自定义可达性（生产健康检查 / 测试脚本）

```python
probe = StaticReachability(frozenset({("auth", "2.0.0")}))   # 指定服务版本不可达
resolver.resolve(request, revision=revision, probe=probe)

# 或任意脚本化判定（模拟端点抖动）
ScriptedReachability(lambda service, version, eps: () if service == "auth" else eps)
```

## 版本与范围语法

- 版本：点分数字，可选预发布后缀，如 `1`、`1.2.3`、`1.0.0-rc1`
  （预发布低于同号正式版；`1.2` 与 `1.2.0` 等价）。
- 范围：逗号分隔的**交集**，操作符 `==`（或裸版本/`=`）、`!=`、`>`、`>=`、`<`、`<=`；
  `*` 或空串表示任意版本。例：`>=1.0.0,<2.0.0`、`!=1.2.0`、`==1.4.2`。
- `allowed_versions` 每个服务可给范围字符串、`VersionRange`，或精确版本集合
  （`["1.0.0", "1.2.0"]`）；根服务必须出现在允许版本中。

## 冲突报告示例（无解）

```
解析失败：根服务 'root' 在目录修订 #1 找不到可共存的版本组合。
每个逻辑服务在同一次解析中只能选择一个有可达端点的共享版本。
冲突服务 'x'：
  说明：逻辑服务在同一次解析中只能选择一个共享版本
  依赖路径与范围：
    - 路径 root -> a -> x 要求 ==1.0.0（由 a 依赖）
    - 路径 root -> b -> x 要求 ==2.0.0（由 b 依赖）
  候选版本排除原因：
    - 1.0.0：==2.0.0
    - 2.0.0：==1.0.0
```

结构化字段同样可用：`result.conflicts[0].requirements`（路径+范围）、
`.candidate_rejections`（逐候选原因）、`.allowed`。

## 运行测试与演示

```bash
# 项目根目录下的验证入口
python3 -B -m unittest discover -s tests -v

# 端到端演示
python3 -B -m examples.demo
```

测试全部使用注入的 `ManualClock`、`StaticReachability`/`ScriptedReachability`
与内存目录快照，不访问网络、不依赖墙钟，可重复执行；所有临时数据仅存在于进程内存中。

## 设计要点

- **不可变快照**：`CatalogRevision`、`ServiceVersion`、`Version` 等均为 frozen
  数据类，映射经 `MappingProxyType` 冻结，钉选后无法被后续发布篡改。
- **确定性**：版本按比较规则排序、服务按发现顺序处理，重复解析结果逐字节一致；
  可达性结果在单次解析内缓存。
- **回溯而非枚举爆炸**：DFS 按高版本优先构造候选，冲突立即剪枝并回滚约束，
  保留搜索中最深、信息最全的失败点用于报告。
