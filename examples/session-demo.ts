/**
 * Session demo: a response fits only part of the partitions, the connection
 * drops, new records land, and the resend must return the original pack.
 * Acks advance only the partitions that actually returned records.
 *
 * Run with `node examples/session-demo.ts`.
 */
import { InMemoryLogAdapter } from '../src/adapters/in-memory.ts';
import { LongPollReader } from '../src/reader.ts';

const adapter = new InMemoryLogAdapter(['orders', 'payments']);
const reader = new LongPollReader(adapter);
const session = reader.session();

adapter.appendBatch([
  { partition: 'orders', value: 'order-1', bytes: 8 },
  { partition: 'payments', value: 'payment-1', bytes: 8 },
]);

// maxBytes 10 fits exactly one 8-byte record, so the response only covers
// `orders`; `payments` was skipped by the round-robin pack.
const request = {
  partitions: ['orders', 'payments'],
  minBytes: 100,
  maxBytes: 10,
  maxRecords: 8,
  waitMs: 0,
};

const first = await session.read(request);
console.log(
  `response gen=${first.generation} rev=${first.revision} nextOffsets=${JSON.stringify(first.nextOffsets)}`,
  first.partitions.map((p) => `${p.partition}=[${p.records.map((r) => r.value).join(',')}]`).join(' '),
);
console.log('positions before ack:', JSON.stringify(session.positions));

// Connection dropped; producers keep writing in the meantime.
adapter.appendBatch([
  { partition: 'orders', value: 'order-2', bytes: 8 },
  { partition: 'payments', value: 'payment-2', bytes: 8 },
]);

const retry = await session.read(request);
console.log(
  `resend  gen=${retry.generation} rev=${retry.revision} nextOffsets=${JSON.stringify(retry.nextOffsets)}`,
  retry.partitions.map((p) => `${p.partition}=[${p.records.map((r) => r.value).join(',')}]`).join(' '),
);

const ack = session.ack(retry);
console.log(`ack committed=${ack.committed} advanced=${JSON.stringify(ack.advanced)}`);
console.log('positions after ack: ', JSON.stringify(session.positions));

const next = await session.read({ ...request, maxBytes: 100 });
console.log(
  `next    gen=${next.generation} rev=${next.revision}`,
  next.partitions.map((p) => `${p.partition}=[${p.records.map((r) => r.value).join(',')}]`).join(' '),
);

session.reset();
console.log('after reset:', JSON.stringify(session.positions), 'retained:', session.retained);
console.log('live adapter subscriptions:', adapter.subscriberCount);
