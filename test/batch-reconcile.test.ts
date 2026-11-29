import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  cleanupTmpRoot,
  countEffects,
  makeTempDir,
  readTicketFile,
  startServer,
  type GatewayClient,
  type ServerProc,
} from '../testlib/harness.ts';
import { IdempotencyGateway } from '../src/manager.ts';
import { sha256Hex } from '../src/util.ts';
import type { BatchReconcileEntryInput, ReconciliationProof } from '../src/types.ts';

const TENANT = 'batch-tenant';
const METHOD = 'batch.method';
const BODY = JSON.stringify({ batch: true });

after(() => cleanupTmpRoot());

/**
 * Two or more tickets that may have executed: an adapter that throws an
 * unknown error leaves each ticket `indeterminate` without any effect being
 * written, which is exactly the state batch reconciliation starts from.
 */
async function seedIndeterminate(
  label: string,
  keys: string[],
): Promise<{
  gateway: IdempotencyGateway;
  ticketOf: (key: string) => string;
}> {
  const dir = makeTempDir(label);
  const seen = new Set<string>();
  const gateway = new IdempotencyGateway({
    stateDirectory: join(dir, 'state'),
    adapter: {
      async execute({ idempotencyKey }) {
        // Fail each seeded key only the first time, so the seeding leaves the
        // ticket indeterminate but a post-proof retry can succeed normally.
        if (keys.includes(idempotencyKey) && !seen.has(idempotencyKey)) {
          seen.add(idempotencyKey);
          throw new Error('unknown execution state');
        }
        return { applied: true };
      },
    },
  });
  for (const key of keys) {
    await gateway
      .invoke({ tenant: TENANT, method: METHOD, idempotencyKey: key, body: BODY })
      .catch(() => {});
  }
  return {
    gateway,
    ticketOf: (key: string) => {
      const view = gateway.inspectKey({ tenant: TENANT, method: METHOD, idempotencyKey: key });
      assert.ok(view && view.tickets.length === 1, `ticket for ${key}`);
      return view.tickets[0]!.ticketId;
    },
  };
}

function completed(proofId: string, value: unknown): ReconciliationProof {
  return { kind: 'completed', proofId, outcome: { type: 'success', value } };
}

test('a batch applies completed and not_executed proofs as one decision', async () => {
  const seed = await seedIndeterminate('batch-happy', ['key-ran', 'key-not-ran']);
  const gateway = seed.gateway;
  try {
    const ticketRan = seed.ticketOf('key-ran');
    const ticketNotRan = seed.ticketOf('key-not-ran');

    const result = gateway.reconcileBatch({
      batchId: 'batch-decision-1',
      entries: [
        { ticketId: ticketRan, proof: completed('proof-ran', { stored: 'earned' }) },
        { ticketId: ticketNotRan, proof: { kind: 'not_executed', proofId: 'proof-not-ran' } },
      ],
    });

    assert.equal(result.batchId, 'batch-decision-1');
    assert.equal(result.replayed, false);
    assert.equal(result.entries.length, 2);
    assert.equal(result.entries[0]!.kind, 'completed');
    assert.equal(result.entries[0]!.status, 'succeeded');
    assert.equal(result.entries[1]!.kind, 'not_executed');
    assert.equal(result.entries[1]!.status, 'not_executed');
    // Every ticket shares the one decision time, so the decision is coherent.
    assert.equal(result.entries[0]!.ticket.updatedAt, result.decidedAt);
    assert.equal(result.entries[1]!.ticket.updatedAt, result.decidedAt);

    // The completed ticket serves the proven result without executing.
    const replay = await gateway.invoke({ tenant: TENANT, method: METHOD, idempotencyKey: 'key-ran', body: BODY });
    assert.equal(replay.ticketId, ticketRan);
    assert.deepEqual(replay.outcome, { type: 'success', value: { stored: 'earned' } });

    // Only the not_executed ticket may enter the normal retry path: a fresh
    // ticket executes exactly once.
    const retry = await gateway.invoke({
      tenant: TENANT,
      method: METHOD,
      idempotencyKey: 'key-not-ran',
      body: BODY,
    });
    assert.notEqual(retry.ticketId, ticketNotRan, 'not_executed proof permits a fresh ticket');
    const view = gateway.inspectKey({ tenant: TENANT, method: METHOD, idempotencyKey: 'key-not-ran' });
    assert.ok(view);
    assert.equal(view.tickets.length, 2, 'both the denied ticket and the retry stay in the ledger');
    assert.equal(view.tickets[0]!.status, 'not_executed');
  } finally {
    gateway.close();
  }
});

