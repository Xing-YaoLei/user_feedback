'use strict';

const { createDelivery, createBroker, ClaimStatus } = require('./delivery');
const { PayloadStore } = require('./payload-store');
const { DeliveryError, ErrorCodes } = require('./errors');

/**
 * Header-first, claim-gated payload delivery.
 *
 * Quick start:
 *
 *   const { PayloadStore, createBroker } = require('payload-delivery');
 *
 *   const store = new PayloadStore({ dir: './.payloads' });
 *   await store.init();
 *
 *   const broker = createBroker({ store, now: () => Date.now(), ttl: 30_000 });
 *   broker.publish('m-1', body, { subscribers: ['a', 'b'] });
 *
 *   const { header, claim } = broker.dispatch('m-1', 'a');
 *   const reader = await broker.openBody('m-1', 'a', { claim: claim.token });
 *   for await (const chunk of reader) { ... }
 */
module.exports = {
  createDelivery,
  createBroker,
  PayloadStore,
  DeliveryError,
  ErrorCodes,
  ClaimStatus,
};
