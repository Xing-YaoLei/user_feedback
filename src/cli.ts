/**
 * CLI: loads a world spec from JSON, verifies it, and prints the report.
 *
 * Usage:
 *   node src/cli.ts examples/safe-multidomain.json
 *   node src/cli.ts examples/unsafe-classic.json --verbose
 *   node src/cli.ts world.json --max-failure-sets 1000 --max-candidate-checks 200000
 *
 * Exit codes: 0 both properties hold; 1 at least one violated; 2 at least one
 * undetermined; 3 usage or input error.
 */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { PolicyModelError, verify } from "./verify.ts";
import { formatReport } from "./report.ts";
import type { VerifyOptions, WorldSpec } from "./types.ts";

interface CliArguments {
  readonly path: string;
  readonly verbose: boolean;
  readonly options: VerifyOptions;
}

function parseArgs(argv: readonly string[]): CliArguments {
  let path: string | null = null;
  let verbose = false;
  const budget: { maxFailureSets?: number; maxCandidateChecks?: number } = {};

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--verbose" || arg === "-v") {
      verbose = true;
    } else if (arg === "--max-failure-sets") {
      const value = argv[++i];
      if (value === undefined) throw new UsageError("--max-failure-sets requires a value");
      budget.maxFailureSets = parseCount(value, "--max-failure-sets");
    } else if (arg === "--max-candidate-checks") {
      const value = argv[++i];
      if (value === undefined) throw new UsageError("--max-candidate-checks requires a value");
      budget.maxCandidateChecks = parseCount(value, "--max-candidate-checks");
    } else if (arg.startsWith("-")) {
      throw new UsageError(`unknown option ${arg}`);
    } else if (path === null) {
      path = arg;
    } else {
      throw new UsageError(`unexpected extra argument ${arg}`);
    }
  }
  if (path === null) throw new UsageError("a world JSON file path is required");
  return { path, verbose, options: { budget } };
}

function parseCount(text: string, label: string): number {
  if (!/^\d+$/.test(text)) throw new UsageError(`${label} expects a non-negative integer, got ${text}`);
  const value = Number(text);
  if (!Number.isSafeInteger(value)) throw new UsageError(`${label} is too large: ${text}`);
  return value;
}

class UsageError extends Error {}

function main(argv: readonly string[]): number {
  let args: CliArguments;
  try {
    args = parseArgs(argv);
  } catch (error) {
    if (error instanceof UsageError) {
      console.error(`usage error: ${error.message}`);
      console.error(
        "usage: node src/cli.ts <world.json> [--verbose] " +
          "[--max-failure-sets N] [--max-candidate-checks N]",
      );
      return 3;
    }
    throw error;
  }

  let spec: WorldSpec;
  try {
    spec = JSON.parse(readFileSync(resolve(args.path), "utf8")) as WorldSpec;
  } catch (error) {
    console.error(`cannot read world JSON: ${(error as Error).message}`);
    return 3;
  }

  try {
    const report = verify(spec, args.options);
    console.log(formatReport(report, { verbose: args.verbose }));
    if (report.intersection.status === "violated" || report.availability.status === "violated") return 1;
    if (report.intersection.status === "undetermined" || report.availability.status === "undetermined") return 2;
    return 0;
  } catch (error) {
    if (error instanceof PolicyModelError) {
      console.error(error.message);
      return 3;
    }
    throw error;
  }
}

process.exitCode = main(process.argv.slice(2));
