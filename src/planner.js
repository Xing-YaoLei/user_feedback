import { BusConfigError } from './errors.js';

/**
 * Path selection.
 *
 * A path is a sequence of conversion steps starting at the published source
 * version and ending at one of the versions a subscriber accepts. A path is
 * "qualified" when:
 *   1. every field the subscriber requires exists in the published payload, and
 *   2. every step on the path declares that it retains all of those fields.
 *
 * Among qualified paths the winner is decided by, in order:
 *   1. lowest total cost,
 *   2. fewest steps,
 *   3. lexicographically smallest sequence of numeric step ids.
 *
 * Because costs are non-negative and the secondary keys only grow when a path
 * is extended, a Dijkstra-style search with the full tuple as its key is
 * correct: the first accepted-version node popped from the queue carries the
 * globally best qualified path.
 */

function compareStepIdSequences(a, b) {
  const common = Math.min(a.length, b.length);
  for (let i = 0; i < common; i += 1) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return a.length - b.length;
}

function compareKeys(a, b) {
  if (a.cost !== b.cost) return a.cost - b.cost;
  if (a.stepCount !== b.stepCount) return a.stepCount - b.stepCount;
  return compareStepIdSequences(a.stepIds, b.stepIds);
}

class MinHeap {
  constructor(compare) {
    this._items = [];
    this._compare = compare;
  }

  get size() {
    return this._items.length;
  }

  push(item) {
    const items = this._items;
    items.push(item);
    let index = items.length - 1;
    while (index > 0) {
      const parent = (index - 1) >> 1;
      if (this._compare(items[index].key, items[parent].key) >= 0) break;
      [items[index], items[parent]] = [items[parent], items[index]];
      index = parent;
    }
  }

  pop() {
    const items = this._items;
    if (items.length === 0) return undefined;
    const top = items[0];
    const last = items.pop();
    if (items.length > 0) {
      items[0] = last;
      let index = 0;
      while (true) {
        const left = index * 2 + 1;
        const right = left + 1;
        let smallest = index;
        if (left < items.length && this._compare(items[left].key, items[smallest].key) < 0) {
          smallest = left;
        }
        if (right < items.length && this._compare(items[right].key, items[smallest].key) < 0) {
          smallest = right;
        }
        if (smallest === index) break;
        [items[index], items[smallest]] = [items[smallest], items[index]];
        index = smallest;
      }
    }
    return top;
  }
}

function stepRetainsAll(step, requiredFields) {
  for (const field of requiredFields) {
    if (!step.retains.includes(field)) return false;
  }
  return true;
}

function intersectRetains(steps, sourceFields) {
  const retained = new Set(sourceFields);
  for (const step of steps) {
    for (const field of retained) {
      if (!step.retains.includes(field)) retained.delete(field);
    }
  }
  return Array.from(retained).sort();
}

function buildPath(steps, key, sourceFields) {
  const targetVersion = steps.length === 0 ? key.targetVersion : steps[steps.length - 1].to;
  return {
    steps,
    stepIds: key.stepIds.slice(),
    cost: key.cost,
    stepCount: key.stepCount,
    targetVersion,
    retainedFields: intersectRetains(steps, sourceFields),
  };
}

/**
 * Find the best qualified path for one subscriber.
 *
 * @param {object} graph  frozen graph produced by normalizeGraph()
 * @param {object} options
 * @param {string} options.from               source version of the publication
 * @param {string[]} options.accepts          versions the subscriber accepts
 * @param {string[]} [options.requiredFields] fields that must survive
 * @param {Set<string>} options.sourceFields  own fields present in the payload
 * @returns {{ok: true, path: object} | {ok: false, reason: string, missingSourceFields?: string[]}}
 */
export function findBestPath(graph, { from, accepts, requiredFields = [], sourceFields }) {
  const targets = new Set(accepts);
  const required = requiredFields.slice();
  const missingSourceFields = required.filter((field) => !sourceFields.has(field));

  if (missingSourceFields.length > 0) {
    // "Retain" presupposes the field exists: no conversion can qualify a
    // required field that the published payload never carried.
    return { ok: false, reason: 'no_qualified_path', missingSourceFields };
  }

  const emptyKey = { cost: 0, stepCount: 0, stepIds: [], targetVersion: from };
  if (targets.has(from)) {
    return { ok: true, path: buildPath([], emptyKey, sourceFields) };
  }

  const startKey = { cost: 0, stepCount: 0, stepIds: [], targetVersion: from };
  const bestByNode = new Map([[from, startKey]]);
  const heap = new MinHeap(compareKeys);
  heap.push({ node: from, steps: [], key: startKey });

  while (heap.size > 0) {
    const entry = heap.pop();
    const best = bestByNode.get(entry.node);
    if (best && compareKeys(best, entry.key) < 0) {
      // A strictly better path to this node was already settled; stale entry.
      continue;
    }

    if (targets.has(entry.node)) {
      return { ok: true, path: buildPath(entry.steps, entry.key, sourceFields) };
    }

    const outgoing = graph.adjacency.get(entry.node);
    if (!outgoing) continue;

    for (const step of outgoing) {
      if (!stepRetainsAll(step, required)) continue;

      const key = {
        cost: entry.key.cost + step.cost,
        stepCount: entry.key.stepCount + 1,
        stepIds: [...entry.key.stepIds, step.id],
        targetVersion: step.to,
      };
      const existing = bestByNode.get(step.to);
      if (existing && compareKeys(existing, key) <= 0) continue;

      bestByNode.set(step.to, key);
      heap.push({ node: step.to, steps: [...entry.steps, step], key });
    }
  }

  return { ok: false, reason: 'no_qualified_path' };
}

export { compareKeys, compareStepIdSequences };
