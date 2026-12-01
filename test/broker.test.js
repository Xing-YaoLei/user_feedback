/**
 * Tests for @pro213/batch-broker.
 *
 * Run with: npm test
 *
 * All filesystem data is created under <workspace>/.tmp and removed after the
 * run. Time is controlled via ManualClock; persistence is exercised through
 * JsonFileStore and a real child-process restart fixture.
 */

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { rmSync, mkdirSync, mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  Broker,
  BrokerError,
  ErrorCode,
  ManualClock,
  MemoryStore,
  JsonFileStore,
  createBroker,
} from '../src/index.js';

const execFileAsync = promisify(execFile);

const here = dirname(fileURLToPath(import.meta.url));
const ROOT = join(here, '..');
const TMP_ROOT = join(ROOT, '.tmp');
const CHILD_FIXTURE = join(ROOT, 'scripts', 'restart-child.mjs');
const DEMO_SCRIPT = join(ROOT, 'examples', 'quickstart.mjs');

before(() => {
  mkdirSync(TMP_ROOT, { recursive: true });
});

after(() => {
  rmSync(TMP_ROOT, { recursive: true, force: true });
});

function tmpDir(prefix) {
  return mkdtempSync(join(TMP_ROOT, `${prefix}-`));
}

/** Assert that fn throws a BrokerError with the given stable code. */
function assertErrorCode(fn, code) {
  assert.throws(
    fn,
    (err) => err instanceof BrokerError && err.code === code,
    `expected BrokerError code ${code}`,
  );
}

describe('发布批次', () => {
  test('成批发送保留批次号、全局序号与批内位置，载荷原样保存', () => {
    const broker = new Broker({ clock: new ManualClock(0) });

    const first = broker.publishBatch(['a', 'b', 'c']);
    assert.equal(first.count, 3);
    assert.match(first.batchId, /^batch_1_/);
    assert.equal(first.seq, 1);
    assert.deepEqual(
      first.items.map((item) => item.position),
      [0, 1, 2],
    );
    assert.deepEqual(
      first.items.map((item) => item.payload),
      ['a', 'b', 'c'],
    );
    assert.ok(new Set(first.items.map((item) => item.itemId)).size === 3);
    assert.ok(first.items.every((item) => item.batchId === first.batchId));

    const second = broker.publishBatch([{ hello: '世界' }]);
    assert.equal(second.seq, 2);
    assert.equal(second.items[0].position, 0);
    assert.deepEqual(second.items[0].payload, { hello: '世界' });

    assert.equal(broker.stats().batches, 2);
    assert.equal(broker.stats().items.total, 4);
  });

  test('单条发布是一批一条的便捷封装', () => {
    const broker = new Broker();
    const result = broker.publish('only-one');
    assert.equal(result.count, 1);
    assert.equal(result.items[0].position, 0);
    assert.equal(result.items[0].payload, 'only-one');
  });

  test('拒绝非法输入与重复的自定义批次号', () => {
    const broker = new Broker();
    assertErrorCode(() => broker.publishBatch('not-an-array'), ErrorCode.INVALID_ARGUMENT);
    assertErrorCode(() => broker.publishBatch([]), ErrorCode.INVALID_ARGUMENT);
    assertErrorCode(() => broker.publishBatch(['x'], { batchId: '' }), ErrorCode.INVALID_ARGUMENT);

    broker.publishBatch(['x'], { batchId: 'B-fixed' });
    assertErrorCode(
      () => broker.publishBatch(['y'], { batchId: 'B-fixed' }),
      ErrorCode.INVALID_ARGUMENT,
    );

    // 校验失败不应消耗单调序列号；下一个自动批次序号连续。
    const afterFailure = broker.publishBatch(['z']);
    assert.equal(afterFailure.seq, 2);
  });

  test('显式 null 选项按默认配置处理，ack 的 null 选项也安全', () => {
    const broker = new Broker(null);
    assert.equal(broker.claimBatch(null).count, 0);
    const published = broker.publishBatch(['ok'], null);
    assert.equal(published.count, 1);
    const claim = broker.claim(null);
    assert.equal(claim.count, 1);
    assert.equal(broker.ack(claim.items[0].credential, null).ok, true);
  });
});

