/**
 * Segment-aware logical resource paths.
 *
 * A path is an ordered list of segments. `/a/b` is an ancestor of
 * `/a/b/c`, but `/a/b` and `/a/bc` are unrelated. The tree root is
 * the empty segment list and is written as `/`.
 */

/**
 * Normalize a path given as a string (`"/a/b/c"` or `"a/b/c"`) or as
 * an array of segments (`["a", "b", "c"]`) into a frozen segment array.
 *
 * @param {string|string[]} input
 * @returns {readonly string[]}
 */
export function normalizePath(input) {
  let segments;

  if (typeof input === 'string') {
    if (input.length === 0) {
      throw new TypeError(
        'path must not be an empty string; use "/" for the tree root',
      );
    }
    segments = input.split('/').filter((part) => part.length > 0);
  } else if (Array.isArray(input)) {
    segments = input.map((part, index) => {
      if (typeof part !== 'string') {
        throw new TypeError(`path segment at index ${index} must be a string`);
      }
      if (part.length === 0) {
        throw new TypeError('path segments must not be empty strings');
      }
      if (part.includes('/')) {
        throw new TypeError(
          `path segment ${JSON.stringify(part)} must not contain "/"`,
        );
      }
      return part;
    });
  } else {
    throw new TypeError(
      'path must be a string such as "/a/b" or an array of segments',
    );
  }

  return Object.freeze(segments);
}

/**
 * Render a normalized segment list as a canonical path string.
 *
 * @param {string|string[]} path
 * @returns {string}
 */
export function pathToString(path) {
  const segments = normalizePath(path);
  return segments.length === 0 ? '/' : `/${segments.join('/')}`;
}

/**
 * True when one segment list is a (possibly equal) prefix of the other.
 *
 * @param {readonly string[]} a
 * @param {readonly string[]} b
 * @returns {boolean}
 */
export function segmentsOverlap(a, b) {
  const [shorter, longer] = a.length <= b.length ? [a, b] : [b, a];
  for (let index = 0; index < shorter.length; index += 1) {
    if (shorter[index] !== longer[index]) {
      return false;
    }
  }
  return true;
}

/**
 * True when two paths touch: either is an ancestor of (or equal to)
 * the other. Segment boundaries are significant, so `/a/b` does not
 * overlap `/a/bc`.
 *
 * @param {string|string[]} a
 * @param {string|string[]} b
 * @returns {boolean}
 */
export function pathsOverlap(a, b) {
  return segmentsOverlap(normalizePath(a), normalizePath(b));
}
