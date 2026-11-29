/**
 * `oneof` group normalization and lookup.
 *
 * A `oneof` group names a set of known singular fields that are mutually
 * exclusive on the wire. The rewriter and decoder use the group description to:
 *
 *   - decode the member whose occurrence comes *last* on the wire;
 *   - replace every member of the group at the earliest member position when a
 *     new value is supplied for one of them.
 *
 * Group descriptions may arrive in several places, all merged into the
 * normalized schema:
 *
 *   - `{ 1: { type: 'uint64', oneof: 'id' } }` (per-field sugar)
 *   - `{ fields: { ... }, oneof: { id: [1, 2] } }` (schema wrapper)
 *   - `{ oneof: { id: [1, 2] } }` / `{ oneof: [[1, 2]] }` (options)
 *
 * A known singular field may belong to at most one group.
 */

import { ProtobufRewriteError } from './errors.ts';
import { MAX_FIELD_NUMBER, type NormalizedField, type NormalizedSchema } from './types.ts';

/** A group description after shape parsing, before it is attached to fields. */
export interface RawOneofGroup {
  readonly name: string | null;
  readonly members: readonly number[];
}

const MEMBER_KEYS = ['fields', 'members', 'fieldNumbers'] as const;
const NAME_KEYS = ['name', 'group'] as const;

function invalid(where: string, message: string, fieldNumber?: number): never {
  throw new ProtobufRewriteError(
    'INVALID_SCHEMA',
    `${where}: ${message}`,
    fieldNumber === undefined ? {} : { fieldNumber },
  );
}

function assertMember(value: unknown, where: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    invalid(where, `oneof member must be an integer field number, received ${String(value)}`);
  }
  if (value < 1 || value > MAX_FIELD_NUMBER) {
    invalid(where, `oneof member ${value} is outside 1..${MAX_FIELD_NUMBER}`, value);
  }
  return value;
}

function parseMembers(value: unknown, where: string): number[] {
  if (!Array.isArray(value)) {
    invalid(where, 'oneof members must be an array of field numbers');
  }
  return value.map((member, index) => assertMember(member, `${where}[${index}]`));
}

function isGroupDescriptor(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  return MEMBER_KEYS.some((key) => (value as Record<string, unknown>)[key] !== undefined);
}

function descriptorName(
  descriptor: Record<string, unknown>,
  where: string,
): string | null {
  for (const key of NAME_KEYS) {
    const candidate = descriptor[key];
    if (candidate === undefined) continue;
    if (typeof candidate !== 'string' || candidate.length === 0) {
      invalid(`${where}.${key}`, 'oneof group name must be a non-empty string');
    }
    return candidate;
  }
  return null;
}

function descriptorMembers(
  descriptor: Record<string, unknown>,
  where: string,
): number[] {
  for (const key of MEMBER_KEYS) {
    const candidate = descriptor[key];
    if (candidate !== undefined) {
      return parseMembers(candidate, `${where}.${key}`);
    }
  }
  invalid(where, 'oneof group descriptor needs one of fields/members/fieldNumbers');
}

function parseDescriptor(descriptor: Record<string, unknown>, where: string): RawOneofGroup {
  return Object.freeze({
    name: descriptorName(descriptor, where),
    members: descriptorMembers(descriptor, where),
  });
}

/**
 * Normalize any accepted `oneof` description shape into a list of raw groups.
 * Shape errors are rejected here; membership conflicts are checked once the
 * groups are attached to a schema (`applyOneofGroups`).
 */
export function parseOneofInput(input: unknown, where: string): RawOneofGroup[] {
  if (input === undefined || input === null) {
    return [];
  }

  if (input instanceof Map) {
    const groups: RawOneofGroup[] = [];
    for (const [name, members] of input.entries()) {
      const groupWhere = `${where}<${String(name)}>`;
      if (typeof name !== 'string' || name.length === 0) {
        invalid(groupWhere, 'oneof group name must be a non-empty string');
      }
      groups.push(Object.freeze({ name, members: parseMembers(members, groupWhere) }));
    }
    return groups;
  }

  if (Array.isArray(input)) {
    return input.map((entry, index) => {
      const entryWhere = `${where}[${index}]`;
      if (Array.isArray(entry)) {
        return Object.freeze({ name: null, members: parseMembers(entry, entryWhere) });
      }
      if (entry !== null && typeof entry === 'object') {
        return parseDescriptor(entry as Record<string, unknown>, entryWhere);
      }
      invalid(entryWhere, 'oneof group must be an array of field numbers or a descriptor object');
    });
  }

  if (typeof input === 'object') {
    const record = input as Record<string, unknown>;
    if (isGroupDescriptor(record)) {
      return [parseDescriptor(record, where)];
    }
    const groups: RawOneofGroup[] = [];
    for (const name of Object.keys(record)) {
      const groupWhere = `${where}.${name}`;
      const value = record[name];
      if (!Array.isArray(value)) {
        invalid(groupWhere, 'oneof group members must be an array of field numbers');
      }
      groups.push(Object.freeze({ name, members: parseMembers(value, groupWhere) }));
    }
    return groups;
  }

  invalid(where, 'oneof description must be a Map, object, array or group descriptor');
}

