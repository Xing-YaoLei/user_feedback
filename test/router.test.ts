import test from 'node:test';
import assert from 'node:assert/strict';

import { MqttRouter } from '../src/router.ts';
import { matchFilter, isValidFilter, parseSharedFilter, isSharedSubscriptionFilter } from '../src/match.ts';
import type {
  AdvanceTimeInput,
  PublishInput,
  RouterInput,
  SharedMemberUpdateInput,
  SubscribeInput,
  UnsubscribeInput,
} from '../src/types.ts';

const enc = (s: string) => new TextEncoder().encode(s);
const dec = (u: Uint8Array) => new TextDecoder().decode(u);

const pub = (
  topic: string,
  payload: string,
  opts: Partial<Omit<PublishInput, 'type' | 'topic' | 'payload'>> = {},
): PublishInput => ({ type: 'publish', topic, payload: enc(payload), qos: 0, retain: false, ...opts });

const sub = (
  clientId: string,
  filter: string,
  opts: Partial<Omit<SubscribeInput, 'type' | 'clientId' | 'filter'>> = {},
): SubscribeInput => ({
  type: 'subscribe',
  clientId,
  filter,
  qos: 0,
  retainHandling: 0,
  retainAsPublished: false,
  ...opts,
});

const unsub = (clientId: string, filter: string): UnsubscribeInput => ({
  type: 'unsubscribe',
  clientId,
  filter,
});

const advance = (seconds: number): AdvanceTimeInput => ({ type: 'advanceTime', seconds });

const shared = (
  clientId: string,
  group: string,
  filter: string,
  opts: Partial<Omit<SubscribeInput, 'type' | 'clientId' | 'filter'>> = {},
): SubscribeInput => sub(clientId, `$share/${group}/${filter}`, opts);

const member = (
  clientId: string,
  update: Omit<SharedMemberUpdateInput, 'type' | 'clientId'> = {},
): SharedMemberUpdateInput => ({ type: 'sharedMemberUpdate', clientId, ...update });

const brief = (d: { clientId: string; matchedFilters: string[]; sharedGroup?: string; qos: number; retain: boolean }) =>
  `${d.clientId}|${d.sharedGroup ?? '-'}|${d.matchedFilters.join(',')}|q=${d.qos}|r=${d.retain ? 1 : 0}`;

// ---------------------------------------------------------------- matching

test('filter matching: + single level, # trailing, $ boundary', () => {
  assert.equal(matchFilter('sensors/+/temp', 'sensors/kitchen/temp'), true);
  assert.equal(matchFilter('sensors/+/temp', 'sensors/a/b/temp'), false);
  assert.equal(matchFilter('sensors/+/temp', 'sensors/temp'), false);
  assert.equal(matchFilter('sensors/#', 'sensors'), true);
  assert.equal(matchFilter('sensors/#', 'sensors/a/b'), true);
  assert.equal(matchFilter('#', 'a/b/c'), true);
  // $ boundary
  assert.equal(matchFilter('#', '$SYS/broker'), false);
  assert.equal(matchFilter('+/broker', '$SYS/broker'), false);
  assert.equal(matchFilter('$SYS/#', '$SYS/broker'), true);
  assert.equal(matchFilter('$SYS/broker', '$SYS/broker'), true);
});

test('live routing respects wildcards and $ boundary across clients', () => {
  const r = new MqttRouter();
  r.process(sub('c1', 'sensors/+/temp'));
  r.process(sub('c2', 'sensors/#'));
  r.process(sub('c3', '#'));
  r.process(sub('c4', '$SYS/#'));

  let d = r.process(pub('sensors/kitchen/temp', '21'));
  assert.deepEqual(d.map((x) => x.clientId).sort(), ['c1', 'c2', 'c3']);

  d = r.process(pub('sensors/kitchen/humidity', '40'));
  assert.deepEqual(d.map((x) => x.clientId).sort(), ['c2', 'c3']);

  d = r.process(pub('$SYS/broker/uptime', '1'));
  assert.deepEqual(d.map((x) => x.clientId), ['c4']);
  assert.deepEqual(d[0]!.matchedFilters, ['$SYS/#']);
});

// ---------------------------------------------------------------- retained

