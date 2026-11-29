import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  clipRegion,
  clipRegionByMany,
  EMPTY_REGION,
  linearExtremum,
  makeVertex,
  minQuotientOverRegion,
  normalizeRegion,
  planeValue,
  regionContains,
  vertexInside,
} from "../src/geometry.ts";
import type { HalfPlane, Vertex } from "../src/geometry.ts";
import { Rational } from "../src/rational.ts";

const R = (value: string) => Rational.from(value);

function rectangle(): Vertex[] {
  return [
    makeVertex(R("1"), R("-1")),
    makeVertex(R("3"), R("-1")),
    makeVertex(R("3"), R("2")),
    makeVertex(R("1"), R("2")),
  ];
}

describe("normalizeRegion", () => {
  it("drops a duplicated vertex and orients counter-clockwise from the smallest vertex", () => {
    const region = normalizeRegion([
      makeVertex(R("3"), R("2")),
      makeVertex(R("1"), R("-1")),
      makeVertex(R("3"), R("-1")),
      makeVertex(R("1"), R("2")),
      makeVertex(R("3"), R("-1")),
    ]);
    assert.equal(region.kind, "polygon");
    assert.deepEqual(
      region.vertices.map((v) => [v.rate.toString(), v.offset.toString()]),
      [
        ["1", "-1"],
        ["3", "-1"],
        ["3", "2"],
        ["1", "2"],
      ],
    );
  });

  it("does not depend on the input traversal order", () => {
    const forward = normalizeRegion(rectangle());
    const backward = normalizeRegion([...rectangle()].reverse());
    assert.deepEqual(
      forward.vertices.map((v) => [v.rate.toString(), v.offset.toString()]),
      backward.vertices.map((v) => [v.rate.toString(), v.offset.toString()]),
    );
  });

  it("collapses a collinear band to a canonical segment", () => {
    const region = normalizeRegion([
      makeVertex(R("1"), R("0")),
      makeVertex(R("2"), R("0")),
      makeVertex(R("3"), R("0")),
    ]);
    assert.equal(region.kind, "segment");
    assert.equal(region.vertices.length, 2);
    assert.equal(region.vertices[0].rate.toString(), "1");
    assert.equal(region.vertices[1].rate.toString(), "3");

    const vertical = normalizeRegion([
      makeVertex(R("2"), R("3")),
      makeVertex(R("2"), R("1")),
      makeVertex(R("2"), R("2")),
    ]);
    assert.equal(vertical.kind, "segment");
    assert.equal(vertical.vertices[0].offset.toString(), "1");
    assert.equal(vertical.vertices[1].offset.toString(), "3");
  });

  it("collapses every coincident vertex to a point", () => {
    const region = normalizeRegion([
      makeVertex(R("2"), R("3")),
      makeVertex(R("2"), R("3")),
      makeVertex(R("2"), R("3")),
    ]);
    assert.equal(region.kind, "point");
    assert.equal(region.vertices.length, 1);
  });

  it("returns empty for no vertices", () => {
    assert.equal(normalizeRegion([]).kind, "empty");
  });

  it("removes a redundant midpoint on a long edge", () => {
    const region = normalizeRegion([
      makeVertex(R("1"), R("-1")),
      makeVertex(R("2"), R("-1")),
      makeVertex(R("3"), R("-1")),
      makeVertex(R("3"), R("2")),
      makeVertex(R("1"), R("2")),
    ]);
    assert.equal(region.kind, "polygon");
    assert.equal(region.vertices.length, 4);
  });
});

