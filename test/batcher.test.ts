import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  PartitionedMessageBatcher,
  type FrameAck,
  type MessageHandle,
} from '../src/index.ts';

const enc = (s: string) => new TextEncoder().encode(s);
const dec = (b: Uint8Array) => new TextDecoder().decode(b);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Frame = concatenation of payloads; byte length grows with record count. */
const concatFrame = async (payloads: readonly Uint8Array[]) =>
  enc(payloads.map(dec).join(''));

test('batches messages within the wait window; results traceable per message', async () => {
  const frames: string[] = [];
  const batcher = new PartitionedMessageBatcher({
    maxRecordsPerBatch: 10,
    maxFrameBytes: 1024,
    maxBatchWaitMs: 10,
    frameBatch: concatFrame,
    sendFrame: (frame, done) => {
      frames.push(dec(frame));
      done();
    },
  });
  const h1 = batcher.enqueue('p1', enc('a'));
  const h2 = batcher.enqueue('p1', enc('b'));
  const [r1, r2] = await Promise.all([h1.result, h2.result]);
  assert.equal(r1.status, 'sent');
  assert.equal(r2.status, 'sent');
  assert.deepEqual(frames, ['ab']);
  // Same batch id on both messages: outcome traceable to each message.
  assert.ok(r1.status === 'sent' && r2.status === 'sent' && r1.batchId === r2.batchId);
});

test('non-monotonic compression: 2 records over limit, 3 under — pick longest fitting prefix', async () => {
  const frames: string[][] = [];
  const batcher = new PartitionedMessageBatcher({
    maxRecordsPerBatch: 8,
    maxFrameBytes: 100,
    maxBatchWaitMs: 10,
    frameBatch: async (payloads) => {
      // Wrapper quirk: frames of 2 or 4 records blow the limit, 1 and 3 fit.
      if (payloads.length === 2 || payloads.length === 4) return new Uint8Array(200);
      return enc(JSON.stringify(payloads.map(dec)));
    },
    sendFrame: (frame, done) => {
      frames.push(JSON.parse(dec(frame)));
      done();
    },
  });
  const handles = ['m1', 'm2', 'm3', 'm4'].map((m) => batcher.enqueue('p', enc(m)));
  const results = await Promise.all(handles.map((h) => h.result));
  assert.deepEqual(results.map((r) => r.status), ['sent', 'sent', 'sent', 'sent']);
  // Not truncated at the first over-limit size: 3 fit even though 2 would not.
  assert.deepEqual(frames, [['m1', 'm2', 'm3'], ['m4']]);
});

test('same partition: next batch is sent only after the previous send settles', async () => {
  const events: string[] = [];
  let releaseFirst: (() => void) | null = null;
  const batcher = new PartitionedMessageBatcher({
    maxRecordsPerBatch: 10,
    maxFrameBytes: 2, // one byte per record: only 2 fit per frame
    maxBatchWaitMs: 5,
    frameBatch: concatFrame,
    sendFrame: (frame, done) => {
      const label = dec(frame);
      events.push(`send:${label}`);
      if (events.length === 1) {
        releaseFirst = () => {
          events.push(`settle:${label}`);
          done();
        };
      } else {
        events.push(`settle:${label}`);
        done();
      }
    },
  });
  const handles = ['a', 'b', 'c'].map((m) => batcher.enqueue('p', enc(m)));
  const all = Promise.all(handles.map((h) => h.result));
  await sleep(30);
  assert.deepEqual(events, ['send:ab'], 'second batch must not start before the first settles');
  releaseFirst!();
  const results = await all;
  assert.deepEqual(events, ['send:ab', 'settle:ab', 'send:c', 'settle:c']);
  assert.deepEqual(results.map((r) => r.status), ['sent', 'sent', 'sent']);
});

