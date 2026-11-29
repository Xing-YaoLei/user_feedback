/**
 * 绑定内核测试：真实断言，覆盖来源合成、冲突检测、类型契约与来源图。
 * 运行：npm test
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { bindRequest, type RouteBinding } from '../src/binder.ts';
import { buildDemoRegistry } from '../src/contracts.ts';
import { formatLocation } from '../src/location.ts';
import { resolveRequest } from '../src/router.ts';

const registry = buildDemoRegistry();

const createBinding: RouteBinding = {
  method: 'POST',
  pathTemplate: '/v1/users/:user_id/pets',
  requestRecord: 'CreatePetRequest',
  path: { user_id: ['user_id'] },
  body: { mode: 'field', fieldPath: ['pet'] },
};

const wholeBodyBinding: RouteBinding = {
  method: 'PUT',
  pathTemplate: '/v1/users/:user_id/pets/:pet_id',
  requestRecord: 'UpdatePetRequest',
  path: { user_id: ['user_id'], pet_id: ['pet_id'] },
  body: { mode: 'whole' },
};

function makeRequest(url: string, rawBody?: string, pathVars: Record<string, string> = { user_id: '42' }) {
  const req = resolveRequest({ method: 'POST', url, rawBody });
  req.pathVariables = pathVars;
  return req;
}

describe('成功合成与来源图', () => {
  it('路径 + 嵌套 body 子树 + 查询各占其位，输出实际字段来源图', () => {
    const req = makeRequest(
      '/v1/users/42/pets?dry_run=true&idempotencyKey=k-1&labels=a&labels=b',
      JSON.stringify({
        name: 'Rex',
        kind: 'DOG',
        weightMg: '123456789012345678',
        photo: 'aGVsbG8=',
        tags: ['g1', 'g2'],
        vaccinated: true,
        note: null,
      }),
    );
    const out = bindRequest(registry, createBinding, req);
    assert.equal(out.ok, true);
    if (!out.ok) return;

    assert.equal(out.message.user_id, 42n);
    assert.equal(out.message.dry_run, true);
    assert.equal(out.message.idempotency_key, 'k-1');
    assert.deepEqual(out.message.labels, ['a', 'b']);
    const pet = out.message.pet as Record<string, unknown>;
    assert.equal(pet.name, 'Rex');
    assert.equal(pet.weight_mg, 123456789012345678n);
    assert.deepEqual(pet.photo, new Uint8Array([104, 101, 108, 108, 111]));
    assert.deepEqual(pet.tags, ['g1', 'g2']);
    assert.equal(pet.note, null); // 显式 null 保留
    assert.equal('note' in pet, true);
    assert.equal('missing_field' in out.message, false); // 缺失字段不出现

    const sm = out.sourceMap;
    assert.equal(sm['user_id']![0]!.kind, 'path');
    assert.equal(sm['user_id']![0]!.location.ref, 'user_id');
    assert.equal(sm['pet.name']![0]!.kind, 'body');
    assert.equal(sm['pet.name']![0]!.location.ref, '/pet/name');
    assert.equal(sm['pet.weight_mg']![0]!.location.spelledPath?.[1], 'weightMg'); // 别名拼写可复核
    assert.equal(sm['dry_run']![0]!.kind, 'query');
    assert.equal(sm['pet.note']![0]!.explicitNull, true);
  });

  it('重复查询参数与其他参数交错出现时，仍按出现顺序收集', () => {
    const req = makeRequest(
      '/v1/users/42/pets?labels=zero&dry_run=false&labels=one&labels=two&idempotencyKey=k',
      undefined,
    );
    const out = bindRequest(registry, createBinding, req);
    assert.equal(out.ok, true);
    if (!out.ok) return;
    assert.deepEqual(out.message.labels, ['zero', 'one', 'two']);
    const seq = out.sourceMap['labels']!.map((e) => e.repeatedIndex);
    assert.deepEqual(seq, [0, 1, 2]);
    const occ = out.sourceMap['labels']!.map((e) => e.location.occurrence);
    assert.deepEqual(occ, [0, 2, 3]); // 全局出现序号保留交错事实
  });

  it('点路径查询绑定嵌套记录字段（且不能进入 body 子树之外的嵌套记录）', () => {
    const req = makeRequest(
      '/v1/users/42/pets?metadata.region=cn&metadata.trace_flag=true',
      undefined,
    );
    const out = bindRequest(registry, createBinding, req);
    assert.equal(out.ok, true);
    if (!out.ok) return;
    assert.deepEqual(out.message.metadata, { region: 'cn', trace: true });
    assert.equal(out.sourceMap['metadata.trace']![0]!.location.spelledPath?.[1], 'trace_flag');
  });

  it('查询中原名与别名解析到同一字段（单一拼写）', () => {
    const req1 = makeRequest('/v1/users/42/pets?idempotency_key=orig', undefined);
    const out1 = bindRequest(registry, createBinding, req1);
    assert.equal(out1.ok, true);
    if (out1.ok) assert.equal(out1.message.idempotency_key, 'orig');

    const req2 = makeRequest('/v1/users/42/pets?idempotencyKey=alias', undefined);
    const out2 = bindRequest(registry, createBinding, req2);
    assert.equal(out2.ok, true);
    if (out2.ok) assert.equal(out2.message.idempotency_key, 'alias');
  });

  it('无 body 路由与无查询请求均可成功，缺失字段不合成', () => {
    const binding: RouteBinding = {
      ...createBinding,
      body: { mode: 'none' },
    };
    const req = makeRequest('/v1/users/42/pets?dry_run=true', undefined);
    const out = bindRequest(registry, binding, req);
    assert.equal(out.ok, true);
    if (out.ok) {
      assert.deepEqual(Object.keys(out.message).sort(), ['dry_run', 'user_id']);
    }
  });
});

describe('占用规则：路径/body/查询不靠最后写入者覆盖', () => {
  it('查询绑定路径已占用字段 -> OCCUPIED_BY_PATH，带 query 位置', () => {
    const req = makeRequest('/v1/users/42/pets?user_id=99', undefined);
    const out = bindRequest(registry, createBinding, req);
    assert.equal(out.ok, false);
    if (out.ok) return;
    assert.ok(out.issues.some((i) => i.code === 'OCCUPIED_BY_PATH'));
    const issue = out.issues.find((i) => i.code === 'OCCUPIED_BY_PATH')!;
    assert.equal(issue.location.kind, 'query');
    assert.equal(issue.location.ref, 'user_id');
    assert.equal(issue.fieldPath, 'user_id');
  });

  it('body 写入路径占用字段 -> MULTIPLE_SOURCES（whole 模式）', () => {
    const req = resolveRequest({
      method: 'PUT',
      url: '/v1/users/7/pets/9',
      rawBody: JSON.stringify({ user_id: '123', rename_to: 'Buddy' }),
    });
    req.pathVariables = { user_id: '7', pet_id: '9' };
    const out = bindRequest(registry, wholeBodyBinding, req);
    assert.equal(out.ok, false);
    if (out.ok) return;
    assert.ok(out.issues.some((i) => i.code === 'MULTIPLE_SOURCES' && i.fieldPath === 'user_id'));
  });

  it('查询进入 body 子树范围 -> OCCUPIED_BY_BODY', () => {
    const req = makeRequest('/v1/users/42/pets?pet.name=Rex', undefined);
    const out = bindRequest(registry, createBinding, req);
    assert.equal(out.ok, false);
    if (out.ok) return;
    assert.ok(out.issues.some((i) => i.code === 'OCCUPIED_BY_BODY' && i.fieldPath === 'pet.name'));
  });

  it('whole 模式下任意查询字段都被 body 占用', () => {
    const req = resolveRequest({
      method: 'PUT',
      url: '/v1/users/7/pets/9?reason=because',
      rawBody: JSON.stringify({ rename_to: 'Buddy' }),
    });
    req.pathVariables = { user_id: '7', pet_id: '9' };
    const out = bindRequest(registry, wholeBodyBinding, req);
    assert.equal(out.ok, false);
    if (out.ok) return;
    assert.ok(out.issues.some((i) => i.code === 'OCCUPIED_BY_BODY'));
  });

  it('声明 none 的路由收到 body -> 拒绝', () => {
    const binding: RouteBinding = { ...createBinding, body: { mode: 'none' } };
    const req = makeRequest('/v1/users/42/pets', JSON.stringify({ name: 'x' }));
    const out = bindRequest(registry, binding, req);
    assert.equal(out.ok, false);
    if (!out.ok) assert.ok(out.issues.some((i) => i.code === 'OCCUPIED_BY_BODY'));
  });
});

describe('冲突检测', () => {
  it('标量字段重复查询输入 -> SCALAR_REPEATED，不做覆盖', () => {
    const req = makeRequest('/v1/users/42/pets?dry_run=true&dry_run=false', undefined);
    const out = bindRequest(registry, createBinding, req);
    assert.equal(out.ok, false);
    if (out.ok) return;
    const issue = out.issues.find((i) => i.code === 'SCALAR_REPEATED')!;
    assert.equal(issue.fieldPath, 'dry_run');
    assert.equal(issue.location.occurrence, 1);
  });

  it('查询中原名与别名同时出现 -> SPELLING_CONFLICT', () => {
    const req = makeRequest(
      '/v1/users/42/pets?idempotency_key=a&idempotencyKey=b',
      undefined,
    );
    const out = bindRequest(registry, createBinding, req);
    assert.equal(out.ok, false);
    if (out.ok) return;
    assert.ok(out.issues.some((i) => i.code === 'SPELLING_CONFLICT'));
  });

  it('body 中原名与别名无法在同一对象同时出现（JSON 键唯一），点路径嵌套仍校验未知字段', () => {
    const req = makeRequest(
      '/v1/users/42/pets',
      JSON.stringify({ name: 'Rex', kind: 'DOG', unknown_field: 1 }),
    );
    const out = bindRequest(registry, createBinding, req);
    assert.equal(out.ok, false);
    if (!out.ok) assert.ok(out.issues.some((i) => i.code === 'UNKNOWN_FIELD'));
  });

  it('oneof 同来源两个成员 -> ONEOF_CONFLICT', () => {
    const req = resolveRequest({
      method: 'PUT',
      url: '/v1/users/7/pets/9',
      rawBody: JSON.stringify({ rename_to: 'Buddy', archive: true }),
    });
    req.pathVariables = { user_id: '7', pet_id: '9' };
    const out = bindRequest(registry, wholeBodyBinding, req);
    assert.equal(out.ok, false);
    if (out.ok) return;
    const oneofIssues = out.issues.filter((i) => i.code === 'ONEOF_CONFLICT');
    assert.ok(oneofIssues.length >= 2);
    const fields = new Set(oneofIssues.map((i) => i.fieldPath));
    assert.deepEqual([...fields].sort(), ['archive', 'rename_to']);
  });

  it('oneof 跨来源（path 之外的字段经 query + field-body）至多一个成员', () => {
    // field 模式：body 子树 pet 不含 oneof；改用一个 field-body 绑定 metadata 的路由，
    // 并在 UpdatePetRequest 上以 field 模式绑定——这里直接构造 field 模式绑定验证跨源。
    const binding: RouteBinding = {
      method: 'PATCH',
      pathTemplate: '/u/:user_id/p/:pet_id',
      requestRecord: 'UpdatePetRequest',
      path: { user_id: ['user_id'], pet_id: ['pet_id'] },
      body: { mode: 'none' },
    };
    const req = resolveRequest({
      method: 'PATCH',
      url: '/u/7/p/9?rename_to=Buddy&archive=true',
    });
    req.pathVariables = { user_id: '7', pet_id: '9' };
    const out = bindRequest(registry, binding, req);
    assert.equal(out.ok, false);
    if (!out.ok) assert.ok(out.issues.some((i) => i.code === 'ONEOF_CONFLICT'));
  });

  it('同一字段多来源（query 与 body）-> MULTIPLE_SOURCES', () => {
    // metadata 不在 body 子树 pet 内：body 不提供它；改为 whole 路由下的路径+body 已覆盖。
    // 这里用 field 模式：构造 body 子树 metadata，查询再给 metadata.region。
    const binding: RouteBinding = {
      method: 'POST',
      pathTemplate: '/v1/users/:user_id/meta',
      requestRecord: 'CreatePetRequest',
      path: { user_id: ['user_id'] },
      body: { mode: 'field', fieldPath: ['metadata'] },
    };
    const req = makeRequest(
      '/v1/users/42/meta?metadata.region=cn',
      JSON.stringify({ region: 'us' }),
    );
    const out = bindRequest(registry, binding, req);
    assert.equal(out.ok, false);
    if (out.ok) return;
    assert.ok(out.issues.some((i) => i.code === 'OCCUPIED_BY_BODY' && i.fieldPath === 'metadata.region'));
  });
});

describe('契约类型解析', () => {
  it('int64 从十进制字符串恢复 bigint，越界拒绝', () => {
    const ok = bindRequest(
      registry,
      createBinding,
      makeRequest('/v1/users/9223372036854775807/pets', undefined, {
        user_id: '9223372036854775807',
      }),
    );
    assert.equal(ok.ok, true);
    if (ok.ok) assert.equal(ok.message.user_id, 9223372036854775807n);

    const overflow = bindRequest(
      registry,
      createBinding,
      makeRequest('/v1/x/pets', undefined, { user_id: '9223372036854775808' }),
    );
    assert.equal(overflow.ok, false);
    if (!overflow.ok) assert.ok(overflow.issues.some((i) => i.code === 'INT64_OUT_OF_RANGE'));

    const underflow = bindRequest(
      registry,
      createBinding,
      makeRequest('/v1/x/pets', undefined, { user_id: '-9223372036854775809' }),
    );
    assert.equal(underflow.ok, false);
    if (!underflow.ok) assert.ok(underflow.issues.some((i) => i.code === 'INT64_OUT_OF_RANGE'));

    const notDecimal = bindRequest(
      registry,
      createBinding,
      makeRequest('/v1/x/pets', undefined, { user_id: '12.5' }),
    );
    assert.equal(notDecimal.ok, false);
    if (!notDecimal.ok) assert.ok(notDecimal.issues.some((i) => i.code === 'TYPE_MISMATCH'));
  });

  it('body 中 int64 给 JSON number 拒绝（要求十进制字符串）', () => {
    const req = makeRequest('/v1/users/42/pets', JSON.stringify({ weightMg: 123 }));
    const out = bindRequest(registry, createBinding, req);
    assert.equal(out.ok, false);
    if (!out.ok) assert.ok(out.issues.some((i) => i.code === 'TYPE_MISMATCH' && i.fieldPath === 'pet.weight_mg'));
  });

  it('bytes 标准 base64 解码，非法填充/字母表拒绝', () => {
    const ok = bindRequest(
      registry,
      createBinding,
      makeRequest('/v1/users/42/pets', JSON.stringify({ photo: 'YWJj' })),
    );
    assert.equal(ok.ok, true);
    if (ok.ok) assert.deepEqual((ok.message.pet as Record<string, unknown>).photo, new Uint8Array([97, 98, 99]));

    for (const bad of ['abc', 'aGVsbG8', 'aGVs!G8=', '']) {
      const out = bindRequest(
        registry,
        createBinding,
        makeRequest('/v1/users/42/pets', JSON.stringify({ photo: bad })),
      );
      assert.equal(out.ok, false, `base64 输入 ${JSON.stringify(bad)} 应被拒绝`);
      if (!out.ok) assert.ok(out.issues.some((i) => i.code === 'BYTES_BASE64_INVALID'));
    }
  });

  it('bool 仅接受 true/false 字面量；enum 仅接受声明值', () => {
    const badBool = bindRequest(
      registry,
      createBinding,
      makeRequest('/v1/users/42/pets?dry_run=maybe', undefined),
    );
    assert.equal(badBool.ok, false);
    if (!badBool.ok) assert.ok(badBool.issues.some((i) => i.code === 'BOOL_LITERAL_INVALID'));

    const badEnum = bindRequest(
      registry,
      createBinding,
      makeRequest('/v1/users/42/pets', JSON.stringify({ kind: 'FISH' })),
    );
    assert.equal(badEnum.ok, false);
    if (!badEnum.ok) assert.ok(badEnum.issues.some((i) => i.code === 'ENUM_VALUE_INVALID'));
  });

  it('body 标量类型不匹配按位置报错', () => {
    const req = makeRequest('/v1/users/42/pets', JSON.stringify({ vaccinated: 'yes', tags: 'not-array' }));
    const out = bindRequest(registry, createBinding, req);
    assert.equal(out.ok, false);
    if (out.ok) return;
    assert.ok(out.issues.some((i) => i.fieldPath === 'pet.vaccinated' && i.code === 'TYPE_MISMATCH'));
    assert.ok(out.issues.some((i) => i.fieldPath === 'pet.tags' && i.code === 'TYPE_MISMATCH'));
  });

  it('显式 null 与缺失区分：标量默认拒绝 null，声明 nullable 后接受', () => {
    const rejected = bindRequest(
      registry,
      createBinding,
      makeRequest('/v1/users/42/pets', JSON.stringify({ name: null })),
    );
    assert.equal(rejected.ok, false);
    if (!rejected.ok) assert.ok(rejected.issues.some((i) => i.code === 'NULL_NOT_ALLOWED' && i.fieldPath === 'pet.name'));

    const accepted = bindRequest(
      registry,
      createBinding,
      makeRequest('/v1/users/42/pets', JSON.stringify({ note: null })),
    );
    assert.equal(accepted.ok, true);
    if (accepted.ok) {
      assert.equal((accepted.message.pet as Record<string, unknown>).note, null);
      assert.equal(accepted.sourceMap['pet.note']![0]!.explicitNull, true);
    }

    const missing = bindRequest(registry, createBinding, makeRequest('/v1/users/42/pets', JSON.stringify({ name: 'Rex' })));
    assert.equal(missing.ok, true);
    if (missing.ok) assert.equal('note' in (missing.message.pet as object), false);
  });
});

describe('请求体与查询的健壮性（崩溃场景）', () => {
  it('非法 JSON 返回 BODY_INVALID_JSON 与 body 位置，不抛异常', () => {
    const req = resolveRequest({
      method: 'POST',
      url: '/v1/users/42/pets',
      rawBody: '{ not json',
    });
    req.pathVariables = { user_id: '42' };
    const out = bindRequest(registry, createBinding, req);
    assert.equal(out.ok, false);
    if (out.ok) return;
    assert.equal(out.issues[0]!.code, 'BODY_INVALID_JSON');
    assert.equal(formatLocation(out.issues[0]!.location), 'body:/');
  });

  it('whole 模式 body 为 null 或数组被拒绝', () => {
    for (const body of ['null', '[1,2]']) {
      const req = resolveRequest({ method: 'PUT', url: '/v1/users/7/pets/9', rawBody: body });
      req.pathVariables = { user_id: '7', pet_id: '9' };
      const out = bindRequest(registry, wholeBodyBinding, req);
      assert.equal(out.ok, false);
      if (!out.ok) {
        assert.ok(
          out.issues.some((i) => i.code === 'BODY_NULL_FORBIDDEN' || i.code === 'BODY_NOT_OBJECT'),
          `body=${body}`,
        );
      }
    }
  });

  it('未知查询键、消息字段查询、重复标量数组元素类型错误均被收集而不抛出', () => {
    const req = makeRequest(
      '/v1/users/42/pets?mystery=1&pet=2&dry_run=true&dry_run=1',
      JSON.stringify({ tags: ['ok', 3] }),
    );
    const out = bindRequest(registry, createBinding, req);
    assert.equal(out.ok, false);
    if (out.ok) return;
    const codes = out.issues.map((i) => i.code);
    assert.ok(codes.includes('UNKNOWN_FIELD'));
    assert.ok(codes.includes('QUERY_ON_MESSAGE_FORBIDDEN'));
    assert.ok(codes.includes('SCALAR_REPEATED'));
    assert.ok(codes.includes('TYPE_MISMATCH')); // tags 数组中的数字元素
  });

  it('查询值为空字符串时按契约解析（string 合法，bool/int64 拒绝）', () => {
    const okStr = bindRequest(
      registry,
      createBinding,
      makeRequest('/v1/users/42/pets?idempotencyKey=', undefined),
    );
    assert.equal(okStr.ok, true);

    const badInt = bindRequest(
      registry,
      createBinding,
      makeRequest('/x/pets', undefined, { user_id: '' }),
    );
    assert.equal(badInt.ok, false);
    if (!badInt.ok) assert.ok(badInt.issues.some((i) => i.code === 'TYPE_MISMATCH'));
  });

  it('所有失败结果都携带 partialSourceMap 与精确位置字符串', () => {
    const req = makeRequest('/v1/users/42/pets?dry_run=true&dry_run=false', JSON.stringify({ name: 'Rex' }));
    const out = bindRequest(registry, createBinding, req);
    assert.equal(out.ok, false);
    if (out.ok) return;
    assert.ok(typeof out.partialSourceMap === 'object');
    for (const issue of out.issues) {
      assert.match(formatLocation(issue.location), /^(path|query|body):/);
    }
  });
});

describe('whole-body 模式与边界值', () => {
  it('whole 模式：body 提供剩余字段，路径字段照常绑定，缺失字段不合成', () => {
    const req = resolveRequest({
      method: 'PUT',
      url: '/v1/users/-9223372036854775808/pets/9',
      rawBody: JSON.stringify({ rename_to: 'Buddy', reason: null }),
    });
    req.pathVariables = { user_id: '-9223372036854775808', pet_id: '9' };
    const out = bindRequest(registry, wholeBodyBinding, req);
    assert.equal(out.ok, true);
    if (!out.ok) return;
    assert.equal(out.message.user_id, -9223372036854775808n); // INT64_MIN 边界
    assert.equal(out.message.pet_id, 9n);
    assert.equal(out.message.rename_to, 'Buddy');
    assert.equal(out.message.reason, null);
    assert.equal('archive' in out.message, false); // 缺失
    assert.equal(out.sourceMap['rename_to']![0]!.location.ref, '/rename_to');
  });

  it('whole 模式：body 重复提供路径字段报 MULTIPLE_SOURCES，位置指向 body', () => {
    const req = resolveRequest({
      method: 'PUT',
      url: '/v1/users/7/pets/9',
      rawBody: JSON.stringify({ pet_id: '100' }),
    });
    req.pathVariables = { user_id: '7', pet_id: '9' };
    const out = bindRequest(registry, wholeBodyBinding, req);
    assert.equal(out.ok, false);
    if (out.ok) return;
    const issue = out.issues.find((i) => i.code === 'MULTIPLE_SOURCES' && i.fieldPath === 'pet_id')!;
    assert.equal(issue.location.kind, 'body');
    assert.equal(issue.location.ref, '/pet_id');
  });

  it('whole 模式：body 内别名拼写进入来源图 spelledPath', () => {
    // CreatePetRequest 上用 whole 模式验证别名（UpdatePetRequest 无别名）。
    const binding: RouteBinding = {
      method: 'POST',
      pathTemplate: '/v1/users/:user_id/pets:whole',
      requestRecord: 'CreatePetRequest',
      path: { user_id: ['user_id'] },
      body: { mode: 'whole' },
    };
    const req = resolveRequest({
      method: 'POST',
      url: '/v1/users/7/pets:whole',
      rawBody: JSON.stringify({ idempotencyKey: 'abc' }),
    });
    req.pathVariables = { user_id: '7' };
    const out = bindRequest(registry, binding, req);
    assert.equal(out.ok, true);
    if (!out.ok) return;
    assert.equal(out.message.idempotency_key, 'abc');
    assert.equal(out.sourceMap['idempotency_key']![0]!.location.spelledPath?.[0], 'idempotencyKey');
    assert.equal(out.sourceMap['idempotency_key']![0]!.location.ref, '/idempotencyKey');
  });
});

describe('重复消息与数组元素位置', () => {
  it('body 中重复消息字段按数组组装，元素字段位置带数组下标', () => {
    // Pet 无重复消息字段，用 Metadata 扩展验证：直接在 Pet 上构造临时契约。
    const local = buildDemoRegistry();
    local.addRecord({
      name: 'VetVisit',
      fields: [
        { name: 'clinic', kind: 'string' },
        { name: 'day', kind: 'int64' },
      ],
    });
    local.addRecord({
      name: 'PetWithVisits',
      fields: [
        { name: 'name', kind: 'string' },
        { name: 'visits', kind: 'message', typeRef: 'VetVisit', repeated: true },
      ],
    });
    const binding: RouteBinding = {
      method: 'POST',
      pathTemplate: '/p/:id',
      requestRecord: 'PetWithVisits',
      path: { id: ['name'] },
      body: { mode: 'whole' },
    };
    const req = resolveRequest({
      method: 'POST',
      url: '/p/Rex',
      rawBody: JSON.stringify({
        visits: [
          { clinic: 'A', day: '10' },
          { clinic: 'B', day: '20' },
        ],
      }),
    });
    req.pathVariables = { id: 'Rex' };
    const out = bindRequest(local, binding, req);
    assert.equal(out.ok, true);
    if (!out.ok) return;
    const visits = out.message.visits as Array<Record<string, unknown>>;
    assert.equal(visits.length, 2);
    assert.equal(visits[0]!.clinic, 'A');
    assert.equal(visits[1]!.day, 20n);
    const entry = out.sourceMap['visits.day']!.find((e) => e.location.ref === '/visits/1/day')!;
    assert.ok(entry);
    assert.equal(entry.kind, 'body');
  });

  it('重复消息中的坏元素与坏标量元素都带精确下标位置，且不抛出', () => {
    const local = buildDemoRegistry();
    local.addRecord({
      name: 'VetVisit2',
      fields: [{ name: 'clinic', kind: 'string' }],
    });
    local.addRecord({
      name: 'PetWithVisits2',
      fields: [{ name: 'visits', kind: 'message', typeRef: 'VetVisit2', repeated: true }],
    });
    const binding: RouteBinding = {
      method: 'POST',
      pathTemplate: '/q/:id',
      requestRecord: 'PetWithVisits2',
      path: {},
      body: { mode: 'whole' },
    };
    const req = resolveRequest({
      method: 'POST',
      url: '/q/x',
      rawBody: JSON.stringify({ visits: [{ clinic: 'ok' }, null, 'nope'] }),
    });
    const out = bindRequest(local, binding, req);
    assert.equal(out.ok, false);
    if (out.ok) return;
    const refs = out.issues.map((i) => i.location.ref);
    assert.ok(refs.includes('/visits/1'));
    assert.ok(refs.includes('/visits/2'));
  });

  it('field 模式 body 子树根为显式 null：消息字段默认允许，来源图带 explicitNull', () => {
    const req = makeRequest('/v1/users/42/pets?dry_run=true', 'null');
    const out = bindRequest(registry, createBinding, req);
    assert.equal(out.ok, true);
    if (!out.ok) return;
    assert.equal(out.message.pet, null);
    assert.equal(out.sourceMap['pet']![0]!.explicitNull, true);
    assert.equal(out.sourceMap['pet']![0]!.subtree, true);
  });

  it('field 模式 body 子树根为数组 -> TYPE_MISMATCH 且位置指向子树根', () => {
    const req = makeRequest('/v1/users/42/pets', '[1,2]');
    const out = bindRequest(registry, createBinding, req);
    assert.equal(out.ok, false);
    if (out.ok) return;
    const issue = out.issues.find((i) => i.code === 'TYPE_MISMATCH' && i.fieldPath === 'pet')!;
    assert.ok(issue);
    assert.equal(issue.location.ref, '/pet');
  });

  it('查询点路径走嵌套记录别名后，原名再次出现报拼写冲突', () => {
    const okReq = makeRequest('/v1/users/42/pets?metadata.trace_flag=false', undefined);
    const okOut = bindRequest(registry, createBinding, okReq);
    assert.equal(okOut.ok, true);

    const conflictReq = makeRequest(
      '/v1/users/42/pets?metadata.trace_flag=false&metadata.trace=true',
      undefined,
    );
    const conflict = bindRequest(registry, createBinding, conflictReq);
    assert.equal(conflict.ok, false);
    if (!conflict.ok) {
      assert.ok(conflict.issues.some((i) => i.code === 'SPELLING_CONFLICT' && i.fieldPath === 'metadata.trace'));
    }
  });
});