describe('题面主场景：三条批消息，第 1、3 条先处理，第 2 条超时后单独再领', () => {
  test('超时清扫后仅第 2 条可单独再领：原批次号/位置不变、发新凭证、旧凭证晚到确认失效', () => {
    const dir = tmpDir('headline');
    const clock = new ManualClock(1_000_000);
    const broker = new Broker({
      clock,
      store: new JsonFileStore(dir),
      leaseMs: 1_000,
    });

    // 发布方成批发送三条消息。
    const batch = broker.publishBatch(['msg-1', 'msg-2', 'msg-3']);

    // 订阅方批量领取，批内每条各持一个凭证。
    const firstClaim = broker.claimBatch({ maxItems: 3, workerId: 'worker-A' });
    assert.equal(firstClaim.count, 3);
    assert.deepEqual(
      firstClaim.items.map((item) => item.position),
      [0, 1, 2],
    );
    const [cred1, cred2Old, cred3] = firstClaim.items.map((item) => item.credential);
    assert.notEqual(cred1, cred2Old);
    assert.notEqual(cred2Old, cred3);

    // 第一条和第三条先处理完（分别用各自凭证确认）。
    const ack1 = broker.ack(cred1);
    assert.equal(ack1.batchId, batch.batchId);
    assert.equal(ack1.position, 0);
    assert.equal(broker.ack(cred3).position, 2);

    // 第二条仍以原始批次号 + 位置 1 挂在领取凭证下。
    const before = broker.getBatch(batch.batchId);
    assert.deepEqual(
      before.items.map((item) => item.status),
      ['acked', 'leased', 'acked'],
    );
    assert.equal(before.items[1].position, 1);
    assert.equal(before.items[1].lease.credentialId, cred2Old);

    // 领取期限到达（恰好到 expiresAt 边界，<= 视为到期）。
    clock.advance(1_000);
    const expired = broker.sweepExpired();
    assert.equal(expired.length, 1);
    assert.deepEqual(
      expired.map((e) => [e.batchId, e.position]),
      [[batch.batchId, 1]],
    );

    // 再次凑出领取批：未结清的只有第 2 条，且是“单独再领”。
    const secondClaim = broker.claimBatch({ maxItems: 10, workerId: 'worker-B' });
    assert.equal(secondClaim.count, 1);
    const redelivered = secondClaim.items[0];
    assert.equal(redelivered.batchId, batch.batchId, '重领条目保留原始批次号');
    assert.equal(redelivered.position, 1, '重领条目保留原始位置');
    assert.equal(redelivered.payload, 'msg-2');
    assert.equal(redelivered.attempt, 2, '第 2 次投递');
    assert.notEqual(redelivered.credential, cred2Old, '再次领取发放新凭证');
    const cred2New = redelivered.credential;

    // 某个领取者晚到的确认只对其有效凭证有用：旧凭证已失效。
    assertErrorCode(() => broker.ack(cred2Old), ErrorCode.LEASE_EXPIRED);
    assertErrorCode(() => broker.ack(cred2Old), ErrorCode.LEASE_EXPIRED);

    // 新凭证的确认被接受。
    const ack2 = broker.ack(cred2New);
    assert.equal(ack2.position, 1);
    assert.equal(broker.stats().items.acked, 3);
    assert.equal(broker.pending().length, 0);

    const after = broker.getBatch(batch.batchId);
    assert.deepEqual(
      after.items.map((item) => item.status),
      ['acked', 'acked', 'acked'],
    );
    assert.equal(after.items[1].attempts, 2);
    assert.equal(after.items[1].timeoutCount, 1);
  });

  test('未到期限的晚到确认仍然有效（凭证在有效期内）', () => {
    const clock = new ManualClock(0);
    const broker = new Broker({ clock, leaseMs: 1_000 });
    broker.publishBatch(['late']);
    const credential = broker.claimBatch({ maxItems: 1 }).items[0].credential;

    clock.advance(999); // 还差 1ms 到期
    const result = broker.ack(credential);
    assert.equal(result.ok, true);
    assert.equal(broker.stats().items.acked, 1);
  });
});