test('retained publish is stored and replayed with RETAIN=1 and min qos', () => {
  const r = new MqttRouter();
  r.process(pub('a/b', 'v1', { retain: true, qos: 1 }));

  const d = r.process(sub('c1', 'a/#', { qos: 2, subscriptionIds: [7] }));
  assert.equal(d.length, 1);
  assert.equal(d[0]!.source, 'retained');
  assert.equal(d[0]!.retain, true);
  assert.equal(d[0]!.qos, 1); // min(retained 1, subscription 2)
  assert.deepEqual(d[0]!.subscriptionIds, [7]);
  assert.deepEqual(d[0]!.matchedFilters, ['a/#']);
  assert.equal(dec(d[0]!.payload), 'v1');
});

test('retained empty-payload publish deletes stored value but still routes live', () => {
  const r = new MqttRouter();
  r.process(sub('c1', 'a/#', { retainAsPublished: true }));
  r.process(pub('a/b', 'v1', { retain: true }));
  assert.deepEqual(r.retainedTopics, ['a/b']);

  // The delete itself is routed live to current subscribers, RETAIN preserved via RAP.
  const live = r.process(pub('a/b', '', { retain: true }));
  assert.equal(live.length, 1);
  assert.equal(live[0]!.source, 'live');
  assert.equal(live[0]!.retain, true);
  assert.equal(live[0]!.payload.length, 0);
  assert.deepEqual(r.retainedTopics, []);

  // Nothing left to replay.
  assert.equal(r.process(sub('c2', 'a/b')).length, 0);
});

test('expired retained messages are not re-sent', () => {
  const r = new MqttRouter();
  r.process(pub('a/b', 'v', { retain: true, expiryInterval: 10 }));

  r.process(advance(4));
  let d = r.process(sub('c1', 'a/#'));
  assert.equal(d.length, 1);
  assert.equal(d[0]!.expiryIntervalRemaining, 6);

  r.process(advance(6)); // now == expiryAt -> expired
  d = r.process(sub('c2', 'a/#'));
  assert.equal(d.length, 0);
  assert.deepEqual(r.retainedTopics, []);
});

// ---------------------------------------------------------- retain handling

test('retain handling 1 replays only for a new filter, not a replacement', () => {
  const r = new MqttRouter();
  r.process(pub('a/b', 'v', { retain: true }));

  let d = r.process(sub('c1', 'a/#', { retainHandling: 1 }));
  assert.equal(d.length, 1); // new filter -> replay

  d = r.process(sub('c1', 'a/#', { retainHandling: 1, qos: 2 })); // replacement
  assert.equal(d.length, 0); // must NOT re-trigger the historical message

  d = r.process(sub('c1', 'a/b', { retainHandling: 1 })); // different filter -> new
  assert.equal(d.length, 1);
});

test('retain handling 0 replays on every (re)subscribe, 2 never replays', () => {
  const r = new MqttRouter();
  r.process(pub('a/b', 'v', { retain: true }));

  assert.equal(r.process(sub('c1', 'a/#', { retainHandling: 0 })).length, 1);
  assert.equal(r.process(sub('c1', 'a/#', { retainHandling: 0 })).length, 1); // replacement still replays
  assert.equal(r.process(sub('c2', 'a/#', { retainHandling: 2 })).length, 0);
  assert.equal(r.process(sub('c3', 'a/#', { retainHandling: 2, subscriptionIds: [1] })).length, 0);
});

// ---------------------------------------------------------------- grouping

test('live delivery groups matched filters by final RETAIN bit (RAP)', () => {
  const r = new MqttRouter();
  r.process(sub('c1', 'a/#', { qos: 2, retainAsPublished: true, subscriptionIds: [1] }));
  r.process(sub('c1', 'a/b', { qos: 1, retainAsPublished: false, subscriptionIds: [2] }));

  const d = r.process(pub('a/b', 'x', { qos: 1, retain: true }));
  assert.equal(d.length, 2);

  const rapTrue = d.find((x) => x.retain === true)!;
  const rapFalse = d.find((x) => x.retain === false)!;
  assert.deepEqual(rapTrue.matchedFilters, ['a/#']);
  assert.deepEqual(rapTrue.subscriptionIds, [1]);
  assert.equal(rapTrue.qos, 1); // min(publish 1, sub 2)
  assert.deepEqual(rapFalse.matchedFilters, ['a/b']);
  assert.deepEqual(rapFalse.subscriptionIds, [2]);
  assert.equal(rapFalse.qos, 1);
});

