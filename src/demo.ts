/**
 * 运行：npm run demo
 *
 * 用合成 HTTP 请求演示：
 *  1. 嵌套 body 子树 + 路径占用 + 交错重复查询参数的成功绑定与来源图；
 *  2. 失败场景（标量重复查询）只回来源位置、不调用适配器。
 */

import { bindRequest, type RouteBinding } from './binder.ts';
import { buildDemoRegistry } from './contracts.ts';
import { formatLocation } from './location.ts';
import { resolveRequest } from './router.ts';
import type { HttpKernel, RpcAdapter } from './kernel.ts';
import { HttpKernel } from './kernel.ts';

function render(value: unknown): string {
  return JSON.stringify(
    value,
    (_key, v) =>
      typeof v === 'bigint'
        ? `bigint:${v.toString()}`
        : v instanceof Uint8Array
          ? `bytes:${Buffer.from(v).toString('base64')}`
          : v,
    2,
  );
}

function printSourceMap(sourceMap: Record<string, unknown>): void {
  console.log('  实际字段来源图:');
  for (const [fieldPath, entries] of Object.entries(sourceMap)) {
    for (const e of entries as Array<{ kind: string; location: { ref: string; occurrence?: number }; repeatedIndex?: number; explicitNull?: boolean }>) {
      const extra = [
        e.repeatedIndex !== undefined ? `seq=${e.repeatedIndex}` : '',
        e.explicitNull ? 'explicitNull' : '',
      ]
        .filter(Boolean)
        .join(', ');
      console.log(
        `    - ${fieldPath.padEnd(28)} <- ${formatLocation(e.location as never)}${extra ? ` (${extra})` : ''}`,
      );
    }
  }
}

const registry = buildDemoRegistry();

const createBinding: RouteBinding = {
  method: 'POST',
  pathTemplate: '/v1/users/:user_id/pets',
  requestRecord: 'CreatePetRequest',
  path: { user_id: ['user_id'] },
  body: { mode: 'field', fieldPath: ['pet'] },
};

// 成功案例：路径占 user_id；body 子树占 pet.*；查询只绑剩余字段；
// labels 交错出现（与 dry_run 交替），按出现顺序收集。
const okReq = resolveRequest({
  method: 'POST',
  url: '/v1/users/42/pets?dry_run=true&labels=a&idempotencyKey=k-1&labels=b&labels=c&metadata.region=cn',
  rawBody: JSON.stringify({
    name: 'Rex',
    kind: 'DOG',
    weightMg: '123456789012345678',
    photo: 'aGVsbG8=',
    tags: ['guard', 'play'],
    vaccinated: true,
    note: null,
  }),
});

// 路由层在真实内核里填充路径变量；这里直接模拟匹配结果。
okReq.pathVariables = { user_id: '42' };

console.log('=== 案例 1：成功绑定（嵌套 body 子树 / 路径占用 / 交错重复查询）===');
const ok = bindRequest(registry, createBinding, okReq);
if (ok.ok) {
  console.log('合成消息:', render(ok.message));
  printSourceMap(ok.sourceMap);
} else {
  console.log('意外失败:', render(ok.issues));
}

// 失败案例：标量 dry_run 重复出现 -> 冲突，不调用适配器。
console.log('\n=== 案例 2：标量重复输入冲突（失败不发 RPC）===');
const badReq = resolveRequest({
  method: 'POST',
  url: '/v1/users/42/pets?dry_run=true&dry_run=false',
  rawBody: JSON.stringify({ name: 'Rex', kind: 'DOG' }),
});
badReq.pathVariables = { user_id: '42' };
const bad = bindRequest(registry, createBinding, badReq);
console.log(render(bad));

// 内核端到端：适配器调用计数证明“失败不发请求”。
console.log('\n=== 案例 3：HttpKernel 端到端（适配器仅在成功时被调用）===');
let calls = 0;
const adapter: RpcAdapter = {
  async invoke(call) {
    calls++;
    return { received: Object.keys(call.message), callNo: calls };
  },
};
const kernel: HttpKernel = new HttpKernel(registry, adapter);
kernel.register(createBinding);
kernel.register({
  method: 'PUT',
  pathTemplate: '/v1/users/:user_id/pets/:pet_id',
  requestRecord: 'UpdatePetRequest',
  path: { user_id: ['user_id'], pet_id: ['pet_id'] },
  body: { mode: 'whole' },
});

const r1 = await kernel.handle({
  method: 'POST',
  url: '/v1/users/7/pets?labels=x&labels=y',
  rawBody: JSON.stringify({ name: 'Kitty', kind: 'CAT' }),
});
console.log('成功请求状态:', r1.status, '| 适配器累计调用:', calls);

const r2 = await kernel.handle({
  method: 'POST',
  url: '/v1/users/7/pets?dry_run=maybe',
  rawBody: JSON.stringify({ name: 'Kitty', kind: 'CAT' }),
});
console.log('失败请求状态:', r2.status, '| 适配器累计调用（应保持不变）:', calls);
if (r2.status === 'binding_error') {
  console.log('问题位置:', r2.issues.map((i) => `${i.code} @ ${formatLocation(i.location)}`));
}

// whole body + oneof 跨来源冲突。
const r3 = await kernel.handle({
  method: 'PUT',
  url: '/v1/users/7/pets/9?rename_to=Buddy',
  rawBody: JSON.stringify({ archive: true }),
});
console.log('\nwhole-body 路由遇到占用查询:', r3.status);
if (r3.status === 'binding_error') {
  console.log(render(r3.issues));
}
