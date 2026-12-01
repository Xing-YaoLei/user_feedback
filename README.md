# directory-projection

按调用方传输能力投影的端点目录。

一个目录（directory）里可以登记若干实例（instance），每个实例有自己的入口（endpoint）：
内部地址、经转接的地址、以及新协议入口。不同客户端能连的入口不一样，所以目录本身不直接
发给客户端——先按调用方的能力投影出「这个客户端实际能用的入口」，再只把这份视图发给它。

零依赖，只用 Node 内置模块。要求 Node.js ≥ 20（开发环境为 Node.js 26）。

## 快速开始

```js
const { createDirectory } = require('./src'); // 或以包名 require('directory-projection')

const directory = createDirectory({
  regions: {
    eu: { relay: { capability: 'edge', channel: 'eu-relay-1' } },
  },
  instances: [
    {
      id: 'alpha',
      endpoints: [
        { id: 'alpha-direct', transport: 'direct', address: '10.0.0.10:443' },
        { id: 'alpha-relay', transport: 'relay', region: 'eu', address: 'relay://eu/alpha' },
        { id: 'alpha-next', transport: 'next', address: 'tls://alpha.internal:443' },
      ],
    },
  ],
});

// 老客户端：只会自连内部地址。
directory.project(['direct']);
// => { instances: [{ instanceId: 'alpha', candidates: [ { endpointId: 'alpha-direct', source: 'direct', ... } ] }], digest: 'sha256:…' }

// 支持转接和新协议的新客户端。
directory.project(['direct', 'relay', 'next']);
```

`project()` 是纯函数：同样的目录快照 + 同样的能力档案，永远得到同样的视图，并附带内容
摘要 `digest`。没有时钟、随机数、网络或环境状态参与。视图是深冻结的，相同能力档案的订阅者
共享同一份视图，因此不要在回调里修改它。

完整可运行的演示：

```sh
node examples/basic.js
```

## 目录文档

```js
{
  regions: {
    [region]: {
      relay?: {
        capability?: string,   // 该网络区的转接记录提供的转接能力，默认 "default"
        available?: boolean,   // 默认 true；false 视为该区转接不可用
        channel?: string,      // 可选，随候选一起透出
      },
    },
  },
  instances: [
    {
      id: string,              // 实例身份，决定返回顺序
      endpoints: [
        {
          id?: string,         // 候选身份；缺省用 "<transport>:<address>"
          transport: 'direct' | 'relay' | 'next',
          address: string,
          region?: string,     // relay 入口必填；requires 生效时必填
          requires?: string,   // 这个入口依赖的转接能力（见下）
          priority?: number,   // 越小越靠前，默认 0
          available?: boolean, // 默认 true；false 表示该入口当前不可用
        },
      ],
    },
  ],
}
```

校验错误会抛出 `TypeError`（结构不合法）或 `Error`（实例 / 入口重复）。目录更新被拒绝时，
文档、版本号、所有订阅视图都保持原样。

## 三种入口与调用方能力

调用方能力档案是 `{ modes: [...] }` 或直接给一个数组，取值：

| mode     | 含义                                             |
| -------- | ------------------------------------------------ |
| `direct` | 能自连实例登记的内部地址                         |
| `relay`  | 能通过网络区的转接记录连接经转接的地址           |
| `next`   | 能识别新协议入口                                 |

默认 `['direct']`，也就是老客户端。数组会按 `direct, relay, next` 的固定顺序规范化。

- `direct` 入口：只要调用方有 `direct`、入口本身 `available !== false`，就成为候选。
- `relay` 入口：要求调用方有 `relay`，且其 `region` 的转接记录存在、可用。
- `next` 入口：只有声明了 `next` 的调用方才会看到。**老客户端的视图由构造方式保证不含任何
  新协议入口**，因此新协议入口是否可用都不会让它改变视图、换地址刷新。

## 候选入口声明的转接能力

入口可以写 `requires: '<capability>'`，表示「这个入口生效，取决于对应网络区当前登记的是不是
这项转接能力」。判定跟随目录里的转接记录：