test('a batch id binds its content: an identical re-send replays, different content conflicts', async () => {
  const seed = await seedIndeterminate('batch-id-binding', ['key-a', 'key-b']);
  const gateway = seed.gateway;
  try {
    const ticketA = seed.ticketOf('key-a');
    const ticketB = seed.ticketOf('key-b');
    const entries: BatchReconcileEntryInput[] = [
      { ticketId: ticketA, proof: completed('binding-proof-a', 'a') },
      { ticketId: ticketB, proof: { kind: 'not_executed', proofId: 'binding-proof-b' } },
    ];

    const first = gateway.reconcileBatch({ batchId: 'batch-bind', entries });
    const decidedAt = first.decidedAt;

    // Identical content: the original decision is reused, nothing changes.
    const replay = gateway.reconcileBatch({ batchId: 'batch-bind', entries });
    assert.equal(replay.replayed, true);
    assert.equal(replay.decidedAt, decidedAt, 'a replay reuses the original decision time');
    assert.equal(replay.requestHash, first.requestHash);

    // Same batch id, different proof body -> conflict for the whole batch.
    assert.throws(
      () =>
        gateway.reconcileBatch({
          batchId: 'batch-bind',
          entries: [
            { ticketId: ticketA, proof: completed('binding-proof-a', 'a-different') },
            { ticketId: ticketB, proof: { kind: 'not_executed', proofId: 'binding-proof-b' } },
          ],
        }),
      (err: { code?: string }) => err.code === 'BATCH_CONFLICT',
    );

    // Same batch id, different membership -> also a conflict.
    assert.throws(
      () => gateway.reconcileBatch({ batchId: 'batch-bind', entries: [entries[0]!] }),
      (err: { code?: string }) => err.code === 'BATCH_CONFLICT',
    );
  } finally {
    gateway.close();
  }
});

test('reusing a proof id inside one batch rejects the whole batch before any write', async () => {
  const seed = await seedIndeterminate('batch-duplicate-proof', ['key-1', 'key-2']);
  const gateway = seed.gateway;
  try {
    const ticket1 = seed.ticketOf('key-1');
    const ticket2 = seed.ticketOf('key-2');

    assert.throws(
      () =>
        gateway.reconcileBatch({
          batchId: 'batch-dup',
          entries: [
            { ticketId: ticket1, proof: completed('shared-proof', 'x') },
            { ticketId: ticket2, proof: completed('shared-proof', 'y') },
          ],
        }),
      (err: { code?: string }) => err.code === 'BATCH_PROOF_DUPLICATE',
    );

    // Nothing was written: both tickets are untouched and no proof or batch
    // record exists on disk.
    assert.equal(gateway.getTicket(ticket1)?.status, 'indeterminate');
    assert.equal(gateway.getTicket(ticket2)?.status, 'indeterminate');
    assert.equal(existsSync(join(gateway.store.directory, 'batches', `${sha256Hex('batch-dup')}.json`)), false);
    assert.equal(existsSync(join(gateway.store.directory, 'proofs', `${sha256Hex('shared-proof')}.json`)), false);
  } finally {
    gateway.close();
  }
});

