import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DrainCoordinator } from "../src/coordinator.ts";
import { DirectExecutionAdapter } from "../src/index.ts";
import { ControlledTransport, ManualScheduler, tick } from "./helpers.ts";

describe("适配器失败路径", () => {
  it("写出适配器拒绝时在途计数正确回退，后续块与尾块仍可完成", async () => {
    const scheduler = new ManualScheduler();
    const transport = new ControlledTransport({
      writeChunk: (_req, chunk) => {
        if (chunk === "bad") return Promise.reject(new Error("disk full"));
      },
    });
    const coord = new DrainCoordinator({
      transport,
      execution: new DirectExecutionAdapter(),
      scheduler,
      now: () => scheduler.now(),
    });
    coord.acceptConnection("c1");

    let writeError: unknown = null;
    coord.acceptRequest("c1", async (ctx) => {
      try {
        await ctx.write("bad");
      } catch (err) {
        writeError = err;
      }
      await ctx.write("good");
      await ctx.end();
    });
    await tick(10);

    assert.ok(writeError instanceof Error);
    const info = coord.getRequestInfo("c1", 1);
    assert.equal(info.outstandingWrites, 0); // 拒绝后计数已回退，不为负。
    assert.equal(info.responseEnded, true);
    assert.equal(info.terminal, "completed");

    coord.drain(1_000);
    await tick();
    assert.equal(coord.getStatus().fullyCleaned, true);
    assert.equal(coord.getStatus().transportOpsInFlight, 0);
    assert.deepEqual(
      transport.writes.map((w) => w.chunk),
      ["bad", "good"],
    );
  });

  it("关闭适配器拒绝时连接不被标记关闭，retryClose 成功后才计入关闭", async () => {
    const scheduler = new ManualScheduler();
    let failNextClose = true;
    const transport = new ControlledTransport({
      close: () => {
        if (failNextClose) {
          failNextClose = false;
          return Promise.reject(new Error("socket reset"));
        }
      },
    });
    const coord = new DrainCoordinator({
      transport,
      execution: new DirectExecutionAdapter(),
      scheduler,
      now: () => scheduler.now(),
    });
    coord.acceptConnection("idle");
    coord.drain(1_000);
    await tick();

    let status = coord.getStatus();
    assert.equal(status.connectionsClosed, 0);
    assert.equal(status.allConnectionsClosed, false);
    assert.equal(status.fullyCleaned, false);
    assert.equal(coord.getConnectionInfo("idle").status, "closing");

    // 重试：第二次关闭成功。
    coord.retryClose("idle");
    await tick();
    status = coord.getStatus();
    assert.equal(status.connectionsClosed, 1);
    assert.equal(status.allConnectionsClosed, true);
    assert.equal(status.fullyCleaned, true);
    assert.equal(transport.closes.length, 2);
  });

  it("GOAWAY 适配器拒绝后可重试，重试成功前不进入优雅关闭", async () => {
    const scheduler = new ManualScheduler();
    let failNextGoAway = true;
    const transport = new ControlledTransport({
      sendGoAway: () => {
        if (failNextGoAway) {
          failNextGoAway = false;
          return Promise.reject(new Error("network down"));
        }
      },
    });
    const coord = new DrainCoordinator({
      transport,
      execution: new DirectExecutionAdapter(),
      scheduler,
      now: () => scheduler.now(),
    });
    coord.acceptConnection("idle");
    coord.drain(1_000);
    await tick();

    // 第一次 GOAWAY 失败：连接仍 active，没有关闭动作。
    assert.equal(coord.getConnectionInfo("idle").goAwaySent, false);
    assert.equal(transport.closes.length, 0);

    coord.retryGoAway("idle");
    await tick();
    assert.equal(coord.getConnectionInfo("idle").goAwaySent, true);
    assert.equal(transport.closes.length, 1);
    assert.equal(coord.getStatus().fullyCleaned, true);
  });
});