test('same RETAIN group merges into one message; ids keep occurrence counts', () => {
  const r = new MqttRouter();
  r.process(sub('c1', 'a/+', { qos: 2, subscriptionIds: [5] }));
  r.process(sub('c1', 'a/b', { qos: 1, subscriptionIds: [5, 6] }));

  const d = r.process(pub('a/b', 'x', { qos: 2 }));
  assert.equal(d.length, 1);
  assert.equal(d[0]!.qos, 2); // min(publish 2, max(2, 1))
  assert.deepEqual(d[0]!.matchedFilters, ['a/+', 'a/b']);
  assert.deepEqual(d[0]!.subscriptionIds, [5, 5, 6]); // duplicates preserved
});

test('unsubscribe removes only that filter', () => {
  const r = new MqttRouter();
  r.process(sub('c1', 'a/#'));
  r.process(sub('c1', 'b/#'));
  r.process(unsub('c1', 'a/#'));
  assert.equal(r.process(pub('a/x', '1')).length, 0);
  assert.equal(r.process(pub('b/x', '1')).length, 1);
  r.process(unsub('c1', 'b/#'));
  assert.equal(r.process(pub('b/x', '1')).length, 0);
});

// --------------------------------------------------------------- atomicity

test('one publish atomically updates retained store and live routing', () => {
  const r = new MqttRouter();
  r.process(sub('c1', 'a/#'));
  const live = r.process(pub('a/b', 'v2', { retain: true }));
  assert.equal(live.length, 1);
  assert.equal(live[0]!.retain, false); // RAP=false -> RETAIN cleared live

  // The same event's retained update is already visible to a later subscriber.
  const replay = r.process(sub('c2', 'a/#'));
  assert.equal(replay.length, 1);
  assert.equal(dec(replay[0]!.payload), 'v2');
  assert.equal(replay[0]!.retain, true);
});

test('replacing a subscription uses the new options and never replays stale history', () => {
  const r = new MqttRouter();
  r.process(pub('a/b', 'old', { retain: true }));
  r.process(sub('c1', 'a/#', { retainHandling: 1, qos: 0, subscriptionIds: [1] }));

  // Replace with different options; RH=1 replacement must not replay.
  const d = r.process(
    sub('c1', 'a/#', { retainHandling: 1, qos: 2, retainAsPublished: true, subscriptionIds: [9] }),
  );
  assert.equal(d.length, 0);

  // Live routing now uses the replaced options.
  const live = r.process(pub('a/b', 'new', { retain: true, qos: 1 }));
  assert.equal(live.length, 1);
  assert.equal(live[0]!.retain, true); // RAP now true
  assert.equal(live[0]!.qos, 1); // min(1, 2)
  assert.deepEqual(live[0]!.subscriptionIds, [9]);
});

// ---------------------------------------------------- interleaved scenario

test('interleaved event stream stays consistent end to end', () => {
  const r = new MqttRouter();
  const out: string[] = [];
  const run = (e: RouterInput) => {
    for (const d of r.process(e)) {
      out.push(
        `${d.clientId}|${d.source}|${d.topic}|${dec(d.payload)}|r=${d.retain ? 1 : 0}|q=${d.qos}|f=${d.matchedFilters.join(',')}|ids=${d.subscriptionIds.join(',')}`,
      );
    }
  };

  run(pub('s/1', 'r1', { retain: true, qos: 1, expiryInterval: 30 })); // retained stored
  run(sub('ann', 's/+', { retainHandling: 0, qos: 2, subscriptionIds: [3] })); // replay r1
  run(sub('bob', 's/#', { retainHandling: 2 })); // no replay
  run(pub('s/1', 'live1', { qos: 2 })); // live to ann & bob
  run(sub('ann', 's/+', { retainHandling: 1, qos: 0 })); // replacement, no replay
  run(pub('s/1', '', { retain: true })); // delete retained, routed live
  run(sub('cat', 's/+', { retainHandling: 0 })); // nothing retained anymore
  run(pub('s/1', 'r2', { retain: true, expiryInterval: 5 })); // stored AND routed live
  run(advance(5)); // r2 expires
  run(sub('dan', 's/+', { retainHandling: 0 })); // expired -> no replay
  run(unsub('ann', 's/+'));
  run(pub('s/1', 'live2')); // bob, cat, dan (ann unsubscribed)

  assert.deepEqual(out, [
    'ann|retained|s/1|r1|r=1|q=1|f=s/+|ids=3',
    'ann|live|s/1|live1|r=0|q=2|f=s/+|ids=3',
    'bob|live|s/1|live1|r=0|q=0|f=s/#|ids=',
    'ann|live|s/1||r=0|q=0|f=s/+|ids=',
    'bob|live|s/1||r=0|q=0|f=s/#|ids=',
    'ann|live|s/1|r2|r=0|q=0|f=s/+|ids=',
    'bob|live|s/1|r2|r=0|q=0|f=s/#|ids=',
    'cat|live|s/1|r2|r=0|q=0|f=s/+|ids=',
    'bob|live|s/1|live2|r=0|q=0|f=s/#|ids=',
    'cat|live|s/1|live2|r=0|q=0|f=s/+|ids=',
    'dan|live|s/1|live2|r=0|q=0|f=s/+|ids=',
  ]);
});

