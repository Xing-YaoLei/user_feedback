import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { DeadLetterTransferService } from '../src/service.ts';
import { InMemoryTargetAdapter } from '../src/adapters/memory-target.ts';
import type {
  DeadLetterTransferRequest,
  ServiceFailpoints,
  TransferResult,
  TransferTargetInput,
} from '../src/types.ts';

export const WORKSPACE = process.cwd();
export const BIG_BUDGET = 256 * 1024;

export async function makeTempDir(label: string): Promise<string> {
  return mkdtemp(join(WORKSPACE, `.tmp-${label}-`));
}

export async function removeDir(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true });
}

/** Deterministic ISO clock that advances by `stepMs` on every read. */
export function makeClock(start = '2026-02-01T00:00:00.000Z', stepMs = 1000): () => string {
  let current = Date.parse(start);
  return () => {
    const value = new Date(current).toISOString();
    current += stepMs;
    return value;
  };
}

export interface Harness {
  service: DeadLetterTransferService;
  adapter: InMemoryTargetAdapter;
  directory: string;
  transfer(overrides: Partial<DeadLetterTransferRequest> & { branchId: string; queue: string }): Promise<TransferResult>;
  close(): Promise<void>;
}

export async function makeHarness(options: {
  label: string;
  directory?: string;
  clock?: () => string;
  failpoints?: ServiceFailpoints;
  adapter?: InMemoryTargetAdapter;
  adapterOptions?: ConstructorParameters<typeof InMemoryTargetAdapter>[0];
}): Promise<Harness> {
  const directory = options.directory ?? (await makeTempDir(options.label));
  const adapter = options.adapter ?? new InMemoryTargetAdapter(options.adapterOptions);
  const service = new DeadLetterTransferService({
    directory,
    adapter,
    clock: options.clock ?? makeClock(),
    failpoints: options.failpoints,
  });
  await service.init();
  let counter = 0;
  return {
    service,
    adapter,
    directory,
    transfer(overrides) {
      const body = {
        operationId: overrides.operationId ?? `op-${++counter}`,
        branchId: overrides.branchId,
        queue: overrides.queue,
        reason: overrides.reason ?? { kind: 'expired' as const },
        targets: overrides.targets ?? ([] as TransferTargetInput[]),
        byteBudget: overrides.byteBudget ?? BIG_BUDGET,
      };
      return service.transfer(body);
    },
    async close() {
      if (!options.directory) await removeDir(directory);
    },
  };
}

export function branchByQueue<T extends { queue: string }>(branches: readonly T[], queue: string): T {
  const found = branches.find((b) => b.queue === queue);
  if (!found) throw new Error(`no branch with queue ${queue}`);
  return found;
}
