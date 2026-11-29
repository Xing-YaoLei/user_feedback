import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { InvalidRoundStateError } from "./errors.ts";
import type { BarrierStorage, PersistedBarrierState } from "./types.ts";

/**
 * 进程内存储：以结构化克隆持有快照副本，调用方无法在屏障外就地篡改内部状态。
 * 适用于单进程内的协调器重建（如测试与短生命周期工作进程）。
 */
export class InMemoryBarrierStorage implements BarrierStorage {
  private state: PersistedBarrierState | null = null;

  load(): PersistedBarrierState | null {
    return this.state === null ? null : structuredClone(this.state);
  }

  save(state: PersistedBarrierState): void {
    this.state = structuredClone(state);
  }
}

/**
 * JSON 文件存储：每次写入以“临时文件 + rename”整体替换，
 * 崩溃只会留下上一份完整快照或新快照，不会读到半写入文件。
 *
 * 同步 API 与屏障的同步事务语义一致：状态迁移返回前快照已落盘。
 */
export class JsonFileBarrierStorage implements BarrierStorage {
  private readonly filePath: string;

  constructor(filePath: string) {
    if (typeof filePath !== "string" || filePath.length === 0) {
      throw new InvalidRoundStateError("filePath 必须是非空字符串");
    }
    this.filePath = filePath;
  }

  load(): PersistedBarrierState | null {
    if (!existsSync(this.filePath)) {
      return null;
    }
    const raw = readFileSync(this.filePath, "utf8");
    return JSON.parse(raw) as PersistedBarrierState;
  }

  save(state: PersistedBarrierState): void {
    const dir = path.dirname(this.filePath);
    mkdirSync(dir, { recursive: true });
    const tmp = path.join(
      dir,
      `.${path.basename(this.filePath)}.${process.pid}.${Date.now()}.tmp`,
    );
    writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, "utf8");
    renameSync(tmp, this.filePath);
  }
}
