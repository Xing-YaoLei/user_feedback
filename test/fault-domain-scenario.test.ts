import { test } from 'node:test';
import assert from 'node:assert/strict';
import { VirtualClock } from '../src/clock.ts';
import { InMemoryTransport } from '../src/transport.ts';
import { MembershipNode } from '../src/node.ts';
import { selectHelpersByFaultDomain } from '../src/membership.ts';
import { baseConfig } from './helpers.ts';
import type { Message, Selectors } from '../src/types.ts';

/**
 * A selector whose direct target is pinned to `T` and whose helper pick is
 * scripted per round. Every forced pick is cross-checked against the same
 * domain rule the production selector applies, so the scenario cannot drift
 * from the behaviour under test.
 */
function pinnedSelector(script: string[][]): Selectors & { picks: string[][] } {
  const picks: string[][] = [];
  let round = 0;
  let digestCursor = 0;
  return {
    picks,
    pickTarget: (candidates) => (candidates.includes('T') ? 'T' : candidates[0]),
    pickHelpers: (candidates, targetId, n, domainOf) => {
      const legal = selectHelpersByFaultDomain(candidates, targetId, n, domainOf);
      const forced = script[Math.min(round, script.length - 1)] ?? legal;
      round++;
      picks.push([...forced]);
      assert.deepEqual(forced, legal, 'pinned helpers must satisfy the domain rule');
      return forced;
    },
    pickDigestPeer: (candidates) => {
      if (candidates.length === 0) return undefined;
      const pick = candidates[digestCursor % candidates.length]!;
      digestCursor++;
      return pick;
    },
  };
}

function deliver(transport: InMemoryTransport, msg: Message, to: string): void {
  (transport as unknown as { deliver: (m: Message, t: string) => void }).deliver(msg, to);
}

function indirectStarts(node: MembershipNode): { at: number; detail: Record<string, unknown> }[] {
  return node
    .getAuditLog()
    .filter((e) => e.event === 'probe-indirect-start')
    .map((e) => ({ at: e.at, detail: e.detail }));
}

function apply(node: MembershipNode, updates: unknown[]): void {
  (node as unknown as { applyIncomingUpdates: (u: unknown[], s: string) => unknown })
    .applyIncomingUpdates(updates, 'gossip');
}

test('fault-domain round selection, helper domain change + restart, and crossed acks', () => {
  const clock = new VirtualClock();
  const transport = new InMemoryTransport(clock);
  // B and C share rack-1 with target T; D is rack-2 and E is rack-3.
  const selectors = pinnedSelector([
    ['D', 'E'], // round #1: cross-rack helpers
    ['E', 'B'], // round #2: D moved into rack-1, so the top-up reaches B
  ]);
  const x = new MembershipNode(
    baseConfig('X', selectors, {
      bootstrapPeers: ['B', 'C', 'D', 'E', 'T'],
      indirectHelpers: 2,
      probeInterval: 100,
      directTimeout: 20,
      indirectTimeout: 200, // long enough that round #1 never times out under us
      faultDomain: 'x-rack',
    }),
    clock,
    transport,
  );

  apply(x, [
    { id: 'B', incarnation: 1, seq: 0, state: 'alive', faultDomain: 'rack-1' },
    { id: 'C', incarnation: 1, seq: 0, state: 'alive', faultDomain: 'rack-1' },
    { id: 'D', incarnation: 1, seq: 0, state: 'alive', faultDomain: 'rack-2' },
    { id: 'E', incarnation: 1, seq: 0, state: 'alive', faultDomain: 'rack-3' },
    { id: 'T', incarnation: 1, seq: 0, state: 'alive', faultDomain: 'rack-1' },
  ]);

  // ---- Round #1 begins at t=100 (direct phase; candidate snapshot captured).
  clock.advance(100);
  assert.equal(indirectStarts(x).length, 0, 'round #1 is still in its direct phase');

  // While round #1 is in flight: D changes rack and restarts under the same id.
  apply(x, [{ id: 'D', incarnation: 1, seq: 0, state: 'alive', faultDomain: 'rack-1' }]);
  apply(x, [{ id: 'D', incarnation: 2, seq: 0, state: 'alive', faultDomain: 'rack-1' }]);

  // Direct timeout (t=120) escalates round #1 to its indirect phase.
  clock.advance(20);
  const roundA = indirectStarts(x)[0]!;
  assert.equal(roundA.detail.round, 1);
  assert.equal(roundA.detail.target, 'T');
  assert.deepEqual(roundA.detail.helpers, ['D', 'E'], 'round #1 uses its initiation snapshot');
  assert.deepEqual(roundA.detail.helperDomains, ['rack-2', 'rack-3'], 'D was still rack-2 at start');

  // Keep round #1's genuine acks un-delivered for now.
  const a1: Extract<Message, { kind: 'indirect-ack' }> = {
    kind: 'indirect-ack', from: 'D', helper: 'D', target: 'T', round: 1,
    incarnation: 1, seq: 0, subRound: 1, helperDomain: 'rack-2', success: true, updates: [], digest: [],
  };
  const a2: Extract<Message, { kind: 'indirect-ack' }> = {
    kind: 'indirect-ack', from: 'E', helper: 'E', target: 'T', round: 1,
    incarnation: 1, seq: 0, subRound: 2, helperDomain: 'rack-3', success: true, updates: [], digest: [],
  };

  // ---- Round #2 begins at t=200 and escalates at t=220.
  clock.advance(100); // t=220: round #2 direct timeout -> indirect phase
  const starts = indirectStarts(x);
  const roundB = starts.find((s) => s.detail.round === 2);
  assert.ok(roundB, 'round #2 must have entered its indirect phase');
  assert.equal(roundB!.detail.target, 'T');
  assert.deepEqual(roundB!.detail.helpers, ['E', 'B'], 'round #2 reflects D moving into the target rack');
  assert.deepEqual(roundB!.detail.helperDomains, ['rack-3', 'rack-1']);
  assert.equal(roundB!.detail.incarnation, 1);

  // ---- Crossed acks: round #2's ack arrives BEFORE round #1's late acks.
  const b1: Extract<Message, { kind: 'indirect-ack' }> = {
    kind: 'indirect-ack', from: 'E', helper: 'E', target: 'T', round: 2,
    incarnation: 1, seq: 0, subRound: 1, helperDomain: 'rack-3', success: true, updates: [], digest: [],
  };
  transport.send(b1, 'X');
  clock.advance(5);

  let success = x.getAuditLog().filter((e) => e.event === 'probe-success');
  assert.equal(success.length, 1, 'round #2 completes on its own ack');
  assert.equal(success[0]!.detail.round, 2);
  assert.equal(success[0]!.detail.via, 'indirect:E');

  // Round #1's genuine (now late) acks arrive; they must NOT advance or roll
  // back round #2's already-completed decision.
  deliver(transport, a1, 'X');
  deliver(transport, a2, 'X');
  clock.advance(5);
  success = x.getAuditLog().filter((e) => e.event === 'probe-success');
  assert.equal(success.length, 1, 'late round #1 acks cannot complete a new round');
  assert.ok(
    x.getAuditLog().some((e) => e.event === 'stale-indirect-ack-ignored' && e.detail.round === 1),
    'crossed late acks are audited as stale',
  );

  // No suspicion: both rounds ended in a healthy probe-success.
  assert.ok(!x.getAuditLog().some((e) => e.event === 'suspicion-raised'));
  // The live view holds D's newer identity and affiliation.
  assert.equal(x.getEntry('D')!.incarnation, 2);
  assert.equal(x.getMemberFaultDomain('D'), 'rack-1');

  x.close();
});
