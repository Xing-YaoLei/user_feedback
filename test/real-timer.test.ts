import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createCoordinator } from "../src/index.ts";
import type { Chunk, ConnectionId, GoAwayNotice, RequestId } from "../src/types.ts";

/** 带最小延迟的异步传输适配器，模拟真实网络写出。 */
class AsyncTransport {
  readonly events: string[] = [];
  async sendGoAway(notice: GoAwayNotice): Promise<void> {
    await new Promise((r) => setTimeout(r, 1));
    this.events.push(`goaway:${notice.connection.id}:${notice.lastAcceptedSeq}`);
  }
  async writeChunk(request: RequestId, chunk: Chunk): Promise<void> {
    await new Promise((r) => setTimeout(r, 1));
    this.events.push(`write:${request.connection.id}#${request.seq}:${String(chunk)}`);
  }
  async endResponse(request: RequestId): Promise<void> {
    await new Promise((r) => setTimeout(r, 1));
    this.events.push(`end:${request.connection.id}#${request.seq}`);
  }
  async close(connection: ConnectionId): Promise<void> {
    await new Promise((r) => setTimeout(r, 1));
    this.events.push(`close:${connection.id}`);
  }
  async forceClose(connection: ConnectionId): Promise<void> {
    await new Promise((r) => setTimeout(r, 1));
    this.events.push(`force:${connection.id}`);
  }
}

describe("真实定时器集成（默认调度器）", () => {
  it("宽限期内流式响应完整写完并优雅关闭，全程无强制关闭", async () => {
    const transport = new AsyncTransport();
    const coord = createCoordinator(transport);

    const accepted = coord.acceptConnection("s1");
    assert.equal(accepted.ok, true);
    const req = coord.acceptRequest("s1", async (ctx) => {
      await ctx.write("x");
      await ctx.write("y");
      await ctx.end();
    });
    assert.equal(req.ok, true);

    coord.drain(2_000);
    await coord.waitUntilFullyCleaned();

    const status = coord.getStatus();
    assert.equal(status.fullyCleaned, true);
    assert.equal(status.allConnectionsClosed, true);
    assert.equal(status.terminals.completed, 1);
    assert.equal(status.transportOpsInFlight, 0);
    assert.deepEqual(transport.events, [
      "goaway:s1:1",
      "write:s1#1:x",
      "write:s1#1:y",
      "end:s1#1",
      "close:s1",
    ]);
  });

  it("短宽限期到期后强制关闭，终态为 cancelled", async () => {
    const transport = new AsyncTransport();
    const coord = createCoordinator(transport);
    coord.acceptConnection("s2");
    coord.acceptRequest("s2", async (ctx) => {
      await new Promise((resolve, reject) => {
        ctx.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });
    });

    coord.drain(5);
    await coord.waitUntilFullyCleaned();

    const status = coord.getStatus();
    assert.equal(status.fullyCleaned, true);
    assert.equal(status.terminals.cancelled, 1);
    assert.ok(transport.events.includes("force:s2"));
    assert.ok(!transport.events.some((e) => e.startsWith("close:")));
  });
});