// ------------------------------------------------------------ crash recovery

test('crash recovery: snapshot/restore mid-stream matches uninterrupted run', () => {
  const seq: RouterInput[] = [
    pub('a/b', 'r1', { retain: true, expiryInterval: 20 }),
    sub('c1', 'a/#', { retainHandling: 1, subscriptionIds: [1] }),
    sub('c2', 'a/+', { retainHandling: 2, qos: 2, retainAsPublished: true }),
    pub('a/b', 'live', { qos: 1, retain: true, expiryInterval: 20 }), // replaces r1, expires at t=20
    advance(3),
    sub('c1', 'a/#', { retainHandling: 1, qos: 2 }), // replacement, no replay
    pub('a/c', 'r2', { retain: true }),
    unsub('c2', 'a/+'),
    // ---- crash & restore happens here ----
    sub('c3', 'a/#', { retainHandling: 0, qos: 1, subscriptionIds: [4, 5] }),
    advance(17), // t=20: retained 'live' on a/b expires
    pub('a/b', '', { retain: true }), // delete (already expired) retained; still routed live
    sub('c4', 'a/#', { retainHandling: 0 }),
    pub('a/c', 'tail', { qos: 2 }),
  ];

  const continuous = new MqttRouter();
  const expected = continuous.processAll(seq);

  const crashed = new MqttRouter();
  const actual = crashed.processAll(seq.slice(0, 8));
  const restored = MqttRouter.restore(JSON.parse(JSON.stringify(crashed.snapshot())));
  actual.push(...restored.processAll(seq.slice(8)));

  assert.deepEqual(actual, expected);
  assert.deepEqual(restored.snapshot(), continuous.snapshot());
});

// -------------------------------------------------- randomized interleaving

test('randomized interleaving is deterministic and deliveries stay explainable', () => {
  const mulberry32 = (seed: number) => () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };

  const topics = ['a/b', 'a/c', 'x', '$SYS/y', 'a/b/c'];
  const filters = ['a/#', 'a/+', '#', 'a/b', '$SYS/#', 'x'];
  const clients = ['c1', 'c2', 'c3'];

  const makeSeq = (seed: number): RouterInput[] => {
    const rnd = mulberry32(seed);
    const pick = <T>(arr: T[]): T => arr[Math.floor(rnd() * arr.length)]!;
    const seq: RouterInput[] = [];
    for (let i = 0; i < 600; i++) {
      const k = rnd();
      if (k < 0.4) {
        seq.push(pub(pick(topics), rnd() < 0.1 ? '' : `p${i}`, {
          qos: (i % 3) as 0 | 1 | 2,
          retain: rnd() < 0.4,
          ...(rnd() < 0.3 ? { expiryInterval: Math.floor(rnd() * 10) } : {}),
        }));
      } else if (k < 0.7) {
        seq.push(sub(pick(clients), pick(filters), {
          qos: (i % 3) as 0 | 1 | 2,
          retainHandling: (i % 3) as 0 | 1 | 2,
          retainAsPublished: rnd() < 0.5,
          subscriptionIds: rnd() < 0.5 ? [i % 7] : [],
        }));
      } else if (k < 0.85) {
        seq.push(unsub(pick(clients), pick(filters)));
      } else {
        seq.push(advance(Math.floor(rnd() * 5)));
      }
    }
    return seq;
  };

  // Empty-payload retained deletes are part of the generated space.
  const seq = makeSeq(42);
  const runA = new MqttRouter().processAll(seq);
  const runB = new MqttRouter().processAll(seq);
  assert.deepEqual(runA, runB); // deterministic

  // Every delivery must be explainable by the filters that contributed.
  for (const d of runA) {
    assert.ok(d.matchedFilters.length > 0);
    for (const f of d.matchedFilters) assert.ok(matchFilter(f, d.topic));
    if (d.source === 'retained') assert.equal(d.retain, true);
  }
});

// ------------------------------------------------ shared member convenience

