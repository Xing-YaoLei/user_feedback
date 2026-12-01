# pro239-config-provenance

> CODE-239「把有效配置的校验错误定位到原编辑处」—— 逐层配置的**编译**与**校验**模块。

配置编辑页收到的每一条校验错误，都能沿着最终配置回溯到**真正参与该次失败关系的声明操作**，并给出可直接跳转的文件位置（`file:line:column`）。模块零运行时依赖，使用 Node.js 内置测试框架，在 Node.js 26（macOS）下验证。

## 它解决什么问题

多层配置（基础文件 + 多个覆盖层）经过「标量覆盖、列表追加、字段删除」后合并为最终配置。传统校验只在最终值上报错，编辑器无法知道该跳到哪一条原始声明。本模块在编译时为每个最终字段、每个存活列表元素维护**溯源链**，并把删除操作记录为「缺失原因」，因此：

- 两条同名列表元素冲突时，错误只指向**当前仍存在的两项**声明；已被上层删除的旧元素不会混入。
- 必备字段被删除时，错误位置指向**使它消失的那个 delete 操作**（包括删除整个祖先对象的情况），而不是最初声明该字段的 set。
- 同一条声明被多条规则引用时，每条错误各自保留**导致失败的关系**（不同操作符、不同另一侧字段），共享同一份位置证据。

## 快速开始

```bash
npm test          # 运行全部真实断言（node --test test/），失败时非零退出
npm run demo      # 打印题面三个关键情形的完整报告与跳转位置
npm run check     # demo 的 --check 自检（进程内真实断言）
```

```js
const { validateLayers } = require('./src/index.js');

const report = validateLayers([
  {
    name: 'base',
    source: 'config/base.yaml',
    operations: [
      {
        op: 'set',
        path: ['database', 'port'],
        value: 5432,
        location: { file: 'config/base.yaml', line: 12, column: 5 },
      },
      {
        op: 'append',
        path: 'services',
        value: { name: 'api', port: 8080 },
        location: { file: 'config/base/services.yaml', line: 3, column: 3 },
      },
    ],
  },
  {
    name: 'prod',
    source: 'overlays/prod.yaml',
    operations: [
      {
        op: 'delete',
        path: ['database', 'port'],
        location: 'overlays/remove-port.yaml:15:3', // 也支持字符串位置
      },
      {
        op: 'append',
        path: 'services',
        value: { name: 'api', port: 8081 },
        location: { file: 'overlays/prod.yaml', line: 20, column: 3 },
      },
    ],
  },
], [
  { id: 'port-required', type: 'required', path: 'database.port' },
  { id: 'port-order', type: 'compare', left: 'database.port', right: 'database.minPort', operator: 'gte' },
  { id: 'services-name-unique', type: 'unique', path: 'services', key: 'name' },
]);

if (!report.ok) {
  for (const error of report.errors) {
    console.log(error.code, error.path);
    console.log('跳转:', error.locations.map((l) => `${l.file}:${l.line}:${l.column ?? ''}`));
    console.log('关系:', error.relation); // 逐条保留失败关系
  }
}
```

也可以分两步：`const compiled = compileLayers(layers); const report = validateCompiled(compiled, rules);`。

## 输入数据契约

### Layer（逐层声明）

| 字段 | 说明 |
| --- | --- |
| `name` / `id` | 层名（错误 relation 中以 `layerName` 出现） |
| `source` / `file` | 该层源文件，作为操作未显式给 `file` 时的默认文件 |
| `order` | 可选；任一层带 `order` 时按数值稳定排序，否则**数组顺序即合并优先级**（后者覆盖前者，数组第一个是最底层） |
| `operations`（别名 `ops` / `declarations`） | 操作数组；同一层内按数组顺序依次应用 |

### Operation（每个操作都带文件位置）

通用字段：

| 字段 | 说明 |
| --- | --- |
| `op`（别名 `type` / `action` / `kind`） | `set` / `append` / `delete`；另有别名 `override/assign/write`、`push/add/insert`、`remove/unset/erase/drop` |
| `path`（别名 `target` / `keyPath` / `key` / `field`） | 字符串段数组 `['database','port']`，或点分字符串 `'database.port'`，或带方括号 `'services[0].name'` |
| `location`（别名 `loc` / `position` / `at`） | `{ file, line, column? }`，或字符串 `'file.yaml:20:7'`；也支持 `{ path, startLine, startColumn }` 等别名 |
| 平铺位置 | 操作上直接写 `file` / `line` / `column` 也会被识别，`file` 缺省回退到层 `source` |
| `id` / `opId` | 可选的操作标识，进入溯源摘要 |

三类操作：