test('no head-containing candidate fits: only the head fails as too-large', async () => {
  const frames: string[] = [];
  const batcher = new PartitionedMessageBatcher({
    maxRecordsPerBatch: 10,
    maxFrameBytes: 5,
    maxBatchWaitMs: 5,
    frameBatch: concatFrame,
    sendFrame: (frame, done) => {
      frames.push(dec(frame));
      done();
    },
  });
  const big = batcher.enqueue('p', enc('0123456789')); // 10 bytes > 5, even alone
  const s1 = batcher.enqueue('p', enc('ab'));
  const s2 = batcher.enqueue('p', enc('cd'));
  const [rb, r1, r2] = await Promise.all([big.result, s1.result, s2.result]);
  assert.equal(rb.status, 'too-large');
  assert.equal(r1.status, 'sent');
  assert.equal(r2.status, 'sent');
  assert.deepEqual(frames, ['abcd'], 'subsequent records are still processed');
});

test('cancel before sealing: cancelled message never appears in the frame', async () => {
  const frames: string[] = [];
  const batcher = new PartitionedMessageBatcher({
    maxRecordsPerBatch: 10,
    maxFrameBytes: 100,
    maxBatchWaitMs: 15,
    frameBatch: concatFrame,
    sendFrame: (frame, done) => {
      frames.push(dec(frame));
      done();
    },
  });
  const h1 = batcher.enqueue('p', enc('a'));
  const h2 = batcher.enqueue('p', enc('b'));
  const h3 = batcher.enqueue('p', enc('c'));
  assert.equal(h2.cancel(), true);
  const [r1, r2, r3] = await Promise.all([h1.result, h2.result, h3.result]);
  assert.equal(r2.status, 'cancelled');
  assert.equal(r1.status, 'sent');
  assert.equal(r3.status, 'sent');
  assert.deepEqual(frames, ['ac']);
});

test('cancel during async compression: stale candidate frame must not be sent', async () => {
  const frames: string[] = [];
  let frameCalls = 0;
  let releaseFirst!: () => void;
  const gate = new Promise<void>((r) => {
    releaseFirst = r;
  });
  const batcher = new PartitionedMessageBatcher({
    maxRecordsPerBatch: 10,
    maxFrameBytes: 100,
    maxBatchWaitMs: 5,
    frameBatch: async (payloads) => {
      frameCalls++;
      if (frameCalls === 1) await gate; // hold the first compression open
      return concatFrame(payloads);
    },
    sendFrame: (frame, done) => {
      frames.push(dec(frame));
      done();
    },
  });
  const h1 = batcher.enqueue('p', enc('a'));
  const h2 = batcher.enqueue('p', enc('b'));
  await sleep(30);
  assert.equal(frameCalls, 1, 'compression of the sealed candidate is in flight');
  assert.equal(h2.cancel(), true, 'still cancellable before handoff to the sender');
  releaseFirst();
  const [r1, r2] = await Promise.all([h1.result, h2.result]);
  assert.equal(r1.status, 'sent');
  assert.equal(r2.status, 'cancelled');
  assert.deepEqual(frames, ['a'], 'the stale "ab" frame was discarded and recomputed');
});

test('cancel after handoff to the send adapter has no effect', async () => {
  let doneCb: ((err?: unknown) => void) | null = null;
  const batcher = new PartitionedMessageBatcher({
    maxRecordsPerBatch: 1, // seals immediately
    maxFrameBytes: 100,
    maxBatchWaitMs: 1000,
    frameBatch: concatFrame,
    sendFrame: (_frame, done) => {
      doneCb = done;
    },
  });
  const h = batcher.enqueue('p', enc('x'));
  await sleep(20);
  assert.ok(doneCb, 'frame already handed to the send adapter');
  assert.equal(h.cancel(), false, 'no recall once the transport has the batch');
  doneCb!();
  const r = await h.result;
  assert.equal(r.status, 'sent');
});

test('duplicate send callbacks settle only once (first one wins)', async () => {
  const batcher = new PartitionedMessageBatcher({
    maxRecordsPerBatch: 5,
    maxFrameBytes: 100,
    maxBatchWaitMs: 5,
    frameBatch: concatFrame,
    sendFrame: (_frame, done) => {
      done(); // transport accepts
      done(new Error('late duplicate callback')); // must be ignored
    },
  });
  const h1 = batcher.enqueue('p', enc('a'));
  const h2 = batcher.enqueue('p', enc('b'));
  const [r1, r2] = await Promise.all([h1.result, h2.result]);
  assert.equal(r1.status, 'sent');
  assert.equal(r2.status, 'sent');
});

