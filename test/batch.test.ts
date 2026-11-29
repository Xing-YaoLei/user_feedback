import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  KEY_SPACE,
  Router,
  RoutingClient,
  type BatchItemResult,
  type OwnerHint,
  type PermanentHint,
  type TransportRequest,
} from '../src/index.ts';
import {
  createScriptedBatchTransport,
  createScriptedTransport,
  ok,
} from './helpers.ts';
const permanent = (
  start: number,
  end: number,
  address: string,
  generation: number,
): PermanentHint => ({ kind: 'permanent', start, end, address, generation });

const temporary = (address: string): OwnerHint => ({
  kind: 'temporary',
  address,
});

/** Narrow helpers keep assertions readable without `any`. */
function succeeded<T = unknown>(
  result: BatchItemResult<unknown>,
): result is Extract<BatchItemResult<T>, { status: 'ok' }> {
  return result.status === 'ok';
}

describe('callBatch: grouping and input-order results', () => {
  test('merges items that share an owner into one delivery', async () => {
    const router = new Router({ initialAddress: 'seed:0', initialGeneration: 0 });
    const transport = createScriptedBatchTransport({
      'seed:0': (delivery, reply) => {
        for (const entry of delivery.entries) {
          reply.ok(entry.id, `v${String(entry.key)}`);
        }
      },
    });
    const client = new RoutingClient({ router, transport });

    const batch = await client.callBatch([
      { key: 1, payload: 'a' },
      { key: 2, payload: 'b' },
      { key: 3, payload: 'c' },
    ]);

    // One merged delivery for the single owner.
    assert.equal(transport.log.length, 1);
    assert.equal(transport.log[0].address, 'seed:0');
    assert.deepEqual(
      transport.log[0].entries.map((entry) => entry.id),
      [0, 1, 2],
    );

    // Results align with the original input positions.
    assert.deepEqual(
      batch.results.map((result) => (succeeded(result) ? result.value : null)),
      ['v1', 'v2', 'v3'],
    );
    assert.deepEqual(
      batch.results.map((result) => result.index),
      [0, 1, 2],
    );
    assert.deepEqual(batch.dispatches[0].entries.map((entry) => entry.id), [0, 1, 2]);

    // Payloads travelled intact, in order.
    assert.deepEqual(
      transport.log[0].entries.map((entry) => entry.payload),
      ['a', 'b', 'c'],
    );
  });

  test('splits the batch by route at dispatch time, one delivery per owner', async () => {
    const router = new Router({ initialAddress: 'seed:0', initialGeneration: 0 });
    router.applyPermanentHint(permanent(0, 100, 'low:1', 1));
    router.applyPermanentHint(permanent(100, 200, 'high:1', 2));

    const transport = createScriptedBatchTransport({
      'low:1': (delivery, reply) => {
        for (const entry of delivery.entries) reply.ok(entry.id, 'low');
      },
      'high:1': (delivery, reply) => {
        for (const entry of delivery.entries) reply.ok(entry.id, 'high');
      },
    });
    const client = new RoutingClient({ router, transport });

    const batch = await client.callBatch([
      { key: 10, payload: null },
      { key: 150, payload: null },
      { key: 20, payload: null },
      { key: 199, payload: null },
    ]);

    assert.deepEqual(
      transport.log.map((delivery) => ({
        address: delivery.address,
        ids: delivery.entries.map((entry) => entry.id),
      })),
      [
        { address: 'low:1', ids: [0, 2] },
        { address: 'high:1', ids: [1, 3] },
      ],
    );

    // Interleaved owners still return results in strict input order.
    assert.deepEqual(
      batch.results.map((result) => (succeeded(result) ? result.value : null)),
      ['low', 'high', 'low', 'high'],
    );
    assert.deepEqual(
      batch.results.map((result) => (succeeded(result) ? result.address : null)),
      ['low:1', 'high:1', 'low:1', 'high:1'],
    );
  });

  test('preserves duplicates and empty batches', async () => {
    const router = new Router({ initialAddress: 'seed:0', initialGeneration: 0 });
    const transport = createScriptedBatchTransport({
      'seed:0': (delivery, reply) => {
        for (const entry of delivery.entries) reply.ok(entry.id, entry.payload);
      },
    });
    const client = new RoutingClient({ router, transport });

    const empty = await client.callBatch([]);
    assert.deepEqual(empty.results, []);
    assert.deepEqual(empty.dispatches, []);
    assert.equal(transport.log.length, 0);

    const batch = await client.callBatch([
      { key: 5, payload: 'x' },
      { key: 5, payload: 'y' },
    ]);

    // Second item on the same key waits for the first: same owner, but the
    // first must reach a definite terminal state before the second is sent.
    assert.deepEqual(
      batch.results.map((result) => (succeeded(result) ? result.value : null)),
      ['x', 'y'],
    );
    assert.deepEqual(
      transport.log.map((delivery) => delivery.entries.map((entry) => entry.id)),
      [[0], [1]],
    );
  });
});