test('sharedMemberOnline / sharedMemberQuota aliases update the same state', () => {
  const r = new MqttRouter();
  r.process(shared('m1', 'g', 'a/+'));
  r.process(shared('m2', 'g', 'a/+'));

  r.process({ type: 'sharedMemberOnline', clientId: 'm1', online: false });
  assert.deepEqual(r.sharedMember('m1'), { online: false, quota: null });

  r.process({ type: 'sharedMemberQuota', clientId: 'm2', quota: 0 });
  assert.deepEqual(r.sharedMember('m2'), { online: true, quota: 0 });

  // Both are ineligible now -> no shared delivery.
  assert.equal(r.process(pub('a/x', 'v')).length, 0);

  r.process({ type: 'sharedMemberQuota', clientId: 'm1', quota: 1 }); // m1 still offline
  r.process({ type: 'sharedMemberOnline', clientId: 'm1', online: true });
  assert.equal(r.process(pub('a/x', 'v2'))[0]!.clientId, 'm1');

  r.process({ type: 'sharedMemberQuota', clientId: 'm1', quota: null });
  assert.deepEqual(r.sharedMember('m1'), { online: true, quota: null });

  assert.throws(() => r.process({ type: 'sharedMemberQuota', clientId: 'm1', quota: -1 }));
});

// ---------------------------------------------------------------- validation

test('invalid inputs are rejected', () => {
  const r = new MqttRouter();
  assert.throws(() => r.process(sub('c1', 'a/#/b')));
  assert.throws(() => r.process(sub('c1', 'a/b#')));
  assert.throws(() => r.process(sub('c1', 'a/b+')));
  assert.throws(() => r.process(pub('a/#', 'x')));
  assert.throws(() => r.process(pub('', 'x')));
  assert.throws(() => r.process(advance(-1)));
});

// -------------------------------------------------- shared filter parsing

test('$share filters are parsed and validated', () => {
  assert.deepEqual(parseSharedFilter('$share/telemetry/sensors/+'), {
    group: 'telemetry',
    filter: 'sensors/+',
  });
  assert.deepEqual(parseSharedFilter('$share/g/#'), { group: 'g', filter: '#' });
  assert.equal(parseSharedFilter('sensors/+'), null);
  assert.equal(parseSharedFilter('$share//sensors/+'), null); // empty group
  assert.equal(parseSharedFilter('$share/g'), null); // no topic filter
  assert.equal(parseSharedFilter('$share/g/'), null); // empty topic filter
  assert.equal(parseSharedFilter('$share/g+/x'), null); // wildcard in group
  assert.equal(parseSharedFilter('$share/g/a/#/b'), null); // invalid underlying filter
  assert.equal(isSharedSubscriptionFilter('$share/g/a'), true);
  assert.equal(isSharedSubscriptionFilter('$Share/g/a'), false); // case-sensitive prefix
  assert.equal(isValidFilter('$share/g/a'), true); // ordinary filter grammar accepts it

  // The router rejects malformed shared filters outright.
  const r = new MqttRouter();
  assert.throws(() => r.process(sub('c1', '$share//a')));
  assert.throws(() => r.process(sub('c1', '$share/g/a/#/b')));
});

// ------------------------------------------------ shared basic round robin

test('one shared group settles exactly one active member per publish', () => {
  const r = new MqttRouter();
  r.process(shared('m1', 'telemetry', 'sensors/+'));
  r.process(shared('m2', 'telemetry', 'sensors/+'));

  const a = r.process(pub('sensors/kitchen', '1'));
  assert.equal(a.length, 1);
  assert.equal(a[0]!.clientId, 'm1');

  const b = r.process(pub('sensors/kitchen', '2'));
  assert.equal(b.length, 1);
  assert.equal(b[0]!.clientId, 'm2');

  const c = r.process(pub('sensors/kitchen', '3'));
  assert.equal(c.length, 1);
  assert.equal(c[0]!.clientId, 'm1');

  // Non-matching topic selects nobody from the group.
  assert.equal(r.process(pub('other/kitchen', 'x')).length, 0);
});

test('selection rotates strictly after the last client id, wrapping around', () => {
  const r = new MqttRouter();
  r.process(shared('b', 'g', 'a/+'));
  r.process(shared('a', 'g', 'a/+'));
  r.process(shared('c', 'g', 'a/+'));

  // Members ordered by id: a, b, c. First selection starts at index 0 -> a,
  // then b, then c, then wraps back to a.
  const picks = ['a', 'b', 'c', 'a', 'b', 'c'].map(() => r.process(pub('a/x', 'v'))[0]!.clientId);
  assert.deepEqual(picks, ['a', 'b', 'c', 'a', 'b', 'c']);
});

