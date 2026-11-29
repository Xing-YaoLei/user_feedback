/**
 * 演示用契约（合成数据，无外部服务）。
 *
 * 两个根记录分别演示：
 *  - CreatePetRequest：body 绑定嵌套记录子树，路径与查询占用其余字段；
 *  - UpdatePetRequest：整份 body 绑定 + oneof 跨来源冲突场景。
 */

import { ContractRegistry } from './contract.ts';

export function buildDemoRegistry(): ContractRegistry {
  const registry = new ContractRegistry();

  registry
    .addEnum({ name: 'PetKind', values: ['DOG', 'CAT', 'BIRD'] })
    .addEnum({ name: 'Tone', values: ['NORMAL', 'LOUD', 'SOFT'] });

  registry.addRecord({
    name: 'Metadata',
    fields: [
      { name: 'region', kind: 'string' },
      { name: 'trace', kind: 'bool', jsonName: 'trace_flag' },
    ],
  });

  registry.addRecord({
    name: 'Pet',
    fields: [
      { name: 'name', kind: 'string' },
      { name: 'kind', kind: 'enum', typeRef: 'PetKind' },
      { name: 'weight_mg', kind: 'int64', jsonName: 'weightMg' },
      { name: 'photo', kind: 'bytes' },
      { name: 'tags', kind: 'string', repeated: true },
      { name: 'vaccinated', kind: 'bool' },
      { name: 'note', kind: 'string', nullable: true },
    ],
  });

  registry.addRecord({
    name: 'CreatePetRequest',
    fields: [
      { name: 'user_id', kind: 'int64' },
      { name: 'idempotency_key', kind: 'string', jsonName: 'idempotencyKey' },
      { name: 'dry_run', kind: 'bool' },
      { name: 'labels', kind: 'string', repeated: true },
      { name: 'metadata', kind: 'message', typeRef: 'Metadata' },
      { name: 'pet', kind: 'message', typeRef: 'Pet' },
    ],
  });

  registry.addRecord({
    name: 'UpdatePetRequest',
    fields: [
      { name: 'user_id', kind: 'int64' },
      { name: 'pet_id', kind: 'int64' },
      // oneof：跨 path/query/body 也至多一个成员出现。
      { name: 'rename_to', kind: 'string', oneof: 'patch' },
      { name: 'archive', kind: 'bool', oneof: 'patch' },
      { name: 'tone', kind: 'enum', typeRef: 'Tone', oneof: 'patch' },
      { name: 'reason', kind: 'string', nullable: true },
    ],
  });

  return registry;
}
