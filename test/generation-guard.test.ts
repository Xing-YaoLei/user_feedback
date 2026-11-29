import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DrainCoordinator } from "../src/coordinator.ts";
import { DirectExecutionAdapter } from "../src/index.ts";
import type { ConnectionId } from "../src/types.ts";
import {
  ControlledTransport,
  gate,
  ManualScheduler,
  tick,
} from "./helpers.ts";

function makeCoordinator(transport: ControlledTransport): {
  coord: DrainCoordinator;
  scheduler: ManualScheduler;
} {
  const scheduler = new ManualScheduler();
  const coord = new DrainCoordinator({
    transport,
    execution: new DirectExecutionAdapter(),
    concurrency: 4,
    scheduler,
    now: () => scheduler.now(),
  });
  return { coord, scheduler };
}

describe("代次守卫：旧连接迟到回调不能扣减新代次计数", () => {
  it("reset 后旧代次的迟到写出回调只记 stale，不影响新代次", async () => {
    const writeGate = gate();
    const transport = new ControlledTransport({
      writeChunk: () => writeGate.promise,
    });
    const { coord } = makeCoordinator(transport);

    const old = coord.acceptConnection("c1");
    assert.equal(old.ok, true);
    if (!old.ok) throw new Error("unreachable");

    let oldCtx: { write: (c: string) => Promise<void> } | null = null;
    const accepted = coord.acceptRequest("c1", async (ctx) => {
      oldCtx = ctx;
      // 不 await：让写出在途时 reset。
      void ctx.write("old-chunk");
      await new Promise(() => {}); // 保持执行存活直到 reset abort。
    });
    assert.equal(accepted.ok, true);
    if (!accepted.ok) throw new Error("unreachable");
    await tick();
    assert.equal(coord.getRequestInfo("c1", 1).outstandingWrites, 1);
    assert.equal(coord.getStatus().transportOpsInFlight, 1);

    // 代次切换：reset 后以同名重新注册连接。
    coord.reset();
    await tick();
    const fresh = coord.acceptConnection("c1");
    assert.equal(fresh.ok, true);
    if (!fresh.ok) throw new Error("unreachable");
    assert.notEqual(fresh.connection.generation, old.connection.generation);

    // 新代次接纳一个干净请求并正常完成，统计从零开始。
    const freshAccepted = coord.acceptRequest("c1", async (ctx) => {
      await ctx.write("new-chunk");
      await ctx.end();
    });
    assert.equal(freshAccepted.ok, true);
    await tick();
    const freshStatus = coord.getStatus();
    assert.equal(freshStatus.requestsAccepted, 1);
    assert.equal(freshStatus.connectionsTotal, 1);
    assert.equal(freshStatus.staleCallbacks, 0);

    // 旧代次的写出现才落定。
    writeGate.resolve();
    await tick();

    const after = coord.getStatus();
    assert.equal(after.staleCallbacks, 1);
    // 新代次请求的计数未被扣成负数。
    assert.equal(coord.getRequestInfo("c1", 1).outstandingWrites, 0);
    assert.equal(coord.getConnectionInfo("c1").outstandingWrites, 0);
    // 旧写出被适配器记录，但新连接的状态与关闭不受影响。
    assert.ok(transport.writes.some((w) => w.chunk === "old-chunk"));
    assert.ok(transport.writes.some((w) => w.chunk === "new-chunk"));
  });

  it("reset 后旧代次的迟到强制关闭回调不增加新代次关闭计数", async () => {
    const closeGate = gate();
    const transport = new ControlledTransport({
      forceClose: () => closeGate.promise,
    });
    const { coord } = makeCoordinator(transport);

    coord.acceptConnection("c1");
    coord.forceCloseConnection("c1");
    await tick();
    // 旧代次 forceClose 在途，连接尚未落定为 closed。
    assert.equal(coord.getConnectionInfo("c1").status, "closing");

    coord.reset();
    await tick();
    const fresh = coord.acceptConnection("c1");
    assert.equal(fresh.ok, true);
    if (!fresh.ok) throw new Error("unreachable");

    // 旧回调迟到。
    closeGate.resolve();
    await tick();

    const status = coord.getStatus();
    assert.equal(status.staleCallbacks, 1);
    assert.equal(status.connectionsClosed, 0); // 新代次连接未被旧回调关闭。
    assert.equal(coord.getConnectionInfo("c1").status, "active");
  });

  it("代次身份随连接身份传递到适配器，GOAWAY 携带当前代次", async () => {
    const transport = new ControlledTransport();
    const { coord } = makeCoordinator(transport);
    const c1 = coord.acceptConnection("c1");
    const c2 = coord.acceptConnection("c2");
    assert.equal(c1.ok && c2.ok, true);
    if (!c1.ok || !c2.ok) throw new Error("unreachable");

    coord.acceptRequest("c1", async (ctx) => {
      await ctx.end();
    });
    coord.acceptRequest("c1", async (ctx) => {
      await ctx.end();
    });
    coord.acceptRequest("c2", async (ctx) => {
      await ctx.end();
    });
    await tick();

    coord.drain(1_000);
    await tick();

    const byId = new Map(transport.goAways.map((g) => [g.connection.id, g]));
    assert.equal(byId.get("c1")?.lastAcceptedSeq, 2);
    assert.equal(byId.get("c2")?.lastAcceptedSeq, 1);
    assert.equal(byId.get("c1")?.connection.generation, c1.connection.generation);
    assert.equal(byId.get("c2")?.connection.generation, c2.connection.generation);

    // 每个连接各关一次。
    assert.equal(transport.closes.length, 2);
    const closedIds = transport.closes.map((c: ConnectionId) => c.id).sort();
    assert.deepEqual(closedIds, ["c1", "c2"]);
  });

  it("旧 ctx 的迟到写出跨 reset 落定时，新代次同序号请求独立计数", async () => {
    const oldWriteGate = gate();
    const transport = new ControlledTransport({
      writeChunk: (_req, chunk) => (chunk === "stale" ? oldWriteGate.promise : undefined),
    });
    const { coord } = makeCoordinator(transport);

    const old = coord.acceptConnection("c1");
    assert.equal(old.ok, true);
    if (!old.ok) throw new Error("unreachable");

    let oldCtx: { write: (c: string) => Promise<void> } | null = null;
    coord.acceptRequest("c1", async (ctx) => {
      oldCtx = ctx;
      void ctx.write("stale"); // 在途，不 await。
      await new Promise(() => {}); // 挂住，等 reset abort。
    });
    await tick();
    assert.equal(coord.getRequestInfo("c1", 1).outstandingWrites, 1);

    coord.reset();
    await tick();
    const reborn = coord.acceptConnection("c1");
    assert.equal(reborn.ok, true);
    if (!reborn.ok) throw new Error("unreachable");
    assert.notEqual(reborn.connection.generation, old.connection.generation);

    // 新代次同序号请求，独立完成。
    const a2 = coord.acceptRequest("c1", async (ctx) => {
      await ctx.write("fresh");
      await ctx.end();
    });
    assert.equal(a2.ok, true);
    if (!a2.ok) throw new Error("unreachable");
    await tick(10);

    let info = coord.getRequestInfo("c1", 1);
    assert.equal(info.request.connection.generation, reborn.connection.generation);
    assert.equal(info.outstandingWrites, 0);
    assert.equal(info.terminal, "completed");

    // 旧写出此刻才落定。
    oldWriteGate.resolve();
    await tick();

    info = coord.getRequestInfo("c1", 1);
    assert.equal(info.outstandingWrites, 0); // 未被扣减，也未变负。
    assert.equal(info.terminal, "completed");
    assert.equal(coord.getStatus().staleCallbacks, 1);
    assert.ok(oldCtx !== null);
  });
});
