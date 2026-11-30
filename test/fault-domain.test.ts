import { test } from 'node:test';
import assert from 'node:assert/strict';
import { VirtualClock } from '../src/clock.ts';
import { InMemoryTransport } from '../src/transport.ts';
import { MembershipNode, createFaultDomainSelectors } from '../src/node.ts';
import { mergeUpdate, selectHelpersByFaultDomain } from '../src/membership.ts';
import { advance, baseConfig } from './helpers.ts';
import type { MemberUpdate, Selectors } from '../src/types.ts';

function upd(partial: Partial<MemberUpdate> & { id: string }): MemberUpdate {
  return { incarnation: 1, seq: 0, state: 'alive', ...partial };
}

const domains =
  (table: Record<string, string | undefined>) =>
  (id: string): string | undefined =>
    table[id];

// ---------------------------------------------------------------------------
// Pure helper-selection rules
// ---------------------------------------------------------------------------

test('helper selection takes one helper per non-target domain, then tops up', () => {
  const domainOf = domains({ T: 'r1', A: 'r1', B: 'r2', C: 'r2', D: 'r3' });
  const candidates = ['A', 'B', 'C', 'D', 'T'];

  // One helper per other domain (r2, r3) before same-domain (r1) peers.
  assert.deepEqual(selectHelpersByFaultDomain(candidates, 'T', 2, domainOf), ['B', 'D']);
  // A third slot tops up from the remaining candidates (C before same-domain A).
  assert.deepEqual(selectHelpersByFaultDomain(candidates, 'T', 3, domainOf), ['B', 'D', 'C']);
  // The fourth slot finally reaches the target's own domain.
  assert.deepEqual(selectHelpersByFaultDomain(candidates, 'T', 4, domainOf), ['B', 'D', 'C', 'A']);
});

test('helper selection never picks the target and never repeats a helper', () => {
  const domainOf = domains({ T: 'r1', A: 'r1', B: 'r2', C: 'r3' });
  const picked = selectHelpersByFaultDomain(['T', 'A', 'B', 'C'], 'T', 10, domainOf);
  assert.equal(new Set(picked).size, picked.length, 'helpers must be distinct');
  assert.ok(!picked.includes('T'), 'the probed target cannot be its own helper');
  assert.deepEqual(picked, ['B', 'C', 'A']);
});

test('helper selection respects n=0 and an empty candidate pool', () => {
  assert.deepEqual(selectHelpersByFaultDomain(['A', 'B'], 'T', 0, domains({ B: 'r2' })), []);
  assert.deepEqual(selectHelpersByFaultDomain(['T'], 'T', 3, domains({ T: 'r1' })), []);
});

test('helper selection is deterministic for identical inputs', () => {
  const domainOf = domains({ T: 'r1', A: 'r2', B: 'r2', C: 'r3', D: 'r4' });
  const candidates = ['A', 'B', 'C', 'D', 'T'];
  const first = selectHelpersByFaultDomain(candidates, 'T', 3, domainOf);
  const second = selectHelpersByFaultDomain(candidates, 'T', 3, domainOf);
  assert.deepEqual(first, second);
  assert.deepEqual(first, ['A', 'C', 'D']);
});

test('domain-less candidates fill leftover slots without displacing known domains', () => {
  // Known other-domain peers are guaranteed a slot; unknown-domain peers only
  // fill what remains, and same-target-domain peers come last.
  const domainOf = domains({ T: 'r1', A: undefined, B: 'r2', C: 'r1', D: 'r3' });
  const candidates = ['A', 'B', 'C', 'D', 'T'];
  assert.deepEqual(selectHelpersByFaultDomain(candidates, 'T', 2, domainOf), ['B', 'D']);
  assert.deepEqual(selectHelpersByFaultDomain(candidates, 'T', 3, domainOf), ['B', 'D', 'A']);
  assert.deepEqual(selectHelpersByFaultDomain(candidates, 'T', 4, domainOf), ['B', 'D', 'A', 'C']);

  // With no domains known at all, every slot is a plain ordered top-up.
  const noDomains = domains({ T: 'r1' });
  assert.deepEqual(selectHelpersByFaultDomain(['A', 'B', 'C'], 'T', 3, noDomains), ['A', 'B', 'C']);
});

// ---------------------------------------------------------------------------
// Fault domains are metadata: they never reorder identities
// ---------------------------------------------------------------------------