describe('callBatch: same-key ordering', () => {
  test('a later item on the same key is not sent until the predecessor is terminal', async () => {
    const router = new Router({ initialAddress: 'seed:0', initialGeneration: 0 });
    const transport = createScriptedBatchTransport();
    const order: string[] = [];

    transport.setHandler('seed:0', (delivery, reply) => {
      for (const entry of delivery.entries) {
        order.push(`send#${entry.id}`);
        reply.ok(entry.id, `done#${entry.id}`);
      }
    });
    const client = new RoutingClient({ router, transport });

    const batch = await client.callBatch([
      { key: 7, payload: 'first' },
      { key: 7, payload: 'second' },
      { key: 8, payload: 'other' },
      { key: 7, payload: 'third' },
    ]);

    // The unrelated key 8 travels with the first ready group; #1 and #3 must
    // wait for #0 to finish, but all of them do get sent.
    assert.deepEqual(batch.results.map((result) => result.status), [
      'ok',
      'ok',
      'ok',
      'ok',
    ]);
    assert.deepEqual(order, ['send#0', 'send#2', 'send#1', 'send#3']);
  });

  test('other keys keep advancing while a same-key predecessor is in flight', async () => {
    const router = new Router({ initialAddress: 'seed:0', initialGeneration: 0 });
    const transport = createScriptedBatchTransport();
    const seen: string[] = [];

    transport.setHandler('seed:0', async (delivery, reply) => {
      for (const entry of delivery.entries) {
        seen.push(`round#${String(entry.attempt)}:id${String(entry.id)}`);
        reply.ok(entry.id, entry.key);
      }
      // Yield so other deliveries could interleave if the client allowed it.
      await Promise.resolve();
    });
    const client = new RoutingClient({ router, transport });

    const batch = await client.callBatch([
      { key: 1, payload: null },
      { key: 1, payload: null },
      { key: 2, payload: null },
    ]);

    // Key 2 is sent in the first round; the second key-1 item is a separate
    // delivery, because it could not join before its predecessor settled.
    assert.deepEqual(
      transport.log.map((delivery) => delivery.entries.map((entry) => entry.id)),
      [[0, 2], [1]],
    );
    assert.deepEqual(seen, ['round#1:id0', 'round#1:id2', 'round#1:id1']);
    assert.deepEqual(batch.results.map((result) => result.status), [
      'ok',
      'ok',
      'ok',
    ]);
    // Each item's attempt counter is per-item, so the retried delivery is
    // still attempt 1 for its operation.
    assert.deepEqual(
      transport.entriesForKey(1).map((entry) => entry.attempt),
      [1, 1],
    );
  });

  test('a failed predecessor with a definite answer does not block its successor', async () => {
    const router = new Router({ initialAddress: 'seed:0', initialGeneration: 0 });
    const transport = createScriptedBatchTransport({
      'seed:0': (delivery, reply) => {
        for (const entry of delivery.entries) {
          // The first operation gets a permanent hint that changes nothing for
          // key 7, producing a definite cycle failure rather than silence.
          if (entry.id === 0) {
            reply.redirect(entry.id, permanent(100, 200, 'elsewhere:1', 1));
          } else {
            reply.ok(entry.id, 'after-failure');
          }
        }
      },
    });
    const client = new RoutingClient({ router, transport });

    const batch = await client.callBatch([
      { key: 7, payload: null },
      { key: 7, payload: null },
    ]);

    assert.equal(batch.results[0].status, 'failed');
    assert.equal(batch.results[0].ok, false);
    // A definite failure is terminal, so the follower is allowed to run.
    assert.equal(batch.results[1].status, 'ok');
    if (succeeded<string>(batch.results[1])) {
      assert.equal(batch.results[1].value, 'after-failure');
    }
  });
});

