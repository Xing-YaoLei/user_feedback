import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizePath,
  pathToString,
  pathsOverlap,
  segmentsOverlap,
} from '../index.js';

test('normalizePath splits strings on segment boundaries', () => {
  assert.deepEqual(normalizePath('/a/b/c'), ['a', 'b', 'c']);
  assert.deepEqual(normalizePath('a/b/c'), ['a', 'b', 'c']);
  assert.deepEqual(normalizePath('//a//b/'), ['a', 'b']);
  assert.deepEqual(normalizePath('/'), []);
  assert.deepEqual(normalizePath(['a', 'b']), ['a', 'b']);
});

test('normalizePath returns a frozen segment list', () => {
  const segments = normalizePath('/a/b');
  assert.equal(Object.isFrozen(segments), true);
  assert.throws(() => {
    segments.push('c');
  }, TypeError);
});

test('normalizePath rejects malformed input', () => {
  assert.throws(() => normalizePath(''), TypeError);
  assert.throws(() => normalizePath(42), TypeError);
  assert.throws(() => normalizePath(['a', '']), TypeError);
  assert.throws(() => normalizePath(['a', 'b/c']), TypeError);
  assert.throws(() => normalizePath(['a', 7]), TypeError);
});

test('pathToString produces canonical paths', () => {
  assert.equal(pathToString('/a/b'), '/a/b');
  assert.equal(pathToString('a/b'), '/a/b');
  assert.equal(pathToString('/'), '/');
  assert.equal(pathToString([]), '/');
});

test('overlap respects segment boundaries, not character prefixes', () => {
  assert.equal(pathsOverlap('/a/b', '/a/b'), true);
  assert.equal(pathsOverlap('/a', '/a/b'), true);
  assert.equal(pathsOverlap('/a/b/c', '/a'), true);
  assert.equal(pathsOverlap('/a/b', '/a/bc'), false);
  assert.equal(pathsOverlap('/a/b', '/a'), true);
  assert.equal(pathsOverlap('/a/b', '/ab'), false);
  assert.equal(pathsOverlap('/', '/a'), true);
  assert.equal(pathsOverlap('/', '/'), true);
  assert.equal(pathsOverlap('/x/a', '/y/a'), false);
});

test('segmentsOverlap matches pathsOverlap for normalized segments', () => {
  assert.equal(segmentsOverlap(['a', 'b'], ['a', 'b', 'c']), true);
  assert.equal(segmentsOverlap(['a', 'b'], ['a']), true);
  assert.equal(segmentsOverlap(['a', 'b'], ['a', 'c']), false);
  assert.equal(segmentsOverlap([], ['a']), true);
});
