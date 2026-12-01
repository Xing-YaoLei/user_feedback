# config_rehearsal — 为配置切换预演一份全程合法的修改顺序

配置中心逐项修改配置，应用在**每项生效后**重新校验整组参数。本模块回答一个发布前的问题：

> 从当前配置走到目标配置，是否存在一条“每次只改一项、任意中间状态都满足全部约束”的修改顺序？
> 如果有，最短的是哪一条？如果没有，是被哪些字段/约束卡住、可以停在哪些状态？

## 快速开始

```bash
python3 -B -m unittest discover -s tests -v      # 全部本地断言
python3 -B -m config_rehearsal examples/swap.json # 命令行预演（JSON 输出）
```

要求 Python 3.10+（本仓库在 Python 3.14 上验证），仅用标准库。

## Python 入口

```python
from config_rehearsal import rehearse, eq, neq, field, implies

plan = rehearse(
    initial={"a": 1, "b": 2},
    target={"a": 2, "b": 1},
    allowed_values={"a": [1, 2], "b": [1, 2]},
    constraints=[neq("a", field("b"))],       # a 与 b 全程互异
    transition_values={"a": [0], "b": [0]},    # 调用方提供的过渡值
)
print(plan.feasible)          # True
print([(s.field, s.value) for s in plan.steps])
# [('a', 0), ('b', 1), ('a', 2)]  —— 借 0 腾位，3 步完成
```

### `rehearse(initial, target, allowed_values, constraints=(), transition_values=None, *, allow_transition_values=True, state_limit=200000)`

- **`initial` / `target`**：字段名 → 值。字段集合必须与 `allowed_values` 完全一致；目标值必须来自该字段声明的取值。
  `initial` 允许已经违反约束（例如线上状态已漂移），此时会在 `initial_violations` 中报告；规划仍会继续，但**第一步之后**的状态必须合法。
- **`allowed_values`**：每个字段的有限取值。**字段顺序与取值顺序就是平手时的裁决顺序**。
- **`constraints`**：约束表达式，或 JSON 风格 spec（见下）。每个由一步产生的状态都会整组校验，包括目标状态。
- **`transition_values`**：每个字段额外可用的**过渡值**，只用于中间停留，不能作为最终目标值；它们排在声明取值之后参与平手裁决。`allow_transition_values=False` 可整体忽略。
- **`state_limit`**：搜索状态数上限，超过抛 `SearchLimitExceeded`。

返回 `RehearsalPlan`：

| 属性 | 含义 |
| --- | --- |
| `feasible` | 是否存在合法路径 |
| `steps` | 最短路径的 `Step(field, value, previous)` 序列 |
| `states` | 依次经过的状态（含起点与终点），可逐项对比复核 |
| `required_changes` | 初末之间真正需要改动的字段（按声明顺序） |
| `initial_violations` / `target_violations` | 起点/终点自身违反的约束描述 |
| `blocked_fields` | 在任何合法可达状态里都拿不到目标值的字段 |
| `blocking_constraints` | 上述字段被哪些约束卡住（描述文本） |
| `settled_states` | 可达的合法状态，即发布者可以安全停留（暂停）的状态；仅在不可行时填充，起点非法时不会列入 |
| `message` / `explain()` | 可直接展示给发布者的说明 |

另有 `verify_steps(initial, steps, constraints, allowed_values=None, transition_values=None, *, allow_transition_values=True)`：独立复核一条给定顺序，返回问题元组，空元组表示全程合法。规划结果也可以用它交叉验证。

## 规划语义

