/**
 * Exact rational arithmetic over BigInt.
 *
 * Everything that crosses the model boundary — probe timestamps, rate bounds,
 * offset bounds, deadlines and query instants — is represented as a Rational.
 * No value is ever routed through IEEE-754 arithmetic, so timestamps above
 * Number.MAX_SAFE_INTEGER keep their exact value and every interval endpoint
 * (including ones produced by division) stays exact.
 */

export type RationalInput = bigint | number | string | Rational;

function gcd(a: bigint, b: bigint): bigint {
  let x = a < 0n ? -a : a;
  let y = b < 0n ? -b : b;
  while (y !== 0n) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x;
}

const DECIMAL_PATTERN =
  /^([+-]?)(?:(\d+)(?:\.(\d*))?|\.(\d+))(?:[eE]([+-]?\d+))?$/;

/**
 * Canonical rational number: denominator > 0, gcd(|numerator|, denominator) = 1.
 * Immutable.
 */
export class Rational {
  readonly numerator: bigint;
  readonly denominator: bigint;

  constructor(numerator: bigint, denominator: bigint = 1n) {
    if (denominator === 0n) {
      throw new RangeError("rational denominator must not be zero");
    }
    let n = numerator;
    let d = denominator;
    if (d < 0n) {
      n = -n;
      d = -d;
    }
    const g = gcd(n, d);
    if (g > 1n) {
      n /= g;
      d /= g;
    }
    this.numerator = n;
    this.denominator = d;
  }

  static readonly ZERO = new Rational(0n, 1n);
  static readonly ONE = new Rational(1n, 1n);

  static from(input: RationalInput, label = "value"): Rational {
    if (input instanceof Rational) return input;

    if (typeof input === "bigint") return new Rational(input, 1n);

    if (typeof input === "number") {
      if (!Number.isFinite(input)) {
        throw new TypeError(`${label} must be a finite number`);
      }
      if (Number.isInteger(input) && !Number.isSafeInteger(input)) {
        throw new TypeError(
          `${label} is an integer outside the safe range; pass a bigint or a decimal string instead`,
        );
      }
      const parsed = parseDecimal(String(input), label);
      if (!parsed) {
        throw new TypeError(`${label} is not representable as an exact decimal`);
      }
      return parsed;
    }

    if (typeof input === "string") {
      const trimmed = input.trim();
      if (trimmed === "") throw new TypeError(`${label} must not be empty`);

      const slash = trimmed.indexOf("/");
      if (slash !== -1) {
        if (trimmed.indexOf("/", slash + 1) !== -1) {
          throw new TypeError(`${label} has more than one fraction slash`);
        }
        const numeratorText = trimmed.slice(0, slash);
        const denominatorText = trimmed.slice(slash + 1);
        const numerator = parseDecimal(numeratorText, `${label} numerator`);
        const denominator = parseDecimal(denominatorText, `${label} denominator`);
        if (!numerator || !denominator) {
          throw new TypeError(`${label} is not a valid fraction`);
        }
        return numerator.div(denominator);
      }

      const parsed = parseDecimal(trimmed, label);
      if (!parsed) throw new TypeError(`${label} is not a valid decimal or fraction`);
      return parsed;
    }

    throw new TypeError(`${label} must be a bigint, number, decimal string, or Rational`);
  }

  static min(a: Rational, b: Rational): Rational {
    return a.lte(b) ? a : b;
  }

  static max(a: Rational, b: Rational): Rational {
    return a.gte(b) ? a : b;
  }

  add(other: RationalInput): Rational {
    const o = Rational.from(other);
    return new Rational(
      this.numerator * o.denominator + o.numerator * this.denominator,
      this.denominator * o.denominator,
    );
  }

  sub(other: RationalInput): Rational {
    const o = Rational.from(other);
    return new Rational(
      this.numerator * o.denominator - o.numerator * this.denominator,
      this.denominator * o.denominator,
    );
  }

  mul(other: RationalInput): Rational {
    const o = Rational.from(other);
    return new Rational(this.numerator * o.numerator, this.denominator * o.denominator);
  }

  div(other: RationalInput): Rational {
    const o = Rational.from(other);
    if (o.numerator === 0n) throw new RangeError("division by zero");
    return new Rational(this.numerator * o.denominator, this.denominator * o.numerator);
  }

  neg(): Rational {
    return new Rational(-this.numerator, this.denominator);
  }

  abs(): Rational {
    return this.numerator < 0n ? this.neg() : this;
  }

  sign(): -1 | 0 | 1 {
    if (this.numerator < 0n) return -1;
    if (this.numerator > 0n) return 1;
    return 0;
  }

  isZero(): boolean {
    return this.numerator === 0n;
  }

  compare(other: RationalInput): -1 | 0 | 1 {
    const o = Rational.from(other);
    const left = this.numerator * o.denominator;
    const right = o.numerator * this.denominator;
    if (left < right) return -1;
    if (left > right) return 1;
    return 0;
  }

  eq(other: RationalInput): boolean {
    return this.compare(other) === 0;
  }

  lt(other: RationalInput): boolean {
    return this.compare(other) < 0;
  }

  lte(other: RationalInput): boolean {
    return this.compare(other) <= 0;
  }

  gt(other: RationalInput): boolean {
    return this.compare(other) > 0;
  }

  gte(other: RationalInput): boolean {
    return this.compare(other) >= 0;
  }

  /** Largest integer not greater than this rational. */
  floor(): bigint {
    const quotient = this.numerator / this.denominator;
    const remainder = this.numerator % this.denominator;
    if (remainder !== 0n && this.numerator < 0n) return quotient - 1n;
    return quotient;
  }

  /** Smallest integer not less than this rational. */
  ceil(): bigint {
    const quotient = this.numerator / this.denominator;
    const remainder = this.numerator % this.denominator;
    if (remainder !== 0n && this.numerator > 0n) return quotient + 1n;
    return quotient;
  }

  toString(): string {
    if (this.denominator === 1n) return this.numerator.toString();
    return `${this.numerator}/${this.denominator}`;
  }

  toJSON(): string {
    return this.toString();
  }
}

function parseDecimal(text: string, label: string): Rational | null {
  const match = DECIMAL_PATTERN.exec(text.trim());
  if (!match) return null;

  const signText = match[1] ?? "";
  const integerPart = match[2] ?? "";
  const fractionPart = match[3] ?? match[4] ?? "";
  const exponentText = match[5] ?? "0";

  if (integerPart === "" && fractionPart === "") return null;

  const digitsText = `${integerPart}${fractionPart}`;
  const sign = signText === "-" ? -1n : 1n;
  const numerator = sign * BigInt(digitsText);
  const exponent = BigInt(exponentText);
  const scale = exponent - BigInt(fractionPart.length);

  if (scale >= 0n) {
    return new Rational(numerator * pow10(scale), 1n);
  }
  return new Rational(numerator, pow10(-scale));
}

function pow10(exponent: bigint): bigint {
  if (exponent < 0n) throw new RangeError("pow10 exponent must be non-negative");
  let result = 1n;
  let base = 10n;
  let e = exponent;
  while (e > 0n) {
    if ((e & 1n) === 1n) result *= base;
    e >>= 1n;
    if (e > 0n) base *= base;
  }
  return result;
}
