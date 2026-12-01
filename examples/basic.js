import {
  createQueue,
  createManualClock,
  ERROR_CODES,
} from '../src/index.js';

// A deterministic clock and id source make the whole scenario reproducible.
const clock = createManualClock(Date.UTC(2026, 0, 1, 0, 0, 0));
let idCounter = 0;
const queue = createQueue({
  now: clock.now,
  idFactory: (kind) => `${kind}-${++idCounter}`,
});

queue.subscribe('billing');
queue.subscribe('audit');

// 1. Send a message and keep the publish receipt.
const receipt = queue.publish({
  subject: 'invoice-42',
  body: 'Total: 100.00 EUR',
});
console.log('publish receipt:', receipt);

// 2. The sender notices a mistake before anyone claims it.
clock.advance(500);
const correction = queue.correct({
  publishReceipt: receipt,
  expectedVersion: 1,
  requestId: 'correct-invoice-42',
  content: { subject: 'invoice-42', body: 'Total: 100.00 EUR (VAT included)' },
});
console.log('correction receipt:', correction);
// -> ok, version 2, same position as the publish receipt

// 3. First claim freezes the content for every subscription.
clock.advance(500);
const first = queue.claim('billing');
console.log('billing claim:', first);
console.log('billing sees version', first.version, first.content);

const audit = queue.claim('audit');
console.log('audit sees the same frozen content:', audit.content);

// 4. A later correction is refused, and the refusal says why.
const late = queue.correct({
  publishReceipt: receipt,
  expectedVersion: 2,
  requestId: 'too-late',
  content: { subject: 'invoice-42', body: 'Total: 90.00 EUR' },
});
console.log('late correction:', late.code, '- frozen by', late.frozenBySubscriptionId);

// 5. Redelivery after a nack still uses the frozen body.
queue.nack(audit);
const redelivered = queue.claim('audit');
console.log('redelivery:', redelivered.version, redelivered.content);

// 6. If the correction receipt was lost, re-submitting the same request id
//    returns the original outcome, even though the message is now claimed.
const replay = queue.correct({
  publishReceipt: receipt,
  expectedVersion: 1,
  requestId: 'correct-invoice-42',
  content: { subject: 'invoice-42', body: 'Total: 100.00 EUR (VAT included)' },
});
console.log('replayed correction:', replay);
console.log('identical to original:', JSON.stringify(replay) === JSON.stringify(correction));

if (late.code !== ERROR_CODES.CONTENT_FROZEN) {
  throw new Error('expected the late correction to be refused');
}
