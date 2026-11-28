import test from "node:test";
import assert from "node:assert/strict";
import { RunnableQueue } from "../src/runnable-queue.ts";

test("等待未完成依赖的请求不进入可运行队列，完成后自动就绪", () => {
  const q = new RunnableQueue();
  q.register("dep", "gpu", 1);
  q.register("waiter", "gpu", 9, ["dep"]);

  assert.equal(q.state("waiter"), "blocked");
  assert.deepEqual(q.readyIds("gpu"), ["dep"]);

  const first = q.dispatch("gpu");
  assert.equal(first?.id, "dep");
  assert.equal(q.dispatch("gpu"), null); // waiter 仍被阻塞，不可派出

  const done = q.complete("dep");
  assert.deepEqual(done.promoted, ["waiter"]);
  assert.equal(q.state("waiter"), "ready");
  assert.equal(q.dispatch("gpu")?.id, "waiter");
});

test("按有效优先级领取，同分按登记顺序，领取后不重复派出", () => {
  const q = new RunnableQueue();
  q.register("r1", "p", 1);
  q.register("r2", "p", 5);
  q.register("r3", "p", 5);

  const d1 = q.dispatch("p");
  assert.equal(d1?.id, "r2"); // 同分取登记序号更小者
  assert.equal(d1?.effective, 5);
  assert.equal(q.dispatch("p")?.id, "r3");
  assert.equal(q.dispatch("p")?.id, "r1");
  assert.equal(q.dispatch("p"), null); // 已派出的不会重复出现
  assert.equal(q.dispatch("unknown-pool"), null);
});

test("交错变更：两次领取之间的优先级升降立即生效", () => {
  const q = new RunnableQueue();
  q.register("a", "p", 1);
  q.register("b", "p", 2);
  q.register("c", "p", 9);

  assert.equal(q.dispatch("p")?.id, "c"); // 先派出最高的 c

  q.updateBasePriority("a", 9); // 交错地抬高 a
  assert.equal(q.dispatch("p")?.id, "a");

  q.updateBasePriority("b", 0); // 交错地压低 b，但池中已无其他项
  const last = q.dispatch("p");
  assert.equal(last?.id, "b");
  assert.equal(last?.effective, 0);
  assert.equal(q.dispatch("p"), null);
});

test("取消就绪请求将其移出队列，取消运行中请求后不再被派出", () => {
  const q = new RunnableQueue();
  q.register("c", "p", 5);
  q.register("d", "p", 1);
  q.cancel("c");
  assert.equal(q.state("c"), "cancelled");
  assert.equal(q.dispatch("p")?.id, "d");
  assert.equal(q.dispatch("p"), null);

  const q2 = new RunnableQueue();
  q2.register("x", "p", 5);
  q2.register("y", "p", 1);
  assert.equal(q2.dispatch("p")?.id, "x");
  q2.cancel("x"); // 运行中取消
  assert.equal(q2.state("x"), "cancelled");
  assert.equal(q2.dispatch("p")?.id, "y");
  assert.equal(q2.dispatch("p"), null);
});

test("崩溃场景：运行中请求失败后被登记为 failed，不重复派出，等待者保持阻塞", () => {
  const q = new RunnableQueue();
  q.register("dep", "p", 1);
  q.register("waiter", "p", 9, ["dep"]);
  q.register("other", "p", 2);

  assert.equal(q.dispatch("p")?.id, "dep"); // dep 被领走，执行器随后崩溃
  q.fail("dep");
  assert.equal(q.state("dep"), "failed");

  // dep 不会被重复派出；other 仍可正常派出
  assert.equal(q.dispatch("p")?.id, "other");
  assert.equal(q.dispatch("p"), null);
  // 依赖永远未完成，等待者保持阻塞，不进入可运行队列
  assert.equal(q.state("waiter"), "blocked");
  assert.throws(() => q.complete("dep"), /running/);
});

test("其他服务池的就绪顺序不受本池变更影响", () => {
  const q = new RunnableQueue();
  q.register("g-child", "gpu", 1);
  q.register("g-hi", "gpu", 10, ["g-child"]);
  q.register("g-lo", "gpu", 3, ["g-child"]);
  q.register("c1", "cpu", 4);
  q.register("c2", "cpu", 6);
  q.register("c3", "cpu", 6);

  const before = q.readyIds("cpu");
  assert.deepEqual(before, ["c2", "c3", "c1"]);

  q.cancel("g-hi");
  q.updateBasePriority("g-lo", 8);

  assert.deepEqual(q.readyIds("cpu"), before); // 顺序保持原样
  assert.equal(q.dispatch("cpu")?.id, "c2");
  assert.equal(q.dispatch("cpu")?.id, "c3");
  assert.equal(q.dispatch("cpu")?.id, "c1");
});

test("markReady 入口：依赖未完成时拒绝，完成后可登记就绪且幂等", () => {
  const q = new RunnableQueue();
  q.register("dep", "p", 1);
  q.register("w", "p", 1, ["dep"]);

  assert.throws(() => q.markReady("w"), /unfinished/);
  q.dispatch("p");
  q.complete("dep"); // 依赖完成，自动登记就绪
  assert.equal(q.state("w"), "ready");
  q.markReady("w"); // 幂等
  assert.equal(q.state("w"), "ready");
});

test("就绪请求新增未完成依赖后回到阻塞，删除依赖后恢复就绪", () => {
  const q = new RunnableQueue();
  q.register("dep", "p", 1);
  q.register("w", "p", 1);
  assert.equal(q.state("w"), "ready");

  q.addDependency("w", "dep");
  assert.equal(q.state("w"), "blocked");
  assert.deepEqual(q.readyIds("p"), ["dep"]);

  assert.equal(q.dispatch("p")?.id, "dep");
  q.removeDependency("w", "dep"); // 不再有任何未完成依赖
  assert.equal(q.state("w"), "ready");
  assert.equal(q.dispatch("p")?.id, "w");
});

test("终态请求拒绝变更，未知依赖报错", () => {
  const q = new RunnableQueue();
  q.register("a", "p", 1);
  q.dispatch("p");
  q.complete("a");
  assert.throws(() => q.updateBasePriority("a", 5), /completed/);
  assert.throws(() => q.cancel("a"), /completed/);
  assert.throws(() => q.register("b", "p", 1, ["nope"]), /unknown dependency/);
});