```js
// 1) 标量（或任意字段）覆盖：按 path 写入，最终生效的 set 成为该字段的参与声明
{ op: 'set', path: 'database.port', value: 6543, location: { file: 'a.yaml', line: 10 } }

// 2) 列表追加：元素的声明位置就是本 append 操作的位置
{ op: 'append', path: 'services', value: { name: 'api' }, location: { file: 'b.yaml', line: 4 } }

// 3a) 删除字段：目标节点变为墓碑，删除操作成为「缺失原因」
{ op: 'delete', path: 'database.port', location: { file: 'c.yaml', line: 15 } }
{ op: 'delete', path: 'database',      location: { file: 'c.yaml', line: 9  } } // 删祖先，子字段一并消失

// 3b) 按选择器删除列表元素（只删匹配项；其余同名元素保留）
{ op: 'delete', path: 'services', match: { name: 'dup', tag: 'old' }, location: { file: 'd.yaml', line: 6 } }
// match 也可以是 (element) => boolean；别名 where / selector / filter

// 3c) 按数字下标删除列表元素
{ op: 'delete', path: ['services', 1], location: { file: 'd.yaml', line: 8 } }
```

编译采用「先归约出最终状态，再在最终状态上校验」的模型：删除会把字段替换为墓碑、把列表元素标记为死亡（保留记录但不进入最终值）；删除后再写入/追加会正确复活或重建。

## API 参考

### `compileLayers(input)` → `CompiledConfig`

`input` 为层数组，或 `{ layers: [...] }`。返回：

| 成员 | 说明 |
| --- | --- |
| `value` | 最终合并的普通配置（JSON 安全，与输入对象隔离） |
| `root` | 与值同构的溯源节点树（内部结构，高级用途） |
| `layers` | 规范化后的层摘要 |
| `operations` | 按应用顺序（全局 `seq`）排列的操作记录，含 `location` |
| `deletions` | 每个删除操作的生效情况（`kind: field / element-selector / element-index`、`removed`、`matched`、`existed`） |
| `getField(path)` | `{ present, value, ref, location, cause, pathText }`；`ref` 是最终产出该字段的声明摘要，缺失时 `cause` 给出删除原因 |
| `explainMissing(path)` | 缺失原因：`{ kind:'delete', deletedPath, location, declaration }` 或元素删除原因；从未声明返回 `null` |
| `listElements(path)` | `{ isList, elements: [{ index, path, value, location, declaration }], deadCount }`；`index` 是**最终存活列表**中的下标 |

### `validate(compiledOrLayers, rules)`

统一入口：第一个参数可以是 `compileLayers` 产物，也可以直接是层数组或 `{ layers, rules }`。

- `validateCompiled(compiled, rules)`：只在编译产物上执行规则。
- `validateLayers(layers, rules?)`：编译 + 校验，返回 `{ ok, errors, rules, compiled }`（第二个参数也可省略，规则放在 `{ layers, rules }` 里）。

返回的 `rules` 是每条规则的执行摘要 `{ ruleId, ruleType, ok, errorCount }`；`ok === errors.length === 0`。

### 规则定义

**比较两个最终字段** `type: 'compare'`

```js
{ id: 'port-order', type: 'compare',
  left: 'database.port', right: 'database.minPort',
  operator: 'gte',          // eq/ne/gt/gte/lt/lte，或 '==','!=','>','>=','<','<='
  message: '可选的自定义错误文案' }
```

失败错误的 `relation` 含 `operator / operatorSymbol / left{path,value,location,declaration} / right{...}`；`locations` 为左右两侧声明位置（按规则顺序、去重）。任一侧最终缺失时产生 `compare-operand-missing`，位置指向缺失侧的删除操作；顺序比较遇到不可比较类型产生 `compare-type-mismatch`。

**列表元素按名称唯一** `type: 'unique'`

```js
{ id: 'services-name-unique', type: 'unique', path: 'services', key: 'name' }
// key 也支持嵌套路径，如 key: 'meta.id'；缺该键的元素不参与名称分组
```

每个重复键产生一条错误；`relation.occurrences` 按最终列表顺序列出全部**存活**冲突元素的 `index / path（如 services[2]）/ value / location / declaration`，错误顶层 `locations` 即这些元素的声明位置（去重、保序）。目标不是列表时产生 `unique-target-invalid`。

**必备字段** `type: 'required'`

```js
{ id: '..., type: 'required', path: 'database.port' }
{ type: 'required', paths: ['a', 'b.c'] } // 批量，每个缺失路径一条错误
```

缺失错误的 `locations` 只有一个：使该字段消失的生效删除操作位置（精确删除或祖先删除）；`relation.cause` 含 `deletedPath`（可能是祖先路径）与完整声明摘要。从未被任何声明写入的字段 `locations` 为空、`cause` 为 `null`。

**自定义规则**

```js
{
  id: 'custom-check',
  type: 'custom',
  run(compiled, ctx) {
    const field = compiled.getField('count');
    if (field.present && field.value < 3) {
      return ctx.createReportError({
        code: 'count-too-small',
        message: 'count 至少为 3',
        path: 'count',
        locations: [field.location],
        relation: { kind: 'custom', count: field.value },
      });
    }
    return null; // 或返回错误对象 / 错误描述数组
  },
}
// 也可以直接把一个函数作为规则：validate(compiled, (compiled) => null)
```