1. **一步一项**：每步只改一个字段，改成该字段声明（或过渡）取值中的另一个值。
2. **全程合法**：每个新状态都整组校验全部约束（等式、不等式、条件组合）。起点作为输入可以已非法。
3. **最短优先**：在合法状态图上做广度优先搜索，返回步数最少的方案。
4. **平手裁决**：同样步数时，按 **字段声明顺序**、再按 **取值声明顺序** 决定先试哪一步（BFS 的出边枚举顺序即裁决顺序）。
5. **换值腾位**：两个字段需要交换且约束要求全程互异时，若存在合法备用值（声明取值或 `transition_values`），规划会自动用它腾出空位；三步换位是可行解，两步直接交换会撞约束。
6. **失败诊断**：找不到路径时不抛异常，而是返回 `feasible=False` 并给出：
   - 被约束卡住的字段（`blocked_fields`）与具体约束（`blocking_constraints`）；
   - 两两联合卡死的情况（消息中以 “Jointly blocked” 说明）；
   - 可以安全停留的合法状态（`settled_states`）；
   - 目标/起点自身违反的约束。

   发布者可据此补充过渡值或放宽约束后重试。

## 约束 DSL

程序化构造：

```python
from config_rehearsal import eq, neq, lt, le, gt, ge, all_of, any_of, negate, implies, field

implies(eq("mode", "turbo"), eq("power", 1))   # 条件：mode 为 turbo 时 power 必须为 1
neq("a", field("b"))                            # 跨字段互异
all_of(gt("level", 0), neq("mode", "off"))      # 与
any_of(eq("mode", "safe"), gt("level", 5))      # 或
negate(eq("level", 3))                          # 非
lt("a", 5); le("b", 5); gt("a", 1); ge("b", 1)  # 不等式（右侧可为字面量或 field("...")）
```

JSON spec（供 `-m config_rehearsal` 或 `from_specs` 使用）：

```json
[
  {"type": "eq", "left": "mode", "right": "safe"},
  {"type": "neq", "left": "a", "right": {"field": "b"}},
  {"type": "gt", "left": "level", "right": 0},
  {"type": "all", "items": [
    {"type": "implies",
     "if":   {"type": "eq", "left": "mode", "right": "turbo"},
     "then": {"type": "eq", "left": "power", "right": 1}}
  ]},
  {"type": "any", "items": [{"type": "eq", "left": "region", "right": "cn"},
                             {"type": "eq", "left": "region", "right": "sg"}]},
  {"type": "not", "item": {"type": "eq", "left": "region", "right": "us"}}
]
```

`left` 恒为字段名；`right` 是字面量，或 `{"field": "other"}` 跨字段引用。
`True`/`False` 与 `1`/`0` 视为不同值（避免布尔被隐式当成整数）。
比较运算遇到不可比较的类型会抛出 `ConfigError`（输入问题，而非静默当作不满足）。

## 命令行

```bash
python3 -B -m config_rehearsal examples/swap.json
```

请求文档：

```json
{
  "allowed_values": {"a": [1, 2], "b": [1, 2]},
  "initial": {"a": 1, "b": 2},
  "target": {"a": 2, "b": 1},
  "constraints": [{"type": "neq", "left": "a", "right": {"field": "b"}}],
  "transition_values": {"a": [0], "b": [0]},
  "allow_transition_values": true,
  "state_limit": 200000,
  "verify": true
}
```

- 输出为 `plan.to_dict()` 的 JSON（含 `feasible`、`steps`、`states`、诊断字段与 `message`）。
- 退出码：`0` 可行，`1` 不可行（JSON 里含诊断），`2` 输入非法，`3` 自检失败（`verify: true` 时对规划结果独立复核）。
- `verify: true` 会额外把结果交给 `verify_steps` 复核，并在 stderr 打印自检结论。

## 目录

```
config_rehearsal/
  __init__.py     公共入口
  constraints.py  约束表达式与 JSON spec 解析
  planner.py      rehearse / verify_steps / 结果与诊断
  __main__.py     python3 -m config_rehearsal 命令
tests/
  test_rehearsal.py  43 条可重复断言（约束语义、最短路径、平手、换值、失败诊断、CLI）
examples/
  swap.json          需要过渡值的交换场景
  swap_infeasible.json 同一场景去掉过渡值后的失败诊断
  conditional.json   条件约束导致的阻断
```

所有测试与示例只在本次工作区内产生临时数据（CLI 测试用 `tempfile.TemporaryDirectory` 并自动清理）。