describe('批内单条拒绝（nack）', () => {
  test('拒绝一条立即放回待投递集，重领换发新凭证，旧凭证不可再用', () => {
    const broker = new Broker({ clock: new ManualClock(0), leaseMs: 5_000 });
    const batch = broker.publishBatch(['a', 'b']);

    const claim = broker.claimBatch({ maxItems: 2 });
    const [credA, credB] = claim.items.map((item) => item.credential);

    // 对批内第 2 条单独拒绝。
    const rejection = broker.nack(credB, { reason: 'poison-payload' });
    assert.equal(rejection.ok, true);
    assert.equal(rejection.requeued, true);
    assert.equal(rejection.position, 1);

    const afterReject = broker.getBatch(batch.batchId);
    assert.equal(afterReject.items[1].status, 'available');
    assert.equal(afterReject.items[1].rejectCount, 1);
    assert.equal(afterReject.items[1].lastRejectReason, 'poison-payload');
    // 第 1 条仍在租约中，待投递集只有被拒绝的第 2 条。
    assert.deepEqual(broker.pending().map((item) => item.position), [1]);

    // 重领第 2 条：新凭证、尝试次数 +1。
    const reclaimed = broker.claimBatch({ maxItems: 5 });
    assert.equal(reclaimed.count, 1);
    assert.equal(reclaimed.items[0].position, 1);
    assert.notEqual(reclaimed.items[0].credential, credB);

    // 旧凭证的拒绝/确认都不再被接受。
    assertErrorCode(() => broker.reject(credB), ErrorCode.CREDENTIAL_ALREADY_REJECTED);
    assertErrorCode(() => broker.ack(credB), ErrorCode.CREDENTIAL_ALREADY_REJECTED);

    // 另一条仍由其有效凭证确认。
    assert.equal(broker.ack(credA).position, 0);
    assert.equal(broker.ack(reclaimed.items[0].credential).position, 1);
    assert.equal(broker.stats().items.acked, 2);
  });
});

describe('凭证隔离：批次分给不同工作进程', () => {
  test('各领取者只持有自己的凭证；超时重领后晚到确认只认当前有效凭证', () => {
    const clock = new ManualClock(0);
    const broker = new Broker({ clock, leaseMs: 1_000 });
    const batch = broker.publishBatch(['p0', 'p1', 'p2']);

    // 模拟一个批次被分给不同工作进程：
    // worker-1 领走位置 0；worker-2 领走位置 1、2（各自进程只拿到自己的凭证）。
    const worker1 = broker.claimBatch({ maxItems: 1, workerId: 'worker-1' });
    assert.deepEqual(worker1.items.map((i) => i.position), [0]);
    const worker2 = broker.claimBatch({ maxItems: 2, workerId: 'worker-2' });
    assert.deepEqual(worker2.items.map((i) => i.position), [1, 2]);

    const cred0 = worker1.items[0].credential;
    const cred1Old = worker2.items[0].credential; // 位置 1
    const cred2 = worker2.items[1].credential; // 位置 2

    // worker-1 在期限内晚到确认，凭证有效。
    clock.advance(500);
    assert.equal(broker.ack(cred0).position, 0);

    // 到达期限：位置 1、2 的租约到期。
    clock.advance(500);
    const swept = broker.sweepExpired();
    assert.deepEqual(swept.map((e) => e.position), [1, 2]);

    // worker-3 单独重领位置 1，拿到新凭证。
    const worker3 = broker.claimBatch({
      batchId: batch.batchId,
      positions: [1],
      maxItems: 1,
      workerId: 'worker-3',
    });
    assert.equal(worker3.count, 1);
    const cred1New = worker3.items[0].credential;
    assert.notEqual(cred1New, cred1Old);

    // worker-2 晚到的旧确认只对“旧凭证”有用——而旧凭证已失效。
    assertErrorCode(() => broker.ack(cred1Old), ErrorCode.LEASE_EXPIRED);
    // 同批次另一条目的凭证不能顶替。
    assertErrorCode(() => broker.ack(cred2), ErrorCode.LEASE_EXPIRED);
    // 伪造/未知凭证。
    assertErrorCode(() => broker.ack('cred_does_not_exist'), ErrorCode.UNKNOWN_CREDENTIAL);
    // 非字符串凭证。
    assertErrorCode(() => broker.ack({ token: cred1New }), ErrorCode.INVALID_ARGUMENT);

    // 当前有效凭证确认成功。
    assert.equal(broker.ack(cred1New).position, 1);

    // 位置 2 之后仍按原始顺序被领出并确认。
    const last = broker.claimBatch({ maxItems: 10, workerId: 'worker-4' });
    assert.deepEqual(last.items.map((i) => i.position), [2]);
    assert.equal(broker.ack(last.items[0].credential).position, 2);
    assert.equal(broker.stats().items.acked, 3);
  });

  test('同一凭证重复确认被拒绝，且不改变状态', () => {
    const broker = new Broker({ clock: new ManualClock(0) });
    broker.publishBatch(['x']);
    const credential = broker.claimBatch({ maxItems: 1 }).items[0].credential;

    assert.equal(broker.ack(credential).ok, true);
    assertErrorCode(() => broker.ack(credential), ErrorCode.CREDENTIAL_ALREADY_ACKED);
    assert.equal(broker.stats().items.acked, 1);
  });

  test('空领取批与非法 maxItems', () => {
    const broker = new Broker();
    const empty = broker.claimBatch({ maxItems: 5 });
    assert.equal(empty.count, 0);
    assert.deepEqual(empty.items, []);
    assert.equal(empty.expiresAt, null);

    broker.publishBatch(['a']);
    assert.equal(broker.claimBatch({ maxItems: 0 }).count, 0);
    assertErrorCode(() => broker.claimBatch({ maxItems: -1 }), ErrorCode.INVALID_ARGUMENT);
    assertErrorCode(() => broker.claimBatch({ maxItems: 1.5 }), ErrorCode.INVALID_ARGUMENT);
  });
});