/**
 * Attach raw groups to the normalized schema.
 *
 * Fields that already carry a `oneof` name (per-field sugar) keep it; explicit
 * groups widen or confirm membership. A field in two different groups, an
 * empty group, or a `repeated` member is rejected.
 */
export function applyOneofGroups(
  target: Map<number, NormalizedField>,
  rawGroups: readonly RawOneofGroup[],
  where: string,
): void {
  if (rawGroups.length === 0) {
    return;
  }

  const assigned = new Map<number, string>();
  for (const [fieldNumber, field] of target) {
    if (field.oneof !== null) {
      assigned.set(fieldNumber, field.oneof);
    }
  }

  // Name explicit groups first, then give unnamed groups collision-free names.
  const usedNames = new Set<string>();
  const named: Array<{ name: string; members: readonly number[] }> = [];
  const unnamed: Array<{ members: readonly number[] }> = [];

  for (const group of rawGroups) {
    if (group.name === null) {
      unnamed.push({ members: group.members });
    } else {
      usedNames.add(group.name);
      named.push({ name: group.name, members: group.members });
    }
  }

  let synthetic = 0;
  for (const group of unnamed) {
    let name: string;
    do {
      synthetic += 1;
      name = `oneof#${synthetic}`;
    } while (usedNames.has(name));
    usedNames.add(name);
    named.push({ name, members: group.members });
  }

  for (const group of named) {
    const groupWhere = `${where}[${group.name}]`;
    if (group.members.length === 0) {
      invalid(groupWhere, 'oneof group must contain at least one field');
    }

    for (const fieldNumber of group.members) {
      const field = target.get(fieldNumber);
      if (field === undefined) {
        invalid(
          groupWhere,
          `oneof member ${fieldNumber} is not declared in the schema`,
          fieldNumber,
        );
      }
      if (field.repeated) {
        invalid(
          groupWhere,
          `oneof member ${fieldNumber} is repeated; oneof members must be singular`,
          fieldNumber,
        );
      }
      const existing = assigned.get(fieldNumber);
      if (existing !== undefined && existing !== group.name) {
        invalid(
          groupWhere,
          `field ${fieldNumber} already belongs to oneof group ${JSON.stringify(existing)}`,
          fieldNumber,
        );
      }
      assigned.set(fieldNumber, group.name);
    }
  }

  for (const [fieldNumber, field] of target) {
    const group = assigned.get(fieldNumber) ?? null;
    if (group !== field.oneof) {
      target.set(fieldNumber, Object.freeze({ ...field, oneof: group }));
    }
  }
}

/** Merge an options-level `oneof` description into an already normalized schema. */
export function mergeOneofInto(
  schema: NormalizedSchema,
  rawGroups: readonly RawOneofGroup[],
  where: string,
): NormalizedSchema {
  if (rawGroups.length === 0) {
    return schema;
  }
  const target = new Map<number, NormalizedField>(schema);
  applyOneofGroups(target, rawGroups, where);
  return target;
}

export interface OneofIndex {
  /** Group name -> member field numbers, in schema declaration order. */
  readonly groups: ReadonlyMap<string, readonly number[]>;
  /** Field number -> its group name. */
  readonly groupOfField: ReadonlyMap<number, string>;
}

/** Derive the group lookup tables from a normalized schema. */
export function buildOneofIndex(schema: NormalizedSchema): OneofIndex {
  const groups = new Map<string, number[]>();
  const groupOfField = new Map<number, string>();

  for (const [fieldNumber, field] of schema) {
    if (field.oneof === null) continue;
    groupOfField.set(fieldNumber, field.oneof);
    const members = groups.get(field.oneof);
    if (members === undefined) {
      groups.set(field.oneof, [fieldNumber]);
    } else {
      members.push(fieldNumber);
    }
  }

  const frozen = new Map<string, readonly number[]>();
  for (const [name, members] of groups) {
    frozen.set(name, Object.freeze([...members]));
  }

  return Object.freeze({ groups: frozen, groupOfField });
}