test('one bad ticket rejects the whole batch atomically, leaving no partial decision', async () => {
  const dir = makeTempDir('batch-atomic-reject');
  // Per-key behaviour, so one gateway holds a mix of states at once.
  const gateway = new IdempotencyGateway({
    stateDirectory: join(dir, 'state'),
    adapter: {
      async execute({ idempotencyKey }) {
        if (idempotencyKey === 'unknown-key') throw new Error('unknown execution state');
        return { ok: true };
      },
    },
  });
  try {
    const done = await gateway.invoke({
      tenant: TENANT,
      method: METHOD,
      idempotencyKey: 'done-key',
      body: BODY,
    });
    const terminal = await gateway.invoke({
      tenant: TENANT,
      method: METHOD,
      idempotencyKey: 'terminal-key',
      body: BODY,
    });
    await gateway
      .invoke({ tenant: TENANT, method: METHOD, idempotencyKey: 'unknown-key', body: BODY })
      .catch(() => {});
    const indetView = gateway.inspectKey({ tenant: TENANT, method: METHOD, idempotencyKey: 'unknown-key' });
    assert.ok(indetView);
    const indetTicket = indetView.tickets[0]!.ticketId;
    assert.equal(indetView.tickets[0]!.status, 'indeterminate');

    // One valid indeterminate entry, one missing ticket: whole batch refused.
    assert.throws(
      () =>
        gateway.reconcileBatch({
          batchId: 'batch-partial',
          entries: [
            { ticketId: indetTicket, proof: { kind: 'not_executed', proofId: 'partial-good' } },
            { ticketId: 'tkt_does_not_exist', proof: { kind: 'not_executed', proofId: 'partial-ghost' } },
          ],
        }),
      (err: { code?: string }) => err.code === 'TICKET_NOT_FOUND',
    );
    assert.equal(gateway.getTicket(indetTicket)?.status, 'indeterminate', 'the valid ticket is untouched');
    assert.equal(
      existsSync(join(gateway.store.directory, 'batches', `${sha256Hex('batch-partial')}.json`)),
      false,
      'a rejected batch leaves no journal',
    );
    assert.equal(
      existsSync(join(gateway.store.directory, 'proofs', `${sha256Hex('partial-good')}.json`)),
      false,
      'a rejected batch consumes no proof ids',
    );

    // Mixing a terminal ticket into the batch is refused whole as well.
    assert.throws(
      () =>
        gateway.reconcileBatch({
          batchId: 'batch-terminal-mix',
          entries: [
            { ticketId: terminal.ticketId, proof: completed('mix-proof-1', 'v') },
            { ticketId: indetTicket, proof: { kind: 'not_executed', proofId: 'mix-proof-2' } },
          ],
        }),
      (err: { code?: string }) => err.code === 'TICKET_NOT_INDETERMINATE',
    );
    assert.equal(gateway.getTicket(indetTicket)?.status, 'indeterminate');
    assert.ok(gateway.getTicket(done.ticketId)?.hasOutcome);
    assert.equal(
      existsSync(join(gateway.store.directory, 'batches', `${sha256Hex('batch-terminal-mix')}.json`)),
      false,
    );

    // The indeterminate ticket is still reconcilable afterwards: rejection
    // left it fully usable.
    const ok = gateway.reconcileBatch({
      batchId: 'batch-clean',
      entries: [{ ticketId: indetTicket, proof: { kind: 'not_executed', proofId: 'clean-proof' } }],
    });
    assert.equal(ok.entries[0]!.status, 'not_executed');
  } finally {
    gateway.close();
  }
});

test('a batch rejects an identity binding that does not match the ticket', async () => {
  const seed = await seedIndeterminate('batch-binding', ['bind-key']);
  const gateway = seed.gateway;
  try {
    const ticketId = seed.ticketOf('bind-key');
    assert.throws(
      () =>
        gateway.reconcileBatch({
          batchId: 'batch-bind-mismatch',
          entries: [
            {
              ticketId,
              tenant: 'someone-else',
              proof: { kind: 'not_executed', proofId: 'bind-proof' },
            },
          ],
        }),
      (err: { code?: string }) => err.code === 'PROOF_MISMATCH',
    );
    assert.equal(gateway.getTicket(ticketId)?.status, 'indeterminate');
  } finally {
    gateway.close();
  }
});

test('a batch that fails while applying refuses traffic instead of exposing a torn state', async () => {
  const dir = makeTempDir('batch-torn');
  const stateDir = join(dir, 'state');
  const gateway = new IdempotencyGateway({
    stateDirectory: stateDir,
    adapter: { async execute() { throw new Error('unknown'); } },
  });
  try {
    await gateway.invoke({ tenant: TENANT, method: METHOD, idempotencyKey: 'torn-1', body: BODY }).catch(() => {});
    await gateway.invoke({ tenant: TENANT, method: METHOD, idempotencyKey: 'torn-2', body: BODY }).catch(() => {});
    const v1 = gateway.inspectKey({ tenant: TENANT, method: METHOD, idempotencyKey: 'torn-1' });
    const v2 = gateway.inspectKey({ tenant: TENANT, method: METHOD, idempotencyKey: 'torn-2' });
    assert.ok(v1 && v2);
    const ticket1 = v1.tickets[0]!.ticketId;
    const ticket2 = v2.tickets[0]!.ticketId;

    // Make the *second* key's ticket directory unwritable so its ticket write
    // fails after the first ticket was already applied.
    const { chmodSync } = await import('node:fs');
    const secondTicketDir = join(stateDir, 'keys', v2.keyHash, 'tickets');
    chmodSync(secondTicketDir, 0o500);

    const entries: BatchReconcileEntryInput[] = [
      { ticketId: ticket1, proof: completed('torn-proof-1', 'one') },
      { ticketId: ticket2, proof: completed('torn-proof-2', 'two') },
    ];
    assert.throws(() => gateway.reconcileBatch({ batchId: 'batch-torn', entries }));

    // From the caller's point of view the decision is not observable at all:
    // reads and writes are refused until a restart finishes it.
    assert.throws(
      () => gateway.inspectKey({ tenant: TENANT, method: METHOD, idempotencyKey: 'torn-1' }),
      (err: { code?: string }) => err.code === 'INTERNAL',
    );
    await assert.rejects(
      () => gateway.invoke({ tenant: TENANT, method: METHOD, idempotencyKey: 'torn-1', body: BODY }),
      (err: { code?: string }) => err.code === 'INTERNAL',
    );

    // Restore the directory so recovery can finish the journal on restart.
    chmodSync(secondTicketDir, 0o700);
    gateway.close();

    const recovered = new IdempotencyGateway({
      stateDirectory: stateDir,
      adapter: { async execute() { return { ok: true }; } },
    });
    try {
      assert.deepEqual(recovered.startupReport?.rolledForwardBatches, ['batch-torn']);
      assert.equal(recovered.getTicket(ticket1)?.status, 'succeeded');
      assert.equal(recovered.getTicket(ticket2)?.status, 'succeeded');
      const r1 = await recovered.invoke({ tenant: TENANT, method: METHOD, idempotencyKey: 'torn-1', body: BODY });
      const r2 = await recovered.invoke({ tenant: TENANT, method: METHOD, idempotencyKey: 'torn-2', body: BODY });
      assert.deepEqual(r1.outcome, { type: 'success', value: 'one' });
      assert.deepEqual(r2.outcome, { type: 'success', value: 'two' });
    } finally {
      recovered.close();
    }
  } finally {
    gateway.close();
  }
});