describe('callBatch: hint handling', () => {
  test('a permanent hint updates the shared table and reroutes unsent items', async () => {
    const router = new Router({ initialAddress: 'seed:0', initialGeneration: 0 });
    const transport = createScriptedBatchTransport({
      'seed:0': (delivery, reply) => {
        for (const entry of delivery.entries) {
          // The seed learns ownership of [0, 100) from the first delivery.
          reply.redirect(entry.id, permanent(0, 100, 'owner:1', 1));
        }
      },
      'owner:1': (delivery, reply) => {
        for (const entry of delivery.entries) reply.ok(entry.id, 'owned');
      },
    });
    const client = new RoutingClient({ router, transport });

    const batch = await client.callBatch([
      { key: 10, payload: null },
      { key: 20, payload: null },
      { key: 30, payload: null },
      { key: 500, payload: null },
    ]);

    // [0, 100) now belongs to owner:1, so the three covered keys were all
    // redirected there; key 500 stayed with the seed and cycled.
    assert.deepEqual(
      transport.log.map((delivery) => ({
        address: delivery.address,
        ids: delivery.entries.map((entry) => entry.id),
      })),
      [
        { address: 'seed:0', ids: [0, 1, 2, 3] },
        { address: 'owner:1', ids: [0, 1, 2] },
      ],
    );
    assert.deepEqual(batch.results.map((result) => result.status), [
      'ok',
      'ok',
      'ok',
      'failed',
    ]);
    assert.equal(router.ownerOf(10), 'owner:1');
    assert.equal(router.ownerOf(500), 'seed:0');
    router.assertInvariant();
  });

  test('a permanent hint applies to items not yet sent from a later round', async () => {
    const router = new Router({ initialAddress: 'seed:0', initialGeneration: 0 });
    const transport = createScriptedBatchTransport({
      'seed:0': (delivery, reply) => {
        for (const entry of delivery.entries) {
          if (entry.id === 0) {
            reply.redirect(entry.id, permanent(0, 100, 'owner:1', 1));
          } else {
            // Key 7 is outside [0, 100); it repeats the same redirect target
            // (seed) and terminates as a cycle.
            reply.redirect(entry.id, permanent(0, 100, 'owner:1', 1));
          }
        }
      },
      'owner:1': (delivery, reply) => {
        for (const entry of delivery.entries) reply.ok(entry.id, 'owner-ok');
      },
    });
    const client = new RoutingClient({ router, transport });

    const batch = await client.callBatch([
      { key: 10, payload: null },
      { key: 10, payload: null },
      { key: 300, payload: null },
    ]);

    // The first key-10 item learns the new owner. Its successor then resolves
    // to owner:1 before being sent: it never goes back to the seed. Key 300
    // cycles against the seed.
    assert.deepEqual(transport.addressesForKey(10), [
      'seed:0',
      'owner:1',
      'owner:1',
    ]);
    assert.deepEqual(
      transport.log.map((delivery) => ({
        address: delivery.address,
        ids: delivery.entries.map((entry) => entry.id),
      })),
      [
        { address: 'seed:0', ids: [0, 2] },
        { address: 'owner:1', ids: [0] },
        { address: 'owner:1', ids: [1] },
      ],
    );
    assert.deepEqual(batch.results.map((result) => result.status), [
      'ok',
      'ok',
      'failed',
    ]);
    if (batch.results[2].status === 'failed') {
      assert.equal(batch.results[2].reason, 'cycle');
    }
  });

  test('a temporary hint affects only the item that received it', async () => {
    const router = new Router({ initialAddress: 'seed:0', initialGeneration: 0 });
    const transport = createScriptedBatchTransport({
      'seed:0': (delivery, reply) => {
        for (const entry of delivery.entries) {
          // Only the very first operation is temporarily forwarded; a second
          // operation on the same key just executes normally.
          if (entry.id === 0) reply.redirect(entry.id, temporary('temp:1'));
          else reply.ok(entry.id, 'direct');
        }
      },
      'temp:1': (delivery, reply) => {
        for (const entry of delivery.entries) reply.ok(entry.id, 'temp');
      },
    });
    const client = new RoutingClient({ router, transport });

    const batch = await client.callBatch([
      { key: 1, payload: null },
      { key: 1, payload: null },
      { key: 2, payload: null },
    ]);

    // Only the first item was temporarily forwarded. Its successor on key 1
    // still goes to the seed, and key 2 never visits temp:1.
    assert.deepEqual(transport.addressesForKey(2), ['seed:0']);
    assert.deepEqual(
      batch.results.map((result) => (succeeded(result) ? result.address : null)),
      ['temp:1', 'seed:0', 'seed:0'],
    );
    assert.deepEqual(batch.results[1].hints, []);
    assert.equal(batch.results[0].hints[0].status, 'followed');
    // The shared table never learned the temporary address.
    assert.equal(router.ownerOf(1), 'seed:0');
    assert.equal(router.size, 1);
  });

  test('a permanent hint can reroute a same-key successor before it is sent', async () => {
    const router = new Router({ initialAddress: 'seed:0', initialGeneration: 0 });
    const transport = createScriptedBatchTransport({
      'seed:0': (delivery, reply) => {
        for (const entry of delivery.entries) {
          reply.redirect(entry.id, permanent(0, 100, 'owner:1', 2));
        }
      },
      'owner:1': (delivery, reply) => {
        for (const entry of delivery.entries) reply.ok(entry.id, 'owner-ok');
      },
    });
    const client = new RoutingClient({ router, transport });

    const batch = await client.callBatch([
      { key: 5, payload: null },
      { key: 5, payload: null },
    ]);

    // First item: seed -> owner:1. The table now routes key 5 to owner:1, so
    // the successor starts there and never talks to the seed.
    assert.deepEqual(transport.addressesForKey(5), ['seed:0', 'owner:1', 'owner:1']);
    assert.deepEqual(batch.results.map((result) => result.status), ['ok', 'ok']);
  });
});