test('offline members are skipped without consuming a turn', () => {
  const r = new MqttRouter();
  r.process(shared('m1', 'g', 'a/+'));
  r.process(shared('m2', 'g', 'a/+'));
  r.process(shared('m3', 'g', 'a/+'));

  r.process(member('m2', { online: false }));
  // m1 selected; next cursor is m1, so scan m2 (offline, skipped) -> m3.
  assert.equal(r.process(pub('a/x', '1'))[0]!.clientId, 'm1');
  assert.equal(r.process(pub('a/x', '2'))[0]!.clientId, 'm3');
  assert.equal(r.process(pub('a/x', '3'))[0]!.clientId, 'm1');

  r.process(member('m2', { online: true }));
  assert.equal(r.process(pub('a/x', '4'))[0]!.clientId, 'm2');
});

test('quota-exhausted members are skipped; null quota restores unlimited', () => {
  const r = new MqttRouter();
  r.process(shared('m1', 'g', 'a/+'));
  r.process(shared('m2', 'g', 'a/+'));
  r.process(member('m1', { quota: 1 }));

  assert.equal(r.process(pub('a/x', '1'))[0]!.clientId, 'm1'); // quota 1 -> 0
  assert.equal(r.process(pub('a/x', '2'))[0]!.clientId, 'm2'); // m1 exhausted
  assert.equal(r.process(pub('a/x', '3'))[0]!.clientId, 'm2');
  assert.deepEqual(r.sharedMember('m1'), { online: true, quota: 0 });

  r.process(member('m1', { quota: null }));
  assert.equal(r.process(pub('a/x', '4'))[0]!.clientId, 'm1');
  assert.deepEqual(r.sharedMember('m1'), { online: true, quota: null });
});

test('when every member is ineligible the publish has no shared delivery', () => {
  const r = new MqttRouter();
  r.process(shared('m1', 'g', 'a/+'));
  r.process(shared('m2', 'g', 'a/+'));
  r.process(member('m1', { quota: 0 }));
  r.process(member('m2', { online: false, quota: 0 }));

  assert.equal(r.process(pub('a/x', 'v')).length, 0);
  // Cursor did not advance because nobody was selected.
  r.process(member('m2', { online: true, quota: 1 }));
  // Last pick was never recorded, so the first eligible is m2 (quota permits).
  assert.equal(r.process(pub('a/x', 'v2'))[0]!.clientId, 'm2');
});

// -------------------------------------------- shared vs ordinary coexistence

test('shared and ordinary subscriptions deliver independently', () => {
  const r = new MqttRouter();
  r.process(shared('m1', 'telemetry', 'sensors/+', { qos: 1, subscriptionIds: [11] }));
  r.process(shared('m2', 'telemetry', 'sensors/+', { qos: 2, subscriptionIds: [22] }));
  r.process(sub('n1', 'sensors/+', { qos: 2, retainAsPublished: true, subscriptionIds: [7] }));

  const d = r.process(pub('sensors/a', 'v', { qos: 2, retain: true }));
  // ordinary first (as collected per client), then shared settlement.
  assert.deepEqual(d.map(brief), [
    'n1|-|sensors/+|q=2|r=1',
    'm1|telemetry|sensors/+|q=1|r=0',
  ]);
  assert.deepEqual(d[1]!.subscriptionIds, [11]);

  // Next shared pick goes to m2 and uses m2's options.
  const d2 = r.process(pub('sensors/a', 'v', { qos: 2, retain: true }));
  assert.deepEqual(d2.map(brief), [
    'n1|-|sensors/+|q=2|r=1',
    'm2|telemetry|sensors/+|q=2|r=0',
  ]);
  assert.deepEqual(d2[1]!.subscriptionIds, [22]);
});

test('shared subscriptions skip retained history; ordinary ones still replay', () => {
  const r = new MqttRouter();
  r.process(pub('sensors/a', 'old', { retain: true }));

  // Shared subscribe never replays, even with RH=0.
  assert.equal(r.process(shared('m1', 'g', 'sensors/+', { retainHandling: 0 })).length, 0);
  assert.equal(r.process(shared('m2', 'g', 'sensors/+', { retainHandling: 0 })).length, 0);

  // An ordinary subscription on the same topic still gets the retained replay.
  const replay = r.process(sub('n1', 'sensors/+'));
  assert.equal(replay.length, 1);
  assert.equal(replay[0]!.source, 'retained');
  assert.equal(replay[0]!.retain, true);

  // A later live publish is delivered once to the shared group.
  const live = r.process(pub('sensors/a', 'new'));
  assert.equal(live.filter((x) => x.sharedGroup === 'g').length, 1);
});