describe("half-plane clipping", () => {
  it("keeps a polygon untouched when entirely inside one half-plane", () => {
    const region = normalizeRegion(rectangle());
    const halfPlane: HalfPlane = { a: R("0"), b: R("1"), c: R("5") };
    const clipped = clipRegion(region, halfPlane);
    assert.deepEqual(clipped, region);
  });

  it("empties a polygon entirely outside one half-plane", () => {
    const region = normalizeRegion(rectangle());
    const halfPlane: HalfPlane = { a: R("0"), b: R("1"), c: R("-5") };
    assert.equal(clipRegion(region, halfPlane).kind, "empty");
  });

  it("cuts a corner with an exact rational intersection", () => {
    const region = normalizeRegion(rectangle());
    // rate + offset <= 4 cuts off the (3,2) corner at exact rational points.
    const clipped = clipRegion(region, { a: R("1"), b: R("1"), c: R("4") });
    assert.equal(clipped.kind, "polygon");
    const points = clipped.vertices.map((v) => `${v.rate}|${v.offset}`);
    assert.ok(points.includes("2|2"));
    assert.ok(points.includes("3|1"));
    for (const vertex of clipped.vertices) {
      assert.ok(planeValue({ a: R("1"), b: R("1"), c: R("4") }, vertex).lte(Rational.ZERO));
    }
  });

  it("turns a polygon into a segment when the half-plane grazes one edge", () => {
    const region = normalizeRegion(rectangle());
    // touches rate=3 edge: rate <= 3 already holds, so use b=-1 offset >= 2.
    const clipped = clipRegion(region, { a: R("0"), b: R("-1"), c: R("-2") });
    assert.equal(clipped.kind, "segment");
    assert.equal(clipped.vertices.length, 2);
  });

  it("turns a polygon into a point at a corner", () => {
    const region = normalizeRegion(rectangle());
    // rate <= 1 and offset >= 2 meet exactly at the (1, 2) corner.
    const clipped = clipRegionByMany(region, [
      { a: R("1"), b: R("0"), c: R("1") },
      { a: R("0"), b: R("-1"), c: R("-2") },
    ]);
    assert.equal(clipped.kind, "point");
    assert.equal(clipped.vertices[0].rate.toString(), "1");
    assert.equal(clipped.vertices[0].offset.toString(), "2");
  });

  it("supports clipping a segment and a point", () => {
    const segment = normalizeRegion([
      makeVertex(R("1"), R("0")),
      makeVertex(R("3"), R("0")),
    ]);
    const clippedSegment = clipRegion(segment, { a: R("1"), b: R("0"), c: R("2") });
    assert.equal(clippedSegment.kind, "segment");
    assert.equal(clippedSegment.vertices[1].rate.toString(), "2");

    const point = normalizeRegion([makeVertex(R("2"), R("1"))]);
    assert.equal(clipRegion(point, { a: R("1"), b: R("0"), c: R("1") }).kind, "empty");
    assert.equal(clipRegion(point, { a: R("1"), b: R("0"), c: R("2") }).kind, "point");
  });

  it("intersects a full rectangle with one half-plane and stays inside", () => {
    const region = normalizeRegion(rectangle());
    const halfPlane: HalfPlane = { a: R("-1"), b: R("-1"), c: R("-3") };
    const clipped = clipRegion(region, halfPlane);
    for (const vertex of clipped.vertices) {
      assert.ok(vertexInside(halfPlane, vertex));
    }
  });

  it("empties when two perpendicular half-planes contradict each other", () => {
    const region = normalizeRegion(rectangle());
    const clipped = clipRegionByMany(region, [
      { a: R("1"), b: R("0"), c: R("1") },
      { a: R("-1"), b: R("0"), c: R("-2") },
    ]);
    assert.equal(clipped.kind, "empty");
  });
});

describe("linearExtremum", () => {
  it("finds exact extremes at vertices", () => {
    const region = normalizeRegion(rectangle());
    const rateRange = linearExtremum(region, Rational.ONE, Rational.ZERO);
    assert.ok(rateRange);
    assert.equal(rateRange.min.toString(), "1");
    assert.equal(rateRange.max.toString(), "3");

    const offsetRange = linearExtremum(region, Rational.ZERO, Rational.ONE);
    assert.ok(offsetRange);
    assert.equal(offsetRange.min.toString(), "-1");
    assert.equal(offsetRange.max.toString(), "2");
  });

  it("finds extremes of a diagonal objective", () => {
    const region = normalizeRegion(rectangle());
    const result = linearExtremum(region, Rational.ONE, Rational.ONE);
    assert.ok(result);
    assert.equal(result.min.toString(), "0");
    assert.equal(result.max.toString(), "5");
  });

  it("returns null for an empty region", () => {
    assert.equal(linearExtremum(EMPTY_REGION, Rational.ONE, Rational.ZERO), null);
  });

  it("handles degenerate segments", () => {
    const segment = normalizeRegion([
      makeVertex(R("1"), R("1")),
      makeVertex(R("2"), R("2")),
    ]);
    const result = linearExtremum(segment, Rational.ONE, Rational.ONE);
    assert.ok(result);
    assert.equal(result.min.toString(), "2");
    assert.equal(result.max.toString(), "4");
  });
});