describe('callBatch: lost replies and blocked followers', () => {
  test('a missing reply makes the item unknown and blocks later same-key items', async () => {
    const router = new Router({ initialAddress: 'seed:0', initialGeneration: 0 });
    const transport = createScriptedBatchTransport({
      'seed:0': (delivery, reply) => {
        for (const entry of delivery.entries) {
          if (entry.key === 7) reply.omit(entry.id);
          else reply.ok(entry.id, 'fine');
        }
      },
    });
    const client = new RoutingClient({ router, transport });

    const batch = await client.callBatch([
      { key: 7, payload: null },
      { key: 7, payload: null },
      { key: 8, payload: null },
      { key: 7, payload: null },
    ]);

    const [first, second, third, fourth] = batch.results;
    assert.equal(first.status, 'unknown');
    assert.equal(first.ok, false);
    if (first.status === 'unknown') assert.equal(first.reason, 'reply-lost');

    // Later items on the same key are never sent.
    assert.equal(second.status, 'blocked');
    assert.equal(second.ok, false);
    if (second.status === 'blocked') assert.equal(second.blockedBy, 0);
    assert.equal(fourth.status, 'blocked');
    if (fourth.status === 'blocked') assert.equal(fourth.blockedBy, 0);

    // The unrelated key is unaffected.
    assert.equal(third.status, 'ok');

    assert.equal(transport.entriesForKey(7).length, 1);
    // #1 and #3 on key 7 could not join #0 in the first place: a follower is
    // only ever sent after its predecessor settles. Key 8 travels alongside.
    assert.deepEqual(
      transport.log.map((delivery) => delivery.entries.map((entry) => entry.id)),
      [[0, 2]],
    );
  });

  test('a delivery-level failure leaves every item unknown and blocks followers', async () => {
    const router = new Router({ initialAddress: 'seed:0', initialGeneration: 0 });
    const transport = createScriptedBatchTransport({
      'seed:0': () => {
        throw new Error('connection reset');
      },
    });
    const client = new RoutingClient({ router, transport });

    const batch = await client.callBatch([
      { key: 1, payload: null },
      { key: 1, payload: null },
      { key: 2, payload: null },
    ]);

    assert.equal(batch.results[0].status, 'unknown');
    assert.equal(batch.results[2].status, 'unknown');
    if (batch.results[0].status === 'unknown') {
      assert.equal(batch.results[0].reason, 'transport-error');
      assert.match(String((batch.results[0].error as Error).message), /connection reset/);
    }
    // Both same-key followers see the unknown outcome of item 0.
    assert.equal(batch.results[1].status, 'blocked');
    if (batch.results[1].status === 'blocked') assert.equal(batch.results[1].blockedBy, 0);
  });

  test('an unusable reply shape is unknown, not silently dropped', async () => {
    const router = new Router({ initialAddress: 'seed:0', initialGeneration: 0 });
    const client = new RoutingClient({
      router,
      transport: {
        send: async (request: TransportRequest) => ({ kind: 'ok', value: request.key }),
      },
      batchTransport: {
        sendBatch: async () => ({ nope: true }) as never,
      },
    });

    const batch = await client.callBatch([{ key: 1, payload: null }]);
    assert.equal(batch.results[0].status, 'unknown');
    if (batch.results[0].status === 'unknown') {
      assert.equal(batch.results[0].reason, 'malformed-response');
    }
  });

  test('entries for unknown ids are ignored', async () => {
    const router = new Router({ initialAddress: 'seed:0', initialGeneration: 0 });
    const client = new RoutingClient({
      router,
      transport: { send: async () => ({ kind: 'ok', value: 0 }) },
      batchTransport: {
        sendBatch: async () => ({
          entries: [
            { id: 99, response: { kind: 'ok', value: 'ghost' } },
            { id: 0, response: { kind: 'ok', value: 'real' } },
          ],
        }),
      },
    });

    const batch = await client.callBatch([{ key: 1, payload: null }]);
    assert.equal(batch.results[0].status, 'ok');
    if (succeeded<string>(batch.results[0])) {
      assert.equal(batch.results[0].value, 'real');
    }
  });

  test('blocking propagates down a chain of same-key items', async () => {
    const router = new Router({ initialAddress: 'seed:0', initialGeneration: 0 });
    const transport = createScriptedBatchTransport({
      'seed:0': (delivery, reply) => {
        for (const entry of delivery.entries) reply.omit(entry.id);
      },
    });
    const client = new RoutingClient({ router, transport });

    const batch = await client.callBatch([
      { key: 1, payload: null }, // unknown
      { key: 1, payload: null }, // blocked by 0
      { key: 1, payload: null }, // blocked by 0 (via 1)
      { key: 1, payload: null }, // blocked by 0 (via 2)
    ]);

    assert.deepEqual(
      batch.results.map((result) => result.status),
      ['unknown', 'blocked', 'blocked', 'blocked'],
    );
    assert.deepEqual(
      batch.results.map((result) =>
        result.status === 'blocked' ? result.blockedBy : null,
      ),
      [null, 0, 0, 0],
    );
    // Only the head of the chain was ever sent.
    assert.equal(transport.entriesForKey(1).length, 1);
  });

  test('the dispatch log records round, owner, entries, and outcome', async () => {
    const router = new Router({ initialAddress: 'seed:0', initialGeneration: 0 });
    const transport = createScriptedBatchTransport({
      'seed:0': (delivery, reply) => {
        for (const entry of delivery.entries) reply.ok(entry.id, null);
      },
    });
    const client = new RoutingClient({ router, transport });

    const batch = await client.callBatch([
      { key: 2, payload: null },
      { key: 1, payload: null },
    ]);

    assert.deepEqual(batch.dispatches, [
      {
        round: 1,
        address: 'seed:0',
        generation: 0,
        entries: [
          { id: 0, key: 2, attempt: 1 },
          { id: 1, key: 1, attempt: 1 },
        ],
        outcome: 'delivered',
      },
    ]);
  });
});

