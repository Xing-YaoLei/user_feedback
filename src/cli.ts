#!/usr/bin/env node
/**
 * Tiny demo/CLI entry point. Runs a self-contained scenario under a temporary
 * directory inside the workspace and prints the resulting state catalog.
 *
 *   npm start            # run a demo and remove its temporary directory
 *   node src/cli.ts --dir ./.demo --keep
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { InMemoryTargetAdapter } from './adapters/memory-target.ts';
import { DeadLetterTransferService } from './service.ts';

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const dirIndex = args.indexOf('--dir');
  const keep = args.includes('--keep');
  const directory =
    dirIndex >= 0 && args[dirIndex + 1]
      ? args[dirIndex + 1]
      : await mkdtemp(join(process.cwd(), '.dlq-demo-'));

  const clockValues = ['2026-01-01T00:00:00.000Z', '2026-01-01T00:00:01.000Z', '2026-01-01T00:00:02.000Z'];
  let tick = 0;
  const clock = () => clockValues[Math.min(tick++, clockValues.length - 1)];

  const adapter = new InMemoryTargetAdapter();
  const service = new DeadLetterTransferService({ directory, adapter, clock });
  await service.init();

  await service.registerBranch({ branchId: 'root', queue: 'orders', ttlMs: 30_000 });
  const first = await service.transfer({
    operationId: 'op-1',
    branchId: 'root',
    queue: 'orders',
    reason: { kind: 'expired' },
    targets: ['orders-retry', 'orders-dlq'],
    byteBudget: 64 * 1024,
  });
  console.log('op-1 derived:', first.derivedBranches.map((b) => b.queue).join(', '));

  const retry = first.derivedBranches.find((b) => b.queue === 'orders-retry');
  if (retry) {
    const second = await service.transfer({
      operationId: 'op-2',
      branchId: retry.branchId,
      queue: retry.queue,
      reason: { kind: 'expired', originalTtlMs: 5000 },
      targets: ['orders-retry', 'parking'],
      byteBudget: 64 * 1024,
    });
    console.log(
      'op-2 derived:',
      second.derivedBranches.map((b) => b.queue).join(', ') || '(none)',
      '| cycles:',
      second.cycles.map((c) => `${c.targetQueue} (real path ${c.realPath.join(' -> ')})`).join('; ') || '(none)',
    );
  }

  const catalog = await service.getCatalog();
  console.log(JSON.stringify(catalog, null, 2));

  if (!keep && dirIndex < 0) {
    await rm(directory, { recursive: true, force: true });
  } else {
    console.error(`state kept at ${directory}`);
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