1. `region` 必须在 `regions` 里有转接记录；
2. 该记录 `available !== false`；
3. 记录的 `capability` 与 `requires` 相同。

任一条不满足，入口就不是候选。这条规则对 `direct` 入口同样适用——内部地址也可能依赖某个
网络区的转接。声明 `requires` 只表达「该入口随这个网络区的转接记录生效」，并不要求调用方
自己声明 `relay` 能力；调用方能否连 `relay` 入口仍由它自己的 `modes` 决定。转接记录和实例
入口可以在同一次 `update()` 里一起变化，投影按新快照整体重算，不会出现半新半旧的结果。

## 排序与来源

视图按**实例身份**（`instanceId`）排序；每个实例内部，候选按：

1. `priority` 升序；
2. `transport`（`direct` → `relay` → `next`）；
3. `address`；
4. `endpointId`

每个候选都带 `source`（即 `transport`），以及 `region` / `requires` / `relay` 等来源信息。

只要实例还有**至少一个**可达候选，它就留在视图里；最后一个可达候选消失时，实例才被移除。
主入口失效、备选仍在时，视图里只是少一个候选并重排，实例本身不动。

## 订阅与增量更新

```js
const unsubscribe = directory.subscribe(['direct'], (event) => {
  // event.type === 'snapshot'（订阅时的当前视图）或 'update'
  // event.revision、event.changes、event.view
});

directory.update(nextDocument); // 原子替换整个文档
```

- `subscribe()` 默认立刻推一次 `snapshot`；传 `{ immediate: false }` 可以不推。
- 每次 `update()` 对每个订阅者只推送**这次新视图相对它上一版收到视图的实际差异**，而不是
  整个文档。差异事件类型：

| type                  | 含义                                       |
| --------------------- | ------------------------------------------ |
| `instance-added`      | 实例第一次对该订阅者可达                   |
| `instance-removed`    | 实例最后一个可达候选消失                   |
| `candidate-added`     | 新增一个可达候选                           |
| `candidate-removed`   | 一个候选对该订阅者不再可达                 |
| `candidate-updated`   | 候选内容变化（地址、转接记录等），带 `previous` |
| `candidates-reordered`| 共有候选之间的相对顺序变化                 |

- 视图内容没变（`digest` 相同）时不推送任何事件，`notifications` 不计数。
- 不同订阅者可以有不同能力档案；相同档案在一次更新里只投影一次。
- 某个订阅者回调抛错不会影响其他订阅者；它没成功收到的这版视图不会被记为已收到，下次更新会
  把这部分差异一并补给它。文档此时已经提交，`update()` 会把回调错误重新抛出（多个则抛
  `AggregateError`），因此调用方应把「更新已生效」和「回调报错」分开看待。

## API

```js
const {
  createDirectory,     // (document?) => Directory
  Directory,           // 类
  EMPTY_DOCUMENT,      // { regions: {}, instances: [] }
  project,             // (document, capabilities) => view，纯函数
  computeChanges,      // (previousView | null, nextView) => changes[]
  normalizeCapabilities,
  indexDocument,
  digestOf,
  canonicalJSON,
  SUPPORTED_MODES,
} = require('./src'); // 作为依赖安装后可用包名
```

`Directory` 实例：`project(capabilities)`、`subscribe(capabilities, handler, options)`、
`update(document)`、`revision`、`document`、`close()`。

从本仓库直接使用 `require('./src')`；作为依赖安装后，包入口即 `src/index.js`
（`package.json` 的 `main` / `exports`）。

## 测试

```sh
npm test
```

测试使用 `node:test` 与 `node:assert/strict`，全部为真实本地断言；失败时进程以非零码退出。
覆盖：老客户端隔离、转接能力跟随、排序与来源、主备切换、整体原子更新、增量差异、
重复档案共享投影、订阅者容错、非法文档拒绝、确定性摘要。所有数据都固定写在代码里，不依赖
时钟或外部服务。
