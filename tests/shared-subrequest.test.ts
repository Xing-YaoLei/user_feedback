import test from "node:test";
import assert from "node:assert/strict";
import { RunnableQueue } from "../src/runnable-queue.ts";

test("题目场景：两个不同优先级父请求共享子请求，撤销高优先级父请求", () => {
  const q = new RunnableQueue();

  // 共享子请求（基础优先级 1）
  q.register("child", "gpu", 1);
  // 两个不同优先级的父请求，都等待同一个子请求
  q.register("parent-high", "gpu", 10, ["child"]);
  q.register("parent-low", "gpu", 3, ["child"]);
  // 另一个服务池的就绪项，用于验证其顺序不受干扰
  q.register("cpu-1", "cpu", 4);
  q.register("cpu-2", "cpu", 6);
  q.register("cpu-3", "cpu", 6);

  // 子请求继承最高的传递等待者优先级
  assert.equal(q.effectivePriority("child"), 10);
  assert.deepEqual(q.directory.inheritancePath("child"), ["parent-high", "child"]);
  // 父请求等待未完成的子请求，不进入可运行队列
  assert.deepEqual(q.readyIds("gpu"), ["child"]);

  const cpuOrderBefore = q.readyIds("cpu");

  // 撤销高优先级父请求
  const res = q.cancel("parent-high");
  assert.equal(res.ok, true);

  // 子请求降到剩余依赖（parent-low）要求的水平，而不是直接降回自己的基础值
  assert.equal(q.effectivePriority("child"), 3);
  assert.notEqual(q.effectivePriority("child"), 1);
  const change = res.affected.find((c) => c.id === "child")!;
  assert.equal(change.previous, 10);
  assert.equal(change.current, 3);
  // 暴露一条有效继承路径：现在最大值来自 parent-low
  assert.deepEqual(change.inheritedVia, ["parent-low", "child"]);
  // 一次变更只重算真实依赖链上的节点，无关分支（cpu 池）不受影响
  assert.deepEqual(res.affected.map((c) => c.id), ["child"]);

  // 其他池的就绪顺序保持原样
  assert.deepEqual(q.readyIds("cpu"), cpuOrderBefore);
  assert.equal(q.dispatch("cpu")?.id, "cpu-2");
  assert.equal(q.dispatch("cpu")?.id, "cpu-3");

  // 子请求仍按当前有效优先级被派出，领取后不重复派出
  const rec = q.dispatch("gpu");
  assert.equal(rec?.id, "child");
  assert.equal(rec?.effective, 3);
  assert.equal(q.dispatch("gpu"), null); // parent-low 仍阻塞，child 已派出

  // 子请求完成后，剩余父请求被解锁；被取消的父请求不会被派出
  const done = q.complete("child");
  assert.deepEqual(done.promoted, ["parent-low"]);
  assert.equal(q.state("parent-low"), "ready");
  assert.equal(q.state("parent-high"), "cancelled");
  assert.equal(q.dispatch("gpu")?.id, "parent-low");
  assert.equal(q.dispatch("gpu"), null);
});

test("交错场景：撤销与派发交错进行时继承关系保持一致", () => {
  const q = new RunnableQueue();
  q.register("sub", "gpu", 1);
  q.register("hi", "gpu", 10, ["sub"]);
  q.register("lo", "gpu", 3, ["sub"]);

  // 先派出子请求（带着 hi 的 10），再在运行中撤销 hi
  const rec = q.dispatch("gpu");
  assert.equal(rec?.id, "sub");
  assert.equal(rec?.effective, 10);

  const res = q.cancel("hi");
  assert.equal(q.effectivePriority("sub"), 3); // 运行中也同样降传播
  assert.deepEqual(res.affected.map((c) => c.id), ["sub"]);

  // 交错地再抬高 lo，子请求（运行中）的有效优先级跟着升
  q.updateBasePriority("lo", 7);
  assert.equal(q.effectivePriority("sub"), 7);
  assert.deepEqual(q.directory.inheritancePath("sub"), ["lo", "sub"]);

  q.complete("sub");
  assert.equal(q.dispatch("gpu")?.id, "lo");
  assert.equal(q.dispatch("gpu"), null);
});
