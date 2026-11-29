/**
 * 内核级测试：路由匹配、RPC 适配器调用时机、交错/崩溃场景。
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { buildDemoRegistry } from '../src/contracts.ts';
import { HttpKernel, type RpcAdapter, type RpcCall } from '../src/kernel.ts';
import type { RouteBinding } from '../src/binder.ts';

const createBinding: RouteBinding = {
  method: 'POST',
  pathTemplate: '/v1/users/:user_id/pets',
  requestRecord: 'CreatePetRequest',
  path: { user_id: ['user_id'] },
  body: { mode: 'field', fieldPath: ['pet'] },
};

const updateBinding: RouteBinding = {
  method: 'PUT',
  pathTemplate: '/v1/users/:user_id/pets/:pet_id',
  requestRecord: 'UpdatePetRequest',
  path: { user_id: ['user_id'], pet_id: ['pet_id'] },
  body: { mode: 'whole' },
};

class RecordingAdapter implements RpcAdapter {
  calls: RpcCall[] = [];
  invoke(call: RpcCall): unknown {
    this.calls.push(call);
    return { ok: true, fields: Object.keys(call.message) };
  }
}

function buildKernel(): { kernel: HttpKernel; adapter: RecordingAdapter } {
  const adapter = new RecordingAdapter();
  const kernel = new HttpKernel(buildDemoRegistry(), adapter);
  kernel.register(createBinding).register(updateBinding);
  return { kernel, adapter };
}

describe('HttpKernel 路由与适配器调用时机', () => {
  it('成功请求调用适配器，且入参含合成消息与来源图', async () => {
    const { kernel, adapter } = buildKernel();
    const res = await kernel.handle({
      method: 'POST',
      url: '/v1/users/7/pets?labels=a&dry_run=true&labels=b',
      rawBody: JSON.stringify({ name: 'Kitty', kind: 'CAT', weightMg: '99' }),
    });
    assert.equal(res.status, 'ok');
    assert.equal(adapter.calls.length, 1);
    if (res.status !== 'ok') return;
    assert.equal(res.message.user_id, 7n);
    assert.deepEqual(res.message.labels, ['a', 'b']);
    assert.ok(res.sourceMap['labels']);
    assert.equal(adapter.calls[0]!.sourceMap['user_id']![0]!.kind, 'path');
  });

  it('绑定失败时不调用适配器，返回问题与部分来源图', async () => {
    const { kernel, adapter } = buildKernel();
    const res = await kernel.handle({
      method: 'POST',
      url: '/v1/users/7/pets?dry_run=true&dry_run=false',
      rawBody: JSON.stringify({ name: 'Kitty' }),
    });
    assert.equal(res.status, 'binding_error');
    assert.equal(adapter.calls.length, 0);
    if (res.status !== 'binding_error') return;
    assert.ok(res.issues.some((i) => i.code === 'SCALAR_REPEATED'));
    assert.ok(typeof res.partialSourceMap === 'object');
  });

  it('非法 JSON 同样不触发适配器', async () => {
    const { kernel, adapter } = buildKernel();
    const res = await kernel.handle({
      method: 'POST',
      url: '/v1/users/7/pets',
      rawBody: '{oops',
    });
    assert.equal(res.status, 'binding_error');
    assert.equal(adapter.calls.length, 0);
  });

  it('无匹配路由返回 no_route，不调用适配器', async () => {
    const { kernel, adapter } = buildKernel();
    const res = await kernel.handle({ method: 'GET', url: '/v1/nope', rawBody: undefined });
    assert.equal(res.status, 'no_route');
    assert.equal(adapter.calls.length, 0);
  });

  it('路径变量从真实 URL 段解码并绑定', async () => {
    const { kernel, adapter } = buildKernel();
    const res = await kernel.handle({
      method: 'PUT',
      url: '/v1/users/7/pets/9?reason=x',
      rawBody: JSON.stringify({ rename_to: 'Buddy' }),
    });
    // whole body 占用全部字段，查询 reason 必冲突 -> 失败且不发请求。
    assert.equal(res.status, 'binding_error');
    assert.equal(adapter.calls.length, 0);

    const ok = await kernel.handle({
      method: 'PUT',
      url: '/v1/users/7/pets/9',
      rawBody: JSON.stringify({ rename_to: 'Buddy' }),
    });
    assert.equal(ok.status, 'ok');
    if (ok.status === 'ok') {
      assert.equal(ok.message.user_id, 7n);
      assert.equal(ok.message.pet_id, 9n);
    }
    assert.equal(adapter.calls.length, 1);
  });
});

describe('崩溃与交错场景', () => {
  it('适配器内部抛错时异常透传，绑定阶段本身绝不抛出', async () => {
    const crashing: RpcAdapter = {
      async invoke() {
        throw new Error('模拟 RPC 下游崩溃');
      },
    };
    const kernel = new HttpKernel(buildDemoRegistry(), crashing);
    kernel.register(createBinding);

    await assert.rejects(
      kernel.handle({
        method: 'POST',
        url: '/v1/users/7/pets',
        rawBody: JSON.stringify({ name: 'Kitty', kind: 'CAT' }),
      }),
      /模拟 RPC 下游崩溃/,
    );

    // 同一内核处理另一个失败请求：绑定仍然干净返回，不受上次崩溃影响。
    const res = await kernel.handle({
      method: 'POST',
      url: '/v1/users/7/pets?dry_run=1',
      rawBody: JSON.stringify({ name: 'Kitty' }),
    });
    assert.equal(res.status, 'binding_error');
  });

  it('高度交错的重复查询：labels 与其他参数交替，顺序与来源序号正确', async () => {
    const { kernel, adapter } = buildKernel();
    const url =
      '/v1/users/7/pets?labels=l0&dry_run=false&labels=l1&idempotencyKey=k&labels=l2&labels=l3';
    const res = await kernel.handle({
      method: 'POST',
      url,
      rawBody: JSON.stringify({ name: 'Kitty', kind: 'CAT' }),
    });
    assert.equal(res.status, 'ok');
    if (res.status !== 'ok') return;
    assert.deepEqual(res.message.labels, ['l0', 'l1', 'l2', 'l3']);
    const occ = res.sourceMap['labels']!.map((e) => e.location.occurrence);
    assert.deepEqual(occ, [0, 2, 4, 5]);
    assert.equal(adapter.calls.length, 1);
  });

  it('一次请求收集多个问题而非首错即停', async () => {
    const { kernel, adapter } = buildKernel();
    const res = await kernel.handle({
      method: 'POST',
      url: '/v1/users/7/pets?user_id=8&dry_run=maybe&bogus=1',
      rawBody: JSON.stringify({ weightMg: 123, kind: 'FISH' }),
    });
    assert.equal(res.status, 'binding_error');
    assert.equal(adapter.calls.length, 0);
    if (res.status !== 'binding_error') return;
    const codes = new Set(res.issues.map((i) => i.code));
    assert.ok(codes.has('OCCUPIED_BY_PATH'));
    assert.ok(codes.has('BOOL_LITERAL_INVALID'));
    assert.ok(codes.has('UNKNOWN_FIELD'));
    assert.ok(codes.has('TYPE_MISMATCH')); // weightMg 用了 number
    assert.ok(codes.has('ENUM_VALUE_INVALID'));
  });

  it('注册静态非法路由时立即抛编程错误', () => {
    const { kernel } = buildKernel();
    assert.throws(
      () =>
        kernel.register({
          method: 'POST',
          pathTemplate: '/x/:missing',
          requestRecord: 'CreatePetRequest',
          path: { other: ['user_id'] },
          body: { mode: 'none' },
        }),
      /模板中不存在的变量|缺少路径字段注解/,
    );
  });
});
