import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Rational } from "../src/rational.ts";

describe("Rational", () => {
  it("canonicalises sign and reduces to lowest terms", () => {
    assert.equal(Rational.from("6/8").toString(), "3/4");
    assert.equal(Rational.from("-6/8").toString(), "-3/4");
    assert.equal(Rational.from("6/-8").toString(), "-3/4");
    assert.equal(Rational.from(0).toString(), "0");
  });

  it("rejects a zero denominator", () => {
    assert.throws(() => Rational.from("1/0"), RangeError);
    assert.throws(() => Rational.from("0/0"), RangeError);
  });

  it("parses integer, decimal, exponent and fraction strings exactly", () => {
    assert.equal(Rational.from("1.25").toString(), "5/4");
    assert.equal(Rational.from("-0.125").toString(), "-1/8");
    assert.equal(Rational.from("1e3").toString(), "1000");
    assert.equal(Rational.from("1.5e-2").toString(), "3/200");
    assert.equal(Rational.from(".5").toString(), "1/2");
    assert.equal(Rational.from("+7").toString(), "7");
    assert.equal(Rational.from("999/1000").toString(), "999/1000");
  });

  it("parses bigint without going through floating point", () => {
    const big = 2n ** 200n + 1n;
    assert.equal(Rational.from(big).numerator, big);
    assert.equal(Rational.from(9007199254740993n).toString(), "9007199254740993");
  });

  it("refuses unsafe integer numbers instead of silently rounding", () => {
    // 2^53 + 1 is not representable exactly as a double.
    assert.throws(() => Rational.from(9007199254740993), /safe range/);
  });

  it("refuses non-finite numbers", () => {
    assert.throws(() => Rational.from(Number.NaN), TypeError);
    assert.throws(() => Rational.from(Number.POSITIVE_INFINITY), TypeError);
  });

  it("parses safe integer numbers exactly", () => {
    assert.equal(Rational.from(2048).toString(), "2048");
    assert.equal(Rational.from(-7).toString(), "-7");
    assert.equal(Rational.from(0.5).toString(), "1/2");
  });

  it("adds, subtracts, multiplies, divides exactly", () => {
    const a = Rational.from("1/3");
    const b = Rational.from("1/6");
    assert.equal(a.add(b).toString(), "1/2");
    assert.equal(a.sub(b).toString(), "1/6");
    assert.equal(a.mul(b).toString(), "1/18");
    assert.equal(a.div(b).toString(), "2");
    assert.throws(() => a.div(Rational.ZERO), RangeError);
  });

  it("compares exactly across huge magnitudes", () => {
    const huge = Rational.from(10n ** 40n);
    assert.equal(huge.add(1).compare(huge), 1);
    assert.equal(huge.compare(huge.add(1)), -1);
    assert.equal(Rational.from("1/3").compare("2/6"), 0);
  });

  it("computes floor and ceil correctly for negatives", () => {
    assert.equal(Rational.from("7/2").floor(), 3n);
    assert.equal(Rational.from("-7/2").floor(), -4n);
    assert.equal(Rational.from("-7/2").ceil(), -3n);
    assert.equal(Rational.from("8/4").floor(), 2n);
    assert.equal(Rational.from("8/4").ceil(), 2n);
    assert.equal(Rational.from("-8/4").floor(), -2n);
  });

  it("keeps exact values far beyond the safe integer range", () => {
    const big = Rational.from(10n ** 30n).add("1/3");
    assert.equal(big.toString(), `${10n ** 30n * 3n + 1n}/3`);
    assert.equal(big.mul(3).toString(), `${10n ** 30n * 3n + 1n}`);
    assert.equal(big.floor(), 10n ** 30n);
  });

  it("has consistent sign helpers", () => {
    assert.equal(Rational.from("-5/7").sign(), -1);
    assert.equal(Rational.ZERO.sign(), 0);
    assert.equal(Rational.from("5/7").sign(), 1);
    assert.equal(Rational.from("-5/7").abs().toString(), "5/7");
    assert.equal(Rational.from("-5/7").isZero(), false);
  });

  it("serialises as its exact string form", () => {
    assert.equal(JSON.stringify({ value: Rational.from("3/9") }), '{"value":"1/3"}');
  });
});