test('a same-identity fault-domain refresh is accepted without touching identity', () => {
  const view = new Map<string, MemberUpdate>();
  mergeUpdate(view, upd({ id: 'b', faultDomain: 'r2' }));
  const d = mergeUpdate(view, upd({ id: 'b', faultDomain: 'r3' }));
  assert.equal(d.accepted, true);
  assert.equal(d.reason, 'fault-domain-updated');
  assert.deepEqual(
    { incarnation: view.get('b')!.incarnation, seq: view.get('b')!.seq, state: view.get('b')!.state },
    { incarnation: 1, seq: 0, state: 'alive' },
  );
  assert.equal(view.get('b')!.faultDomain, 'r3');
});

test('an explicit clearing of a fault domain is accepted; repeating it is a no-op', () => {
  const view = new Map<string, MemberUpdate>();
  mergeUpdate(view, upd({ id: 'b', faultDomain: 'r2' }));
  const cleared = mergeUpdate(view, upd({ id: 'b', faultDomain: undefined }));
  assert.equal(cleared.accepted, true);
  assert.equal(cleared.reason, 'fault-domain-updated');
  assert.equal('faultDomain' in view.get('b')!, false);

  const repeated = mergeUpdate(view, upd({ id: 'b', faultDomain: undefined }));
  assert.equal(repeated.accepted, false);
  assert.equal(repeated.reason, 'duplicate-noop');
});

test('a newer identity without a domain keeps the known domain for that stable id', () => {
  const view = new Map<string, MemberUpdate>();
  mergeUpdate(view, upd({ id: 'b', faultDomain: 'r2' }));
  // Same-id restart carries no faultDomain key: identity moves, domain is kept.
  const restarted = mergeUpdate(view, upd({ id: 'b', incarnation: 2 }));
  assert.equal(restarted.accepted, true);
  assert.equal(restarted.reason, 'incarnation-override');
  assert.equal(view.get('b')!.incarnation, 2);
  assert.equal(view.get('b')!.faultDomain, 'r2');

  // An older-incarnation record with a different domain cannot rewrite it.
  const stale = mergeUpdate(view, upd({ id: 'b', incarnation: 1, faultDomain: 'r9' }));
  assert.equal(stale.accepted, false);
  assert.equal(view.get('b')!.faultDomain, 'r2');
});

// ---------------------------------------------------------------------------
// Round snapshot: an in-flight round keeps the domains captured at initiation
// ---------------------------------------------------------------------------

function forcedTargetDomainSelectors(target: string): Selectors {
  let digestCursor = 0;
  return {
    pickTarget: () => target,
    pickHelpers: (candidates, targetId, n, domainOf) =>
      selectHelpersByFaultDomain(candidates, targetId, n, domainOf),
    pickDigestPeer: (candidates) => {
      if (candidates.length === 0) return undefined;
      const pick = candidates[digestCursor % candidates.length]!;
      digestCursor++;
      return pick;
    },
  };
}

function makeSeededNode(seed: boolean): { node: MembershipNode; clock: VirtualClock } {
  const clock = new VirtualClock();
  const transport = new InMemoryTransport(clock);
  const node = new MembershipNode(
    baseConfig('X', forcedTargetDomainSelectors('T'), {
      bootstrapPeers: ['A', 'B', 'C', 'D', 'T'],
      indirectHelpers: 2,
      probeInterval: 100,
      directTimeout: 20,
      indirectTimeout: 60,
    }),
    clock,
    transport,
  );
  const seedRecords: MemberUpdate[] = [
    upd({ id: 'A', faultDomain: 'r1' }),
    upd({ id: 'B', faultDomain: 'r2' }),
    upd({ id: 'C', faultDomain: 'r2' }),
    upd({ id: 'D', faultDomain: 'r3' }),
    upd({ id: 'T', faultDomain: 'r1' }),
  ];
  (node as unknown as { applyIncomingUpdates: (u: MemberUpdate[], s: string) => unknown })
    .applyIncomingUpdates(seedRecords, 'seed');
  if (seed) {
    // Begin the round (snapshot is taken here), THEN fast-forward D's domain.
    advance(clock, 100);
    (node as unknown as { applyIncomingUpdates: (u: MemberUpdate[], s: string) => unknown })
      .applyIncomingUpdates([upd({ id: 'D', faultDomain: 'r1' })], 'fast-gossip');
    advance(clock, 25); // direct timeout -> indirect phase
  }
  return { node, clock };
}

test('an in-flight round selects helpers from the domains captured at initiation', () => {
  const { node } = makeSeededNode(true);
  const starts = node.getAuditLog().filter((e) => e.event === 'probe-indirect-start');
  assert.equal(starts.length, 1);
  const detail = starts[0]!.detail;
  // D was r3 when the round began; the later r1 refresh must NOT reshape it.
  assert.deepEqual(detail.helpers, ['B', 'D']);
  assert.deepEqual(detail.helperDomains, ['r2', 'r3']);
  // ...yet the live view already reflects the newer affiliation.
  assert.equal(node.getMemberFaultDomain('D'), 'r1');
  node.close();
});

