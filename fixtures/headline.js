'use strict';

/**
 * 题面三个关键情形的可控数据夹具（全部为内存数据，不依赖外部文件/时钟）。
 * 测试与 examples/demo.js 共用同一份数据，保证演示与断言针对同一事实。
 */

function loc(file, line, column) {
  return { file, line, column: column ?? 1 };
}

/**
 * 情形一：旧列表元素被上层按选择器删除后，又被更上层重新追加。
 * 最终同名（name=dup）冲突必须指向「当前仍存在」的两项：
 *   - base/services.yaml:14 的 dup/tag=keep（未被删除）
 *   - overlays/readd.yaml:9 的 dup/tag=readded（重加）
 * 已删除的 base/services.yaml:20（dup/tag=old）不得出现在冲突位置中。
 */
function createUniqueReaddScenario() {
  const L = {
    shared: loc('config/base/services.yaml', 8, 3),
    dupKeep: loc('config/base/services.yaml', 14, 3),
    dupOld: loc('config/base/services.yaml', 20, 3),
    deleteOld: loc('overlays/cleanup.yaml', 6, 3),
    readdDup: loc('overlays/readd.yaml', 9, 3),
  };

  const layers = [
    {
      name: 'base-services',
      source: 'config/base/services.yaml',
      operations: [
        {
          id: 'base-append-shared',
          op: 'append',
          path: ['services'],
          value: { name: 'shared', kind: 'shared', port: 8080 },
          location: L.shared,
        },
        {
          id: 'base-append-dup-keep',
          op: 'append',
          path: ['services'],
          value: { name: 'dup', tag: 'keep', port: 8081 },
          location: L.dupKeep,
        },
        {
          id: 'base-append-dup-old',
          op: 'append',
          path: ['services'],
          value: { name: 'dup', tag: 'old', port: 8082 },
          location: L.dupOld,
        },
      ],
    },
    {
      name: 'cleanup-old-dup',
      source: 'overlays/cleanup.yaml',
      operations: [
        {
          id: 'cleanup-delete-old-dup',
          op: 'delete',
          path: ['services'],
          // 旧元素带可区分属性 tag=old；仅删除这一项，同名的 keep 保留
          match: { name: 'dup', tag: 'old' },
          location: L.deleteOld,
        },
      ],
    },
    {
      name: 'readd-dup',
      source: 'overlays/readd.yaml',
      operations: [
        {
          id: 'readd-append-dup',
          op: 'append',
          path: ['services'],
          value: { name: 'dup', tag: 'readded', port: 8083 },
          location: L.readdDup,
        },
      ],
    },
  ];

  const rules = [
    {
      id: 'services-name-unique',
      type: 'unique',
      path: 'services',
      key: 'name',
    },
  ];

  return {
    key: 'unique-readd',
    title: '旧元素删除后重加：重复冲突指向当前仍存在的两项',
    layers,
    rules,
    expected: {
      duplicateName: 'dup',
      liveLocations: [L.dupKeep, L.readdDup],
      survivingFinalPaths: ['services[1]', 'services[2]'],
      deletedOldLocation: L.dupOld,
      deleteOperationLocation: L.deleteOld,
      finalServices: [
        { name: 'shared', kind: 'shared', port: 8080 },
        { name: 'dup', tag: 'keep', port: 8081 },
        { name: 'dup', tag: 'readded', port: 8083 },
      ],
    },
  };
}

/**
 * 情形二：必备字段 database.port 在基础层声明，被上层 delete 操作移除。
 * required 错误的跳转位置必须回到使它消失的删除操作 overlays/remove-port.yaml:15，
 * 而不是最初声明它的 config/base/app.yaml:12。
 */
function createRequiredDeleteScenario() {
  const L = {
    setHost: loc('config/base/app.yaml', 10, 5),
    setPort: loc('config/base/app.yaml', 12, 5),
    deletePort: loc('overlays/remove-port.yaml', 15, 3),
  };

  const layers = [
    {
      name: 'base-app',
      source: 'config/base/app.yaml',
      operations: [
        {
          id: 'base-set-host',
          op: 'set',
          path: ['database', 'host'],
          value: 'db.internal.example',
          location: L.setHost,
        },
        {
          id: 'base-set-port',
          op: 'set',
          path: ['database', 'port'],
          value: 5432,
          location: L.setPort,
        },
      ],
    },
    {
      name: 'remove-port',
      source: 'overlays/remove-port.yaml',
      operations: [
        {
          id: 'remove-port-delete',
          op: 'delete',
          path: ['database', 'port'],
          location: L.deletePort,
        },
      ],
    },
  ];

  const rules = [{ id: 'database-port-required', type: 'required', path: 'database.port' }];

  return {
    key: 'required-deleted',
    title: '必备字段被删除：位置回到使它消失的操作',
    layers,
    rules,
    expected: {
      missingPath: 'database.port',
      deleteLocation: L.deletePort,
      originalSetLocation: L.setPort,
      hostLocation: L.setHost,
      finalDatabase: { host: 'db.internal.example' },
    },
  };
}

