/**
 * Exact convex geometry over the (rate, offset) plane.
 *
 * The feasible clock relations form the intersection of a bounded rectangle
 * (the caller's rate/offset ranges) with one half-plane per probe leg:
 *
 *     request leg:  rate * localSend   + offset <= remoteReceive
 *     reply   leg: -rate * localReceive - offset <= -remoteSend
 *
 * Every operation here is exact rational arithmetic. Regions that collapse to
 * a segment or a single point are first-class results, because constraints can
 * pin the relation exactly (for example a zero-delay observation).
 */

import { Rational } from "./rational.ts";

export interface Vertex {
  readonly rate: Rational;
  readonly offset: Rational;
}

export type RegionKind = "empty" | "point" | "segment" | "polygon";

export interface Region {
  readonly kind: RegionKind;
  readonly vertices: readonly Vertex[];
}

export interface HalfPlane {
  /** Half-plane  a*rate + b*offset <= c. */
  readonly a: Rational;
  readonly b: Rational;
  readonly c: Rational;
}

export const EMPTY_REGION: Region = { kind: "empty", vertices: [] };

export function makeVertex(rate: Rational, offset: Rational): Vertex {
  return { rate, offset };
}

export function sameVertex(left: Vertex, right: Vertex): boolean {
  return left.rate.eq(right.rate) && left.offset.eq(right.offset);
}

/**
 * Signed value of the half-plane expression at a vertex.
 * <= 0 means the vertex is inside the half-plane.
 */
export function planeValue(halfPlane: HalfPlane, vertex: Vertex): Rational {
  return halfPlane.a.mul(vertex.rate).add(halfPlane.b.mul(vertex.offset)).sub(halfPlane.c);
}

export function vertexInside(halfPlane: HalfPlane, vertex: Vertex): boolean {
  return planeValue(halfPlane, vertex).lte(Rational.ZERO);
}

function sortVertices(vertices: readonly Vertex[]): Vertex[] {
  return [...vertices].sort(compareVertices);
}

/**
 * Total order on vertices by rate, then offset. Along any straight line this
 * orders points monotonically (rate when the line is not vertical, offset when
 * it is), so it picks out the two distinct endpoints of a degenerate segment.
 */
export function compareVertices(left: Vertex, right: Vertex): -1 | 0 | 1 {
  const rateOrder = left.rate.compare(right.rate);
  if (rateOrder !== 0) return rateOrder;
  return left.offset.compare(right.offset);
}

function removeExactDuplicates(vertices: readonly Vertex[]): Vertex[] {
  const sorted = sortVertices(vertices);
  const result: Vertex[] = [];
  for (const vertex of sorted) {
    if (result.length === 0 || !sameVertex(result[result.length - 1], vertex)) result.push(vertex);
  }
  return result;
}

function orient(a: Vertex, b: Vertex, c: Vertex): Rational {
  return b.rate
    .sub(a.rate)
    .mul(c.offset.sub(a.offset))
    .sub(b.offset.sub(a.offset).mul(c.rate.sub(a.rate)));
}

/**
 * Exact convex hull (monotone chain) of a point set, dropping collinear
 * interior points, returned counter-clockwise. All comparisons are exact
 * rationals, so the result never depends on input order or on duplicates,
 * and huge coordinates are handled exactly.
 */
function convexHull(points: readonly Vertex[]): Vertex[] {
  if (points.length <= 2) return [...points];

  const lower: Vertex[] = [];
  for (const point of points) {
    while (
      lower.length >= 2 &&
      orient(lower[lower.length - 2], lower[lower.length - 1], point).lte(Rational.ZERO)
    ) {
      lower.pop();
    }
    lower.push(point);
  }

  const upper: Vertex[] = [];
  for (let index = points.length - 1; index >= 0; index -= 1) {
    const point = points[index];
    while (
      upper.length >= 2 &&
      orient(upper[upper.length - 2], upper[upper.length - 1], point).lte(Rational.ZERO)
    ) {
      upper.pop();
    }
    upper.push(point);
  }

  lower.pop();
  upper.pop();
  return [...lower, ...upper];
}