describe('callBatch: the mixed reply scenario', () => {
  /**
   * One batch whose first merged reply contains three different shapes at
   * once, plus followers on the same keys:
   *   - #0 (key 10) and #4 (key 13) complete,
   *   - #1 (key 11) answers with a permanent hint covering keys 10..99,
   *   - #2 (key 12) has no reply at all,
   *   - #3 (key 12) is a follower of the missing reply,
   *   - #5 (key 10) is a follower of a completed item, not yet sent.
   *
   * The test checks the *second* send: what is re-sent, to whom, and how the
   * three outcome shapes are reported per item and in input order.
   */
  test('completed, hinted, and missing entries coexist and drive the next send', async () => {
    const router = new Router({ initialAddress: 'seed:0', initialGeneration: 0 });
    const transport = createScriptedBatchTransport();

    transport.setHandler('seed:0', (delivery, reply) => {
      for (const entry of delivery.entries) {
        if (entry.id === 0) reply.ok(entry.id, 'first-done');
        else if (entry.id === 1) {
          // Permanent ownership change for [0, 100); keys 10..13 are inside.
          reply.redirect(entry.id, permanent(0, 100, 'owner:1', 3));
        } else if (entry.id === 2) {
          reply.omit(entry.id); // lost reply -> unknown
        } else if (entry.id === 4) {
          reply.ok(entry.id, 'fourth-done');
        }
      }
    });
    transport.setHandler('owner:1', (delivery, reply) => {
      for (const entry of delivery.entries) reply.ok(entry.id, 'owner-done');
    });

    const client = new RoutingClient({ router, transport });

    const batch = await client.callBatch([
      { key: 10, payload: 'a' }, // #0 completes at the seed
      { key: 11, payload: 'b' }, // #1 permanent hint, not executed
      { key: 12, payload: 'c' }, // #2 missing reply -> unknown
      { key: 12, payload: 'd' }, // #3 blocked behind #2
      { key: 13, payload: 'e' }, // #4 completes at the seed
      { key: 10, payload: 'f' }, // #5 waits for #0, then takes the new route
    ]);

    // ---- first send -------------------------------------------------------
    // Items ready together share one seed delivery. #3 (key 12) and #5
    // (key 10) cannot join: each waits for its same-key predecessor.
    assert.deepEqual(
      transport.log.map((delivery) => ({
        address: delivery.address,
        ids: delivery.entries.map((entry) => entry.id),
      })),
      [
        { address: 'seed:0', ids: [0, 1, 2, 4] },
        // Second send, concurrent with #1's own retry: #5 was unsent when the
        // hint landed, so it re-resolves to owner:1 and merges with #1.
        { address: 'owner:1', ids: [1, 5] },
      ],
    );

    // ---- what the reply did, item by item --------------------------------
    const [r0, r1, r2, r3, r4, r5] = batch.results;

    assert.equal(r0.status, 'ok');
    if (succeeded<string>(r0)) {
      assert.equal(r0.value, 'first-done');
      assert.equal(r0.address, 'seed:0');
    }

    // #1 was not executed by the seed; its redirect was followed within budget.
    assert.equal(r1.status, 'ok');
    if (succeeded<string>(r1)) {
      assert.equal(r1.value, 'owner-done');
      assert.equal(r1.address, 'owner:1');
    }
    assert.equal(r1.hints[0].status, 'applied');
    assert.deepEqual(r1.attempts.map((attempt) => attempt.address), [
      'seed:0',
      'owner:1',
    ]);

    // #2's reply was lost: the result is unknown, and it was never re-sent.
    assert.equal(r2.status, 'unknown');
    if (r2.status === 'unknown') assert.equal(r2.reason, 'reply-lost');
    assert.deepEqual(r2.attempts.map((attempt) => attempt.address), ['seed:0']);

    // #3 must not run after an unknown predecessor.
    assert.equal(r3.status, 'blocked');
    if (r3.status === 'blocked') assert.equal(r3.blockedBy, 2);
    assert.deepEqual(r3.attempts, []);

    assert.equal(r4.status, 'ok');
    if (succeeded<string>(r4)) assert.equal(r4.address, 'seed:0');

    // #5 was still unsent when the permanent hint landed, so it starts at the
    // new owner instead of the old one.
    assert.equal(r5.status, 'ok');
    if (succeeded<string>(r5)) {
      assert.equal(r5.value, 'owner-done');
      assert.equal(r5.address, 'owner:1');
    }
    assert.deepEqual(r5.attempts.map((attempt) => attempt.address), ['owner:1']);
    assert.deepEqual(r5.hints, []);

    // ---- results are in input order regardless of delivery order ----------
    assert.deepEqual(
      batch.results.map((result) => result.index),
      [0, 1, 2, 3, 4, 5],
    );

    // ---- per-item landing spots ------------------------------------------
    assert.deepEqual(
      batch.results.map((result) =>
        result.status === 'ok' ? result.address : result.status,
      ),
      ['seed:0', 'owner:1', 'unknown', 'blocked', 'seed:0', 'owner:1'],
    );

    // ---- second send ------------------------------------------------------
    // #5 re-resolves to owner:1 the moment it becomes ready and merges with
    // #1's own retry. Each entry keeps its own attempt counter. Nothing else
    // is re-sent, and #2 is never retried after its lost reply.
    const retry = transport.log[1];
    assert.equal(retry.address, 'owner:1');
    assert.deepEqual(
      retry.entries.map((entry) => ({ id: entry.id, attempt: entry.attempt })),
      [
        { id: 1, attempt: 2 },
        { id: 5, attempt: 1 },
      ],
    );
    assert.equal(transport.log.length, 2);
  });
});

