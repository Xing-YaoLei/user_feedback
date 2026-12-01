'use strict';

const { createHash } = require('node:crypto');

/**
 * Capability vocabulary shared by callers and the projection.
 *
 * - `direct` internal address the caller dials itself;
 * - `relay`  address reached through a network region's relay record;
 * - `next`   next-protocol entry understood only by newer clients.
 *
 * A caller declares a subset of these modes. A legacy client declares
 * `["direct"]` (the default) and therefore never sees relayed or
 * next-protocol entries — it only gets addresses it can already dial.
 */
const SUPPORTED_MODES = Object.freeze(['direct', 'relay', 'next']);

/** Deterministic tie-break between entries at equal priority. */
const SOURCE_RANK = Object.freeze({ direct: 0, relay: 1, next: 2 });

/** Capability assumed for a relay record that does not name one. */
const DEFAULT_RELAY_CAPABILITY = 'default';

function compareStrings(a, b) {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

function compareNumbers(a, b) {
  return a === b ? 0 : a < b ? -1 : 1;
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** JSON with recursively sorted object keys; the basis of every digest. */
function canonicalJSON(value) {
  if (value === undefined) return 'null';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJSON).join(',')}]`;
  const keys = Object.keys(value)
    .filter((key) => value[key] !== undefined)
    .sort(compareStrings);
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJSON(value[key])}`).join(',')}}`;
}

/**
 * Normalize a caller capability profile.
 *
 * Accepted shape: `{ modes?: string[] | string }`.
 * A bare string or string array is shorthand for `{ modes }`.
 * `modes` defaults to `["direct"]` — the legacy client.
 *
 * @returns {Readonly<{modes: readonly string[]}>}
 */
function normalizeCapabilities(input = {}) {
  if (typeof input === 'string' || Array.isArray(input)) input = { modes: input };
  if (!isPlainObject(input)) throw new TypeError('capabilities must be an object');
  const unknown = Object.keys(input).filter((key) => key !== 'modes');
  if (unknown.length > 0) {
    throw new TypeError(`unknown capability field(s): ${unknown.join(', ')}`);
  }
  return Object.freeze({ modes: Object.freeze(normalizeModes(input.modes)) });
}

function normalizeModes(input) {
  if (input === undefined) return ['direct'];
  const list = typeof input === 'string' ? [input] : input;
  if (list === null || typeof list !== 'object' || typeof list[Symbol.iterator] !== 'function') {
    throw new TypeError('capabilities.modes must be a string or an array of strings');
  }
  const found = new Set();
  for (const mode of list) {
    if (typeof mode !== 'string' || !SUPPORTED_MODES.includes(mode)) {
      throw new TypeError(
        `capabilities.modes[]: expected one of ${SUPPORTED_MODES.join(', ')}, received ${JSON.stringify(mode)}`,
      );
    }
    found.add(mode);
  }
  if (found.size === 0) throw new TypeError('capabilities.modes must not be empty');
  return SUPPORTED_MODES.filter((mode) => found.has(mode));
}

/** Stable identity of a capability profile, used to share projections. */
function capabilitiesKey(profile) {
  return canonicalJSON({ modes: profile.modes });
}

function endpointKey(endpoint) {
  return endpoint.id ?? `${endpoint.transport}:${endpoint.address}`;
}

/**
 * Validate a directory document and index its relay records by network
 * region.
 *
 * Document shape:
 * ```
 * {
 *   regions: {
 *     [region]: { relay?: { capability?, available?, channel? } }
 *   },
 *   instances: [{
 *     id,
 *     endpoints: [{
 *       id?, transport: "direct" | "relay" | "next", address,
 *       region?, requires?, priority?, available?
 *     }]
 *   }]
 * }
 * ```
 *
 * `requires` names the relay capability an entry depends on. It is resolved
 * against the relay record of the entry's `region`, so the candidate appears
 * and disappears as that record changes.
 *
 * @returns {Map<string, {capability: string, available: boolean, channel?: string}>}
 *   relay records of the document
 */
function indexDocument(document) {
  if (!isPlainObject(document)) throw new TypeError('directory document must be an object');
  const regions = document.regions ?? {};
  if (!isPlainObject(regions)) throw new TypeError('directory document "regions" must be an object');
  if (!Array.isArray(document.instances)) {
    throw new TypeError('directory document "instances" must be an array');
  }

  const relayByRegion = new Map();
  for (const [region, record] of Object.entries(regions)) {
    if (region.length === 0) throw new TypeError('region names must be non-empty strings');
    if (!isPlainObject(record)) {
      throw new TypeError(`regions[${JSON.stringify(region)}] must be an object`);
    }
    if (record.relay == null) continue;
    if (!isPlainObject(record.relay)) {
      throw new TypeError(`regions[${JSON.stringify(region)}].relay must be an object`);
    }
    const { capability = DEFAULT_RELAY_CAPABILITY, available = true, channel } = record.relay;
    if (typeof capability !== 'string' || capability.length === 0) {
      throw new TypeError(`regions[${JSON.stringify(region)}].relay.capability must be a non-empty string`);
    }
    if (typeof available !== 'boolean') {
      throw new TypeError(`regions[${JSON.stringify(region)}].relay.available must be a boolean`);
    }
    if (channel !== undefined && (typeof channel !== 'string' || channel.length === 0)) {
      throw new TypeError(`regions[${JSON.stringify(region)}].relay.channel must be a non-empty string`);
    }
    relayByRegion.set(region, {
      capability,
      available,
      ...(channel !== undefined ? { channel } : {}),
    });
  }

  const instanceIds = new Set();
  for (const [index, instance] of document.instances.entries()) {
    const where = `instances[${index}]`;
    if (!isPlainObject(instance)) throw new TypeError(`${where} must be an object`);
    if (typeof instance.id !== 'string' || instance.id.length === 0) {
      throw new TypeError(`${where}.id must be a non-empty string`);
    }
    if (instanceIds.has(instance.id)) {
      throw new Error(`duplicate instance id ${JSON.stringify(instance.id)}`);
    }
    instanceIds.add(instance.id);

    const endpoints = instance.endpoints ?? [];
    if (!Array.isArray(endpoints)) throw new TypeError(`${where}.endpoints must be an array`);
    const endpointKeys = new Set();
    for (const [endpointIndex, endpoint] of endpoints.entries()) {
      validateEndpoint(endpoint, `${where}.endpoints[${endpointIndex}]`, endpointKeys, instance.id);
    }
  }

  return relayByRegion;
}

function validateEndpoint(endpoint, label, endpointKeys, instanceId) {
  if (!isPlainObject(endpoint)) throw new TypeError(`${label} must be an object`);
  if (typeof endpoint.transport !== 'string' || !SUPPORTED_MODES.includes(endpoint.transport)) {
    throw new TypeError(
      `${label}.transport: expected one of ${SUPPORTED_MODES.join(', ')}, received ${JSON.stringify(endpoint.transport)}`,
    );
  }
  if (typeof endpoint.address !== 'string' || endpoint.address.length === 0) {
    throw new TypeError(`${label}.address must be a non-empty string`);
  }
  if (endpoint.id !== undefined && (typeof endpoint.id !== 'string' || endpoint.id.length === 0)) {
    throw new TypeError(`${label}.id must be a non-empty string`);
  }
  const key = endpointKey(endpoint);
  if (endpointKeys.has(key)) {
    throw new Error(`duplicate endpoint ${JSON.stringify(key)} in instance ${JSON.stringify(instanceId)}`);
  }
  endpointKeys.add(key);
  if (endpoint.available !== undefined && typeof endpoint.available !== 'boolean') {
    throw new TypeError(`${label}.available must be a boolean`);
  }
  if (endpoint.priority !== undefined && !Number.isFinite(endpoint.priority)) {
    throw new TypeError(`${label}.priority must be a finite number`);
  }
  if (endpoint.region !== undefined && (typeof endpoint.region !== 'string' || endpoint.region.length === 0)) {
    throw new TypeError(`${label}.region must be a non-empty string`);
  }
  if (endpoint.requires !== undefined) {
    if (typeof endpoint.requires !== 'string' || endpoint.requires.length === 0) {
      throw new TypeError(`${label}.requires must be a non-empty string naming a relay capability`);
    }
    if (endpoint.region === undefined) {
      throw new TypeError(`${label}.region is required when "requires" is set`);
    }
  }
  if (endpoint.transport === 'relay' && endpoint.region === undefined) {
    throw new TypeError(`${label}.region is required for relay entries`);
  }
}

/**
 * Relay record of `region` when it is healthy, or null. Declared
 * requirements follow the directory's network zone, so this deliberately
 * does not consult the caller first.
 */
function healthyRelay(region, relayByRegion) {
  const relay = relayByRegion.get(region);
  if (!relay || relay.available === false) return null;
  return relay;
}

/**
 * Resolve one entry record into a candidate for this caller, or null when the
 * caller cannot currently connect through it.
 *
 * A relayed entry, and any entry declaring `requires`, follows the relay
 * record of its region: the entry is usable only while that record is healthy
 * and advertises the required capability.
 */
function resolveCandidate(endpoint, capabilities, relayByRegion) {
  if (endpoint.available === false) return null;
  if (!capabilities.modes.includes(endpoint.transport)) return null;

  const requires = endpoint.requires ?? null;
  let relay = null;
  if (endpoint.transport === 'relay' || requires !== null) {
    relay = healthyRelay(endpoint.region, relayByRegion);
    if (!relay) return null;
    if (requires !== null && relay.capability !== requires) return null;
  }

  return {
    endpointId: endpointKey(endpoint),
    source: endpoint.transport,
    priority: endpoint.priority ?? 0,
    address: endpoint.address,
    ...(endpoint.region !== undefined ? { region: endpoint.region } : {}),
    ...(requires !== null ? { requires } : {}),
    ...(relay
      ? {
          relay: {
            capability: relay.capability,
            ...(relay.channel !== undefined ? { channel: relay.channel } : {}),
          },
        }
      : {}),
  };
}

function compareCandidates(a, b) {
  return (
    compareNumbers(a.priority, b.priority) ||
    compareNumbers(SOURCE_RANK[a.source], SOURCE_RANK[b.source]) ||
    compareStrings(a.address, b.address) ||
    compareStrings(a.endpointId, b.endpointId)
  );
}

function projectInstance(instance, capabilities, relayByRegion) {
  const candidates = [];
  for (const endpoint of instance.endpoints ?? []) {
    const candidate = resolveCandidate(endpoint, capabilities, relayByRegion);
    if (candidate) candidates.push(candidate);
  }
  if (candidates.length === 0) return null;
  candidates.sort(compareCandidates);
  return { instanceId: instance.id, candidates };
}

/**
 * Project an already-validated document for a normalized profile against an
 * already-built relay index. Shared by `project()` and the directory.
 */
function projectIndexed(document, capabilities, relayByRegion) {
  const instances = [];
  for (const instance of document.instances) {
    const projected = projectInstance(instance, capabilities, relayByRegion);
    if (projected) instances.push(projected);
  }
  instances.sort((a, b) => compareStrings(a.instanceId, b.instanceId));
  return freezeDeep({ instances, digest: digestOf(instances) });
}

/** Recursively freeze a freshly built projection so shared views stay safe. */
function freezeDeep(value) {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return value;
  for (const item of Object.values(value)) freezeDeep(item);
  return Object.freeze(value);
}

/**
 * Project a directory document for one caller capability profile.
 *
 * Pure and deterministic: the result depends only on the document snapshot
 * and the normalized profile. Instances come back sorted by instance id, each
 * carrying its sorted candidates together with the source of every candidate.
 * An instance is present only while at least one candidate is reachable for
 * this caller.
 *
 * The returned view is deeply frozen: it may be shared between subscribers
 * with the same profile, so callers must not mutate it.
 *
 * @param {object} document
 * @param {object|string|string[]} capabilities raw or normalized profile
 * @returns {Readonly<{instances: Array<{instanceId: string, candidates: object[]}>, digest: string}>}
 */
function project(document, capabilities) {
  const relayByRegion = indexDocument(document);
  const profile = normalizeCapabilities(capabilities);
  return projectIndexed(document, profile, relayByRegion);
}

function digestOf(instances) {
  return `sha256:${createHash('sha256').update(canonicalJSON({ instances })).digest('hex')}`;
}

/**
 * Describe the difference between two projected views.
 *
 * `previous === null` means the caller had no view yet; the diff then
 * describes the complete view as additions. Only actual differences are
 * emitted, so one directory update produces exactly the change from the
 * previous view even when relay records and instance entries moved together.
 */
function computeChanges(previous, next) {
  const before = new Map((previous ? previous.instances : []).map((entry) => [entry.instanceId, entry]));
  const after = new Map(next.instances.map((entry) => [entry.instanceId, entry]));
  const instanceIds = [...new Set([...before.keys(), ...after.keys()])].sort(compareStrings);
  const changes = [];

  for (const instanceId of instanceIds) {
    const beforeInstance = before.get(instanceId);
    const afterInstance = after.get(instanceId);

    if (!beforeInstance) {
      changes.push({
        type: 'instance-added',
        instanceId,
        candidates: structuredClone(afterInstance.candidates),
      });
      continue;
    }
    if (!afterInstance) {
      changes.push({ type: 'instance-removed', instanceId });
      continue;
    }

    const beforeCandidates = new Map(beforeInstance.candidates.map((candidate) => [candidate.endpointId, candidate]));
    const afterCandidates = new Map(afterInstance.candidates.map((candidate) => [candidate.endpointId, candidate]));
    const endpointIds = [...new Set([...beforeCandidates.keys(), ...afterCandidates.keys()])].sort(compareStrings);
    let touched = false;

    for (const endpointId of endpointIds) {
      const beforeCandidate = beforeCandidates.get(endpointId);
      const afterCandidate = afterCandidates.get(endpointId);
      if (!beforeCandidate) {
        changes.push({ type: 'candidate-added', instanceId, candidate: structuredClone(afterCandidate) });
        touched = true;
      } else if (!afterCandidate) {
        changes.push({ type: 'candidate-removed', instanceId, endpointId });
        touched = true;
      } else if (canonicalJSON(beforeCandidate) !== canonicalJSON(afterCandidate)) {
        changes.push({
          type: 'candidate-updated',
          instanceId,
          endpointId,
          candidate: structuredClone(afterCandidate),
          previous: structuredClone(beforeCandidate),
        });
        touched = true;
      }
    }

    if (touched && relativeOrderChanged(beforeInstance.candidates, afterInstance.candidates)) {
      changes.push({
        type: 'candidates-reordered',
        instanceId,
        endpointIds: afterInstance.candidates.map((candidate) => candidate.endpointId),
      });
    }
  }

  return changes;
}

/**
 * True when entries present in both views changed their relative order.
 * Adding or removing entries at either end is not a reorder.
 */
function relativeOrderChanged(before, after) {
  const afterIds = new Set(after.map((candidate) => candidate.endpointId));
  const beforeIds = new Set(before.map((candidate) => candidate.endpointId));
  const beforeCommon = before
    .map((candidate) => candidate.endpointId)
    .filter((endpointId) => afterIds.has(endpointId));
  const afterCommon = after
    .map((candidate) => candidate.endpointId)
    .filter((endpointId) => beforeIds.has(endpointId));
  return beforeCommon.join('\u0000') !== afterCommon.join('\u0000');
}

module.exports = {
  SUPPORTED_MODES,
  DEFAULT_RELAY_CAPABILITY,
  normalizeCapabilities,
  capabilitiesKey,
  canonicalJSON,
  indexDocument,
  project,
  projectIndexed,
  computeChanges,
  digestOf,
};
