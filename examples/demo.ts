/**
 * 演示：两个不同优先级父请求共享一个子请求，撤销高优先级父请求后，
 * 子请求降到剩余等待者要求的水平。
 *
 * 运行：npm start
 */
import { RunnableQueue } from "../src/index.ts";

const q = new RunnableQueue();

q.register("child", "gpu", 1);
q.register("parent-high", "gpu", 10, ["child"]);
q.register("parent-low", "gpu", 3, ["child"]);

console.log("child 有效优先级（撤销前）:", q.effectivePriority("child")); // 10
console.log("继承路径:", q.directory.inheritancePath("child").join(" -> "));

const res = q.cancel("parent-high");
console.log("\n撤销 parent-high 后:");
console.log("child 有效优先级:", q.effectivePriority("child")); // 3，而不是 1
for (const c of res.affected) {
  console.log(`  受影响节点 ${c.id}: ${c.previous} -> ${c.current}，继承路径 ${c.inheritedVia.join(" -> ")}`);
}

const rec = q.dispatch("gpu");
console.log("\n按池派出:", rec);
if (rec) {
  const done = q.complete(rec.id);
  console.log("完成后解锁:", done.promoted);
}
console.log("按池派出:", q.dispatch("gpu"));