test('send adapter error settles the batch as failed; partition keeps working', async () => {
  const frames: string[] = [];
  let calls = 0;
  const batcher = new PartitionedMessageBatcher({
    maxRecordsPerBatch: 1,
    maxFrameBytes: 100,
    maxBatchWaitMs: 1,
    frameBatch: concatFrame,
    sendFrame: (frame, done) => {
      calls++;
      if (calls === 1) {
        done(new Error('transport rejected'));
        return;
      }
      frames.push(dec(frame));
      done();
    },
  });
  const r1 = await batcher.enqueue('p', enc('x')).result;
  assert.equal(r1.status, 'failed');
  assert.match(String(r1.status === 'failed' && r1.error), /transport rejected/);
  const r2 = await batcher.enqueue('p', enc('y')).result;
  assert.equal(r2.status, 'sent');
  assert.deepEqual(frames, ['y']);
});

test('crash: synchronous throw in send adapter fails the batch, processing continues', async () => {
  const frames: string[] = [];
  let calls = 0;
  const batcher = new PartitionedMessageBatcher({
    maxRecordsPerBatch: 1,
    maxFrameBytes: 100,
    maxBatchWaitMs: 1,
    frameBatch: concatFrame,
    sendFrame: (frame, done) => {
      calls++;
      if (calls === 1) throw new Error('send adapter exploded');
      frames.push(dec(frame));
      done();
    },
  });
  const r1 = await batcher.enqueue('p', enc('x')).result;
  assert.equal(r1.status, 'failed');
  assert.match(String(r1.status === 'failed' && r1.error), /send adapter exploded/);
  const r2 = await batcher.enqueue('p', enc('y')).result;
  assert.equal(r2.status, 'sent');
  assert.deepEqual(frames, ['y']);
});

test('crash: framing adapter rejection fails the involved messages, batcher survives', async () => {
  let calls = 0;
  const frames: string[] = [];
  const batcher = new PartitionedMessageBatcher({
    maxRecordsPerBatch: 5,
    maxFrameBytes: 100,
    maxBatchWaitMs: 5,
    frameBatch: async (payloads) => {
      calls++;
      if (calls === 1) throw new Error('compressor exploded');
      return concatFrame(payloads);
    },
    sendFrame: (frame, done) => {
      frames.push(dec(frame));
      done();
    },
  });
  const h1 = batcher.enqueue('p', enc('a'));
  const h2 = batcher.enqueue('p', enc('b'));
  const [r1, r2] = await Promise.all([h1.result, h2.result]);
  assert.equal(r1.status, 'failed');
  assert.equal(r2.status, 'failed');
  assert.match(String(r1.status === 'failed' && r1.error), /compressor exploded/);
  const r3 = await batcher.enqueue('p', enc('c')).result;
  assert.equal(r3.status, 'sent');
  assert.deepEqual(frames, ['c']);
});

test('different partitions send in parallel', async () => {
  const inFlight: string[] = [];
  const completions: Array<() => void> = [];
  const batcher = new PartitionedMessageBatcher({
    maxRecordsPerBatch: 1,
    maxFrameBytes: 100,
    maxBatchWaitMs: 1,
    frameBatch: concatFrame,
    sendFrame: (frame, done) => {
      inFlight.push(dec(frame));
      completions.push(done);
    },
  });
  const ha = batcher.enqueue('pa', enc('A'));
  const hb = batcher.enqueue('pb', enc('B'));
  await sleep(30);
  assert.deepEqual([...inFlight].sort(), ['A', 'B'], 'both partitions in flight concurrently');
  for (const complete of completions) complete();
  const [ra, rb] = await Promise.all([ha.result, hb.result]);
  assert.equal(ra.status, 'sent');
  assert.equal(rb.status, 'sent');
});

