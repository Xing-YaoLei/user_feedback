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

describe("截止时间：重复排空只缩短，到期取消并强制关闭", () => {
  it("重复排空请求只允许缩短最终期限", async () => {
    const { coord, scheduler } = makeCoordinator();
    coord.acceptConnection("c1");

    const d1 = coord.drain(10_000);
    assert.equal(d1, 10_000);
    assert.equal(scheduler.jobs.size, 1);
    const firstJob = [...scheduler.jobs.values()][0];
    assert.equal(firstJob.dueAt, 10_000);

    // 更晚的期限被忽略，定时器与 deadline 不变。
    const d2 = coord.drain(20_000);
    assert.equal(d2, 10_000);
    assert.equal([...scheduler.jobs.values()][0].dueAt, 10_000);

    // 更早的期限生效。
    const d3 = coord.drain(3_000);
    assert.equal(d3, 3_000);
    assert.equal([...scheduler.jobs.values()][0].dueAt, 3_000);
  });

  it("到期：执行中的请求被 abort 取消，传输被强制关闭，每个请求只有一个终态", async () => {
    const { coord, transport, scheduler } = makeCoordinator(new ControlledTransport(), 1);
    coord.acceptConnection("c1");
    const h1 = blockingHandler();
    const h2 = blockingHandler();
    const a1 = coord.acceptRequest("c1", h1);
    const a2 = coord.acceptRequest("c1", h2);
    assert.equal(a1.ok && a2.ok, true);
    if (!a1.ok || !a2.ok) throw new Error("unreachable");

    await tick();
    const ctx1 = await h1.started;
    // r1 执行中，r2 队列中。
    coord.drain(5_000);
    await tick();
    assert.equal(coord.getConnectionInfo("c1").queued, 1);

    scheduler.advanceTo(5_000); // 到期。
    await tick();

    // r1 收到 abort。
    await h1.aborted;
    assert.equal(ctx1.signal.aborted, true);
    // 两个请求都进入 cancelled，且各自只有一个终态。
    assert.equal(coord.getRequestInfo("c1", 1).terminal, "cancelled");
    assert.equal(coord.getRequestInfo("c1", 2).terminal, "cancelled");
    assert.equal(coord.getStatus().terminals.cancelled, 2);

    // 强制关闭已请求。
    assert.equal(transport.forceCloses.length, 1);
    assert.equal(coord.getConnectionInfo("c1").closeKind, "force");

    // 即使 handler 之后才真正退出，终态也不被覆盖。
    h1.release();
    h2.release();
    await tick();
    assert.equal(coord.getRequestInfo("c1", 1).terminal, "cancelled");
    assert.equal(coord.getRequestInfo("c1", 2).terminal, "cancelled");
    assert.equal(coord.getStatus().terminals.cancelled, 2);

    const t1 = await a1.done;
    const t2 = await a2.done;
    assert.equal(t1, "cancelled");
    assert.equal(t2, "cancelled");
  });

  it("强制关闭先于 handler 退出落定时终态为 forceClosed，且不被后续退出覆盖", async () => {
    const { coord, transport } = makeCoordinator();
    coord.acceptConnection("c1");
    const h = blockingHandler();
    const accepted = coord.acceptRequest("c1", h);
    assert.equal(accepted.ok, true);
    if (!accepted.ok) throw new Error("unreachable");
    await h.started;

    coord.forceCloseConnection("c1");
    await tick();
    assert.equal(transport.forceCloses.length, 1);
    assert.equal(coord.getRequestInfo("c1", 1).terminal, "forceClosed");

    h.release();
    await tick();
    assert.equal(coord.getRequestInfo("c1", 1).terminal, "forceClosed");
    assert.equal(coord.getStatus().terminals.forceClosed, 1);
    assert.equal(coord.getStatus().terminals.cancelled, 0);
  });

  it("适配器尚未退出时不能宣称全部清理", async () => {
    const closeGate = gate();
    const transport = new ControlledTransport({
      forceClose: () => closeGate.promise,
    });
    const { coord, scheduler } = makeCoordinator(transport);
    coord.acceptConnection("c1");
    const h = blockingHandler();
    const accepted = coord.acceptRequest("c1", h);
    assert.equal(accepted.ok, true);
    if (!accepted.ok) throw new Error("unreachable");
    await h.started;

    coord.drain(1_000);
    await tick();
    scheduler.advanceTo(1_000);
    await tick();

    const status1 = coord.getStatus();
    // abort 已使 handler 退出（执行维度干净），但 forceClose 适配器还没退出。
    assert.equal(status1.connectionsClosed, 0);
    assert.equal(status1.allConnectionsClosed, false);
    assert.equal(status1.fullyCleaned, false);
    assert.equal(status1.executionsPending, 0);
    assert.equal(status1.executionsExited, 1);
    assert.ok(status1.transportOpsInFlight >= 1);
    // 到期连接走的是强制关闭而非优雅关闭。
    assert.equal(transport.forceCloses.length, 1);
    assert.equal(transport.closes.length, 0);

    let cleaned = false;
    coord.waitUntilFullyCleaned().then(() => {
      cleaned = true;
    });
    await tick();
    assert.equal(cleaned, false);

    // release 对已因 abort 退出的 handler 无副作用；连接维度仍由适配器 gate 决定。
    h.release();
    await tick();
    assert.equal(coord.getStatus().executionsPending, 0);
    assert.equal(coord.getStatus().fullyCleaned, false);

    closeGate.resolve();
    await tick();
    assert.equal(cleaned, true);
    assert.equal(coord.getStatus().fullyCleaned, true);
  });

  it("等待 API 分别反映连接关闭与执行清理进度", async () => {
    const closeGate = gate();
    const transport = new ControlledTransport({
      forceClose: () => closeGate.promise,
    });
    const { coord, scheduler } = makeCoordinator(transport);
    coord.acceptConnection("c1");
    const h = blockingHandler();
    coord.acceptRequest("c1", h);
    await h.started;

    coord.drain(1_000);
    scheduler.advanceTo(1_000);
    await tick();

    const order: string[] = [];
    coord.waitUntilExecutionsSettled().then(() => order.push("exec"));
    coord.waitUntilConnectionsClosed().then(() => order.push("conn"));
    coord.waitUntilFullyCleaned().then(() => order.push("clean"));

    h.release();
    await tick();
    // 执行先退出，但连接关闭还挂着。
    assert.deepEqual(order, ["exec"]);

    closeGate.resolve();
    await tick();
    assert.deepEqual(order, ["exec", "conn", "clean"]);
  });
});
