/**
 * 组合发现接口最小可运行示例：
 *   node examples/quickstart.js
 * 覆盖：经典陷阱场景（v1）、目录更新后选择回到首选主端点（v2）、阻塞诊断。
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveCombination } from '../src/index.js';
import { readJsonFile } from '../src/catalog-store.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const load = (name) => readJsonFile(path.join(here, name));

const request = load('request.primary-backup.json');

const v1 = resolveCombination(load('catalog.json'), request);
console.log('== 目录 v1：首选主端点 ord-p1 只能配到同故障区/同出口备用 ==');
console.log(
  `ok=${v1.ok}  主用=${v1.selected.roles.primary.endpoint.id}  备用=${v1.selected.roles.backup.endpoint.id}  跳过=${JSON.stringify(
    v1.selected.skippedPrimaryEndpointIds,
  )}`,
);
console.log(v1.explanation.find((line) => line.includes('跳过该主端点')));

const v2 = resolveCombination(load('catalog.updated.json'), request);
console.log('\n== 目录 v2：新增与 ord-p1 隔开的备用 ord-b4 ==');
console.log(
  `ok=${v2.ok}  主用=${v2.selected.roles.primary.endpoint.id}  备用=${v2.selected.roles.backup.endpoint.id}  跳过=${JSON.stringify(
    v2.selected.skippedPrimaryEndpointIds,
  )}`,
);

const blocked = resolveCombination(
  load('catalog.blocked-separation.json'),
  load('request.blocked-separation.json'),
);
console.log('\n== 阻塞场景：唯一主备共用故障区与出口 ==');
console.log(`ok=${blocked.ok}  code=${blocked.code}  blockedRoles=${blocked.blockedRoles.map((r) => r.role).join(',')}`);
console.log(`conflicts=${blocked.conflicts.map((c) => `${c.code}(${c.dimension}=${c.sharedValue})`).join('; ')}`);
console.log(blocked.explanation.find((line) => line.includes('未找到总体可用组合')));