test('full batch seals immediately without waiting out the batching window', async () => {
  const frames: string[] = [];
  const start = Date.now();
  const batcher = new PartitionedMessageBatcher({
    maxRecordsPerBatch: 2,
    maxFrameBytes: 100,
    maxBatchWaitMs: 1000, // long window: must not be waited out
    frameBatch: concatFrame,
    sendFrame: (frame, done) => {
      frames.push(dec(frame));
      done();
    },
  });
  const h1 = batcher.enqueue('p', enc('a'));
  const h2 = batcher.enqueue('p', enc('b'));
  const [r1, r2] = await Promise.all([h1.result, h2.result]);
  assert.equal(r1.status, 'sent');
  assert.equal(r2.status, 'sent');
  assert.deepEqual(frames, ['ab']);
  assert.ok(Date.now() - start < 500, 'sealed on record-count bound, not on wait expiry');
});

test('wait expiry triggers the unsealed candidate below the record bound', async () => {
  const frames: string[] = [];
  const batcher = new PartitionedMessageBatcher({
    maxRecordsPerBatch: 10, // never reached by a single message
    maxFrameBytes: 100,
    maxBatchWaitMs: 10,
    frameBatch: concatFrame,
    sendFrame: (frame, done) => {
      frames.push(dec(frame));
      done();
    },
  });
  const r = await batcher.enqueue('p', enc('solo')).result;
  assert.equal(r.status, 'sent');
  assert.deepEqual(frames, ['solo']);
});

test('partial ack: received prefix settles, not-received tail is re-framed and retried before later records', async () => {
  const frames: string[] = [];
  const framed: string[] = []; // payload groups actually handed to the framing adapter
  const dones: Array<(err?: unknown, ack?: FrameAck) => void> = [];
  const batcher = new PartitionedMessageBatcher({
    maxRecordsPerBatch: 10,
    maxFrameBytes: 100,
    maxBatchWaitMs: 5,
    maxSendRetries: 2,
    frameBatch: async (payloads) => {
      framed.push(payloads.map(dec).join(''));
      return concatFrame(payloads);
    },
    sendFrame: (frame, done) => {
      frames.push(dec(frame));
      dones.push(done);
    },
  });
  // Settle-once watch: every handle must resolve exactly one result.
  const settleLog: string[] = [];
  const watch = (name: string, h: MessageHandle) => {
    void h.result.then(() => settleLog.push(name));
    return h;
  };
  // Partition p1 gets a 3-record frame; partition p2 stays in flight.
  const a = watch('a', batcher.enqueue('p1', enc('a')));
  const b = watch('b', batcher.enqueue('p1', enc('b')));
  const c = watch('c', batcher.enqueue('p1', enc('c')));
  const z = watch('z', batcher.enqueue('p2', enc('z')));
  await sleep(30);
  assert.deepEqual(frames, ['abc', 'z'], 'both partitions in flight; p2 still sending');

  // p1: first two records confirmed, the third explicitly NOT received.
  dones[0](undefined, { received: 2, tail: 'not-received' });
  const ra = await a.result;
  const rb = await b.result;
  assert.equal(ra.status, 'sent');
  assert.equal(rb.status, 'sent');

  // A new record arrives on p1 while the tail is still being handled.
  const d = watch('d', batcher.enqueue('p1', enc('d')));
  await sleep(30);
  // The retry frame holds ONLY the not-received tail, re-framed by actual
  // bytes; the new record 'd' waits until the tail is dealt with.
  assert.deepEqual(frames, ['abc', 'z', 'c']);
  assert.deepEqual(framed, ['abc', 'z', 'c'], 'tail re-framed from its own payloads');

  // Late/duplicate callbacks of the FIRST send belong to that send only.
  dones[0]();
  dones[0](undefined, { received: 3, tail: 'not-received' });
  await sleep(10);
  assert.deepEqual(frames, ['abc', 'z', 'c'], 'stale callbacks produce no new sends');

  dones[2](); // the retry of 'c' succeeds
  const rc = await c.result;
  assert.equal(rc.status, 'sent');
  assert.ok(
    ra.status === 'sent' && rc.status === 'sent' && rc.batchId !== ra.batchId,
    'retry went out as its own batch',
  );
  await sleep(30);
  assert.deepEqual(frames, ['abc', 'z', 'c', 'd'], 'queued-behind record sent after the tail settled');

  dones[3](); // 'd' succeeds
  dones[1](); // p2 finally finishes
  const [rd, rz] = await Promise.all([d.result, z.result]);
  assert.equal(rd.status, 'sent');
  assert.equal(rz.status, 'sent');
  await sleep(10);
  assert.deepEqual(
    [...settleLog].sort(),
    ['a', 'b', 'c', 'd', 'z'],
    'every record settled exactly once',
  );
});

