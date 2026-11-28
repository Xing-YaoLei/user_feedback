import test from 'node:test';
import assert from 'node:assert/strict';

import { MqttRouter } from '../src/router.ts';
import { matchFilter } from '../src/match.ts';
import type { AdvanceTimeInput, PublishInput, RouterInput, SubscribeInput, UnsubscribeInput } from '../src/types.ts';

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