/**
 * 情形三：同一条声明 database.port（config/base/db.yaml:20）被两条比较规则引用，
 * 两条规则各自失败、各自保留不同的关系与另一侧声明位置。
 */
function createSharedDeclarationScenario() {
  const L = {
    port: loc('config/base/db.yaml', 20, 5),
    minPort: loc('config/base/db.yaml', 24, 5),
    expectedPort: loc('config/base/db.yaml', 28, 5),
    maxConnections: loc('config/base/db.yaml', 32, 5),
  };

  const layers = [
    {
      name: 'base-db-rules',
      source: 'config/base/db.yaml',
      operations: [
        { id: 'set-port', op: 'set', path: ['database', 'port'], value: 80, location: L.port },
        {
          id: 'set-min-port',
          op: 'set',
          path: ['database', 'minPort'],
          value: 1024,
          location: L.minPort,
        },
        {
          id: 'set-expected-port',
          op: 'set',
          path: ['database', 'expectedPort'],
          value: 8080,
          location: L.expectedPort,
        },
        {
          id: 'set-max-connections',
          op: 'set',
          path: ['database', 'maxConnections'],
          value: 100,
          location: L.maxConnections,
        },
      ],
    },
  ];

  const rules = [
    {
      id: 'port-gte-min-port',
      type: 'compare',
      left: 'database.port',
      right: 'database.minPort',
      operator: 'gte',
    },
    {
      id: 'port-eq-expected-port',
      type: 'compare',
      left: 'database.port',
      right: 'database.expectedPort',
      operator: 'eq',
    },
    {
      id: 'max-connections-gte-one',
      type: 'compare',
      left: 'database.maxConnections',
      right: 'database.port',
      operator: 'gte',
    },
  ];

  return {
    key: 'shared-declaration',
    title: '多条规则引用同一条声明：各自保留导致失败的关系',
    layers,
    rules,
    expected: {
      sharedLocation: L.port,
      failures: [
        {
          ruleId: 'port-gte-min-port',
          operator: 'gte',
          leftPath: 'database.port',
          rightPath: 'database.minPort',
          locations: [L.port, L.minPort],
        },
        {
          ruleId: 'port-eq-expected-port',
          operator: 'eq',
          leftPath: 'database.port',
          rightPath: 'database.expectedPort',
          locations: [L.port, L.expectedPort],
        },
      ],
      // 第三条规则 100 >= 80 成立，不应产生错误
      passingRuleIds: ['max-connections-gte-one'],
    },
  };
}

/** 全部通过的健康配置（用于 ok=true 断言与演示收尾）。 */
function createHealthyScenario() {
  const L = {
    host: loc('config/base/app.yaml', 4, 3),
    port: loc('config/base/app.yaml', 5, 3),
    minPort: loc('config/base/app.yaml', 6, 3),
    api: loc('config/base/services.yaml', 3, 3),
    worker: loc('config/base/services.yaml', 7, 3),
  };
  const layers = [
    {
      name: 'base',
      operations: [
        { id: 'set-host', op: 'set', path: ['database', 'host'], value: 'db.internal', location: L.host },
        { id: 'set-port', op: 'set', path: ['database', 'port'], value: 5432, location: L.port },
        { id: 'set-min-port', op: 'set', path: ['database', 'minPort'], value: 1024, location: L.minPort },
        { id: 'append-api', op: 'append', path: ['services'], value: { name: 'api', port: 8080 }, location: L.api },
        { id: 'append-worker', op: 'append', path: ['services'], value: { name: 'worker', port: 9090 }, location: L.worker },
      ],
    },
    {
      name: 'prod-override',
      operations: [
        { id: 'override-port', op: 'set', path: ['database', 'port'], value: 6543, location: loc('overlays/prod.yaml', 9, 3) },
      ],
    },
  ];
  const rules = [
    { id: 'port-at-least-min', type: 'compare', left: 'database.port', right: 'database.minPort', operator: 'gte' },
    { id: 'services-unique', type: 'unique', path: 'services', key: 'name' },
    { id: 'host-required', type: 'required', path: 'database.host' },
    { id: 'port-required', type: 'required', path: 'database.port' },
  ];
  return { key: 'healthy', title: '健康配置全部通过', layers, rules, expected: { finalPort: 6543 } };
}

module.exports = {
  loc,
  createUniqueReaddScenario,
  createRequiredDeleteScenario,
  createSharedDeclarationScenario,
  createHealthyScenario,
};