// ------------------------------------------------ multiple groups ordering

test('multiple matching groups settle in group-name, then filter, order', () => {
  const r = new MqttRouter();
  // Group "alpha" has two different filters that both match.
  r.process(shared('a1', 'alpha', 'sensors/+'));
  r.process(shared('a2', 'alpha', 'sensors/#'));
  // Group "beta" also matches.
  r.process(shared('b1', 'beta', 'sensors/+'));

  const d = r.process(pub('sensors/kitchen', 'v'));
  assert.deepEqual(d.map(brief), [
    // alpha group settles two combos; '#' sorts before '+'
    'a2|alpha|sensors/#|q=0|r=0',
    'a1|alpha|sensors/+|q=0|r=0',
    'b1|beta|sensors/+|q=0|r=0',
  ]);

  // Each (group, filter) combination keeps its own cursor. alpha/# has only
  // member a2 so it keeps selecting a2; alpha/+ has only a1 likewise.
  const d2 = r.process(pub('sensors/other', 'v2'));
  assert.deepEqual(d2.map((x) => `${x.sharedGroup}:${x.clientId}:${x.matchedFilters[0]}`), [
    'alpha:a2:sensors/#',
    'alpha:a1:sensors/+',
    'beta:b1:sensors/+',
  ]);
});

test('same group with two filters has independent cursors per filter', () => {
  const r = new MqttRouter();
  r.process(shared('a1', 'g', 'a/+'));
  r.process(shared('a2', 'g', 'a/+'));
  r.process(shared('a1', 'g', 'a/b'));
  r.process(shared('a2', 'g', 'a/b'));

  // Topic a/b matches both filters in the same group -> two settlements.
  const d = r.process(pub('a/b', 'v'));
  assert.deepEqual(d.map((x) => `${x.matchedFilters[0]}:${x.clientId}`), [
    'a/+:a1',
    'a/b:a1',
  ]);
  // Per-filter cursors now sit at a1 for both, so each combo advances to a2.
  const d2 = r.process(pub('a/b', 'v'));
  assert.deepEqual(d2.map((x) => `${x.matchedFilters[0]}:${x.clientId}`), [
    'a/+:a2',
    'a/b:a2',
  ]);
});

// --------------------------------------- two-member rotation + quota exhaustion

test('two members rotate, one exhausts its quota, then state survives snapshot/restore', () => {
  const seq: RouterInput[] = [
    shared('m1', 'telemetry', 'sensors/+', { qos: 1, subscriptionIds: [1] }),
    shared('m2', 'telemetry', 'sensors/+', { qos: 2, retainAsPublished: true, subscriptionIds: [2] }),
    member('m1', { quota: 2 }), // m1 may receive exactly two shared messages
    pub('sensors/a', 'p1', { qos: 2, retain: true }), // -> m1 (quota 1 left)
    pub('sensors/b', 'p2', { qos: 1 }), //              -> m2
    pub('sensors/c', 'p3', { qos: 2 }), //              -> m1 (quota 0 left)
    // ---- crash & restore happens after this point ----
    pub('sensors/d', 'p4', { qos: 0, retain: true }), // m1 exhausted -> m2
    pub('sensors/e', 'p5', { qos: 2 }), //              -> m2
    member('m1', { quota: null }), //                     restore unlimited
    pub('sensors/f', 'p6', { qos: 1 }), //              cursor at m2 -> wraps to m1
    pub('sensors/g', 'p7', { qos: 2 }), //              -> m2
    member('m2', { online: false }),
    pub('sensors/h', 'p8', { qos: 1 }), //              m2 offline -> m1
  ];

  const continuous = new MqttRouter();
  const expected = continuous.processAll(seq).map(brief);

  const crashed = new MqttRouter();
  const firstHalf = seq.slice(0, 6);
  const actual = crashed.processAll(firstHalf).map(brief);
  const restored = MqttRouter.restore(JSON.parse(JSON.stringify(crashed.snapshot())));
  actual.push(...restored.processAll(seq.slice(6)).map(brief));

  assert.deepEqual(actual, expected);

  // Selection schedule: m1 gets exactly its two quota units, then m2 takes over.
  // After the quota is lifted the cursor sits at m2, so m1 comes next; once m2
  // goes offline m1 receives again.
  assert.deepEqual(expected, [
    'm1|telemetry|sensors/+|q=1|r=0', // p1: quota 2 -> 1
    'm2|telemetry|sensors/+|q=1|r=0', // p2
    'm1|telemetry|sensors/+|q=1|r=0', // p3: quota 1 -> 0
    'm2|telemetry|sensors/+|q=0|r=1', // p4: m1 exhausted; m2's RAP keeps retain
    'm2|telemetry|sensors/+|q=2|r=0', // p5
    'm1|telemetry|sensors/+|q=1|r=0', // p6: quota lifted, wrap to m1
    'm2|telemetry|sensors/+|q=2|r=0', // p7
    'm1|telemetry|sensors/+|q=1|r=0', // p8: m2 offline
  ]);

  // Restored and continuous snapshots agree exactly.
  assert.deepEqual(restored.snapshot(), continuous.snapshot());
});