describe('再次凑出的领取批按原始先后排列可领条目', () => {
  test('跨批次重领按 (批次发布序号 seq, 批内位置 position) 排序', () => {
    const clock = new ManualClock(0);
    const broker = new Broker({ clock, leaseMs: 1_000 });

    const batch1 = broker.publishBatch(['B1-0', 'B1-1', 'B1-2']);
    const batch2 = broker.publishBatch(['B2-0', 'B2-1']);

    // 首次整批领取：全局原始顺序。
    const all = broker.claimBatch({ maxItems: 10 });
    assert.deepEqual(
      all.items.map((i) => [`${i.batchId === batch1.batchId ? 'B1' : 'B2'}`, i.position]),
      [
        ['B1', 0],
        ['B1', 1],
        ['B1', 2],
        ['B2', 0],
        ['B2', 1],
      ],
    );
    const creds = all.items.map((i) => i.credential);

    // 确认两个批次各自的第 0 条；拒绝 B2 的第 1 条（立即回池）。
    broker.ack(creds[0]); // B1#0
    broker.ack(creds[3]); // B2#0
    broker.reject(creds[4], { reason: 'nack' }); // B2#1

    // B1 的第 1、2 条超时。
    clock.advance(1_000);
    broker.sweepExpired();

    // 重新凑批：可领条目来自两个原始批次，仍按原始先后。
    const reassembled = broker.claimBatch({ maxItems: 10 });
    assert.deepEqual(
      reassembled.items.map((i) => `${i.batchId === batch1.batchId ? 'B1' : 'B2'}#${i.position}`),
      ['B1#1', 'B1#2', 'B2#1'],
    );
    assert.deepEqual(
      reassembled.items.map((i) => i.payload),
      ['B1-1', 'B1-2', 'B2-1'],
    );
    assert.deepEqual(
      reassembled.items.map((i) => i.attempt),
      [2, 2, 2],
    );
    // 每条都换了新凭证。
    const oldIndexes = [1, 2, 4];
    assert.ok(reassembled.items.every((item, idx) => item.credential !== creds[oldIndexes[idx]]));

    // pending() 视图顺序与领取顺序一致。
    // （此时三条已全部被新凭证领走，pending 为空；另起一个场景验证 pending 顺序）
  });

  test('pending() 与 maxItems 截断都遵守原始顺序', () => {
    const broker = new Broker({ clock: new ManualClock(0) });
    broker.publishBatch(['a', 'b', 'c']); // seq 1
    broker.publishBatch(['d']); // seq 2

    const pending = broker.pending();
    assert.deepEqual(pending.map((i) => i.payload), ['a', 'b', 'c', 'd']);

    const firstTwo = broker.claimBatch({ maxItems: 2 });
    assert.deepEqual(firstTwo.items.map((i) => i.payload), ['a', 'b']);

    // 剩余可领仍是原始顺序的后续条目。
    const rest = broker.claimBatch({ maxItems: 10 });
    assert.deepEqual(rest.items.map((i) => i.payload), ['c', 'd']);
  });
});