test('indeterminate receipt: unconfirmed tail settles failed for checking, no retry', async () => {
  const frames: string[] = [];
  let doneCb: ((err?: unknown, ack?: FrameAck) => void) | null = null;
  const batcher = new PartitionedMessageBatcher({
    maxRecordsPerBatch: 10,
    maxFrameBytes: 100,
    maxBatchWaitMs: 5,
    maxSendRetries: 5, // retries available, but 'unknown' must not use them
    frameBatch: concatFrame,
    sendFrame: (frame, done) => {
      frames.push(dec(frame));
      doneCb = done;
    },
  });
  const h1 = batcher.enqueue('p', enc('a'));
  const h2 = batcher.enqueue('p', enc('b'));
  const h3 = batcher.enqueue('p', enc('c'));
  await sleep(20);
  assert.deepEqual(frames, ['abc']);
  doneCb!(undefined, { received: 1, tail: 'unknown' });
  const [r1, r2, r3] = await Promise.all([h1.result, h2.result, h3.result]);
  assert.equal(r1.status, 'sent');
  assert.equal(r2.status, 'failed');
  assert.equal(r3.status, 'failed');
  assert.match(String(r2.status === 'failed' && r2.error), /unconfirmed/);
  assert.match(String(r3.status === 'failed' && r3.error), /unconfirmed/);
  assert.deepEqual(frames, ['abc'], 'indeterminate tail is not retried');
});

test('not-received tail is retried at most maxSendRetries times, then fails', async () => {
  const frames: string[] = [];
  const batcher = new PartitionedMessageBatcher({
    maxRecordsPerBatch: 10,
    maxFrameBytes: 100,
    maxBatchWaitMs: 5,
    maxSendRetries: 1,
    frameBatch: concatFrame,
    sendFrame: (frame, done) => {
      frames.push(dec(frame));
      done(undefined, { received: 0, tail: 'not-received' }); // nothing ever arrives
    },
  });
  const h1 = batcher.enqueue('p', enc('a'));
  const h2 = batcher.enqueue('p', enc('b'));
  const [r1, r2] = await Promise.all([h1.result, h2.result]);
  assert.deepEqual(frames, ['ab', 'ab'], 'one original send + one bounded retry');
  assert.equal(r1.status, 'failed');
  assert.equal(r2.status, 'failed');
  assert.match(String(r1.status === 'failed' && r1.error), /retries exhausted/);
});

test('full-prefix ack (received == frame length) settles everything sent, no retry', async () => {
  const frames: string[] = [];
  const batcher = new PartitionedMessageBatcher({
    maxRecordsPerBatch: 10,
    maxFrameBytes: 100,
    maxBatchWaitMs: 5,
    maxSendRetries: 3,
    frameBatch: concatFrame,
    sendFrame: (frame, done) => {
      frames.push(dec(frame));
      done(undefined, { received: 2, tail: 'not-received' });
    },
  });
  const h1 = batcher.enqueue('p', enc('a'));
  const h2 = batcher.enqueue('p', enc('b'));
  const [r1, r2] = await Promise.all([h1.result, h2.result]);
  assert.equal(r1.status, 'sent');
  assert.equal(r2.status, 'sent');
  assert.deepEqual(frames, ['ab'], 'no tail left to retry');
});
