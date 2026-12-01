import { BusConfigError, describeError, isPlainObject } from './errors.js';
import { describeGraph, normalizeGraph } from './graph.js';
import { findBestPath } from './planner.js';

function defaultClone(value) {
  return structuredClone(value);
}

function summarizeStep(step) {
  return {
    id: step.id,
    from: step.from,
    to: step.to,
    cost: step.cost,
    retains: step.retains.slice(),
    label: step.label,
  };
}

function summarizePath(path) {
  return path.stepIds.map((id, index) => {
    const step = path.steps[index];
    return { id, index, ...summarizeStep(step) };
  });
}

function ownKeys(value) {
  return new Set(Object.keys(value));
}

function deepFreeze(value, seen = new Set()) {
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return value;
  seen.add(value);
  for (const key of Reflect.ownKeys(value)) {
    deepFreeze(value[key], seen);
  }
  return Object.freeze(value);
}

function freezePublication(publication) {
  return deepFreeze({
    id: publication.id,
    version: publication.version,
    payload: publication.payload,
    headers: publication.headers,
  });
}

/**
 * Normalise a subscriber contract. Contracts are copied so later mutation of
 * the caller's object cannot change an in-flight or future publication.
 */
function normalizeContract(raw, autoId) {
  if (!isPlainObject(raw)) {
    throw new BusConfigError('subscription contract must be a plain object');
  }

  const id = raw.id === undefined ? autoId : raw.id;
  if (typeof id !== 'string' || id.length === 0) {
    throw new BusConfigError('subscription id must be a non-empty string');
  }

  const rawAccepts = raw.accepts;
  let accepts;
  if (typeof rawAccepts === 'string') {
    accepts = [rawAccepts];
  } else if (Array.isArray(rawAccepts)) {
    accepts = rawAccepts;
  } else {
    throw new BusConfigError(`subscription "${id}" must declare accepts as a version or array of versions`);
  }
  if (accepts.length === 0) {
    throw new BusConfigError(`subscription "${id}" accepts no versions`);
  }
  const acceptList = [];
  for (const version of accepts) {
    if (typeof version !== 'string' || version.length === 0) {
      throw new BusConfigError(`subscription "${id}" accepts must contain only non-empty strings`);
    }
    if (!acceptList.includes(version)) acceptList.push(version);
  }

  const rawRequired = raw.requiredFields === undefined ? [] : raw.requiredFields;
  if (!Array.isArray(rawRequired)) {
    throw new BusConfigError(`subscription "${id}" requiredFields must be an array`);
  }
  const requiredFields = [];
  for (const field of rawRequired) {
    if (typeof field !== 'string' || field.length === 0) {
      throw new BusConfigError(`subscription "${id}" requiredFields must contain only non-empty strings`);
    }
    if (!requiredFields.includes(field)) requiredFields.push(field);
  }

  const mustDeliver = raw.mustDeliver === undefined ? false : raw.mustDeliver;
  if (typeof mustDeliver !== 'boolean') {
    throw new BusConfigError(`subscription "${id}" mustDeliver must be a boolean`);
  }

  const handler = raw.handler === undefined ? null : raw.handler;
  if (handler !== null && typeof handler !== 'function') {
    throw new BusConfigError(`subscription "${id}" handler must be a function`);
  }

  return Object.freeze({
    id,
    accepts: Object.freeze(acceptList),
    requiredFields: Object.freeze(requiredFields),
    mustDeliver,
    handler,
  });
}

/**
 * An event bus whose deliveries are shaped before dispatch by a version
 * conversion graph. See README.md for the contract semantics.
 */
export class ContractBus {
  /**
   * @param {object} [options]
   * @param {object|Array} [options.graph]  conversion graph ({ steps: [...] })
   * @param {() => number|string} [options.now]  controllable clock adapter
   * @param {(value: any) => any} [options.clone] payload isolation adapter
   * @param {(seq: number) => string} [options.idFactory] publication id adapter
   */
  constructor(options = {}) {
    if (!isPlainObject(options)) {
      throw new BusConfigError('bus options must be a plain object');
    }

    const now = options.now === undefined ? () => Date.now() : options.now;
    if (typeof now !== 'function') throw new BusConfigError('options.now must be a function');

    const clone = options.clone === undefined ? defaultClone : options.clone;
    if (typeof clone !== 'function') throw new BusConfigError('options.clone must be a function');

    const idFactory = options.idFactory === undefined ? null : options.idFactory;
    if (idFactory !== null && typeof idFactory !== 'function') {
      throw new BusConfigError('options.idFactory must be a function');
    }

    this._now = now;
    this._clone = clone;
    this._idFactory = idFactory;
    this._seq = 0;
    this._graph = normalizeGraph(options.graph);
    this._subscriptions = [];
  }

  /** Serialisable snapshot of the currently configured graph. */
  describeGraph() {
    return describeGraph(this._graph);
  }

