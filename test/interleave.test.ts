import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DrainCoordinator } from "../src/coordinator.ts";
import { DirectExecutionAdapter } from "../src/index.ts";
import type { RequestContext } from "../src/types.ts";
import {
  blockingHandler,
  ControlledTransport,
  gate,
  ManualScheduler,
  tick,
} from "./helpers.ts";

/**
 * 交错场景：接纳、排空开始、最后一块写出在微任务/异步边界上交错。
 */
describe("交错：接纳 / 排空 / 最后一块写出", () => {
  it("排空同步翻转后，同一片刻之后的接纳全部拒绝，之前的流式响应完整写完", async () => {
    const endGate = gate();
    const transport = new ControlledTransport({
      endResponse: () => endGate.promise,
    });
    const scheduler = new ManualScheduler();
    const coord = new DrainCoordinator({
      transport,
      execution: new DirectExecutionAdapter(),
      concurrency: 4,
      scheduler,
      now: () => scheduler.now(),
    });

    coord.acceptConnection("c1");

    // 边界前的请求：流式响应，尾块写出由 gate 挂住。
    let ctxBefore: RequestContext | null = null;
    const before = coord.acceptRequest("c1", async (ctx) => {
      ctxBefore = ctx;
      await ctx.write("pre-1");
      await ctx.write("pre-2");
      await ctx.end(); // 尾块在途跨越排空边界。
      await new Promise(() => {}); // end 落定前保持 handler 存活。
    });
    assert.equal(before.ok, true);

    // 先让两个 write 落定，end 挂起。
    await tick();
    assert.ok(ctxBefore);
    assert.equal(coord.getRequestInfo("c1", 1).responseEnded, false);

    // 排空边界：一次同步调用原子停止接纳。
    coord.drain(8_000);

    // 边界之后立刻（同一片刻、同步）尝试接纳：必须明确拒绝。
    const rejectedConn = coord.acceptConnection("late-conn");
    const rejectedReq = coord.acceptRequest("c1", async () => {});
    assert.equal(rejectedConn.ok, false);
    assert.equal(rejectedReq.ok, false);
    if (rejectedReq.ok) throw new Error("unreachable");
    assert.equal(rejectedReq.reason, "draining");
    assert.equal(rejectedReq.lastAcceptedSeq, 1); // 边界前仅接纳了 1 个。

    await tick();
    // 边界前的流仍在宽限期内，数据块已完整送达。
    assert.deepEqual(
      transport.writes.map((w) => w.chunk),
      ["pre-1", "pre-2"],
    );
    // 尾块未落定 → 连接仍不能关闭。
    assert.equal(transport.closes.length, 0);
    assert.equal(coord.getConnectionInfo("c1").status, "active");

    // 尾块落定（handler 随后被 abort/释放由 end 之后的挂起保证不阻塞终态判断：
    // 这里直接放行 gate，handler 仍挂着——验证“执行未退出也不能关”）。
    endGate.resolve();
    await tick();
    assert.equal(transport.closes.length, 0); // handler 还没退出。
    assert.equal(coord.getStatus().executionsPending, 1);

    // 让 handler 退出：通过 abort 信号结束它的无限等待。
    // 走强制关闭路径验证单终态：先让执行自然退出不可行，改为外部 force close。
    coord.forceCloseConnection("c1");
    await tick();
    const info = coord.getRequestInfo("c1", 1);
    // 尾块已写完，但 handler 未正常退出；强制关闭落 forceClosed，且只有一个终态。
    assert.equal(info.terminal, "forceClosed");
    assert.equal(info.responseEnded, true);
    const terminals = coord.getStatus().terminals;
    assert.equal(terminals.forceClosed, 1);
    assert.equal(terminals.completed + terminals.cancelled + terminals.failed, 0);
  });

  it("GOAWAY 在途时不会提前关闭，落定后才进入关闭流程", async () => {
    const goAwayGate = gate();
    const transport = new ControlledTransport({
      sendGoAway: () => goAwayGate.promise,
    });
    const scheduler = new ManualScheduler();
    const coord = new DrainCoordinator({
      transport,
      execution: new DirectExecutionAdapter(),
      scheduler,
      now: () => scheduler.now(),
    });
    coord.acceptConnection("idle");

    coord.drain(1_000);
    await tick();
    assert.equal(transport.goAways.length, 1);
    assert.equal(transport.closes.length, 0); // GOAWAY 适配器尚未退出。

    goAwayGate.resolve();
    await tick();
    assert.equal(transport.closes.length, 1);
    assert.equal(coord.getStatus().fullyCleaned, true);
  });

  it("宽限期内完成的请求走优雅关闭；到期残留走强制关闭，两种关闭按连接区分", async () => {
    const scheduler = new ManualScheduler();
    const transport = new ControlledTransport();
    const coord = new DrainCoordinator({
      transport,
      execution: new DirectExecutionAdapter(),
      concurrency: 4,
      scheduler,
      now: () => scheduler.now(),
    });

    const a = coord.acceptConnection("a");
    const b = coord.acceptConnection("b");
    assert.equal(a.ok && b.ok, true);

    // 连接 a：排空后很快完成。
    coord.acceptRequest("a", async (ctx) => {
      await ctx.write("a1");
      await ctx.end();
    });

    // 连接 b：handler 卡住，直到到期 abort。
    const bHandler = blockingHandler();
    coord.acceptRequest("b", bHandler);

    await tick();
    await bHandler.started;
    coord.drain(5_000);
    await tick();

    // a 优雅关闭。
    assert.equal(transport.closes.length, 1);
    assert.equal(coord.getConnectionInfo("a").closeKind, "graceful");
    assert.equal(coord.getConnectionInfo("a").status, "closed");
    // b 仍在执行。
    assert.equal(coord.getConnectionInfo("b").status, "active");

    scheduler.advanceTo(5_000);
    await tick();
    // b 的 handler 观察到 abort 并退出。
    await bHandler.aborted;
    bHandler.release();
    await tick();

    assert.equal(transport.forceCloses.length, 1);
    assert.equal(transport.forceCloses[0].id, "b");
    assert.equal(coord.getConnectionInfo("b").closeKind, "force");
    assert.equal(coord.getRequestInfo("b", 1).terminal, "cancelled");
    assert.equal(coord.getStatus().allConnectionsClosed, true);
    assert.equal(coord.getStatus().fullyCleaned, true);
    assert.equal(coord.getStatus().terminals.completed, 1);
    assert.equal(coord.getStatus().terminals.cancelled, 1);
  });
});
