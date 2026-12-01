# payload-delivery

消息头先到，正文按订阅凭证取用。

A message body is stored **once** in the broker. Subscribers receive the
message header and a per-subscription, per-pickup **claim** (领取凭证); they may
use that claim later to open a chunked read of the body.

The delivery layer is a plain Node.js module with no runtime dependencies.

## Install / load

```js
const { PayloadStore, createBroker, DeliveryError, ErrorCodes, ClaimStatus } = require('payload-delivery');
```

Run the tests with:

```sh
npm test
```

## Quick start

```js
const { PayloadStore, createBroker } = require('payload-delivery');

const store = new PayloadStore({ dir: './.payloads' });
await store.init();

const broker = createBroker({
  store,
  now: () => Date.now(),   // inject a clock so expiry is testable
  ttl: 30_000,             // claim lifetime in ms
  chunkSize: 64 * 1024,    // default read chunk size
});

broker.publish('msg-1', body, { subscribers: ['alice', 'bob'] });

// Header first, with a claim for this pickup.
const { header, claim } = broker.dispatch('msg-1', 'alice');

// Later, when the body is actually needed:
const reader = await broker.openBody('msg-1', 'alice', { claim: claim.token });
for await (const chunk of reader) {
  process.stdout.write(chunk);
}
```

## Concepts

| Term | Meaning |
| --- | --- |
| Message | One header plus exactly one stored body. |
| Subscription | A consumer of a message (id or `{ id, ack, timeout }` descriptor). |
| Claim | A credential bound to one subscription and one pickup attempt, valid for `ttl` ms. |
| Reader | A chunked read stream opened by exchanging a live claim. |
| Ack | The subscription confirmed the message; it is no longer a possible receiver. |
| Timeout | The subscription did not receive the message; it stays a possible receiver and may retry. |

## API

### `new PayloadStore({ dir, chunkSize?, onError? })`

Local, file-backed body storage. Bodies are written atomically and reference
counted.

- `await store.init()` – create the directory.
- `store.put(id, bytes)` – write a body once; returns its byte length.
- `await store.open(id, { chunkSize })` – chunked read stream (hold a retain).
- `store.retain(id)` / `store.release(id)` – reference counting; the file is
  unlinked when the last reference is released.
- `await store.removed(id)` – resolves when the body has been unlinked.
- `store.retain(id)` returns `false` once reclamation has begun.

### `createBroker({ store, now, ttl, chunkSize?, onError? })`

- `publish(messageId, body, { subscribers?, chunkSize? }) -> header`
  Stores the body once and registers the given subscribers.
- `subscribe(messageId, spec) -> header`
  Adds a subscriber until the message is sealed.
- `issueClaim(messageId, subscriberId) -> claim`
  Issues a new claim for a subscription.
- `dispatch(messageId, subscriberId) -> { header, claim }`
  The usual header-first handoff.
- `inspectClaim(token) -> { status, messageId, subscriberId, attempt, expiresAt }`
  `status` is `live`, `used`, `expired`, `revoked`, or `unknown`. Tokens stay
  explainable after expiry, use, revocation, and reclamation.
- `openBody(messageId, subscriberId, { claim?, chunkSize? }) -> Promise<Reader>`
  Exchanges a live claim for a chunked reader. Without a token it reuses the
  subscription's current live claim, issuing one if needed.
- `readBody(messageId, subscriberId, options?) -> Promise<Buffer>`
  Convenience: open, drain, return the whole body.
- `ack(messageId, subscriberId)` – confirm the current round.
- `timeout(messageId, subscriberId)` – record a missed round; the subscription
  may retry.
- `unsubscribe(messageId, subscriberId)` – remove a subscription for good and
  revoke its live claims.
- `seal(messageId)` – freeze the subscriber set; existing claims/readers are
  honoured.
- `header(messageId)` / `state(messageId)` / `live(messageId)`
- `await broker.reclaimed(messageId)` – resolves once the body is unlinked.

### `Reader`

Async iterable of `Buffer` chunks.

- `reader.bytesRead` – bytes yielded so far.
- `reader.length` – full body size.
- `reader.close()` / `reader.destroy()` – stop early; safe at any time.
- `await reader.readAll()` – drain to one `Buffer`.

## Guarantees

- **One body per message.** Publishing stores the body exactly once, no matter
  how many subscribers there are.
- **Header before body.** `publish`/`dispatch` return a header; the body needs a
  claim.
- **Claims are scoped.** A claim is bound to one subscription and one pickup
  attempt. Presenting it for another subscription fails with `CLAIM_NOT_OWNED`;
  using it twice fails with `CLAIM_USED`.
- **Claims expire.** From `now >= issuedAt + ttl` a claim cannot open a new
  reader (`CLAIM_EXPIRED`). A fresh claim may be issued for the next attempt and
  reads the body from byte 0.
- **Open reads are never cut off.** A reader that opened successfully runs to
  the end or until you close it, even after its claim expires or a subscription
  acks.
- **Reclamation is safe.** The body is unlinked only when no subscription can
  still receive it (every subscription acked or was removed, or the message is
  sealed), no live claim exists, and no reader is open. Timed-out subscriptions
  count as possible receivers, so the body survives for a retry.
- **Ack and timeout are independent of open reads.** Confirming one
  subscription and timing out another neither interrupts an open reader nor
  prevents a new round of claims from reading the complete body again.

## Errors

Every failure is a `DeliveryError` with a stable `code`:

`INVALID_ARGUMENT`, `UNKNOWN_MESSAGE`, `DUPLICATE_MESSAGE`, `MESSAGE_SEALED`,
`UNKNOWN_SUBSCRIBER`, `DUPLICATE_SUBSCRIBER`, `SUBSCRIPTION_CLOSED`,
`UNKNOWN_CLAIM`, `CLAIM_NOT_OWNED`, `CLAIM_EXPIRED`, `CLAIM_USED`,
`CLAIM_REVOKED`, `PAYLOAD_GONE`.

## Demo

```sh
npm run demo
```
