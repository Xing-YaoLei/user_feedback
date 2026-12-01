# config_preview

面向两种查看权限的配置预览组件。配置由若干命名源字段组成，每个源字段是一个
表达式（常量 / 引用 / 字符串拼接 / 按布尔条件选值），并声明自己的可见用户组。
求值时会记录每个字段**实际**依赖的源（含决定分支的条件），预览时按查看者
的权限决定字段值显示还是隐藏。

## 快速开始

```python
from config_preview import (
    Config, SourceField, concat, const, ref, select,
    ordinary_viewer, admin_viewer, HIDDEN,
)

config = Config([
    SourceField("greeting", const("hello")),
    SourceField("flag", const(True), visible_to="admin"),
    SourceField("banner", select(ref("flag"), const("A"), ref("greeting"))),
])

preview = config.preview(ordinary_viewer())
preview["banner"].status      # FieldStatus.HIDDEN
preview["banner"].value       # HIDDEN（等于 "<hidden>"）
preview["greeting"].value     # "hello"
preview.to_dict()             # JSON 友好结构

admin = config.preview(admin_viewer())
admin["banner"].value         # "A"
```

命令行入口：

```bash
python3 -m config_preview --config tests/fixtures/showcase.json --viewer ordinary
python3 -m config_preview --config tests/fixtures/showcase.json --viewer admin --json
```

## 表达式

| 形式 | 构造 | 说明 |
| --- | --- | --- |
| 常量 | `const(value)` / `{"const": value}` | 不依赖任何源 |
| 引用 | `ref("name")` / `{"ref": "name"}` | 依赖被引用字段及其传递依赖 |
| 拼接 | `concat(a, b, ...)` / `{"concat": [...]}` | 各段必须是字符串 |
| 条件选择 | `select(cond, a, b)` / `{"select": {...}}` | 条件必须是布尔值 |

`Select` 的实际依赖 = 条件的全部依赖 ∪ 被选中分支的全部依赖；未选中的分支
不计入。这决定了“受限条件 + 两个公开常量”的字段仍然会因条件受限而隐藏。

## 可见性规则

* 字段名始终出现在预览里。
* 字段值显示的充要条件：查看者有权看该字段本身，**且**有权看它全部实际依赖。
* 否则值固定为 `HIDDEN`（序列化为 `"<hidden>"`）。无论隐藏原因是“自身受限”、
  “依赖受限”还是“错误链碰到受限源”，对外形态一致，不能据此推断受限内容。
* 隐藏字段的依赖列表只列**与分支无关**的保证依赖（`config_preview.analysis`），
  且只列查看者有权看的源；因此不会因为“true 时列 A、false 时列 B”而泄漏
  受限条件的取值。
* 可见字段的依赖列表是查看者有权看到的那部分实际依赖（此时实际依赖全部可见）。
* 求值出错且所有涉及源都可见时，返回 `error` 状态，包含错误码、消息与错误位置
  （如 `banner.concat[1].ref(missing)`）。错误位置只含结构信息，不含值。

## 同一个中间值被多个字段引用

一次预览共享一个求值会话（`config_preview.expressions._Session`）：

* 每个源字段最多真正求值一次，`Config.evaluate()` 返回执行计数便于断言；
* 成功与失败结果都会缓存，失败结果会按引用路径重挂错误位置，指向最外层预览
  字段；
* 中间值若依赖受限源（或本身受限），所有引用它的字段都会隐藏——权限随依赖
  传递，不会因为“中间值名字是公开的”而放行。

## 服务端接口

`Config.evaluate()` / `Config.actual_dependencies()` 不按查看者过滤，供服务端
记录“每个字段实际依赖哪些源（含条件）”。不要把它们的输出直接发给查看者；
发给查看者用 `Config.preview(...).to_dict()`。

## 目录

```
config_preview/
  __init__.py      公共导出
  __main__.py      命令行入口
  expressions.py   表达式 DSL、求值、共享缓存、错误定位
  analysis.py      与分支无关的保证依赖（隐藏态展示用）
  errors.py        错误码与错误位置
  loader.py        JSON 数据适配器
  permissions.py   查看者与用户组
  preview.py       Config / SourceField / Preview
tests/             可重复的本地断言
examples/demo.py   演示脚本
```

## 验证

```bash
python3 -B -m unittest discover -s tests -v
```