  /**
   * Replace the conversion graph. A publication that is already in progress
   * keeps using the graph it captured when publish() started.
   */
  updateGraph(graph) {
    this._graph = normalizeGraph(graph);
    return this.describeGraph();
  }

  /** Current subscriptions, in delivery order. */
  listSubscriptions() {
    return this._subscriptions.map((subscription) =>
      Object.freeze({
        id: subscription.id,
        accepts: subscription.accepts,
        requiredFields: subscription.requiredFields,
        mustDeliver: subscription.mustDeliver,
      }),
    );
  }

  /**
   * Register a subscriber contract.
   *
   * @param {object} contract
   * @param {string} [contract.id]
   * @param {string|string[]} contract.accepts
   * @param {string[]} [contract.requiredFields]
   * @param {boolean} [contract.mustDeliver]
   * @param {Function} [contract.handler]
   * @returns {{id: string, unsubscribe: () => boolean}}
   */
  subscribe(contract) {
    // Auto ids must stay unique across subscribe/unsubscribe churn.
    let autoId = `sub-${this._subscriptions.length + 1}`;
    let suffix = this._subscriptions.length + 1;
    while (this._subscriptions.some((sub) => sub.id === autoId)) {
      suffix += 1;
      autoId = `sub-${suffix}`;
    }

    const subscription = normalizeContract(contract, autoId);
    if (this._subscriptions.some((sub) => sub.id === subscription.id)) {
      throw new BusConfigError(`subscription id "${subscription.id}" is already registered`);
    }

    this._subscriptions.push(subscription);

    let active = true;
    return Object.freeze({
      id: subscription.id,
      unsubscribe: () => {
        if (!active) return false;
        active = false;
        const index = this._subscriptions.indexOf(subscription);
        if (index === -1) return false;
        this._subscriptions.splice(index, 1);
        return true;
      },
    });
  }