### 错误对象（JSON 安全，可直接发给编辑页）

```js
{
  severity: 'error',
  code: 'duplicate-list-name',          // 见错误码表
  ruleId: 'services-name-unique',
  ruleType: 'unique',                  // compare | unique | required | custom
  message: '列表 services 中 name = "dup" 重复：……',
  path: 'services',                     // 最终路径；compare 取左操作数路径
  pathSegments: ['services'],
  locations: [ { file: 'config/base/services.yaml', line: 14, column: 3 }, { ... } ],
  primaryLocation: { file: '...', line: 14, column: 3 }, // locations[0]
  relation: { /* 导致失败的完整关系，逐规则保留 */ }
}
```

错误码：`compare-failed`、`compare-operand-missing`、`compare-type-mismatch`、`duplicate-list-name`、`unique-target-invalid`、`required-field-missing`、`custom-rule-failed`。输入/编译/规则定义层面的硬错误分别抛出 `CompileError`、`RuleConfigError`（均带 `code` 与位置信息）。

### 编辑页接入辅助（`src/report.js`）

```js
const { formatError, formatReport, jumpTargets, createEditorLocator } = require('./src/index.js');

jumpTargets(error);
// → [{ location, file, line, column, target: 'file:line:column', role: 'primary'|'participant', ruleId, code, path }]

const locator = createEditorLocator({
  open(jump) { /* 接入真实编辑器：jump.target 即跳转锚点 */ },
});
locator.openError(error);        // 打开主位置
locator.openError(error, { all: true }); // 打开全部参与声明
locator.openReport(report);      // 每条错误的主位置；locator.opened 记录全部跳转（测试可注入记录器）
```

## 题面情形如何被保证

| 题面要求 | 实现位置 | 断言 |
| --- | --- | --- |
| 接收逐层声明与各操作文件位置，支持 set/append/delete | `src/compile.js`（规范化 + 归约 + 溯源树） | `test/compile.test.js`、`test/path-location.test.js` |
| 规则比较两个最终字段 | `src/validate.js` `runCompare` | `test/validate-rules.test.js` |
| 列表元素按名称唯一 | `src/validate.js` `runUnique`（基于 `listElements` 存活元素分组） | `test/validate-rules.test.js` |
| 错误返回最终路径与真正参与的声明位置 | 错误对象 `path/locations/relation` | `test/scenarios.test.js` |
| 旧元素被上层删除后又重加，冲突指向当前两项 | 选择器删除把旧元素标记 `dead`；唯一性只遍历存活元素；位置取自元素自身的 append/set ref | `test/scenarios.test.js` 情形一；夹具 `fixtures/headline.js#createUniqueReaddScenario` |
| 必备字段被删除，位置回到使它消失的操作 | 字段删除写墓碑节点；`findAbsenceCause` 沿路径找最近墓碑（含祖先） | `test/scenarios.test.js` 情形二及祖先删除/复活扩展 |
| 多条规则引用同一声明，各自保留失败关系 | 规则独立求值，错误各自携带 `relation` 与位置；同一 `location` 可在多条错误中重复出现 | `test/scenarios.test.js` 情形三 |
| 提供 npm test 与真实断言、失败非零退出 | `package.json` → `node --test test/`（Node 内置测试框架 + `node:assert/strict`） | 42 个测试用例全部通过；失败时 runner 退出码为 1 |

## 目录结构

```
package.json            # main: src/index.js；scripts.test = node --test test/
src/
  index.js              # 公共入口（统一导出）
  compile.js            # 逐层编译、操作归约、溯源树、墓碑/死亡元素、缺失原因
  validate.js           # compare / unique / required / custom 规则引擎
  report.js             # 错误文本、jumpTargets、可注入的编辑页定位适配器
  path.js               # 路径解析/格式化/读取
  location.js           # 文件位置规范化、字符串解析、去重/比较
  errors.js             # CompileError / RuleConfigError / 错误码 / 错误工厂
fixtures/headline.js    # 题面三个关键情形的可控数据（测试与 demo 共用）
examples/demo.js        # 可运行演示（node examples/demo.js [--check]）
test/*.test.js          # 42 个真实断言用例（node:test）
```

## 设计边界

- 模块处理的是**声明式操作流**（路径寻址的 set / 列表 append / 字段或元素 delete），不解析 YAML/JSON 源文件本身；文件位置由调用方（编辑器/加载器）从源文件 AST 或文本位置提供。
- 路径键为配置中的字符串字段；列表下标在路径中以数字段表示。跨层列表元素的身份推荐用 `match` 选择器（如稳定 `id`/`name` + 区分属性）删除，数字下标删除适用于可控夹具或单层场景。
- 所有数据均在进程内处理；测试与演示不依赖网络、时钟或外部进程（仅 `entrypoint.test.js` 会以子进程运行 `examples/demo.js --check` 做端到端冒烟）。