// ---------------------------------------------------------------------------
// Crash recovery: die after the first ticket of the batch is written.
// ---------------------------------------------------------------------------

async function seedIndeterminateTicketsOnDisk(
  keys: string[],
  dir: string,
  effectFile: string,
): Promise<{ proc: ServerProc; client: GatewayClient }> {
  const proc = await startServer({
    stateDir: join(dir, 'state'),
    workDir: join(dir, 'work-seed'),
    effectFile,
    // fail before any effect: the ticket is indeterminate, no effect is written.
    adapterConfig: { failMode: 'before_effect' },
  });
  const client = await proc.newClient();
  for (const key of keys) {
    await assert.rejects(
      () => client.invoke({ tenant: TENANT, method: METHOD, idempotencyKey: key, body: BODY }),
      (err: { code?: string }) => err.code === 'INDETERMINATE',
    );
  }
  await proc.killHard();
  return { proc, client };
}

test('a crash after the first batch ticket write is rolled forward on restart', async () => {
  const dir = makeTempDir('batch-crash');
  const effectFile = join(dir, 'effects.jsonl');

  await seedIndeterminateTicketsOnDisk(['crash-ran', 'crash-not-ran'], dir, effectFile);

  // Recover into a clean process to learn the ticket ids (no batch yet).
  const discovered = await startServer({
    stateDir: join(dir, 'state'),
    workDir: join(dir, 'work-discover'),
    effectFile,
  });
  const dc = await discovered.newClient();
  const viewRan = await dc.inspect({ tenant: TENANT, method: METHOD, idempotencyKey: 'crash-ran' });
  const viewNotRan = await dc.inspect({ tenant: TENANT, method: METHOD, idempotencyKey: 'crash-not-ran' });
  assert.ok(!('absent' in viewRan) && !('absent' in viewNotRan));
  const ticketRan = viewRan.tickets[0]!.ticketId;
  const ticketNotRan = viewNotRan.tickets[0]!.ticketId;
  assert.equal(viewRan.tickets[0]!.status, 'indeterminate');
  assert.equal(viewNotRan.tickets[0]!.status, 'indeterminate');
  await discovered.stop();

  const batchEntries = [
    { ticketId: ticketRan, proof: completed('crash-proof-ran', { decided: 'ran' }) },
    { ticketId: ticketNotRan, proof: { kind: 'not_executed' as const, proofId: 'crash-proof-not-ran' } },
  ];

  // Fault boundary: write #1 is the batch journal, then for the first entry
  // attestation (#2), proof (#3), ticket (#4). Crash before write #5: the
  // first ticket is fully written, the second entry has not started.
  const crashing = await startServer({
    stateDir: join(dir, 'state'),
    workDir: join(dir, 'work-crash'),
    effectFile,
    faultAfterWrites: 4,
  });
  const cc = await crashing.newClient();
  await cc.reconcileBatch({ batchId: 'batch-crash', entries: batchEntries }).catch(() => {});
  assert.equal(await crashing.waitExit(), 87, `expected the fault-injection exit\n${crashing.logs()}`);

  // On-disk, mid-batch: the first ticket already reflects the decision, the
  // second does not. This is the torn state recovery must repair.
  const keyHashRan = (viewRan as { keyHash: string }).keyHash;
  const keyHashNotRan = (viewNotRan as { keyHash: string }).keyHash;
  assert.equal(readTicketFile(join(dir, 'state'), ticketRan, keyHashRan).status, 'succeeded');
  assert.equal(readTicketFile(join(dir, 'state'), ticketNotRan, keyHashNotRan).status, 'indeterminate');

  // Restart: recovery rolls the pending journal forward before serving.
  const recovered = await startServer({
    stateDir: join(dir, 'state'),
    workDir: join(dir, 'work-recovered'),
    effectFile,
  });
  try {
    const rc = await recovered.newClient();
    const status = (await rc.status()) as { startupReport: { rolledForwardBatches: string[] } };
    assert.deepEqual(status.startupReport.rolledForwardBatches, ['batch-crash']);

    // Both tickets now reflect the same batch decision.
    const afterRan = await rc.inspect({ tenant: TENANT, method: METHOD, idempotencyKey: 'crash-ran' });
    const afterNotRan = await rc.inspect({ tenant: TENANT, method: METHOD, idempotencyKey: 'crash-not-ran' });
    assert.ok(!('absent' in afterRan) && !('absent' in afterNotRan));
    assert.equal(afterRan.tickets[0]!.status, 'succeeded');
    assert.equal(afterNotRan.tickets[0]!.status, 'not_executed');

    // No per-ticket execution happened during recovery.
    assert.equal(countEffects(effectFile), 0, 'recovery never executes');

    // Only the not_executed ticket can enter the normal retry path.
    const replay = await rc.invoke({ tenant: TENANT, method: METHOD, idempotencyKey: 'crash-ran', body: BODY });
    assert.equal(replay.ticketId, ticketRan);
    assert.deepEqual(replay.outcome, { type: 'success', value: { decided: 'ran' } });

    const retry = await rc.invoke({ tenant: TENANT, method: METHOD, idempotencyKey: 'crash-not-ran', body: BODY });
    assert.notEqual(retry.ticketId, ticketNotRan, 'not_executed ticket unlocks a fresh ticket');
    assert.equal(retry.outcome.type, 'success');
    assert.equal(countEffects(effectFile), 1, 'only the retried ticket executes, exactly once');

    // The batch stays queryable as one applied decision and replays cleanly.
    const replayBatch = await rc.reconcileBatch({ batchId: 'batch-crash', entries: batchEntries });
    assert.equal(replayBatch.replayed, true);
    assert.equal(countEffects(effectFile), 1);
  } finally {
    await recovered.stop();
  }
});