// ------------------------------------- randomized shared interleaving + crash

test('randomized shared interleaving is deterministic and crash-restorable', () => {
  const mulberry32 = (seed: number) => () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };

  const topics = ['sensors/a', 'sensors/b', 'other/x', '$SYS/y'];
  const groups = ['alpha', 'beta'];
  const sharedFilters = ['sensors/+', 'sensors/#', 'other/+'];
  const ordinaryFilters = ['sensors/#', '$SYS/#', 'other/+'];
  const clients = ['m1', 'm2', 'm3', 'n1'];

  const makeSeq = (seed: number): RouterInput[] => {
    const rnd = mulberry32(seed);
    const pick = <T>(arr: T[]): T => arr[Math.floor(rnd() * arr.length)]!;
    const seq: RouterInput[] = [];
    for (let i = 0; i < 700; i++) {
      const k = rnd();
      if (k < 0.4) {
        seq.push(
          pub(pick(topics), `p${i}`, {
            qos: (i % 3) as 0 | 1 | 2,
            retain: rnd() < 0.4,
          }),
        );
      } else if (k < 0.62) {
        // A client ID may join both a shared group and ordinary filters.
        const client = pick(clients);
        if (rnd() < 0.7) {
          seq.push(
            shared(client, pick(groups), pick(sharedFilters), {
              qos: (i % 3) as 0 | 1 | 2,
              retainAsPublished: rnd() < 0.5,
              subscriptionIds: rnd() < 0.5 ? [i % 7] : [],
            }),
          );
        } else {
          seq.push(
            sub(client, pick(ordinaryFilters), {
              qos: (i % 3) as 0 | 1 | 2,
              retainHandling: (i % 3) as 0 | 1 | 2,
              retainAsPublished: rnd() < 0.5,
            }),
          );
        }
      } else if (k < 0.75) {
        seq.push(
          member(pick(clients), {
            ...(rnd() < 0.5 ? { online: rnd() < 0.5 } : {}),
            ...(rnd() < 0.5 ? { quota: rnd() < 0.2 ? null : Math.floor(rnd() * 4) } : {}),
          }),
        );
      } else if (k < 0.85) {
        seq.push(unsub(pick(clients), `$share/${pick(groups)}/${pick(sharedFilters)}`));
      } else if (k < 0.92) {
        seq.push(unsub(pick(clients), pick(ordinaryFilters)));
      } else {
        seq.push(advance(Math.floor(rnd() * 4)));
      }
    }
    return seq;
  };

  const seq = makeSeq(7);

  const continuousRouter = new MqttRouter();
  const runA = continuousRouter.processAll(seq);
  const runB = new MqttRouter().processAll(seq);
  assert.deepEqual(runA, runB); // deterministic across fresh routers

  // Restore midway and compare the tail against an uninterrupted run.
  const cut = 350;
  const crashed = new MqttRouter();
  const head = crashed.processAll(seq.slice(0, cut));
  const restored = MqttRouter.restore(JSON.parse(JSON.stringify(crashed.snapshot())));
  const tail = restored.processAll(seq.slice(cut));
  assert.deepEqual([...head, ...tail], runA);
  assert.deepEqual(restored.snapshot(), continuousRouter.snapshot());

  // Shared deliveries must name a matching group and carry exactly one filter.
  for (const d of runA) {
    if (d.sharedGroup === undefined) continue;
    assert.equal(d.matchedFilters.length, 1);
    assert.ok(matchFilter(d.matchedFilters[0]!, d.topic));
    const parsed = parseSharedFilter(`$share/${d.sharedGroup}/${d.matchedFilters[0]}`);
    assert.ok(parsed !== null);
  }
});
