import { test } from 'node:test';
import assert from 'node:assert/strict';
import { VirtualClock } from '../src/clock.ts';
import { InMemoryTransport } from '../src/transport.ts';
import { MembershipNode } from '../src/node.ts';
import { selectHelpersByFaultDomain } from '../src/membership.ts';
import { advance, baseConfig } from './helpers.ts';
import type { Selectors } from '../src/types.ts';

/** Forced direct target T; all other choices are the deterministic defaults. */
function targetT(): Selectors {
  let digestCursor = 0;
  return {
    pickTarget: (candidates) => (candidates.includes('T') ? 'T' : candidates[0]),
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

function helpersOf(node: MembershipNode, round: number): string[] {
  const start = node
    .getAuditLog()
    .find((e) => e.event === 'probe-indirect-start' && e.detail.round === round);
  assert.ok(start, `round ${round} must have reached the indirect phase`);
  return start!.detail.helpers as string[];
}

test('end-to-end: helper domain change + real restart reshapes the next round; acks stay round-bound', () => {
  const clock = new VirtualClock();
  const transport = new InMemoryTransport(clock);
  const ids = ['X', 'B', 'C', 'D', 'E', 'T'];
  const rack: Record<string, string> = {
    X: 'rack-x',
    B: 'rack-1',
    C: 'rack-1',
    D: 'rack-2',
    E: 'rack-3',
    T: 'rack-1',
  };
  const nodes = new Map<string, MembershipNode>();
  for (const id of ids) {
    nodes.set(
      id,
      new MembershipNode(
        baseConfig(id, targetT(), {
          bootstrapPeers: ids.filter((p) => p !== id),
          indirectHelpers: 2,
          probeInterval: 100,
          directTimeout: 20,
          indirectTimeout: 200,
          suspectTimeout: 500,
          digestInterval: 120,
          faultDomain: rack[id],
        }),
        clock,
        transport,
      ),
    );
  }

  const x = nodes.get('X')!;
  const d = nodes.get('D')!;

  // Converge identities + fault domains across the cluster.
  advance(clock, 500);
  for (const id of ids) {
    assert.equal(x.getMemberFaultDomain(id), rack[id], `X should learn ${id}'s rack`);
  }

  // Break only X -> T direct traffic; helpers can still reach T, and T can
  // still reach X, so no side is ever suspected.
  transport.setLink('X', 'T', 'down');

  // ---- Round #1: X probes T; direct fails; cross-rack helpers D (rack-2) + E (rack-3).
  advance(clock, 120); // one probe period + direct timeout
  const firstRounds = x
    .getAuditLog()
    .filter((e) => e.event === 'probe-indirect-start')
    .map((e) => e.detail.round as number);
  const roundA = firstRounds[0]!;
  assert.deepEqual(helpersOf(x, roundA), ['D', 'E'], 'round #1 must use cross-rack helpers');
  advance(clock, 40);
  assert.ok(
    x.getAuditLog().some((e) => e.event === 'probe-success' && e.detail.round === roundA),
    'round #1 must succeed through the real helpers',
  );

  // ---- While probing continues: D moves into rack-1 and restarts for real.
  const restartAt = clock.now();
  d.setFaultDomain('rack-1');
  d.restart(2);

  // Let gossip + digest deliver D's new affiliation to X.
  advance(clock, 400);
  assert.equal(x.getEntry('D')!.incarnation, 2, 'X must learn D restarted');
  assert.equal(x.getMemberFaultDomain('D'), 'rack-1', 'X must learn D moved to rack-1');

  // ---- Next round after the restart: same-domain D is no longer preferred;
  // the helper set becomes E (other rack) plus a top-up B from the target rack.
  const roundAfter = x
    .getAuditLog()
    .filter(
      (e) => e.event === 'probe-indirect-start' && (e.at as number) > restartAt,
    )
    .map((e) => ({ round: e.detail.round as number, helpers: e.detail.helpers as string[] }));
  assert.ok(roundAfter.length > 0, 'X must keep probing after the restart');
  const changed = roundAfter.find((r) => r.helpers.includes('B'));
  assert.ok(changed, 'a later round must reflect D having joined the target rack');
  assert.deepEqual(changed!.helpers, ['E', 'B']);
  assert.deepEqual(helpersOf(x, changed!.round), ['E', 'B']);
  // D is alive throughout and never punished for the restart.
  assert.equal(x.getEntry('D')!.state, 'alive');
  assert.ok(!x.getAuditLog().some((e) => e.event === 'death-confirmed' && e.detail.member === 'D'));

  // ---- Crossed acks: replay an old round's acks; they must not complete new rounds.
  const successesBefore = x.getAuditLog().filter((e) => e.event === 'probe-success').length;
  const late = {
    kind: 'indirect-ack' as const,
    from: 'D',
    helper: 'D',
    target: 'T',
    round: roundA,
    incarnation: 1,
    seq: 0,
    subRound: 1,
    helperDomain: 'rack-2',
    success: true,
    updates: [],
    digest: [],
  };
  (x as unknown as { handleMessage: (m: unknown) => void }).handleMessage(late);
  assert.equal(
    x.getAuditLog().filter((e) => e.event === 'probe-success').length,
    successesBefore,
    'a stale round ack cannot complete a newer round',
  );
  assert.ok(
    x.getAuditLog().some(
      (e) => e.event === 'stale-indirect-ack-ignored' && e.detail.round === roundA,
    ),
  );

  for (const n of nodes.values()) n.close();
});