function signedArea(vertices: readonly Vertex[]): Rational {
  let sum = Rational.ZERO;
  for (let index = 0; index < vertices.length; index += 1) {
    const current = vertices[index];
    const next = vertices[(index + 1) % vertices.length];
    sum = sum.add(current.rate.mul(next.offset)).sub(current.offset.mul(next.rate));
  }
  return sum;
}

/**
 * Canonicalise a vertex set into a convex region.
 *
 * The feasible set is always the intersection of half-planes, hence convex,
 * and each clipping step only ever produces its vertices. Taking the exact
 * convex hull therefore recovers the same region regardless of the order or
 * multiplicity in which vertices are supplied. The result is classified as
 * empty / point / segment / polygon, oriented counter-clockwise and rotated to
 * begin at the lexicographically smallest vertex, so replaying a snapshot
 * reproduces byte-identical regions.
 */
export function normalizeRegion(input: readonly Vertex[]): Region {
  const points = removeExactDuplicates(input);
  if (points.length === 0) return EMPTY_REGION;
  if (points.length === 1) return { kind: "point", vertices: points };
  if (points.length === 2) return { kind: "segment", vertices: points };

  const hull = convexHull(points);

  if (hull.length === 0) {
    // All points coincide or are fully collinear: fall back to the extremes.
    const low = points[0];
    const high = points[points.length - 1];
    if (sameVertex(low, high)) return { kind: "point", vertices: [low] };
    return { kind: "segment", vertices: [low, high] };
  }
  if (hull.length === 1) return { kind: "point", vertices: hull };
  if (hull.length === 2) return { kind: "segment", vertices: hull };

  return { kind: "polygon", vertices: hull };
}

function edgeIntersection(A: Vertex, B: Vertex, halfPlane: HalfPlane): Vertex {
  const valueA = planeValue(halfPlane, A);
  const valueB = planeValue(halfPlane, B);
  // value(t) = valueA + t * (valueB - valueA); solve value(t) = 0.
  const t = valueA.neg().div(valueB.sub(valueA));
  return {
    rate: A.rate.add(t.mul(B.rate.sub(A.rate))),
    offset: A.offset.add(t.mul(B.offset.sub(A.offset))),
  };
}

function clipSegment(A: Vertex, B: Vertex, halfPlane: HalfPlane): Region {
  const valueA = planeValue(halfPlane, A);
  const valueB = planeValue(halfPlane, B);

  if (valueA.lte(Rational.ZERO) && valueB.lte(Rational.ZERO)) {
    return normalizeRegion([A, B]);
  }
  if (valueA.gt(Rational.ZERO) && valueB.gt(Rational.ZERO)) {
    return EMPTY_REGION;
  }

  const t = valueA.neg().div(valueB.sub(valueA));
  const crossing = {
    rate: A.rate.add(t.mul(B.rate.sub(A.rate))),
    offset: A.offset.add(t.mul(B.offset.sub(A.offset))),
  };

  if (valueA.gt(Rational.ZERO)) {
    return normalizeRegion([crossing, B]);
  }
  return normalizeRegion([A, crossing]);
}

function clipPolygon(vertices: readonly Vertex[], halfPlane: HalfPlane): Region {
  const output: Vertex[] = [];
  for (let index = 0; index < vertices.length; index += 1) {
    const current = vertices[index];
    const next = vertices[(index + 1) % vertices.length];
    const currentInside = vertexInside(halfPlane, current);
    const nextInside = vertexInside(halfPlane, next);

    if (currentInside && nextInside) {
      output.push(next);
    } else if (currentInside && !nextInside) {
      output.push(edgeIntersection(current, next, halfPlane));
    } else if (!currentInside && nextInside) {
      output.push(edgeIntersection(current, next, halfPlane));
      output.push(next);
    }
  }
  return normalizeRegion(output);
}

export function clipRegion(region: Region, halfPlane: HalfPlane): Region {
  switch (region.kind) {
    case "empty":
      return EMPTY_REGION;
    case "point":
      return vertexInside(halfPlane, region.vertices[0]) ? region : EMPTY_REGION;
    case "segment":
      return clipSegment(region.vertices[0], region.vertices[1], halfPlane);
    case "polygon":
      return clipPolygon(region.vertices, halfPlane);
  }
}

