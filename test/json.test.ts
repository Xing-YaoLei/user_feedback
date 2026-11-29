/**
 * JSON adapter and CLI tests.
 *
 * JSON cannot carry bigint, so the adapters render quantities as decimal
 * strings on the way out, and accept strings or safe numbers on the way in.
 * These tests pin that contract and exercise the CLI end to end.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { fromJson, toJson, replanFromJson, replanToJson } from '../src/json.ts';
import { plan, replan } from '../src/planner.ts';

const here = dirname(fileURLToPath(import.meta.url));
const cliPath = join(here, '..', 'src', 'cli.ts');
// Test scratch space lives inside the project (under test/.tmp) so that all
// temporary data stays within the workspace rather than the system temp dir.
const scratchRoot = join(here, '.tmp');

function makeScratch(prefix: string): string {
  mkdirSync(scratchRoot, { recursive: true });
  return mkdtempSync(join(scratchRoot, prefix));
}

test('toJson renders every quantity as a decimal string', () => {
  const result = plan({
    sources: [{ id: 's', demand: 10n ** 20n }],
    clusters: [{ id: 'c', capacity: 10n ** 19n }],
    edges: [{ source: 's', cluster: 'c', cost: 10n ** 10n }],
  });
  const json = toJson(result);
  assert.equal(json.summary.served, '10000000000000000000');
  assert.equal(json.summary.unserved, '90000000000000000000');
  assert.equal(json.summary.totalCost, '100000000000000000000000000000');
  assert.equal(json.assignments[0]!.requests, '10000000000000000000');
  assert.equal(json.cut!.cutCapacity, '10000000000000000000');
  // Must survive JSON.stringify with no bigint leakage.
  const roundTripped = JSON.parse(JSON.stringify(json));
  assert.equal(roundTripped.summary.served, '10000000000000000000');
});

test('fromJson accepts both numbers and decimal strings', () => {
  const result = fromJson({
    sources: [{ id: 's', demand: '5' }],
    clusters: [{ id: 'c', capacity: 5 }],
    edges: [{ source: 's', cluster: 'c', cost: '2' }],
  });
  assert.equal(result.summary.served, '5');
  assert.equal(result.summary.totalCost, '10');
});

test('the CLI reads JSON from a file and prints JSON to stdout', () => {
  const dir = makeScratch('mesh-plan-');
  try {
    const inputPath = join(dir, 'input.json');
    writeFileSync(
      inputPath,
      JSON.stringify({
        sources: [
          { id: 'us', demand: '1200' },
          { id: 'eu', demand: '800' },
        ],
        clusters: [
          { id: 'us-c', capacity: '1000' },
          { id: 'eu-c', capacity: '900' },
        ],
        edges: [
          { source: 'us', cluster: 'us-c', cost: '0' },
          { source: 'us', cluster: 'eu-c', cost: '5' },
          { source: 'eu', cluster: 'eu-c', cost: '0' },
        ],
      }),
    );
    const stdout = execFileSync(process.execPath, [cliPath, inputPath], {
      encoding: 'utf8',
    });
    const parsed = JSON.parse(stdout);
    assert.equal(parsed.summary.served, '1900');
    assert.equal(parsed.summary.unserved, '100');
    assert.equal(parsed.summary.totalCost, '500');
    assert.equal(parsed.cut.cutCapacity, '1900');
    assert.equal(parsed.cut.tight, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the CLI exits non-zero on malformed JSON', () => {
  const dir = makeScratch('mesh-plan-bad-');
  try {
    const inputPath = join(dir, 'input.json');
    writeFileSync(inputPath, '{ not json ');
    assert.throws(
      () =>
        execFileSync(process.execPath, [cliPath, inputPath], {
          encoding: 'utf8',
          stdio: 'pipe',
        }),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        const status = (error as { status?: number }).status;
        assert.equal(status, 1);
        return true;
      },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the CLI exits non-zero when the input is semantically invalid', () => {
  const dir = makeScratch('mesh-plan-invalid-');
  try {
    const inputPath = join(dir, 'input.json');
    writeFileSync(
      inputPath,
      JSON.stringify({
        sources: [{ id: 'a', demand: '1' }],
        clusters: [{ id: 'c', capacity: '1' }],
        edges: [{ source: 'a', cluster: 'ghost', cost: '0' }],
      }),
    );
    assert.throws(
      () =>
        execFileSync(process.execPath, [cliPath, inputPath], {
          encoding: 'utf8',
          stdio: 'pipe',
        }),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.equal((error as { status?: number }).status, 1);
        return true;
      },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('replanToJson renders every reconciliation quantity as a decimal string', () => {
  const huge = '1000000000000000000000000000001';
  const result = replan({
    sources: [{ id: 's', demand: huge }],
    clusters: [{ id: 'c', capacity: '1000000000000000000000000000000' }],
    edges: [{ source: 's', cluster: 'c', cost: '3' }],
    previousShares: [
      { source: 's', cluster: 'c', requests: huge },
      { source: 's', cluster: 'retired', requests: '7' },
    ],
  });
  const json = replanToJson(result);
  assert.equal(json.summary.served, '1000000000000000000000000000000');
  assert.equal(json.summary.previousTotal, '1000000000000000000000000000008');
  assert.equal(json.summary.retainedTotal, '1000000000000000000000000000000');
  assert.equal(json.summary.lostTotal, '8');

  const live = json.routeShares.find((s) => s.cluster === 'c')!;
  assert.equal(live.requests, '1000000000000000000000000000000');
  assert.equal(live.retained, '1000000000000000000000000000000');
  assert.equal(live.withdrawn, false);
  const retired = json.routeShares.find((s) => s.cluster === 'retired')!;
  assert.equal(retired.requests, '0');
  assert.equal(retired.lost, '7');
  assert.equal(retired.withdrawn, true);

  // Must survive JSON.stringify with no bigint leakage.
  const roundTripped = JSON.parse(JSON.stringify(json));
  assert.equal(roundTripped.summary.lostTotal, '8');
});

test('replanFromJson accepts numbers and decimal strings end to end', () => {
  const json = replanFromJson({
    sources: [
      { id: 'a', demand: '10' },
      { id: 'b', demand: 10 },
    ],
    clusters: [
      { id: 'x', capacity: 10 },
      { id: 'y', capacity: 10 },
    ],
    edges: [
      { source: 'a', cluster: 'x', cost: '0' },
      { source: 'a', cluster: 'y', cost: '10' },
      { source: 'b', cluster: 'x', cost: '10' },
      { source: 'b', cluster: 'y', cost: '0' },
    ],
    previousShares: [
      { source: 'a', cluster: 'y', requests: '10' },
      { source: 'b', cluster: 'x', requests: 10 },
    ],
  });
  assert.equal(json.summary.served, '20');
  assert.equal(json.summary.retainedTotal, '20');
  assert.equal(json.summary.totalCost, '200');
});

test('replanToJson matches the in-memory replan result field for field', () => {
  const input = {
    sources: [{ id: 's', demand: 10n ** 20n }],
    clusters: [{ id: 'c', capacity: 10n ** 19n }],
    edges: [{ source: 's', cluster: 'c', cost: 10n ** 10n }],
    previousShares: [{ source: 's', cluster: 'c', requests: 10n ** 20n }],
  };
  const result = replan(input);
  const json = replanToJson(result);
  assert.equal(json.summary.served, result.summary.served.toString());
  assert.equal(json.summary.retainedTotal, result.summary.retainedTotal.toString());
  assert.equal(json.assignments[0]!.requests, result.assignments[0]!.requests.toString());
  assert.equal(json.routeShares[0]!.retained, result.routeShares[0]!.retained.toString());
});

test('the CLI dispatches to replan when previousShares are present', () => {
  const dir = makeScratch('mesh-replan-');
  try {
    const inputPath = join(dir, 'input.json');
    writeFileSync(
      inputPath,
      JSON.stringify({
        sources: [
          { id: 'a', demand: '10' },
          { id: 'b', demand: '10' },
        ],
        clusters: [
          { id: 'x', capacity: '10' },
          { id: 'y', capacity: '10' },
        ],
        edges: [
          { source: 'a', cluster: 'x', cost: '0' },
          { source: 'a', cluster: 'y', cost: '10' },
          { source: 'b', cluster: 'x', cost: '10' },
          { source: 'b', cluster: 'y', cost: '0' },
        ],
        previousShares: [
          { source: 'a', cluster: 'y', requests: '10' },
          { source: 'b', cluster: 'x', requests: '10' },
        ],
      }),
    );
    const stdout = execFileSync(process.execPath, [cliPath, inputPath], {
      encoding: 'utf8',
    });
    const parsed = JSON.parse(stdout);
    assert.equal(parsed.summary.served, '20');
    assert.equal(parsed.summary.retainedTotal, '20');
    assert.ok(Array.isArray(parsed.routeShares));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
