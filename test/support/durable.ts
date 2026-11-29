/**
 * Durable adapter around ClockEstimator.
 *
 * The estimator itself is in-memory. Real callers persist state between
 * processes, so this adapter stores the exact Snapshot (a JSON document of
 * bounds + active probes + region) to a file after each committed mutation.
 * On restart it replays the snapshot through estimatorFromSnapshot, so the
 * recovered estimator is provably the same as the one that was persisted.
 *
 * Crash safety: each write goes to a temporary file that is then renamed over
 * the target. A crash mid-write leaves either the previous complete document
 * or the new complete document, never a torn one. A corrupt or truncated file
 * is detected on load and reported, never silently adopted.
 */

import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { ClockEstimator, ClockModelError, estimatorFromSnapshot } from "../../src/index.ts";
import type { AddProbeResult, EstimatorOptions, NewGenerationResult, RemoveProbeResult, Snapshot } from "../../src/index.ts";
import type { ProbeInput } from "../../src/probe.ts";

export interface DurableOptions extends EstimatorOptions {
  readonly path: string;
}

export interface RecoveredState {
  readonly durable: DurableEstimator;
  readonly estimator: ClockEstimator;
  readonly snapshot: Snapshot;
  readonly recoveredFromDisk: boolean;
}

const FORMAT_VERSION = 1;

interface Document {
  readonly format: "clock-relation-planner";
  readonly version: number;
  readonly snapshot: Snapshot;
}

export class DurableEstimator {
  #estimator: ClockEstimator;
  readonly path: string;

  private constructor(path: string, estimator: ClockEstimator) {
    this.path = path;
    this.#estimator = estimator;
  }

  /**
   * Open (or create) the durable estimator at `path`.
   * - No file: a fresh estimator is built from `options` and persisted.
   * - File present: its snapshot is replayed and verified against the recorded
   *   feasible region; bounds/generation come from the snapshot, so a restart
   *   cannot silently change what the caller had persisted.
   */
  static async open(options: DurableOptions): Promise<RecoveredState> {
    await mkdir(dirname(options.path), { recursive: true });

    let raw: string | null = null;
    try {
      raw = await readFile(options.path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }

    if (raw === null) {
      const estimator = new ClockEstimator(options);
      const durable = new DurableEstimator(options.path, estimator);
      await durable.#persist(estimator.getSnapshot());
      return { durable, estimator, snapshot: estimator.getSnapshot(), recoveredFromDisk: false };
    }

    const document = parseDocument(raw);
    const estimator = estimatorFromSnapshot(document.snapshot);
    const durable = new DurableEstimator(options.path, estimator);
    return { durable, estimator, snapshot: estimator.getSnapshot(), recoveredFromDisk: true };
  }

  get estimator(): ClockEstimator {
    return this.#estimator;
  }

  async #persist(snapshot: Snapshot): Promise<void> {
    const document: Document = { format: "clock-relation-planner", version: FORMAT_VERSION, snapshot };
    const temporary = `${this.path}.tmp`;
    await writeFile(temporary, `${JSON.stringify(document, null, 2)}\n`, "utf8");
    await rename(temporary, this.path);
  }

  /** Apply a probe and persist only when the state actually changed. */
  async addProbe(probe: ProbeInput): Promise<AddProbeResult> {
    const result = this.#estimator.addProbe(probe);
    if (result.ok && result.status === "added") await this.#persist(result.snapshot);
    return result;
  }

  async removeProbe(id: string): Promise<RemoveProbeResult> {
    const result = this.#estimator.removeProbe(id);
    if (result.status === "removed") await this.#persist(result.snapshot);
    return result;
  }

  async startGeneration(
    generation: string,
    bounds?: Omit<EstimatorOptions, "generation">,
  ): Promise<NewGenerationResult> {
    const result = this.#estimator.startGeneration(generation, bounds);
    await this.#persist(result.snapshot);
    return result;
  }
}

export function parseDocument(raw: string): Document {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ClockModelError("CORRUPT_STATE", "persisted state is not valid JSON");
  }
  if (parsed === null || typeof parsed !== "object") {
    throw new ClockModelError("CORRUPT_STATE", "persisted state is not an object");
  }
  const document = parsed as Partial<Document>;
  if (document.format !== "clock-relation-planner") {
    throw new ClockModelError("CORRUPT_STATE", "unknown persisted document format");
  }
  if (document.version !== FORMAT_VERSION) {
    throw new ClockModelError(
      "UNSUPPORTED_STATE_VERSION",
      `persisted state version ${String(document.version)} is not supported`,
    );
  }
  if (document.snapshot === undefined) {
    throw new ClockModelError("CORRUPT_STATE", "persisted state has no snapshot");
  }
  return document as Document;
}