describe('持久化与模块重启恢复', () => {
  test('新实例从同一 JsonFileStore 恢复已确认位置与在途租约，有效凭证跨重启可用', () => {
    const dir = tmpDir('restart-valid-lease');
    const clock = new ManualClock(5_000);
    const leaseMs = 2_000;

    const first = new Broker({ clock, store: new JsonFileStore(dir), leaseMs });
    const batch = first.publishBatch(['a', 'b', 'c']);
    const claim = first.claimBatch({ maxItems: 3, workerId: 'w' });
    first.ack(claim.items[0].credential);
    first.ack(claim.items[2].credential);
    const credMiddle = claim.items[1].credential;
    // 时钟停在 5000；中间条租约 expiresAt = 7000，仍有效。

    assert.ok(existsSync(join(dir, 'broker-state.json')));

    // 模拟模块中途重启：同一数据目录、同一可控时钟，新建实例。
    const restarted = new Broker({ clock, store: new JsonFileStore(dir), leaseMs });

    const recovered = restarted.getBatch(batch.batchId);
    assert.deepEqual(
      recovered.items.map((i) => i.status),
      ['acked', 'leased', 'acked'],
    );
    assert.equal(recovered.items[1].lease.credentialId, credMiddle);
    assert.equal(restarted.pending().length, 0, '在租约内的条目不属于待投递集合');
    assert.equal(restarted.stats().items.acked, 2);

    // 重启后，领取者持有的有效凭证依然能确认。
    const result = restarted.ack(credMiddle);
    assert.equal(result.position, 1);
    assert.equal(restarted.stats().items.acked, 3);
  });

  test('重启时已过期限的条目恢复为待投递集合，保留原批次号/位置并可重领', () => {
    const dir = tmpDir('restart-expired');
    const clock = new ManualClock(0);
    const leaseMs = 1_000;

    const first = new Broker({ clock, store: new JsonFileStore(dir), leaseMs });
    const batch = first.publishBatch(['a', 'b', 'c']);
    const claim = first.claimBatch({ maxItems: 3 });
    first.ack(claim.items[0].credential);
    first.ack(claim.items[2].credential);
    const oldCredMiddle = claim.items[1].credential;

    // 停机期间时钟越过领取期限。
    clock.advance(5_000);

    // 重启：构造时自动清扫过期租约。
    const restarted = new Broker({ clock, store: new JsonFileStore(dir), leaseMs });
    const pending = restarted.pending();
    assert.equal(pending.length, 1);
    assert.equal(pending[0].batchId, batch.batchId);
    assert.equal(pending[0].position, 1);

    // 旧凭证在重启后的新实例上同样失效。
    assertErrorCode(() => restarted.ack(oldCredMiddle), ErrorCode.LEASE_EXPIRED);

    const redelivery = restarted.claimBatch({ maxItems: 5 });
    assert.equal(redelivery.count, 1);
    assert.equal(redelivery.items[0].batchId, batch.batchId);
    assert.equal(redelivery.items[0].position, 1);
    assert.notEqual(redelivery.items[0].credential, oldCredMiddle);
    restarted.ack(redelivery.items[0].credential);
    assert.equal(restarted.stats().items.acked, 3);

    // 再次重启：已确认位置全部恢复，待投递集合为空。
    const again = new Broker({ clock, store: new JsonFileStore(dir), leaseMs });
    assert.equal(again.pending().length, 0);
    assert.equal(again.stats().items.acked, 3);
    assert.deepEqual(
      again.getBatch(batch.batchId).items.map((i) => i.status),
      ['acked', 'acked', 'acked'],
    );
  });

  test('JsonFileStore 写入的是合法 JSON 且可原样读回（含中文）', () => {
    const dir = tmpDir('json-file');
    const store = new JsonFileStore(dir);
    store.save({ hello: '世界', n: 1, nested: { ok: true } });

    const onDisk = JSON.parse(readFileSync(join(dir, 'broker-state.json'), 'utf8'));
    assert.equal(onDisk.hello, '世界');
    assert.equal(onDisk.n, 1);
    assert.deepEqual(store.load(), { hello: '世界', n: 1, nested: { ok: true } });
  });

  test('MemoryStore 适配器与 createBroker 工厂、别名方法可用', () => {
    const broker = createBroker({ clock: new ManualClock(123), store: new MemoryStore() });
    broker.publishBatch(['alias']);
    const credential = broker.claim({ maxItems: 1 }).items[0].credential;
    const result = broker.acknowledge(credential);
    assert.equal(result.ok, true);
    assert.equal(result.acknowledgedAt, 123);
  });
});