test('identical initial state and probe order reproduce identical helper picks', () => {
  const parallel = [makeSeededNode(true), makeSeededNode(true)];
  const sequences = parallel.map(({ node }) =>
    node.getAuditLog().filter((e) => e.event === 'probe-indirect-start').map((e) => e.detail.helpers),
  );
  assert.deepEqual(sequences[0], sequences[1]);
  assert.deepEqual(sequences[0], [['B', 'D']]);
  for (const { node } of parallel) node.close();
});

// ---------------------------------------------------------------------------
// Acks are keyed by (round, target identity, helper affiliation at probe time)
// ---------------------------------------------------------------------------

function makeArmedProbeNode(): {
  node: MembershipNode;
  clock: VirtualClock;
  transport: InMemoryTransport;
  round: number;
} {
  const clock = new VirtualClock();
  const transport = new InMemoryTransport(clock);
  const node = new MembershipNode(
    baseConfig('X', forcedTargetDomainSelectors('T'), {
      bootstrapPeers: ['A', 'B', 'C', 'D', 'T'],
      indirectHelpers: 2,
      probeInterval: 100,
      directTimeout: 20,
      indirectTimeout: 500,
    }),
    clock,
    transport,
  );
  (node as unknown as { applyIncomingUpdates: (u: MemberUpdate[], s: string) => unknown })
    .applyIncomingUpdates(
      [
        upd({ id: 'A', faultDomain: 'r1' }),
        upd({ id: 'B', faultDomain: 'r2' }),
        upd({ id: 'C', faultDomain: 'r2' }),
        upd({ id: 'D', faultDomain: 'r3' }),
        upd({ id: 'T', faultDomain: 'r1' }),
      ],
      'seed',
    );
  advance(clock, 120); // round #1 indirect phase; helpers B (r2), D (r3)
  return { node, clock, transport, round: 1 };
}

function pushAck(
  node: MembershipNode,
  ack: Record<string, unknown>,
  transport: InMemoryTransport,
): void {
  (transport as unknown as { deliver: (m: unknown, t: string) => void }).deliver(
    { updates: [], digest: [], ...ack },
    node.id,
  );
}

test('an ack echoing a different helper domain is ignored', () => {
  const { node, clock, transport } = makeArmedProbeNode();
  const start = node
    .getAuditLog()
    .find((e) => e.event === 'probe-indirect-start' && e.detail.round === 1)!;
  assert.deepEqual(start.detail.helpers, ['B', 'D']);

  // B answers but echoes rack r3 — the affiliation it was NOT picked under.
  pushAck(
    node,
    {
      kind: 'indirect-ack', from: 'B', helper: 'B', target: 'T', round: 1,
      incarnation: 1, seq: 0, subRound: 1, helperDomain: 'r3', success: true,
    },
    transport,
  );
  advance(clock, 1);
  assert.ok(
    node.getAuditLog().some(
      (e) => e.event === 'helper-domain-mismatch-ignored' && e.detail.helper === 'B',
    ),
    'a mismatched helper affiliation must be rejected',
  );
  assert.equal(
    node.getAuditLog().filter((e) => e.event === 'probe-success').length,
    0,
    'the mismatched ack must not complete the round',
  );

  // The same helper answering under its assigned affiliation does complete it.
  pushAck(
    node,
    {
      kind: 'indirect-ack', from: 'B', helper: 'B', target: 'T', round: 1,
      incarnation: 1, seq: 0, subRound: 1, helperDomain: 'r2', success: true,
    },
    transport,
  );
  advance(clock, 1);
  assert.equal(node.getAuditLog().filter((e) => e.event === 'probe-success').length, 1);
  node.close();
});

test('an ack from a node that was not a helper for the round is ignored', () => {
  const { node } = makeArmedProbeNode();
  const deliverMsg = (node as unknown as { handleMessage: (m: unknown) => void }).handleMessage.bind(node);
  deliverMsg({
    kind: 'indirect-ack', from: 'A', helper: 'A', target: 'T', round: 1,
    incarnation: 1, seq: 0, subRound: 9, helperDomain: 'r1', success: true,
    updates: [], digest: [],
  });
  assert.ok(
    node.getAuditLog().some(
      (e) => e.event === 'stale-indirect-ack-ignored' && e.detail.helper === 'A',
    ),
  );
  assert.equal(node.getAuditLog().filter((e) => e.event === 'probe-success').length, 0);
  node.close();
});

