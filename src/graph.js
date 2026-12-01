import { BusConfigError, isPlainObject } from './errors.js';

function assertVersion(value, path) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new BusConfigError(`${path} must be a non-empty string`);
  }
  return value;
}

function normalizeStep(raw, index, seenIds) {
  if (!isPlainObject(raw)) {
    throw new BusConfigError(`graph.steps[${index}] must be a plain object`);
  }

  const { id } = raw;
  if (!Number.isInteger(id) || id < 0) {
    throw new BusConfigError(
      `graph.steps[${index}].id must be a non-negative integer (step numbering is used for tie-breaks)`,
    );
  }
  if (seenIds.has(id)) {
    throw new BusConfigError(`graph.steps[${index}].id ${id} is duplicated; step ids must be unique`);
  }

  const from = assertVersion(raw.from, `graph.steps[${index}].from`);
  const to = assertVersion(raw.to, `graph.steps[${index}].to`);

  const cost = raw.cost === undefined ? 0 : raw.cost;
  if (typeof cost !== 'number' || !Number.isFinite(cost) || cost < 0) {
    throw new BusConfigError(`graph.steps[${index}].cost must be a finite, non-negative number`);
  }

  const rawRetains = raw.retains === undefined ? [] : raw.retains;
  if (!Array.isArray(rawRetains)) {
    throw new BusConfigError(`graph.steps[${index}].retains must be an array of field names`);
  }
  const retains = [];
  for (const field of rawRetains) {
    if (typeof field !== 'string' || field.length === 0) {
      throw new BusConfigError(
        `graph.steps[${index}].retains must contain only non-empty strings`,
      );
    }
    if (!retains.includes(field)) retains.push(field);
  }

  const convert = raw.convert === undefined ? null : raw.convert;
  if (convert !== null && typeof convert !== 'function') {
    throw new BusConfigError(`graph.steps[${index}].convert must be a function when provided`);
  }

  const label = raw.label === undefined ? null : raw.label;
  if (label !== null && typeof label !== 'string') {
    throw new BusConfigError(`graph.steps[${index}].label must be a string when provided`);
  }

  seenIds.add(id);

  return Object.freeze({
    id,
    index,
    from,
    to,
    cost,
    retains: Object.freeze(retains),
    convert,
    label,
  });
}

/**
 * Validate and freeze a graph configuration.
 *
 * The accepted shape is `{ steps: [...] }` (or a bare array of steps). Every
 * step gets a numeric id, a source/target version, a non-negative cost, the
 * set of fields it guarantees to retain, and an optional conversion function.
 */
export function normalizeGraph(input) {
  let config;
  if (input === undefined) {
    config = { steps: [] };
  } else if (Array.isArray(input)) {
    config = { steps: input };
  } else if (isPlainObject(input)) {
    config = input;
  } else {
    throw new BusConfigError('graph must be an object with a steps array, or an array of steps');
  }

  if (!Array.isArray(config.steps)) {
    throw new BusConfigError('graph.steps must be an array');
  }

  const seenIds = new Set();
  const steps = config.steps.map((raw, index) => normalizeStep(raw, index, seenIds));

  const adjacency = new Map();
  for (const step of steps) {
    let outgoing = adjacency.get(step.from);
    if (!outgoing) {
      outgoing = [];
      adjacency.set(step.from, outgoing);
    }
    outgoing.push(step);
  }

  const nodeNames = new Set();
  for (const step of steps) {
    nodeNames.add(step.from);
    nodeNames.add(step.to);
  }
  const nodes = Array.from(nodeNames).sort();

  return Object.freeze({
    steps: Object.freeze(steps),
    adjacency,
    nodes: Object.freeze(nodes),
  });
}

/**
 * Public, serialisable view of a frozen graph (conversion functions omitted).
 */
export function describeGraph(graph) {
  return Object.freeze({
    nodes: graph.nodes,
    steps: Object.freeze(
      graph.steps.map((step) =>
        Object.freeze({
          id: step.id,
          from: step.from,
          to: step.to,
          cost: step.cost,
          retains: step.retains,
          label: step.label,
        }),
      ),
    ),
  });
}