describe('真实进程重启（子进程夹具）', () => {
  test('seed 进程退出后 resume 进程从磁盘恢复：拒绝旧凭证、单独重领第 2 条并确认', async () => {
    const dir = tmpDir('child-restart');
    const envBase = { ...process.env, DATA_DIR: dir, LEASE_MS: '200' };

    const seed = await execFileAsync(
      process.execPath,
      [CHILD_FIXTURE],
      { env: { ...envBase, MODE: 'seed' }, timeout: 15_000 },
    );
    const seedOut = JSON.parse(seed.stdout);
    assert.equal(seedOut.ok, true);
    assert.equal(seedOut.mode, 'seed');
    assert.deepEqual(seedOut.positions, [0, 1, 2]);

    // 等待超过 200ms 租约，模拟停机/超时。
    await new Promise((resolve) => setTimeout(resolve, 500));

    const resume = await execFileAsync(
      process.execPath,
      [CHILD_FIXTURE],
      { env: { ...envBase, MODE: 'resume' }, timeout: 15_000 },
    );
    const out = JSON.parse(resume.stdout);
    assert.equal(out.ok, true, `resume fixture failed: ${resume.stderr || JSON.stringify(out)}`);
    assert.equal(out.mode, 'resume');

    // 跨进程的晚到旧确认被凭证围栏拒绝。
    assert.equal(out.oldAckCode, ErrorCode.LEASE_EXPIRED);

    // 新进程只领回超时的第 2 条，原始批次号/位置保留，凭证已轮换。
    assert.equal(out.claimCount, 1);
    assert.equal(out.redelivered[0].batchId, seedOut.batchId);
    assert.equal(out.redelivered[0].position, 1);
    assert.equal(out.redelivered[0].payload, 'second');
    assert.equal(out.redelivered[0].attempt, 2);
    assert.equal(out.redelivered[0].credentialIsNew, true);

    // 新凭证确认成功，最终三条全部结清。
    assert.equal(out.newAckOk, true);
    assert.equal(out.newAckCode, null);
    assert.equal(out.stats.items.acked, 3);
    assert.equal(out.stats.items.available, 0);
    assert.equal(out.stats.items.leased, 0);
  });
});

describe('使用说明中的 quickstart 示例可运行', () => {
  test('node examples/quickstart.mjs 输出主场景关键结果', async () => {
    const { stdout } = await execFileAsync(process.execPath, [DEMO_SCRIPT], { timeout: 15_000 });
    assert.match(stdout, /发布批次/);
    assert.match(stdout, /旧凭证晚到确认被拒绝/);
    assert.match(stdout, /LEASE_EXPIRED/);
    assert.match(stdout, /"credentialRotated": true/);
    assert.match(stdout, /"acked": 3/);
  });
});