describe('callBatch: budget, deadline, and cycles', () => {
  test('redirect chains share the item attempt budget', async () => {
    const router = new Router({ initialAddress: 'seed:0', initialGeneration: 0 });
    const transport = createScriptedBatchTransport({
      'seed:0': (delivery, reply) => {
        for (const entry of delivery.entries) {
          reply.redirect(entry.id, permanent(0, 10, 'a:1', 1));
        }
      },
      'a:1': (delivery, reply) => {
        for (const entry of delivery.entries) {
          reply.redirect(entry.id, permanent(0, 10, 'b:1', 2));
        }
      },
      'b:1': (delivery, reply) => {
        for (const entry of delivery.entries) reply.ok(entry.id, 'never');
      },
    });
    const client = new RoutingClient({ router, transport, maxAttempts: 2 });

    const batch = await client.callBatch([{ key: 5, payload: null }]);
    assert.equal(batch.results[0].status, 'failed');
    if (batch.results[0].status === 'failed') {
      assert.equal(batch.results[0].reason, 'attempt-budget');
    }
    assert.deepEqual(
      batch.results[0].attempts.map((attempt) => attempt.address),
      ['seed:0', 'a:1'],
    );
  });

  test('per-item budget is independent of the batch size', async () => {
    const router = new Router({ initialAddress: 'seed:0', initialGeneration: 0 });
    const transport = createScriptedBatchTransport({
      'seed:0': (delivery, reply) => {
        for (const entry of delivery.entries) {
          // One hint covers the whole key space, so every item follows it.
          reply.redirect(entry.id, permanent(0, KEY_SPACE, 'a:1', 1));
        }
      },
      'a:1': (delivery, reply) => {
        for (const entry of delivery.entries) reply.ok(entry.id, 'ok');
      },
    });
    const client = new RoutingClient({ router, transport });

    const batch = await client.callBatch(
      Array.from({ length: 20 }, (_, key) => ({ key, payload: null })),
      { maxAttempts: 2 },
    );

    assert.equal(batch.results.length, 20);
    assert.ok(
      batch.results.every((result) => result.status === 'ok'),
      JSON.stringify(batch.results.map((result) => result.status)),
    );
    // Two rounds of merged deliveries: seed -> a:1.
    assert.equal(transport.log.length, 2);
  });

  test('a hanging delivery hits the deadline and leaves items unknown', async () => {
    const router = new Router({ initialAddress: 'seed:0', initialGeneration: 0 });
    const transport = createScriptedBatchTransport({
      'seed:0': (_delivery, _reply, signal) =>
        new Promise<void>((_resolve, reject) => {
          signal.addEventListener(
            'abort',
            () => reject(signal.reason instanceof Error ? signal.reason : new Error('aborted')),
            { once: true },
          );
        }),
    });
    const client = new RoutingClient({ router, transport, deadlineMs: 30 });

    const started = Date.now();
    const batch = await client.callBatch([
      { key: 1, payload: null },
      { key: 1, payload: null },
    ]);
    const elapsed = Date.now() - started;

    assert.ok(elapsed < 1000, `elapsed ${elapsed}ms`);
    assert.equal(batch.results[0].status, 'unknown');
    if (batch.results[0].status === 'unknown') {
      assert.equal(batch.results[0].reason, 'deadline');
    }
    assert.equal(batch.results[1].status, 'blocked');
  });

  test('a forwarding cycle is reported with the attempted addresses', async () => {
    const router = new Router({ initialAddress: 'seed:0', initialGeneration: 0 });
    const transport = createScriptedBatchTransport({
      'seed:0': (delivery, reply) => {
        for (const entry of delivery.entries) {
          reply.redirect(entry.id, permanent(0, 10, 'a:1', 1));
        }
      },
      'a:1': (delivery, reply) => {
        for (const entry of delivery.entries) {
          reply.redirect(entry.id, temporary('seed:0'));
        }
      },
    });
    const client = new RoutingClient({ router, transport });

    const batch = await client.callBatch([{ key: 5, payload: null }]);
    assert.equal(batch.results[0].status, 'failed');
    if (batch.results[0].status === 'failed') {
      assert.equal(batch.results[0].reason, 'cycle');
    }
    assert.deepEqual(batch.results[0].attempts.map((attempt) => attempt.address), [
      'seed:0',
      'a:1',
      'seed:0',
    ]);
  });

  test('an invalid hint is a definite failure that does not block followers', async () => {
    const router = new Router({ initialAddress: 'seed:0', initialGeneration: 0 });
    const transport = createScriptedBatchTransport({
      'seed:0': (delivery, reply) => {
        for (const entry of delivery.entries) {
          if (entry.id === 0) {
            reply.redirect(entry.id, { kind: 'temporary', address: '' });
          } else {
            reply.ok(entry.id, 'after');
          }
        }
      },
    });
    const client = new RoutingClient({ router, transport });

    const batch = await client.callBatch([
      { key: 1, payload: null },
      { key: 1, payload: null },
    ]);

    assert.equal(batch.results[0].status, 'failed');
    if (batch.results[0].status === 'failed') {
      assert.equal(batch.results[0].reason, 'invalid-hint');
    }
    assert.equal(batch.results[1].status, 'ok');
  });
});

