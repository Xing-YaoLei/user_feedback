import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DrainCoordinator } from "../src/coordinator.ts";
import { DirectExecutionAdapter } from "../src/index.ts";
import {
  blockingHandler,
  ControlledTransport,
  gate,
  ManualScheduler,
  tick,
} from "./helpers.ts";

function makeCoordinator(
  transport = new ControlledTransport(),
  concurrency = 1,
): { coord: DrainCoordinator; transport: ControlledTransport; scheduler: ManualScheduler } {
  const scheduler = new ManualScheduler();
  const coord = new DrainCoordinator({
    transport,
    execution: new DirectExecutionAdapter(),
    concurrency,
    scheduler,
    now: () => scheduler.now(),
  });
  return { coord, transport, scheduler };
}

describe("按组排空：接纳时定组、组级停止接纳、期限取更早者", () => {
  it("先排空带尾块挂起的组，再以更短期限全局排空：另一组继续接纳，挂起响应与关闭回执各只有一个终态", async () => {
    const endGate = gate();
    const transport = new ControlledTransport({
      // 仅 a1 的尾块挂起，跨越组/全局两个排空边界；b 组尾块正常落定。
      endResponse: (request) => (request.connection.id === "a1" ? endGate.promise : undefined),
    });
    const { coord, scheduler } = makeCoordinator(transport, 1);

    // 接纳时确定连接组。
    const a1 = coord.acceptConnection("a1", "group-a");
    const b1 = coord.acceptConnection("b1", "group-b");
    assert.equal(a1.ok && b1.ok, true);
    if (!a1.ok || !b1.ok) throw new Error("unreachable");
    assert.equal(coord.getConnectionInfo("a1").group, "group-a");
    assert.equal(coord.getConnectionInfo("b1").group, "group-b");

    // a1 上接纳两个请求：r1 执行中且尾块将挂起；并发 1，r2 留在队列中。
    const h1 = blockingHandler();
    const h2 = blockingHandler();
    const acc1 = coord.acceptRequest("a1", h1);
    const acc2 = coord.acceptRequest("a1", h2);
    assert.equal(acc1.ok && acc2.ok, true);
    if (!acc1.ok || !acc2.ok) throw new Error("unreachable");

    // b1 上一个会正常跑完的请求（用于证明另一组在组排空期间仍可接请求）。
    const accB = coord.acceptRequest("b1", async (ctx) => {
      await ctx.write("b1-chunk");
      await ctx.end();
    });
    assert.equal(accB.ok, true);
    if (!accB.ok) throw new Error("unreachable");

    const ctxA1 = await h1.started;
    await ctxA1.write("a1-chunk");
    // 尾块适配器被 endGate 挂住（待写尾块），但不 await：让 handler 继续停在 started。
    void ctxA1.end();
    await tick();
    // end 适配器只对 a1#1 发起一次（b 组的尾块另计）。
    const a1Ends = transport.ends.filter((r) => r.connection.id === "a1");
    assert.equal(a1Ends.length, 1);
    assert.equal(coord.getRequestInfo("a1", 1).responseEnded, false);
    assert.equal(coord.getRequestInfo("a1", 2).status, "queued");

    // ---- 1) 先排空 group-a（宽限 10000），同步停止该组新连接与新 RPC ----
    const groupResult = coord.drainGroup("group-a", 10_000);
    assert.equal(groupResult.deadlineMs, 10_000);
    assert.equal(groupResult.connections, 1);
    assert.equal(groupResult.drainEpoch, 1);
    await tick();

    // GOAWAY 只发给 group-a，边界为最后接纳序号 2，携带连接代次。
    assert.equal(transport.goAways.length, 1);
    assert.equal(transport.goAways[0].connection.id, "a1");
    assert.equal(transport.goAways[0].lastAcceptedSeq, 2);
    assert.equal(transport.goAways[0].drainEpoch, 1);
    assert.equal(transport.goAways[0].connection.generation, a1.connection.generation);
    // 全局排空尚未开始；b1 没有收到任何通知，也没有关闭动作。
    assert.equal(coord.getStatus().draining, false);
    assert.equal(transport.closes.length, 0);

    // 同组新连接/新 RPC 被明确拒绝，并带回最后接纳序号。
    const rejectedConn = coord.acceptConnection("a2", "group-a");
    assert.equal(rejectedConn.ok, false);
    if (rejectedConn.ok) throw new Error("unreachable");
    assert.equal(rejectedConn.reason, "draining");
    const rejectedReq = coord.acceptRequest("a1", async () => {});
    assert.equal(rejectedReq.ok, false);
    if (rejectedReq.ok) throw new Error("unreachable");
    assert.equal(rejectedReq.reason, "draining");
    assert.equal(rejectedReq.lastAcceptedSeq, 2);

    // ---- 2) 另一组在此期间继续接纳新连接与新 RPC ----
    const b2 = coord.acceptConnection("b2", "group-b");
    assert.equal(b2.ok, true);
    if (!b2.ok) throw new Error("unreachable");
    const b2Req = coord.acceptRequest("b2", async (ctx) => {
      await ctx.end();
    });
    assert.equal(b2Req.ok, true);
    if (!b2Req.ok) throw new Error("unreachable");
    await tick();
    // b 组请求正常完成，连接未被排空、未关闭。
    assert.equal(coord.getRequestInfo("b1", 1).terminal, "completed");
    assert.equal(coord.getRequestInfo("b2", 1).terminal, "completed");
    assert.equal(coord.getConnectionInfo("b1").status, "active");
    assert.equal(coord.getConnectionInfo("b2").status, "active");

    // ---- 3) 以更短期限发起全局排空（宽限 3000 < 组期限 10000）----
    const globalDeadline = coord.drain(3_000);
    assert.equal(globalDeadline, 3_000); // 生效期限取两者更早者。
    await tick();

    // 全局排空给 b1/b2 补发 GOAWAY；a1 已通知过，不重复通知，继续绑定原边界与代次。
    assert.equal(transport.goAways.length, 3);
    const aNotices = transport.goAways.filter((g) => g.connection.id === "a1");
    assert.equal(aNotices.length, 1);
    assert.equal(aNotices[0].lastAcceptedSeq, 2);
    assert.equal(aNotices[0].drainEpoch, 1);
    assert.equal(aNotices[0].connection.generation, a1.connection.generation);
    const bIds = transport.goAways
      .filter((g) => g.connection.id.startsWith("b"))
      .map((g) => g.connection.id)
      .sort();
    assert.deepEqual(bIds, ["b1", "b2"]);

    // b 组连接在 GOAWAY 落定且请求终态齐全后优雅关闭（每个连接仅一次关闭回执）。
    assert.equal(transport.closes.length, 2);
    assert.deepEqual(
      transport.closes.map((c) => c.id).sort(),
      ["b1", "b2"],
    );
    assert.equal(transport.forceCloses.length, 0); // a1 宽限未到，尚未强制关闭。
    assert.equal(coord.getConnectionInfo("a1").status, "active");

    // 定时器只保留一个，且对准更早的全局期限 3000。
    assert.equal(scheduler.pendingCount(), 1);
    assert.equal([...scheduler.jobs.values()][0].dueAt, 3_000);

    // ---- 4) 到期：a1 的挂起 handler/队列请求被取消并强制关闭 ----
    scheduler.advanceTo(3_000);
    await tick();
    await h1.aborted;

    // 挂起响应只有一个终态：r1/r2 均为 cancelled，没有任何 completed/forceClosed 覆盖。
    assert.equal(coord.getRequestInfo("a1", 1).terminal, "cancelled");
    assert.equal(coord.getRequestInfo("a1", 2).terminal, "cancelled");
    const terminals = coord.getStatus().terminals;
    assert.equal(terminals.cancelled, 2);
    assert.equal(terminals.completed, 2); // b1#1、b2#1 正常完成。
    assert.equal(terminals.forceClosed, 0);

    // 关闭回执只有一个：a1 仅一次 forceClose，b1/b2 各一次 graceful close。
    assert.equal(transport.forceCloses.length, 1);
    assert.equal(transport.forceCloses[0].id, "a1");
    assert.equal(transport.closes.length, 2);
    assert.equal(coord.getConnectionInfo("a1").closeKind, "force");

    // 迟到的 handler 退出不改变终态（h2 已在 abort 时退出；release 为幂等放行）。
    h2.release();
    await tick();
    assert.equal(coord.getRequestInfo("a1", 1).terminal, "cancelled");
    assert.equal(coord.getRequestInfo("a1", 2).terminal, "cancelled");
    assert.equal(coord.getStatus().terminals.cancelled, 2);

    // 尾块此刻才落定：响应已终态，不产生第二个终态，也不重复关闭。
    endGate.resolve();
    await tick(10);
    assert.equal(coord.getRequestInfo("a1", 1).terminal, "cancelled");
    assert.equal(coord.getRequestInfo("a1", 1).responseEnded, true);
    assert.equal(transport.forceCloses.length, 1);
    assert.equal(transport.closes.length, 2);
    // a1#1 的 end 适配器始终只被调用一次（b 组尾块不计入）。
    assert.equal(transport.ends.filter((r) => r.connection.id === "a1").length, 1);

    const t1 = await acc1.done;
    const t2 = await acc2.done;
    assert.equal(t1, "cancelled");
    assert.equal(t2, "cancelled");

    const status = coord.getStatus();
    assert.equal(status.allConnectionsClosed, true);
    assert.equal(status.fullyCleaned, true);
    assert.equal(status.transportOpsInFlight, 0);
    assert.equal(scheduler.pendingCount(), 0);
  });

  it("组排空只阻断本组：其他组的连接与 RPC 全程可接纳，状态快照反映组期限", async () => {
    const { coord } = makeCoordinator();
    coord.acceptConnection("a1", "group-a");
    coord.acceptConnection("b1", "group-b");

    const result = coord.drainGroup("group-a", 5_000);
    assert.equal(result.drainEpoch, 1);

    // 本组接纳被拒。
    assert.equal(coord.acceptConnection("a2", "group-a").ok, false);
    assert.equal(coord.acceptRequest("a1", async () => {}).ok, false);
    // 他组照常接纳。
    assert.equal(coord.acceptConnection("b2", "group-b").ok, true);
    const req = coord.acceptRequest("b1", async (ctx) => {
      await ctx.end();
    });
    assert.equal(req.ok, true);
    if (!req.ok) throw new Error("unreachable");

    const status = coord.getStatus();
    assert.equal(status.draining, false); // 组排空不置位全局标志。
    assert.deepEqual(status.drainedGroups, { "group-a": 5_000 });
    assert.equal(status.drainEpoch, 1);
  });

  it("组期限与全局期限取更早者，重复组/全局排空都只能缩短", () => {
    const { coord, scheduler } = makeCoordinator();
    coord.acceptConnection("a1", "group-a");
    coord.acceptConnection("b1", "group-b");

    // 组期限 10000，全局给更晚的 20000：生效期限仍为组的 10000。
    coord.drainGroup("group-a", 10_000);
    let effective = coord.drain(20_000);
    assert.equal(effective, 10_000);
    assert.equal([...scheduler.jobs.values()][0].dueAt, 10_000);

    // 全局给更早的 3000：生效期限缩短到 3000。
    effective = coord.drain(3_000);
    assert.equal(effective, 3_000);
    assert.equal([...scheduler.jobs.values()][0].dueAt, 3_000);

    // 更晚的全局期限被忽略。
    effective = coord.drain(8_000);
    assert.equal(effective, 3_000);
    assert.equal([...scheduler.jobs.values()][0].dueAt, 3_000);

    // 重复组排空也只能缩短：9000 晚于当前组期限 10000？不，9000 更早，生效；再给 500 更短。
    const r2 = coord.drainGroup("group-a", 9_000);
    assert.equal(r2.deadlineMs, 9_000);
    const r3 = coord.drainGroup("group-a", 12_000);
    assert.equal(r3.deadlineMs, 9_000); // 更晚的组期限被忽略。
    assert.equal([...scheduler.jobs.values()][0].dueAt, 3_000);
  });

  it("组级到期只强制关闭该组连接，他组在全局宽限内继续优雅结算", async () => {
    const { coord, transport, scheduler } = makeCoordinator(new ControlledTransport(), 1);
    coord.acceptConnection("a1", "group-a");
    coord.acceptConnection("b1", "group-b");

    const ah = blockingHandler();
    const bh = blockingHandler();
    const aReq = coord.acceptRequest("a1", ah);
    const bReq = coord.acceptRequest("b1", bh);
    assert.equal(aReq.ok && bReq.ok, true);
    if (!aReq.ok || !bReq.ok) throw new Error("unreachable");

    await tick();
    await ah.started;
    await bh.started;

    // group-a 期限 1000；随后全局期限 5000（覆盖 b1，且不延长 a1）。
    coord.drainGroup("group-a", 1_000);
    coord.drain(5_000);
    await tick();
    assert.equal(transport.goAways.length, 2);
    assert.equal(transport.closes.length, 0);

    // 1000 到期：只有 a1 被取消并强制关闭。
    scheduler.advanceTo(1_000);
    await tick();
    await ah.aborted;
    assert.equal(coord.getRequestInfo("a1", 1).terminal, "cancelled");
    assert.equal(transport.forceCloses.length, 1);
    assert.equal(transport.forceCloses[0].id, "a1");
    assert.equal(coord.getConnectionInfo("b1").status, "active");
    // 定时器重排到 b1 的全局期限 5000。
    assert.equal([...scheduler.jobs.values()][0].dueAt, 5_000);

    // b1 在宽限内自然完成 → 优雅关闭，不经过期。
    bh.release();
    const bCtx = await bh.started;
    await bCtx.end();
    await tick();
    assert.equal(coord.getRequestInfo("b1", 1).terminal, "completed");
    assert.equal(transport.closes.length, 1);
    assert.equal(transport.closes[0].id, "b1");
    assert.equal(transport.forceCloses.length, 1);
    assert.equal(coord.getStatus().fullyCleaned, true);
    assert.equal(scheduler.pendingCount(), 0); // 自然完成后定时器撤销。
  });

  it("GOAWAY 失败后的每次重复通知（含全局排空自动重发与显式重试）都继续绑定原接纳边界、原代次", async () => {
    // 前两次发送（组排空首次 + 全局排空自动重发）都失败，第三次（显式重试）成功。
    let failuresLeft = 2;
    const transport = new ControlledTransport({
      sendGoAway: () => {
        if (failuresLeft > 0) {
          failuresLeft -= 1;
          return Promise.reject(new Error("network down"));
        }
      },
    });
    const { coord } = makeCoordinator(transport);
    const a1 = coord.acceptConnection("a1", "group-a");
    assert.equal(a1.ok, true);
    if (!a1.ok) throw new Error("unreachable");
    coord.acceptRequest("a1", async () => {});
    coord.acceptRequest("a1", async () => {});

    // 组排空时首次 GOAWAY 失败，边界在首次尝试时即冻结为 2、代次冻结为 1。
    coord.drainGroup("group-a", 10_000);
    await tick();
    assert.equal(transport.goAways.length, 1);
    assert.equal(coord.getConnectionInfo("a1").goAwaySent, false);

    // 全局排空到来：对仍未发出的连接自动重发一次，但不得使用新边界/新代次。
    coord.drain(3_000);
    await tick();
    assert.equal(transport.goAways.length, 2); // 自动重发一次，仍然失败。
    assert.equal(coord.getConnectionInfo("a1").goAwaySent, false);

    // 显式重试成功：至此三次通知全部绑定同一接纳边界、同一排清代次、同一连接代次。
    coord.retryGoAway("a1");
    await tick();
    assert.equal(transport.goAways.length, 3);
    for (const notice of transport.goAways) {
      assert.equal(notice.connection.id, "a1");
      assert.equal(notice.lastAcceptedSeq, 2); // 原接纳边界。
      assert.equal(notice.drainEpoch, 1); // 原组排清代次，而非全局的 2。
      assert.equal(notice.connection.generation, a1.connection.generation);
    }
    assert.equal(coord.getConnectionInfo("a1").goAwaySent, true);
  });

  it("已接纳的排队请求在组排空后继续执行并完成，空闲同组连接优雅关闭", async () => {
    const { coord, transport } = makeCoordinator(new ControlledTransport(), 1);
    coord.acceptConnection("a1", "group-a");
    coord.acceptConnection("a2", "group-a"); // 同组空闲连接。

    const h1 = blockingHandler();
    const h2 = blockingHandler();
    const r1 = coord.acceptRequest("a1", h1);
    const r2 = coord.acceptRequest("a1", h2);
    assert.equal(r1.ok && r2.ok, true);
    if (!r1.ok || !r2.ok) throw new Error("unreachable");
    await tick();
    assert.equal(coord.getRequestInfo("a1", 2).status, "queued");

    // 组排空发生在 r2 仍排队时。
    coord.drainGroup("group-a", 10_000);
    await tick();
    // 空闲的 a2 在 GOAWAY 落定后即可优雅关闭；a1 因在途请求保持 active。
    assert.equal(transport.closes.length, 1);
    assert.equal(transport.closes[0].id, "a2");
    assert.equal(coord.getConnectionInfo("a1").status, "active");

    // 排队请求按既有生命周期继续执行。
    const ctx1 = await h1.started;
    h1.release();
    await ctx1.end();
    await tick();
    const ctx2 = await h2.started;
    h2.release();
    await ctx2.end();
    await tick();

    assert.equal(coord.getRequestInfo("a1", 1).terminal, "completed");
    assert.equal(coord.getRequestInfo("a1", 2).terminal, "completed");
    assert.equal(transport.closes.length, 2);
    assert.equal(coord.getStatus().fullyCleaned, true);
  });

  it("排空一个当前没有成员的组也会登记组级排空，后续同名组连接被拒绝", () => {
    const { coord } = makeCoordinator();
    const result = coord.drainGroup("empty-group", 1_000);
    assert.equal(result.connections, 0);
    assert.equal(coord.acceptConnection("late", "empty-group").ok, false);
    // 其他组不受影响。
    assert.equal(coord.acceptConnection("ok", "other-group").ok, true);
  });
});
