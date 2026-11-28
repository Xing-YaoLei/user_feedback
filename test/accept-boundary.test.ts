import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DrainCoordinator } from "../src/coordinator.ts";
import { DirectExecutionAdapter } from "../src/index.ts";
import {
  blockingHandler,
  ControlledTransport,
  ManualScheduler,
  tick,
} from "./helpers.ts";

function makeCoordinator(concurrency = 1): {
  coord: DrainCoordinator;
  transport: ControlledTransport;
  scheduler: ManualScheduler;
} {
  const scheduler = new ManualScheduler();
  const transport = new ControlledTransport();
  const coord = new DrainCoordinator({
    transport,
    execution: new DirectExecutionAdapter(),
    concurrency,
    scheduler,
    now: () => scheduler.now(),
  });
  return { coord, transport, scheduler };
}

describe("接纳边界：原子停止新连接与新 RPC", () => {
  it("排空开始后新连接与新 RPC 被明确拒绝，拒绝结果携带最后已接纳序号", async () => {
    const { coord, transport } = makeCoordinator();
    const c1 = coord.acceptConnection("c1");
    assert.equal(c1.ok, true);
    if (!c1.ok) throw new Error("unreachable");

    const r1 = coord.acceptRequest("c1", async () => {});
    const r2 = coord.acceptRequest("c1", async () => {});
    assert.equal(r1.ok, true);
    assert.equal(r2.ok, true);
    if (!r1.ok || !r2.ok) throw new Error("unreachable");
    assert.equal(r1.request.seq, 1);
    assert.equal(r2.request.seq, 2);

    coord.drain(10_000);
    await tick();

    // GOAWAY 按最后已接纳序号发出。
    assert.equal(transport.goAways.length, 1);
    assert.equal(transport.goAways[0].lastAcceptedSeq, 2);
    assert.equal(transport.goAways[0].drainEpoch, 1);

    // 越过边界的新连接。
    const c2 = coord.acceptConnection("c2");
    assert.equal(c2.ok, false);
    if (c2.ok) throw new Error("unreachable");
    assert.equal(c2.reason, "draining");
    assert.equal(c2.drainEpoch, 1);

    // 越过边界的新 RPC：明确拒绝且带回 lastAcceptedSeq=2。
    const r3 = coord.acceptRequest("c1", async () => {});
    assert.equal(r3.ok, false);
    if (r3.ok) throw new Error("unreachable");
    assert.equal(r3.reason, "draining");
    assert.equal(r3.lastAcceptedSeq, 2);

    // 未知连接的请求同样被拒绝。
    const r4 = coord.acceptRequest("ghost", async () => {});
    assert.equal(r4.ok, false);
    if (r4.ok) throw new Error("unreachable");
    assert.equal(r4.reason, "unknownConnection");
  });

  it("已接纳请求（含仍在执行队列中的）在排空后继续执行", async () => {
    const { coord, scheduler } = makeCoordinator(1); // 并发 1，制造排队。
    const c1 = coord.acceptConnection("c1");
    if (!c1.ok) throw new Error("unreachable");

    const h1 = blockingHandler();
    const h2 = blockingHandler();
    const h3 = blockingHandler();
    const a1 = coord.acceptRequest("c1", h1);
    const a2 = coord.acceptRequest("c1", h2);
    const a3 = coord.acceptRequest("c1", h3);
    assert.equal(a1.ok && a2.ok && a3.ok, true);
    if (!a1.ok || !a2.ok || !a3.ok) throw new Error("unreachable");

    await tick();
    // 只有 r1 在跑，r2/r3 仍在队列。
    assert.equal(coord.getRequestInfo("c1", 1).status, "running");
    assert.equal(coord.getRequestInfo("c1", 2).status, "queued");
    assert.equal(coord.getRequestInfo("c1", 3).status, "queued");

    // 排空发生在 r2/r3 仍排队时。
    coord.drain(10_000);
    await tick();
    const info = coord.getConnectionInfo("c1");
    assert.equal(info.lastAcceptedSeq, 3);
    assert.equal(info.queued, 2);

    // 依次放行，队列请求全部获得执行并完成。
    const ctx1 = await h1.started;
    h1.release();
    await tick();
    // r1 已退出但尚未 end，终态未完成；补尾块后落定。
    await ctx1.end();
    await tick();

    const ctx2 = await h2.started;
    assert.equal(coord.getRequestInfo("c1", 2).status, "running");
    h2.release();
    await ctx2.end();
    await tick();

    const ctx3 = await h3.started;
    h3.release();
    await ctx3.end();
    await tick();

    const status = coord.getStatus();
    assert.equal(status.requestsTerminal, 3);
    assert.equal(status.terminals.completed, 3);
    assert.equal(status.executionsPending, 0);
    assert.equal(status.allConnectionsClosed, true);
    assert.equal(status.fullyCleaned, true);
    assert.equal(scheduler.pendingCount(), 0); // 自然完成后定时器已撤销。
  });

  it("同名连接重复接纳被拒绝", () => {
    const { coord } = makeCoordinator();
    assert.equal(coord.acceptConnection("dup").ok, true);
    const again = coord.acceptConnection("dup");
    assert.equal(again.ok, false);
    if (again.ok) throw new Error("unreachable");
    assert.equal(again.reason, "alreadyExists");
  });
});