export function clipRegionByMany(region: Region, halfPlanes: readonly HalfPlane[]): Region {
  let current = region;
  for (const halfPlane of halfPlanes) {
    current = clipRegion(current, halfPlane);
    if (current.kind === "empty") return EMPTY_REGION;
  }
  return current;
}

export interface LinearExtremum {
  readonly min: Rational;
  readonly max: Rational;
  readonly minVertices: readonly Vertex[];
  readonly maxVertices: readonly Vertex[];
}

/**
 * Exact min and max of rateCoefficient*rate + offsetCoefficient*offset
 * over the region. A linear objective over a convex region attains its
 * extremes at vertices, including when the region is a degenerate segment.
 */
export function linearExtremum(
  region: Region,
  rateCoefficient: Rational,
  offsetCoefficient: Rational,
): LinearExtremum | null {
  if (region.kind === "empty") return null;

  let min: Rational | null = null;
  let max: Rational | null = null;
  const minVertices: Vertex[] = [];
  const maxVertices: Vertex[] = [];

  for (const vertex of region.vertices) {
    const value = rateCoefficient.mul(vertex.rate).add(offsetCoefficient.mul(vertex.offset));
    if (min === null || value.lt(min)) {
      min = value;
      minVertices.length = 0;
      minVertices.push(vertex);
    } else if (value.eq(min)) {
      minVertices.push(vertex);
    }
    if (max === null || value.gt(max)) {
      max = value;
      maxVertices.length = 0;
      maxVertices.push(vertex);
    } else if (value.eq(max)) {
      maxVertices.push(vertex);
    }
  }

  if (min === null || max === null) return null;
  return { min, max, minVertices, maxVertices };
}

export interface RatioExtremum {
  readonly min: Rational;
  readonly minVertices: readonly Vertex[];
}

/**
 * Exact minimum of (numerator - offset) / rate over the region.
 *
 * This is the tightest local instant at which the remote reading is guaranteed
 * not to exceed `numerator` (the remote deadline). For a positive denominator
 * the level sets are straight lines, so the minimum over a convex region is
 * attained at a vertex. Rate is guaranteed positive by the model bounds.
 */
export function minQuotientOverRegion(
  region: Region,
  numerator: Rational,
): RatioExtremum | null {
  if (region.kind === "empty") return null;

  let min: Rational | null = null;
  const minVertices: Vertex[] = [];

  for (const vertex of region.vertices) {
    if (vertex.rate.lte(Rational.ZERO)) {
      throw new RangeError("rate must be strictly positive to invert a clock relation");
    }
    const value = numerator.sub(vertex.offset).div(vertex.rate);
    if (min === null || value.lt(min)) {
      min = value;
      minVertices.length = 0;
      minVertices.push(vertex);
    } else if (value.eq(min)) {
      minVertices.push(vertex);
    }
  }

  if (min === null) return null;
  return { min, minVertices };
}

/**
 * Whether `vertex` lies in the region. Pure membership test over a convex
 * region; exact, and never changes the estimator's state.
 */
export function regionContains(region: Region, vertex: Vertex): boolean {
  if (region.kind === "empty") return false;

  if (region.kind === "point") {
    return sameVertex(region.vertices[0], vertex);
  }

  if (region.kind === "segment") {
    const [a, b] = region.vertices;
    if (orient(a, b, vertex).sign() !== 0) return false;
    return (
      vertex.rate.gte(Rational.min(a.rate, b.rate)) &&
      vertex.rate.lte(Rational.max(a.rate, b.rate)) &&
      vertex.offset.gte(Rational.min(a.offset, b.offset)) &&
      vertex.offset.lte(Rational.max(a.offset, b.offset))
    );
  }

  const orientation = signedArea(region.vertices).sign();
  for (let index = 0; index < region.vertices.length; index += 1) {
    const current = region.vertices[index];
    const next = region.vertices[(index + 1) % region.vertices.length];
    if (orient(current, next, vertex).mul(orientation).lt(Rational.ZERO)) return false;
  }
  return true;
}