test('the durable batch journal is written before any ticket changes', async () => {
  const dir = makeTempDir('batch-journal-first');
  const gateway = new IdempotencyGateway({
    stateDirectory: join(dir, 'state'),
    adapter: { async execute() { throw new Error('unknown'); } },
  });
  try {
    await gateway
      .invoke({ tenant: TENANT, method: METHOD, idempotencyKey: 'j1', body: BODY })
      .catch(() => {});
    await gateway
      .invoke({ tenant: TENANT, method: METHOD, idempotencyKey: 'j2', body: BODY })
      .catch(() => {});
    const view1 = gateway.inspectKey({ tenant: TENANT, method: METHOD, idempotencyKey: 'j1' });
    const view2 = gateway.inspectKey({ tenant: TENANT, method: METHOD, idempotencyKey: 'j2' });
    assert.ok(view1 && view2);

    gateway.reconcileBatch({
      batchId: 'journal-batch',
      entries: [
        { ticketId: view1.tickets[0]!.ticketId, proof: { kind: 'not_executed', proofId: 'j-proof-1' } },
        { ticketId: view2.tickets[0]!.ticketId, proof: { kind: 'not_executed', proofId: 'j-proof-2' } },
      ],
    });

    const batchFiles = readdirSync(join(gateway.store.directory, 'batches')).filter((n) => n.endsWith('.json'));
    assert.equal(batchFiles.length, 1);
    const rawRecord = await import('node:fs').then((fs) =>
      fs.readFileSync(join(gateway.store.directory, 'batches', batchFiles[0]!), 'utf8'),
    );
    const record = JSON.parse(rawRecord) as { status: string; entries: unknown[] };
    assert.equal(record.status, 'applied');
    assert.equal(record.entries.length, 2);
  } finally {
    gateway.close();
  }
});
