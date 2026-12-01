/**
 * Generation-scoped callback router.
 *
 * Every external callback produced by a queue instance — a publish receipt
 * confirmation, an unsubscribe acknowledgement or the reclamation hook — is
 * posted as a {@link CallbackRecord} through this router and handed to the
 * configured {@link Delivery} adapter.
 *
 * Two guarantees follow from this indirection:
 *
 * 1. **Ordering control.** With a {@link ManualDelivery} the whole batch of
 *    old-generation callbacks can be held until a same-name rebuild has been
 *    accepted; with the default microtask delivery the canonical promise-chain
 *    rebuild is observed before the terminal callbacks run.
 * 2. **Generation attribution.** A record always carries `name` +
 *    `generation`; the `work` closure captures the owning instance. Late
 *    callbacks from generation 1 therefore cannot touch generation 2's
 *    subscribers or backlog.
 *
 * @module temp-queue/callback-router
 */

/**
 * @typedef {object} CallbackRecord
 * @property {string} kind One of `publish-receipt`, `unsubscribe`, `reclaim`.
 * @property {string} name Queue name.
 * @property {number} generation Owning instance generation (per name).
 * @property {number} seq Router-local monotonic sequence.
 * @property {*} [detail] Kind-specific payload (must be JSON-safe-ish).
 */

export class CallbackRouter {
  /**
   * @param {object} options
   * @param {import('./delivery.js').Delivery} options.delivery Delivery adapter.
   * @param {import('./queue-manager.js').QueueManager} [options.manager]
   *        Manager used to emit `callback:delivered` / `callback:error`.
   */
  constructor({ delivery, manager = null }) {
    if (!delivery || typeof delivery.schedule !== 'function') {
      throw new TypeError('CallbackRouter requires a delivery adapter with schedule()');
    }
    /** @type {import('./delivery.js').Delivery} */
    this._delivery = delivery;
    /** @type {import('./queue-manager.js').QueueManager|null} */
    this._manager = manager;
    this._sequence = 0;
  }

  /**
   * Post a callback record whose side effect is `work`.
   *
   * The returned promise settles (never rejects) once the delivered task has
   * run and `work` has settled. It resolves to `{ record, value }` where
   * `value` is the work's return value (or `undefined` when work threw).
   *
   * @param {Omit<CallbackRecord, 'seq'>} record Input record.
   * @param {() => *} [work] Callback side effect (may be sync or async).
   * @returns {Promise<{record: CallbackRecord, value: *}>}
   */
  post(record, work = null) {
    /** @type {CallbackRecord} */
    const fullRecord = { ...record, seq: ++this._sequence };

    return new Promise((resolve) => {
      this._delivery.schedule(() => {
        let workResult;
        try {
          workResult = work ? work() : undefined;
        } catch (error) {
          this._manager?.emit('callback:error', { record: fullRecord, error });
        }

        Promise.resolve(workResult).then(
          (value) => {
            this._manager?.emit('callback:delivered', fullRecord);
            resolve({ record: fullRecord, value });
          },
          (error) => {
            this._manager?.emit('callback:error', { record: fullRecord, error });
            this._manager?.emit('callback:delivered', fullRecord);
            resolve({ record: fullRecord, value: undefined });
          },
        );
      });
    });
  }
}