describe("minQuotientOverRegion", () => {
  it("returns the exact minimum of (deadline - offset)/rate", () => {
    const region = normalizeRegion(rectangle());
    const result = minQuotientOverRegion(region, R("10"));
    assert.ok(result);
    // (10 - 2)/1 = 8; (10 - 2)/3 = 8/3; (10 - (-1))/3 = 11/3; (10 - (-1))/1 = 11.
    assert.equal(result.min.toString(), "8/3");
    assert.equal(result.minVertices.length, 1);
    assert.equal(result.minVertices[0].rate.toString(), "3");
    assert.equal(result.minVertices[0].offset.toString(), "2");
  });

  it("can be attained on more than one vertex", () => {
    const region = normalizeRegion([
      makeVertex(R("1"), R("0")),
      makeVertex(R("2"), R("0")),
    ]);
    const result = minQuotientOverRegion(region, R("10"));
    assert.ok(result);
    // (10-0)/1 = 10, (10-0)/2 = 5 -> only the rate 2 end.
    assert.equal(result.min.toString(), "5");
    assert.equal(result.minVertices[0].rate.toString(), "2");
  });

  it("returns null for an empty region", () => {
    assert.equal(minQuotientOverRegion(EMPTY_REGION, R("1")), null);
  });
});

describe("regionContains", () => {
  it("accepts interior, edge and corner points of a polygon", () => {
    const region = normalizeRegion(rectangle());
    assert.equal(regionContains(region, makeVertex(R("2"), R("0"))), true, "interior");
    assert.equal(regionContains(region, makeVertex(R("3"), R("2"))), true, "corner");
    assert.equal(regionContains(region, makeVertex(R("3"), R("0"))), true, "edge point");
  });

  it("rejects points outside a polygon", () => {
    const region = normalizeRegion(rectangle());
    assert.equal(regionContains(region, makeVertex(R("4"), R("0"))), false);
    assert.equal(regionContains(region, makeVertex(R("2"), R("3"))), false);
    assert.equal(regionContains(region, makeVertex(R("1"), R("-2"))), false);
  });

  it("handles a degenerate segment and point exactly", () => {
    const segment = normalizeRegion([
      makeVertex(R("1"), R("1")),
      makeVertex(R("3"), R("3")),
    ]);
    assert.equal(regionContains(segment, makeVertex(R("2"), R("2"))), true, "midpoint");
    assert.equal(regionContains(segment, makeVertex(R("1"), R("1"))), true, "endpoint");
    assert.equal(regionContains(segment, makeVertex(R("4"), R("4"))), false, "beyond endpoint");
    assert.equal(regionContains(segment, makeVertex(R("2"), R("1"))), false, "off the line");

    const point = normalizeRegion([makeVertex(R("2"), R("5"))]);
    assert.equal(regionContains(point, makeVertex(R("2"), R("5"))), true);
    assert.equal(regionContains(point, makeVertex(R("2"), R("4"))), false);
  });

  it("rejects everything in an empty region", () => {
    assert.equal(regionContains(EMPTY_REGION, makeVertex(R("2"), R("0"))), false);
  });

  it("is exact for rational points strictly inside or outside", () => {
    const region = normalizeRegion(rectangle());
    assert.equal(regionContains(region, makeVertex(R("2.5"), R("0.5"))), true);
    assert.equal(regionContains(region, makeVertex(R("2.5"), R("2.25"))), false);
    assert.equal(regionContains(region, makeVertex(R("1"), R("2"))), true, "corner on the boundary");
  });
});
