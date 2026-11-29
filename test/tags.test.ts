/**
 * 依赖标签（依赖标签 / cache-tag）失效：
 * - 源站为响应声明标签，业务侧按一个标签清除所有关联表示；
 * - 同一表示的多个 206 分片合并时保留各片标签；
 * - 304 未带标签时沿用被验证表示的标签；
 * - 清除后在途请求仍可拿到自己的回源结果，但其结果不被复用；
 * - 可控源站挂起一次范围回源和一次条件重验证，清除共同标签后放行 206/304，
 *   随后请求重新获取关联内容，其他标签仍可命中。
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { GatewayCache } from '../src/cache.ts';
import { type Fragment, collectTags, insertFragment } from '../src/ranges.ts';
import { ControlledOrigin, Gate, ManualClock, type MockResource } from './helpers/origin.ts';

const LIST = 'http://origin.test/api/items';
const DETAIL = 'http://origin.test/api/items/42';

function pattern(size: number, base: number): Buffer {
  return Buffer.from(Array.from({ length: size }, (_, i) => base + (i % 26)));
}

function resource(etag: string, size: number, opts: Partial<MockResource> = {}): MockResource {
  return {
    body: pattern(size, 65),
    etag,
    lastModified: 'Wed, 21 Oct 2025 07:28:00 GMT',
    cacheControl: 'max-age=1000',
    ...opts,
  };
}

function harness(maxBytes = 1_000_000) {
  const clock = new ManualClock();
  const origin = new ControlledOrigin(clock);
  const cache = new GatewayCache({ maxBytes, origin: origin.fetch, clock });
  return { clock, origin, cache };
}

function repTags(cache: GatewayCache, uri: string): string[] {
  const uris = cache.stats().uris;
  const found = uris.find((u) => u.uri === uri);
  if (!found) return [];
  return [...new Set(found.representations.flatMap((r) => r.tags))];
}

describe('标签存储与按标签清除', () => {
  it('一个标签跨列表与详情页清除，其他标签仍可命中', async () => {
    const { origin, cache } = harness();
    origin.setResource(LIST, resource('"list-v1"', 40, { cacheTags: 'item-42,items' }));
    origin.setResource(DETAIL, resource('"detail-v1"', 30, { cacheTags: 'item-42,item-42-detail' }));
    origin.setResource('http://origin.test/api/items/7', resource('"item7"', 20, { cacheTags: 'item-7' }));

    await cache.get({ method: 'GET', uri: LIST, headers: {} });
    await cache.get({ method: 'GET', uri: DETAIL, headers: {} });
    await cache.get({ method: 'GET', uri: 'http://origin.test/api/items/7', headers: {} });
    assert.deepEqual(repTags(cache, LIST).sort(), ['item-42', 'items']);
    assert.deepEqual(repTags(cache, DETAIL).sort(), ['item-42', 'item-42-detail']);

    const callsBefore = origin.callCount();
    const removed = cache.purgeByTag('item-42');
    assert.equal(removed, 2); // 列表与详情各一个表示
    assert.equal(cache.stats().entries, 1);
    assert.deepEqual(repTags(cache, 'http://origin.test/api/items/7'), ['item-7']);

    // 清除后：关联内容重新回源
    const listAgain = await cache.get({ method: 'GET', uri: LIST, headers: {} });
    assert.equal(listAgain.status, 200);
    const detailAgain = await cache.get({ method: 'GET', uri: DETAIL, headers: {} });
    assert.equal(detailAgain.headers.etag, '"detail-v1"');
    assert.equal(origin.callCount(), callsBefore + 2);

    // 其他标签未受影响，仍直接命中
    const callsAfter = origin.callCount();
    const otherHit = await cache.get({ method: 'GET', uri: 'http://origin.test/api/items/7', headers: {} });
    assert.equal(otherHit.headers.etag, '"item7"');
    assert.equal(origin.callCount(), callsAfter);
  });

  it('同一 URI 的多个语言变体共享标签时一并清除', async () => {
    const { origin, cache } = harness();
    const uri = 'http://origin.test/i18n/list';
    const en = resource('"en"', 20, { vary: 'Accept-Language', cacheTags: 'catalog,v2' });
    en.extraHeaders = { 'content-language': 'en' };
    const fr = resource('"fr"', 24, { vary: 'Accept-Language', cacheTags: 'catalog,v2', body: pattern(24, 97) });
    fr.extraHeaders = { 'content-language': 'fr' };

    origin.setResource(uri, en, fr);
    // mock 对同一资源不按 Accept-Language 切换版本，但 Vary 让两个值的响应分别存为独立表示；
    // 两个语言变体共享同一标签，按标签清除应一并移除
    await cache.get({ method: 'GET', uri, headers: { 'accept-language': 'en' } });
    await cache.get({ method: 'GET', uri, headers: { 'accept-language': 'fr' } });
    const reps = cache.stats().uris[0].representations;
    assert.equal(reps.length, 2);
    for (const rep of reps) assert.ok(rep.tags.includes('catalog'));

    assert.equal(cache.purgeByTag('catalog'), 2);
    assert.equal(cache.stats().entries, 0);
  });

  it('无标签表示不受任何标签清除影响', async () => {
    const { origin, cache } = harness();
    origin.setResource(LIST, resource('"v1"', 10));
    await cache.get({ method: 'GET', uri: LIST, headers: {} });

    assert.equal(cache.purgeByTag('anything'), 0);
    assert.equal(cache.stats().bytes, 10);
    await cache.get({ method: 'GET', uri: LIST, headers: {} });
    assert.equal(origin.callCount(LIST), 1);
  });
});

describe('片段合并与重验证保留标签', () => {
  it('合并同一表示的 206 分片时保留各片标签', async () => {
    const { origin, cache } = harness();
    const uri = 'http://origin.test/sharded';
    origin.setResource(
      uri,
      resource('"v1"', 100, {
        shardTags: [
          { start: 0, end: 49, tag: 'item-42' },
          { start: 50, end: 99, tag: 'item-42-copy' },
        ],
      }),
    );

    // 相邻两片：0-49 与 50-99，合并后成为单个连续片段
    await cache.get({ method: 'GET', uri, headers: { range: 'bytes=0-49' } });
    assert.deepEqual(repTags(cache, uri), ['item-42']);
    await cache.get({ method: 'GET', uri, headers: { range: 'bytes=50-99' } });
    // 片段已合并，但两片的标签都保留在表示上
    assert.deepEqual(repTags(cache, uri).sort(), ['item-42', 'item-42-copy']);
    assert.equal(cache.stats().bytes, 100);

    // 任一片的标签清除都应移除整个表示，而不是只丢一半字节
    assert.equal(cache.purgeByTag('item-42-copy'), 1);
    assert.equal(cache.stats().entries, 0);
    assert.equal(cache.stats().bytes, 0);
  });

  it('新分片覆盖旧片段一部分时，未覆盖字节保留各自旧标签', () => {
    // 直接验证合并工具：旧片段 0-49 全为 old-tag，新分片 10-19 覆盖其中一段
    const fragments: Fragment[] = [
      {
        start: 0,
        end: 49,
        body: pattern(50, 0),
        tagged: [{ start: 0, end: 49, tags: ['old-tag'] }],
      },
    ];
    insertFragment(fragments, {
      start: 10,
      end: 19,
      body: pattern(10, 0),
      tagged: [{ start: 10, end: 19, tags: ['new-tag'] }],
    });

    assert.equal(fragments.length, 1); // 相邻/重叠即合并为单一片段
    assert.equal(fragments[0].start, 0);
    assert.equal(fragments[0].end, 49);
    assert.deepEqual(collectTags(fragments).sort(), ['new-tag', 'old-tag']);
    // 未被覆盖的 0-9 与 20-49 仍是 old-tag
    assert.deepEqual(fragments[0].tagged, [
      { start: 0, end: 9, tags: ['old-tag'] },
      { start: 10, end: 19, tags: ['new-tag'] },
      { start: 20, end: 49, tags: ['old-tag'] },
    ]);
    // 正文以新分片为准
    assert.deepEqual(fragments[0].body.subarray(10, 20), pattern(10, 0));
  });

  it('304 未带标签时沿用被验证表示的标签', async () => {
    const { clock, origin, cache } = harness();
    const uri = 'http://origin.test/reval-tags';
    origin.setResource(
      uri,
      resource('"v1"', 30, { cacheTags: 'item-42', cacheControl: 'max-age=10', omitTagsOn304: true }),
    );

    await cache.get({ method: 'GET', uri, headers: {} });
    assert.deepEqual(repTags(cache, uri), ['item-42']);

    clock.tick(11_000);
    const r = await cache.get({ method: 'GET', uri, headers: {} });
    assert.equal(r.status, 200);
    assert.equal(origin.calls.at(-1)?.headers['if-none-match'], '"v1"');
    // 304 未声明标签：标签沿用，仍可被标签清除
    assert.deepEqual(repTags(cache, uri), ['item-42']);
    assert.equal(cache.purgeByTag('item-42'), 1);
    assert.equal(cache.stats().entries, 0);
  });
});

describe('按标签清除与在途回源交错', () => {
  it('挂起范围回源与条件重验证，清除共同标签后放行 206/304；在途请求照常完成，随后请求重新获取', async () => {
    const { clock, origin, cache } = harness();

    // 列表：用于建立「范围回源」在途（片段表示）
    origin.setResource(LIST, resource('"list-v1"', 100, { cacheTags: 'item-42,items' }));
    // 详情：用于建立「条件重验证」在途（过期完整表示）
    origin.setResource(
      DETAIL,
      resource('"detail-v1"', 40, { cacheTags: 'item-42,item-42-detail', cacheControl: 'max-age=10' }),
    );
    // 无关标签资源：清除后仍应命中
    origin.setResource(
      'http://origin.test/api/items/7',
      resource('"item7"', 20, { cacheTags: 'item-7' }),
    );

    await cache.get({ method: 'GET', uri: 'http://origin.test/api/items/7', headers: {} });

    // 列表先缓存 0-9 片段，稍后请求 10-19 触发范围补齐
    await cache.get({ method: 'GET', uri: LIST, headers: { range: 'bytes=0-9' } });
    // 详情先缓存完整表示，再推进时间使其过期
    await cache.get({ method: 'GET', uri: DETAIL, headers: {} });
    clock.tick(11_000);

    origin.gate = new Gate();
    const listPending = cache.get({ method: 'GET', uri: LIST, headers: { range: 'bytes=10-19' } });
    const detailPending = cache.get({ method: 'GET', uri: DETAIL, headers: {} });
    await Gate.tick();
    assert.equal(origin.gate.pending, 2, '应有两次挂起的回源：范围补齐与条件重验证');

    // 确认挂起的是一次 206 范围回源和一次 304 条件重验证
    const pendingCalls = origin.calls.slice(-2);
    const rangeCall = pendingCalls.find((c) => c.range === 'bytes=10-19');
    const revalCall = pendingCalls.find((c) => c.headers['if-none-match'] === '"detail-v1"');
    assert.ok(rangeCall, '存在挂起范围回源');
    assert.ok(revalCall, '存在挂起条件重验证');

    // 两者返回前，清除共同标签
    const removed = cache.purgeByTag('item-42');
    assert.equal(removed, 2);
    assert.equal(repTags(cache, LIST).length, 0);
    assert.equal(repTags(cache, DETAIL).length, 0);

    // 放行：在途请求仍拿到自己的回源结果
    origin.gate.release();
    await origin.flushPending();
    const [listResult, detailResult] = await Promise.all([listPending, detailPending]);
    assert.equal(listResult.status, 206);
    assert.deepEqual(listResult.body, pattern(100, 65).subarray(10, 20));
    assert.equal(detailResult.status, 304);
    assert.equal(detailResult.body.length, 0);

    // 迟到结果不能复活被清除的表示
    assert.equal(repTags(cache, LIST).length, 0);
    assert.equal(repTags(cache, DETAIL).length, 0);
    assert.equal(cache.stats().uris.some((u) => u.uri === LIST), false);
    assert.equal(cache.stats().uris.some((u) => u.uri === DETAIL), false);

    // 随后的请求重新获取关联内容（不回落到旧的在途结果）
    origin.gate = null;
    const listAgain = await cache.get({ method: 'GET', uri: LIST, headers: { range: 'bytes=10-19' } });
    assert.equal(listAgain.status, 206);
    const detailAgain = await cache.get({ method: 'GET', uri: DETAIL, headers: {} });
    assert.equal(detailAgain.status, 200);
    assert.equal(detailAgain.headers.etag, '"detail-v1"');
    assert.deepEqual(repTags(cache, LIST), ['item-42', 'items']);
    assert.deepEqual(repTags(cache, DETAIL).sort(), ['item-42', 'item-42-detail']);

    // 无关标签条目始终命中，未受本次清除影响
    const callsBefore = origin.callCount('http://origin.test/api/items/7');
    await cache.get({ method: 'GET', uri: 'http://origin.test/api/items/7', headers: {} });
    assert.equal(origin.callCount('http://origin.test/api/items/7'), callsBefore);
  });

  it('清除后紧接着到达的同键请求不复用清除前的在途回源，而是重新回源', async () => {
    const { clock, origin, cache } = harness();
    const uri = 'http://origin.test/inflight-tag';
    origin.setResource(
      uri,
      resource('"v1"', 20, { cacheTags: 'item-42', vary: 'Accept-Language' }),
    );

    // 建立带标签且参与 Vary 的表示（accept-language: en）
    await cache.get({ method: 'GET', uri, headers: { 'accept-language': 'en' } });
    assert.deepEqual(repTags(cache, uri), ['item-42']);
    clock.tick(1_000);

    // fr 变体未缓存，回源键与稍后的同键请求完全一致
    origin.gate = new Gate();
    const before = cache.get({ method: 'GET', uri, headers: { 'accept-language': 'fr' } });
    await Gate.tick();
    assert.equal(origin.gate.pending, 1);

    assert.equal(cache.purgeByTag('item-42'), 1);

    // 清除后、放行前到达的同一请求：键相同，但不得等待清除前的旧回源
    const after = cache.get({ method: 'GET', uri, headers: { 'accept-language': 'fr' } });
    await Gate.tick();
    assert.equal(origin.gate.pending, 2, '清除后的请求应发起自己的回源');

    origin.gate.release();
    await origin.flushPending();
    await origin.flushPending();

    const [r1, r2] = await Promise.all([before, after]);
    assert.equal(r1.status, 200); // 清除前的调用仍拿到自己的回源结果
    assert.equal(r2.status, 200);
    assert.deepEqual(r2.body, pattern(20, 65));

    // 只有清除后发起的回源写回；清除前的迟到结果不复活被清除的表示
    const reps = cache.stats().uris.find((u) => u.uri === uri)?.representations ?? [];
    assert.equal(reps.length, 1);
    assert.deepEqual(reps[0].tags, ['item-42']);
    assert.equal(origin.callCount(uri), 3); // en + 清除前 fr + 清除后 fr
  });

  it('范围补齐在途时被标签清除：等待者仍拿到本次请求的完整范围，而非只有缺口', async () => {
    const { origin, cache } = harness();
    const uri = 'http://origin.test/range-tag-purge';
    origin.setResource(uri, resource('"v1"', 100, { cacheTags: 'item-42' }));

    // 先缓存 0-9，使 0-29 的请求缺口为 10-29
    await cache.get({ method: 'GET', uri, headers: { range: 'bytes=0-9' } });

    origin.gate = new Gate();
    const pending = cache.get({ method: 'GET', uri, headers: { range: 'bytes=0-29' } });
    await Gate.tick();
    assert.equal(origin.gate.pending, 1);
    assert.equal(origin.rangesOf(uri).at(-1), 'bytes=10-29'); // 补齐只取缺口

    assert.equal(cache.purgeByTag('item-42'), 1);
    origin.gate.release();
    await origin.flushPending(); // 放行缺口回源（迟到结果不写回）
    await origin.flushPending(); // 放行随后按完整范围发起的回源

    const r = await pending;
    assert.equal(r.status, 206);
    assert.equal(r.headers['content-range'], 'bytes 0-29/100');
    assert.deepEqual(r.body, pattern(100, 65).subarray(0, 30));
  });
});