  /**
   * Publish one message from a source version.
   *
   * The graph and subscription list are snapshotted when this method is called.
   * All branches are planned and adapted before any handler is invoked, so a
   * branch that must be held cannot leak a partial delivery to another branch.
   *
   * @param {{version: string, payload: object, id?: string, headers?: object}} publication
   */
  publish(publication) {
    if (!isPlainObject(publication)) {
      throw new BusConfigError('publish() expects a plain object with version and payload');
    }

    const version = publication.version;
    if (typeof version !== 'string' || version.length === 0) {
      throw new BusConfigError('publication.version must be a non-empty source version string');
    }

    if (!isPlainObject(publication.payload)) {
      throw new BusConfigError('publication.payload must be a plain object');
    }

    let id = publication.id;
    if (id === undefined) {
      this._seq += 1;
      id = this._idFactory ? this._idFactory(this._seq) : `pub-${this._seq}`;
      if (typeof id !== 'string' || id.length === 0) {
        throw new BusConfigError('idFactory must return a non-empty string');
      }
    } else if (typeof id !== 'string' || id.length === 0) {
      throw new BusConfigError('publication.id must be a non-empty string when provided');
    } else {
      // A caller-supplied id still consumes a sequence slot so auto ids stay
      // monotonic across mixed usage.
      this._seq += 1;
    }

    const headers = publication.headers === undefined ? {} : publication.headers;
    if (!isPlainObject(headers)) {
      throw new BusConfigError('publication.headers must be a plain object when provided');
    }

    // The payload is copied once here so caller mutation after publish()
    // cannot affect adaptation or a pending retry.
    const sourcePayload = this._clone(publication.payload);
    if (!isPlainObject(sourcePayload)) {
      throw new BusConfigError('publication.payload must clone to a plain object');
    }
    const frozenHeaders = this._clone(headers);

    const publicationRecord = freezePublication({
      id,
      version,
      payload: sourcePayload,
      headers: frozenHeaders,
    });
    const timestamp = this._now();

    // One publication reads exactly one graph version and one subscription list.
    const graphSnapshot = this._graph;
    const subscribers = this._subscriptions.slice();
    const sourceFields = ownKeys(sourcePayload);

    const branches = subscribers.map((subscriber) => {
      const plan = findBestPath(graphSnapshot, {
        from: version,
        accepts: subscriber.accepts,
        requiredFields: subscriber.requiredFields,
        sourceFields,
      });
      return { subscriber, plan };
    });

    const failures = [];
    const prepared = [];
    let mustDeliverFailure = false;

    for (const branch of branches) {
      const { subscriber, plan } = branch;

      if (!plan.ok) {
        const missingSourceFields = plan.missingSourceFields ?? [];
        failures.push({
          type: 'unroutable',
          subscriberId: subscriber.id,
          mustDeliver: subscriber.mustDeliver,
          acceptedVersions: subscriber.accepts.slice(),
          requiredFields: subscriber.requiredFields.slice(),
          missingSourceFields,
          message:
            missingSourceFields.length > 0
              ? `source version "${version}" does not carry required fields: ${missingSourceFields.join(', ')}`
              : `no qualified conversion path from "${version}" to ${subscriber.accepts.join('|')}`,
        });
        if (subscriber.mustDeliver) mustDeliverFailure = true;
        continue;
      }

      const path = plan.path;
      let current = this._clone(sourcePayload);
      let stuck = null;

      for (let index = 0; index < path.steps.length; index += 1) {
        const step = path.steps[index];
        const context = {
          publicationId: id,
          sourceVersion: version,
          subscriberId: subscriber.id,
          targetVersion: path.targetVersion,
          requiredFields: subscriber.requiredFields,
          pathIndex: index,
          step: summarizeStep(step),
          stepId: step.id,
          timestamp,
        };

        try {
          // A step without a convert function is a pure version rename; it
          // still has to honour its retain declaration.
          const next = step.convert ? step.convert(current, context) : current;
          if (next !== undefined && typeof next.then === 'function') {
            throw new TypeError(`conversion step ${step.id} returned a promise; conversions must be synchronous`);
          }
          const output = next === undefined ? current : next;
          if (!isPlainObject(output)) {
            throw new TypeError(
              `conversion step ${step.id} must return a plain object (or mutate and return undefined)`,
            );
          }
          // A step claims it retains these fields; verify the actual output
          // rather than trusting the declaration alone.
          for (const field of subscriber.requiredFields) {
            if (!Object.prototype.hasOwnProperty.call(output, field)) {
              throw new TypeError(
                `conversion step ${step.id} dropped required field "${field}" despite declaring it retained`,
              );
            }
          }
          current = output;
        } catch (error) {
          stuck = {
            type: 'conversion',
            subscriberId: subscriber.id,
            mustDeliver: subscriber.mustDeliver,
            stepId: step.id,
            stepIndex: index,
            from: step.from,
            to: step.to,
            label: step.label,
            step: summarizeStep(step),
            path: summarizePath(path),
            requiredFields: subscriber.requiredFields.slice(),
            targetVersion: path.targetVersion,
            message: describeError(error),
            error,
          };
          break;
        }
      }

      if (stuck) {
        failures.push(stuck);
        if (subscriber.mustDeliver) mustDeliverFailure = true;
        continue;
      }

      prepared.push({
        subscriber,
        path,
        message: current,
        targetVersion: path.targetVersion,
      });
    }

    if (mustDeliverFailure) {
      // No handler has run yet: every branch of this publication is held so
      // the caller can republish after fixing the cause.
      const heldBranches = branches.map(({ subscriber, plan }) => {
        const failure = failures.find((entry) => entry.subscriberId === subscriber.id);
        const isPrepared = prepared.some((entry) => entry.subscriber.id === subscriber.id);
        return {
          subscriberId: subscriber.id,
          mustDeliver: subscriber.mustDeliver,
          state: failure ? 'failed' : 'held',
          targetVersion: plan.ok ? plan.path.targetVersion : null,
          path: plan.ok ? summarizePath(plan.path) : null,
          failureType: failure ? failure.type : null,
          prepared: isPrepared,
        };
      });

      return {
        id,
        sourceVersion: version,
        timestamp,
        status: 'pending',
        deliveries: [],
        failures,
        heldBranches,
        pending: {
          reason: 'must-deliver-branch-failed',
          failedSubscriberIds: failures
            .filter((failure) => failure.mustDeliver)
            .map((failure) => failure.subscriberId),
          retryPublication: publicationRecord,
        },
        publication: publicationRecord,
      };
    }

    const deliveries = [];
    for (const branch of prepared) {
      const { subscriber, path, message, targetVersion } = branch;
      const meta = {
        publicationId: id,
        sourceVersion: version,
        subscriberId: subscriber.id,
        targetVersion,
        requiredFields: subscriber.requiredFields.slice(),
        retainedFields: path.retainedFields.slice(),
        path: summarizePath(path),
        timestamp,
        headers: frozenHeaders,
      };

      if (subscriber.handler) {
        try {
          subscriber.handler(message, meta);
        } catch (error) {
          failures.push({
            type: 'handler',
            subscriberId: subscriber.id,
            mustDeliver: subscriber.mustDeliver,
            targetVersion,
            message: describeError(error),
            error,
          });
          continue;
        }
      }

      deliveries.push({
        subscriberId: subscriber.id,
        targetVersion,
        path: summarizePath(path),
        retainedFields: path.retainedFields.slice(),
        message,
        meta,
      });
    }

    let status;
    if (failures.length === 0) {
      status = 'delivered';
    } else if (deliveries.length > 0) {
      status = 'partial';
    } else {
      status = 'failed';
    }

    return {
      id,
      sourceVersion: version,
      timestamp,
      status,
      deliveries,
      failures,
      heldBranches: [],
      pending: null,
      publication: publicationRecord,
    };
  }
}

export function createBus(options) {
  return new ContractBus(options);
}
