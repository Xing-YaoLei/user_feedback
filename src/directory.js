'use strict';

const {
  normalizeCapabilities,
  capabilitiesKey,
  project,
  projectIndexed,
  indexDocument,
  computeChanges,
} = require('./projection');

const EMPTY_DOCUMENT = Object.freeze({ regions: {}, instances: [] });

function cloneDocument(document) {
  return structuredClone(document);
}

function normalizeHandler(handler) {
  if (typeof handler === 'function') return handler;
  if (handler !== null && typeof handler === 'object' && typeof handler.next === 'function') {
    return handler.next.bind(handler);
  }
  throw new TypeError('subscriber must be a function or an object with a "next" method');
}

/**
 * A directory whose document can be replaced atomically.
 *
 * `update()` swaps the whole document snapshot. Relay records and instance
 * entries may move in the same call; every subscriber then receives one
 * `update` event whose `changes` describe only the difference between the new
 * projected view and the last view that subscriber was given.
 */
class Directory {
  #document;
  #revision = 0;
  #subscribers = new Set();
  #closed = false;

  constructor(document = EMPTY_DOCUMENT) {
    indexDocument(document);
    this.#document = cloneDocument(document);
  }

  /** Monotonic counter of accepted document replacements. */
  get revision() {
    return this.#revision;
  }

  /** Current document snapshot (a defensive copy). */
  get document() {
    return cloneDocument(this.#document);
  }

  /** Project the current document for one caller profile. */
  project(capabilities) {
    return project(this.#document, capabilities);
  }

  /**
   * Replace the directory document atomically.
   *
   * Validation happens before anything is committed: a rejected update leaves
   * the document, the revision and every subscriber view unchanged.
   *
   * @param {object} document complete next directory document
   * @returns {{revision: number, notifications: number}} number of subscribers
   *   that received an actual change
   */
  update(document) {
    if (this.#closed) throw new Error('directory is closed');
    // Validate before committing anything, and keep the relay index built
    // during validation so the whole update costs one pass over the document.
    const relayByRegion = indexDocument(document);
    const nextDocument = cloneDocument(document);

    // Project once per distinct capability profile, then diff against the
    // last view each subscriber actually received.
    const views = new Map();
    const deliveries = [];
    for (const subscriber of this.#subscribers) {
      let view = views.get(subscriber.key);
      if (!view) {
        view = projectIndexed(nextDocument, subscriber.capabilities, relayByRegion);
        views.set(subscriber.key, view);
      }
      if (view.digest === subscriber.lastView.digest) continue;
      deliveries.push({ subscriber, view, changes: computeChanges(subscriber.lastView, view) });
    }

    this.#document = nextDocument;
    this.#revision += 1;

    const revision = this.#revision;
    const failures = [];
    let notifications = 0;
    for (const { subscriber, view, changes } of deliveries) {
      // A handler may unsubscribe another subscriber mid-delivery; skip it.
      if (!this.#subscribers.has(subscriber)) continue;
      try {
        subscriber.next({ type: 'update', revision, changes, view });
        subscriber.lastView = view;
        notifications += 1;
      } catch (error) {
        // Leave lastView untouched: the next delivery for this subscriber will
        // still describe everything it has not seen yet.
        failures.push(error);
      }
    }
    if (failures.length > 0) {
      throw failures.length === 1 ? failures[0] : new AggregateError(failures, 'subscriber handlers failed');
    }
    return { revision, notifications };
  }

  /**
   * Subscribe to projections for one caller capability profile.
   *
   * With `immediate` (the default) the handler first receives a `snapshot`
   * event carrying the current view. Later `update` events carry `changes`
   * relative to the previously received view — never the whole view unless
   * everything changed.
   *
   * @param {object|string|string[]} capabilities caller profile
   * @param {Function|{next: Function}} handler
   * @param {{immediate?: boolean}} [options]
   * @returns {() => void} unsubscribe function
   */
  subscribe(capabilities, handler, options = {}) {
    if (this.#closed) throw new Error('directory is closed');
    const profile = normalizeCapabilities(capabilities);
    const subscriber = {
      capabilities: profile,
      key: capabilitiesKey(profile),
      next: normalizeHandler(handler),
      lastView: project(this.#document, profile),
    };
    this.#subscribers.add(subscriber);

    if (options.immediate !== false) {
      try {
        subscriber.next({
          type: 'snapshot',
          revision: this.#revision,
          changes: computeChanges(null, subscriber.lastView),
          view: subscriber.lastView,
        });
      } catch (error) {
        this.#subscribers.delete(subscriber);
        throw error;
      }
    }

    return () => {
      this.#subscribers.delete(subscriber);
    };
  }

  close() {
    this.#closed = true;
    this.#subscribers.clear();
  }
}

function createDirectory(document) {
  return new Directory(document);
}

module.exports = { Directory, createDirectory, EMPTY_DOCUMENT };