test('a same-identity, same-round ack from an older target identity is ignored', () => {
  const { node } = makeArmedProbeNode();
  const deliverMsg = (node as unknown as { handleMessage: (m: unknown) => void }).handleMessage.bind(node);
  // Same round + helper + affiliation, but the answered identity is older than
  // the probed snapshot (incarnation 0 / seq 0 while T is at incarnation 1).
  deliverMsg({
    kind: 'indirect-ack', from: 'B', helper: 'B', target: 'T', round: 1,
    incarnation: 0, seq: 0, subRound: 1, helperDomain: 'r2', success: true,
    updates: [], digest: [],
  });
  assert.ok(node.getAuditLog().some((e) => e.event === 'stale-indirect-ack-ignored'));
  assert.equal(node.getAuditLog().filter((e) => e.event === 'probe-success').length, 0);
  node.close();
});

test('a fault-domain-only update is repaired through digest scan and gap reply', () => {
  // Standalone node with a known B (no probing needed) so the identities the
  // digest announces are exactly the ones already stored.
  const clock = new VirtualClock();
  const transport = new InMemoryTransport(clock);
  const node = new MembershipNode(
    baseConfig('X', forcedTargetDomainSelectors('T'), {
      bootstrapPeers: ['B'],
      faultDomain: 'x-rack',
    }),
    clock,
    transport,
  );
  (node as unknown as { applyIncomingUpdates: (u: MemberUpdate[], s: string) => unknown })
    .applyIncomingUpdates([upd({ id: 'B', faultDomain: 'r2' })], 'seed');
  const entry = node.getEntry('B')!;
  assert.equal(entry.faultDomain, 'r2');

  // A peer's digest announces the SAME identity for B but a newer affiliation.
  const scan = (
    node as unknown as { scanDigest: (d: readonly MemberUpdate[], source: string) => number }
  ).scanDigest.bind(node);
  const ingested = scan(
    [{ id: 'B', incarnation: entry.incarnation, seq: entry.seq, state: 'alive', faultDomain: 'r5' }],
    'peer-digest',
  );
  assert.equal(ingested, 1, 'a same-identity domain refresh must be ingested');
  assert.equal(node.getMemberFaultDomain('B'), 'r5');
  const after = node.getEntry('B')!;
  assert.deepEqual(
    { incarnation: after.incarnation, seq: after.seq, state: after.state },
    { incarnation: entry.incarnation, seq: entry.seq, state: 'alive' },
  );

  // A peer still holding the old affiliation must receive the refresh in the
  // full-gap digest reply.
  const original = transport.send.bind(transport);
  const sent: MemberUpdate[] = [];
  (transport as unknown as { send: (m: Message, to: string) => unknown }).send = (
    m: Message,
    to: string,
  ) => {
    if (m.kind === 'digest-sync') sent.push(...m.updates);
    return original(m, to);
  };
  (
    node as unknown as {
      replyWithFullGaps: (peer: string, digest: readonly MemberUpdate[]) => void;
    }
  ).replyWithFullGaps('peer', [
    { id: 'B', incarnation: entry.incarnation, seq: entry.seq, state: 'alive', faultDomain: 'r2' },
  ]);
  const bGap = sent.find((u) => u.id === 'B');
  assert.ok(bGap, 'the newer domain must be included in the digest repair');
  assert.equal(bGap!.faultDomain, 'r5');
  node.close();
});

test('setFaultDomain gossips a metadata update that peers apply without changing identity', () => {
  const clock = new VirtualClock();
  const transport = new InMemoryTransport(clock);
  const x = new MembershipNode(
    baseConfig('X', createFaultDomainSelectors(), { bootstrapPeers: ['B'], faultDomain: 'r9' }),
    clock,
    transport,
  );
  const b = new MembershipNode(
    baseConfig('B', createFaultDomainSelectors(), { bootstrapPeers: ['X'], faultDomain: 'r2' }),
    clock,
    transport,
  );

  advance(clock, 300);
  assert.equal(x.getMemberFaultDomain('B'), 'r2');
  const before = x.getEntry('B')!;

  b.setFaultDomain('r3');
  advance(clock, 300);
  const after = x.getEntry('B')!;
  assert.equal(after.faultDomain, 'r3');
  assert.equal(after.incarnation, before.incarnation);
  assert.equal(after.seq, before.seq);
  assert.equal(after.state, 'alive');
  assert.ok(b.getAuditLog().some((e) => e.event === 'fault-domain-updated'));

  // A restart preserves the node's own fault domain and rides the new identity.
  b.restart(2);
  advance(clock, 400);
  const restarted = x.getEntry('B')!;
  assert.equal(restarted.incarnation, 2);
  assert.equal(restarted.state, 'alive');
  assert.equal(restarted.faultDomain, 'r3');

  x.close();
  b.close();
});