describe('callBatch: validation and configuration', () => {
  test('rejects whether keys are bad before sending anything', async () => {
    const router = new Router({ initialAddress: 'seed:0', initialGeneration: 0 });
    const transport = createScriptedBatchTransport({
      'seed:0': (delivery, reply) => {
        for (const entry of delivery.entries) reply.ok(entry.id, null);
      },
    });
    const client = new RoutingClient({ router, transport });

    await assert.rejects(
      client.callBatch([
        { key: 1, payload: null },
        { key: -1, payload: null },
      ]),
      RangeError,
    );
    await assert.rejects(
      client.callBatch([{ key: 1, payload: null }], { maxAttempts: 0 }),
      TypeError,
    );
    assert.equal(transport.log.length, 0);
  });

  test('requires a batch transport', async () => {
    const router = new Router({ initialAddress: 'seed:0', initialGeneration: 0 });
    const single = createScriptedTransport({ 'seed:0': ok('x') });
    const client = new RoutingClient({ router, transport: single });

    await assert.rejects(client.callBatch([{ key: 1, payload: null }]), TypeError);
    assert.equal(single.log.length, 0);
  });

  test('reuses a single transport that also implements sendBatch', async () => {
    const router = new Router({ initialAddress: 'seed:0', initialGeneration: 0 });
    const batch = createScriptedBatchTransport({
      'seed:0': (delivery, reply) => {
        for (const entry of delivery.entries) reply.ok(entry.id, 'merged');
      },
    });
    const dual = {
      send: async () => ({ kind: 'ok' as const, value: 'single' }),
      sendBatch: batch.sendBatch,
    };
    const client = new RoutingClient({ router, transport: dual });

    const result = await client.callBatch([{ key: 1, payload: null }]);
    assert.equal(result.results[0].status, 'ok');
    if (succeeded<string>(result.results[0])) {
      assert.equal(result.results[0].value, 'merged');
    }
    assert.equal(batch.log.length, 1); // sendBatch is the attached function
  });

  test('validates a separate batchTransport shape', () => {
    const router = new Router({ initialAddress: 'seed:0' });
    const transport = createScriptedTransport({ 'seed:0': ok('x') });

    assert.throws(
      () =>
        new RoutingClient({
          router,
          transport,
          batchTransport: {} as never,
        }),
      TypeError,
    );
  });

  test('a batch-only client works for batches and refuses single calls', async () => {
    const router = new Router({ initialAddress: 'seed:0', initialGeneration: 0 });
    const batch = createScriptedBatchTransport({
      'seed:0': (delivery, reply) => {
        for (const entry of delivery.entries) reply.ok(entry.id, 'batch-only');
      },
    });

    // No single-call `transport` at all.
    const client = new RoutingClient({ router, batchTransport: batch });

    const result = await client.callBatch([{ key: 1, payload: null }]);
    assert.equal(result.results[0].status, 'ok');

    await assert.rejects(client.call(1, null), TypeError);
    // The refused single call never reached any transport.
    assert.equal(batch.log.length, 1);
  });
});
