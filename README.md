# compact_topic —— 压缩主题模块

一个纯 Python（3.14，无第三方依赖）实现的**日志压缩主题**：写入和删除都带
全局递增序号，压缩后仍为慢订阅者保留清理旧值所需的墓碑，新订阅者直接拿到
当前位置的完整键值视图。

## 目录结构

```
compact_topic/
  __init__.py        # 公共 API 导出
  __main__.py        # python3 -m compact_topic 演示
  clock.py           # Clock 协议、SystemClock、可控的 FakeClock
  errors.py          # 异常类型
  models.py          # Record / Snapshot / 各读取结果 / 压缩报告
  store.py           # TopicStore 协议、内存存储、目录文件存储
  subscription.py    # 订阅状态机（快照阶段 → 实时阶段）
  topic.py           # Topic：写入、视图、快照、压缩与保留
tests/               # unittest 用例，python3 -B -m unittest discover -s tests -v
```

## 核心语义

| 概念 | 说明 |
| --- | --- |
| 序号 `sequence` | 从 1 开始全局严格递增；普通写入和删除墓碑各自占用一个序号。高水位独立持久化，日志被整体压缩也不复用序号。 |
| 墓碑 `tombstone` | `delete(key)` 写入的删除记录；与值恰好为 `None` 的普通写入用 `tombstone` 标志区分。 |
| 快照 `Snapshot` | 某个高水位上按键排序、独立固化的不可变视图。快照创建后，后续压缩不影响正在翻页的读者。 |
| 订阅阶段 | 新订阅/重置后先 `snapshot`（分页读完完整视图），再进入 `live`（从快照高水位接续实时日志）。 |
| 保留下界 `horizon` | 所有**有效订阅**（未关闭、未长期离线）的最慢有效进度取最小值；序号大于下界的记录一律不回收。 |
| 墓碑保留 | 下界以内某键的最后一条是墓碑、且仍有订阅停在删除之前时，墓碑必须保留；所有订阅越过删除点后才回收。 |
| 离线重置 | 实时读取时若订阅超过 `offline_timeout` 未活动，或保存位置已落在压缩区间之前，返回 `ResetNotification`：内含新的完整视图与接续位置。 |

## 快速上手

### 1. 写入与当前视图

```python
from compact_topic import Topic, FakeClock

clock = FakeClock()                       # 测试用可控时钟
topic = Topic(name="demo", clock=clock)

topic.append("a", 1)
topic.append("b", 2)
topic.append("a", 3)                      # a 的最新值变为 3
topic.delete("b")                         # 写入删除墓碑
topic.current_view()                      # {'a': 3}
topic.high_water                          # 4
```

### 2. 新订阅者：先完整视图，再接续实时日志

```python
sub = topic.subscribe("newbie")

while True:
    result = sub.poll(max_records=100)    # 快照阶段返回 SnapshotPage
    # result.items 为本页键值对，result.is_last 表示最后一页
    if result.is_last:
        follow = result.follow_position   # 接续位置 = 快照高水位
        break

batch = sub.poll()                        # 进入 live 阶段，返回 RecordBatch
for record in batch.records:
    ...
sub.ack(batch.next_position)              # 确认进度，推进保留下界
```

### 3. 删除后立即重建，翻页读者不受影响

```python
pager = topic.subscribe("pager")
pager.poll(max_records=1)                 # 只读了快照第一页
topic.delete("a")                         # 墓碑
topic.append("a", "new")                  # 同键重建
pager.poll(max_records=1)                 # 仍是同一份快照的旧视图
batch = pager.poll()                      # 按序读到墓碑、重建两条记录
```

### 4. 压缩：保留量随有效订阅进度变化

```python
report = topic.compact()
report.horizon                            # 当前保留下界
report.dropped_sequences                  # 被回收的序号
report.dropped_tombstones                 # 被回收的墓碑数
```

### 5. 长期离线 → 明确的重置结果

```python
clock.advance(60)                         # 时钟快进，超过 offline_timeout
result = sub.poll()
# type(result) is ResetNotification
result.reason                             # 'offline_timeout' / 'offset_out_of_range' / 'manual_reset'
result.view                               # 新的完整视图 dict
result.follow_position                    # 接续位置
sub.ack(result.follow_position)
```

也可以显式要求重置：`sub.reset()`。

### 6. 目录持久化（进程重启可恢复）

```python
topic = Topic.open_directory("./data", name="demo", clock=FakeClock())
# 写入/订阅状态会落到 ./data 下：
#   log.jsonl、high_water.json、snapshots/、subscriptions/
topic2 = Topic.open_directory("./data", name="demo", clock=FakeClock())
sub = topic2.get_subscription("newbie")   # 订阅从上次确认的位置继续
```

键和值需要是 JSON 可序列化类型。文件写入采用临时文件 + 原子替换。

## 自定义适配器

存储面向 `compact_topic.TopicStore` 协议（见 `store.py`），实现
高水位读写、日志读写、快照读写、订阅状态读写即可接入自己的后端。
时钟面向 `compact_topic.Clock` 协议，只需实现 `now() -> float`。

## 运行验证

```bash
# 测试（题目指定入口）
python3 -B -m unittest discover -s tests -v

# 端到端演示（内存数据，不落盘）
python3 -B -m compact_topic
```

## 设计备注

* **为什么高水位要单独存？** 没有任何有效订阅时，压缩可能把日志清空；
  若高水位由“最后一条记录”推导，下一次写入就会复用旧序号。高水位作为
  单调计数器独立持久化，保证序号永不复用。
* **为什么快照要独立固化而不是引用日志？** 翻页读者可能横跨多次压缩；
  快照把视图复制保存，日志回收墓碑不会让读者读到半新半旧的视图。
* **重置为什么直接给完整视图而不是抛异常？** 题面要求“明确返回新的完整
  视图及其接续位置”，因此建模为 `ResetNotification` 这一普通返回值，
  调用方无需用异常处理正常的控制流。
