import test from "node:test";
import assert from "node:assert/strict";
import { PriorityDirectory } from "../src/priority-directory.ts";

test("有效优先级沿等待链传递继承，并给出继承路径", () => {
  const dir = new PriorityDirectory();
  dir.register("C", "gpu", 1);
  dir.register("B", "gpu", 1, ["C"]);
  const res = dir.register("A", "gpu", 5, ["B"]);

  assert.equal(dir.effectivePriority("A"), 5);
  assert.equal(dir.effectivePriority("B"), 5);
  assert.equal(dir.effectivePriority("C"), 5);
  assert.deepEqual(dir.inheritancePath("C"), ["A", "B", "C"]);
  // 登记 A 时只有真实依赖链上的 B、C 被重算
  assert.deepEqual(res.affected.map((c) => c.id), ["B", "C"]);
});

test("新增依赖成环时返回环并保持原图", () => {
  const dir = new PriorityDirectory();
  dir.register("C", "p", 1);
  dir.register("B", "p", 2, ["C"]);
  dir.register("A", "p", 3, ["B"]);

  const before = {
    depsC: dir.dependenciesOf("C"),
    effA: dir.effectivePriority("A"),
    effB: dir.effectivePriority("B"),
    effC: dir.effectivePriority("C"),
  };
  const res = dir.addDependency("C", "A"); // C -> A 会闭合 A -> B -> C -> A
  assert.equal(res.ok, false);
  assert.deepEqual(res.cycle, ["C", "A", "B", "C"]);

  // 原图保持不变
  assert.deepEqual(dir.dependenciesOf("C"), before.depsC);
  assert.equal(dir.effectivePriority("A"), before.effA);
  assert.equal(dir.effectivePriority("B"), before.effB);
  assert.equal(dir.effectivePriority("C"), before.effC);
});

test("自依赖在登记与加边时都被拒绝", () => {
  const dir = new PriorityDirectory();
  const res = dir.register("X", "p", 1, ["X"]);
  assert.equal(res.ok, false);
  assert.deepEqual(res.cycle, ["X", "X"]);
  assert.equal(dir.has("X"), false);

  dir.register("Y", "p", 1);
  const res2 = dir.addDependency("Y", "Y");
  assert.equal(res2.ok, false);
  assert.deepEqual(res2.cycle, ["Y", "Y"]);
  assert.deepEqual(dir.dependenciesOf("Y"), []);
});

test("降低基础优先级沿真实依赖向下传播（不只是升优先级才更新）", () => {
  const dir = new PriorityDirectory();
  dir.register("C", "p", 1);
  dir.register("B", "p", 1, ["C"]);
  dir.register("A", "p", 10, ["B"]);
  assert.equal(dir.effectivePriority("C"), 10);

  const res = dir.setBasePriority("A", 2);
  assert.equal(dir.effectivePriority("A"), 2);
  assert.equal(dir.effectivePriority("B"), 2);
  assert.equal(dir.effectivePriority("C"), 2);
  assert.deepEqual(res.affected.map((c) => c.id), ["A", "B", "C"]);
  const cChange = res.affected.find((c) => c.id === "C")!;
  assert.equal(cChange.previous, 10);
  assert.equal(cChange.current, 2);
  assert.deepEqual(cChange.inheritedVia, ["A", "B", "C"]);
});

test("升高基础优先级同样沿依赖传播", () => {
  const dir = new PriorityDirectory();
  dir.register("C", "p", 1);
  dir.register("A", "p", 2, ["C"]);
  const res = dir.setBasePriority("A", 20);
  assert.equal(dir.effectivePriority("C"), 20);
  assert.deepEqual(res.affected.map((c) => c.id), ["A", "C"]);
});

test("删除依赖后下降沿真实依赖传播", () => {
  const dir = new PriorityDirectory();
  dir.register("B", "p", 1);
  dir.register("A", "p", 9, ["B"]);
  assert.equal(dir.effectivePriority("B"), 9);

  const res = dir.removeDependency("A", "B");
  assert.equal(dir.effectivePriority("B"), 1);
  assert.deepEqual(res.affected.map((c) => c.id), ["B"]);
  assert.deepEqual(dir.waitersOf("B"), []);
});

test("共享子请求：摘除高优先级等待者后降到其余等待者水平，无关分支不重算", () => {
  const dir = new PriorityDirectory();
  dir.register("C", "gpu", 1);
  dir.register("P1", "gpu", 10, ["C"]);
  dir.register("P2", "gpu", 3, ["C"]);
  // 完全无关的另一条分支
  dir.register("Y", "cpu", 2);
  dir.register("X", "cpu", 7, ["Y"]);

  assert.equal(dir.effectivePriority("C"), 10);
  assert.deepEqual(dir.inheritancePath("C"), ["P1", "C"]);

  const affected = dir.detach("P1"); // 取消/完成 P1 时目录侧的摘除操作
  // 降到剩余等待者 P2 要求的水平，而不是直接降回自己的基础值 1
  assert.equal(dir.effectivePriority("C"), 3);
  assert.notEqual(dir.effectivePriority("C"), 1);

  const cChange = affected.find((c) => c.id === "C")!;
  assert.equal(cChange.previous, 10);
  assert.equal(cChange.current, 3);
  assert.deepEqual(cChange.inheritedVia, ["P2", "C"]);

  // 只有真实依赖链上的节点被重算，无关分支不受影响
  assert.deepEqual(affected.map((c) => c.id), ["C"]);
  assert.equal(dir.effectivePriority("X"), 7);
  assert.equal(dir.effectivePriority("Y"), 7);
});

test("菱形依赖上的下降传播收敛到正确值", () => {
  const dir = new PriorityDirectory();
  dir.register("D", "p", 1);
  dir.register("B", "p", 1, ["D"]);
  dir.register("C", "p", 1, ["D"]);
  dir.register("A", "p", 10, ["B", "C"]);
  assert.equal(dir.effectivePriority("D"), 10);

  dir.setBasePriority("A", 1);
  assert.equal(dir.effectivePriority("B"), 1);
  assert.equal(dir.effectivePriority("C"), 1);
  assert.equal(dir.effectivePriority("D"), 1);
});
