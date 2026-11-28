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

function makeCoordinator(
  transport: ControlledTransport,
  concurrency = 4,
): { coord: DrainCoordinator; scheduler: ManualScheduler } {
  const scheduler = new ManualScheduler();
  const coord = new DrainCoordinator({
    transport,
    execution: new DirectExecutionAdapter(),
    concurrency,
    scheduler,
    now: () => scheduler.now(),
  });
  return { coord, scheduler };
}

describe("优雅排空：执行退出且响应写出终结后才关闭", () => {
  it("handler 已返回但尾块未写完时不关闭连接，写完后优雅关闭", async () => {
    const endGate = gate();
    const transport = new ControlledTransport({
      endResponse: () => endGate.promise, // 尾块适配器先挂起。
    });
    const { coord, scheduler } = makeCoordinator(transport);

    const c1 = coord.acceptConnection("c1");
    if (!c1.ok) throw new Error("unreachable");

    // handler 写一个块后立刻返回，不调用 end：handler 返回不等于响应完成。
    let captured: RequestContext | null = null;
    const accepted = coord.acceptRequest("c1", async (ctx) => {
      captured = ctx;
      await ctx.write("chunk-1");
    });
    assert.equal(accepted.ok, true);
    if (!accepted.ok) throw new Error("unreachable");

    await tick();
    assert.ok(captured);
    assert.equal(coord.getRequestInfo("c1", 1).status, "running");
    assert.equal(coord.getRequestInfo("c1", 1).responseEnded, false);

    coord.drain(10_000);
    await tick();
    // GOAWAY 已发，但连接不能关闭：响应未终结。
    assert.equal(transport.goAways.length, 1);
    assert.equal(transport.closes.length, 0);
    assert.equal(coord.getConnectionInfo("c1").status, "active");

    // 业务侧现在终结尾块；适配器 Promise 仍被 gate 挂住。
    const endPromise = captured!.end();
    await tick();
    assert.equal(transport.closes.length, 0);

    endGate.resolve();
    await endPromise;
    await tick();
    // 尾块落定 → completed → 优雅关闭落定。
    assert.equal(transport.closes.length, 1);
    assert.equal(coord.getConnectionInfo("c1").status, "closed");
    assert.equal(coord.getConnectionInfo("c1").closeKind, "graceful");
    const status = coord.getStatus();
    assert.equal(status.terminals.completed, 1);
    assert.equal(status.fullyCleaned, true);
    assert.equal(scheduler.pendingCount(), 0); // 自然完成后截止定时器已撤销。
  });

  it("在途分块写出延迟关闭；宽限期内流式响应可完整写完", async () => {
    const writeGate = gate();
    const transport = new ControlledTransport({
      writeChunk: (_req, chunk) => (chunk === "b" ? writeGate.promise : undefined),
    });
    const { coord } = makeCoordinator(transport);

    const c1 = coord.acceptConnection("c1");
    if (!c1.ok) throw new Error("unreachable");
    const h = blockingHandler();
    const accepted = coord.acceptRequest("c1", h);
    assert.equal(accepted.ok, true);
    if (!accepted.ok) throw new Error("unreachable");

    const ctx = await h.started;
    await ctx.write("a"); // 立即落定。
    const writePromise = ctx.write("b"); // 挂起。
    await tick();
    assert.equal(coord.getRequestInfo("c1", 1).outstandingWrites, 1);

    coord.drain(5_000);
    await tick();
    assert.equal(transport.closes.length, 0); // 在途写未终结，不能关。

    writeGate.resolve();
    await writePromise;
    await ctx.end();
    h.release();
    await tick();

    assert.deepEqual(
      transport.writes.map((w) => w.chunk),
      ["a", "b"],
    );
    assert.equal(transport.closes.length, 1);
    assert.equal(coord.getStatus().fullyCleaned, true);
  });

  it("空闲连接在 GOAWAY 落定后即可优雅关闭", async () => {
    const transport = new ControlledTransport();
    const { coord } = makeCoordinator(transport);
    coord.acceptConnection("idle");
    coord.drain(1_000);
    await tick();
    assert.equal(transport.goAways.length, 1);
    assert.equal(transport.goAways[0].lastAcceptedSeq, 0);
    assert.equal(transport.closes.length, 1);
    assert.equal(coord.getStatus().allConnectionsClosed, true);
  });

  it("handler 失败落定 failed 终态，无在途写后允许关闭", async () => {
    const transport = new ControlledTransport();
    const { coord } = makeCoordinator(transport);
    coord.acceptConnection("c1");
    const h = blockingHandler();
    const accepted = coord.acceptRequest("c1", h);
    assert.equal(accepted.ok, true);
    if (!accepted.ok) throw new Error("unreachable");
    await h.started;

    coord.drain(10_000);
    await tick();
    h.fail(new Error("boom"));
    await tick();

    // 终态 failed 已存在且无在途写，满足优雅关闭条件；终态唯一，不会再变 completed。
    assert.equal(transport.closes.length, 1);
    const info = coord.getRequestInfo("c1", 1);
    assert.equal(info.terminal, "failed");
    assert.equal(coord.getStatus().terminals.failed, 1);
    assert.equal(coord.getStatus().terminals.completed, 0);

    // 终态之后再写/end 被拒绝，状态不被破坏。
    const lateCtx = await h.started;
    await assert.rejects(lateCtx.write("late"), /terminal/);
    await assert.rejects(lateCtx.end(), /terminal/);
    assert.equal(coord.getRequestInfo("c1", 1).terminal, "failed");
  });
});
