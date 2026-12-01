#!/usr/bin/env node
import { runCli } from '../src/cli.js';

runCli(process.argv.slice(2))
  .then((code) => process.exit(code ?? 0))
  .catch((err) => {
    process.stderr.write(`致命错误：${err?.stack || err?.message || String(err)}\n`);
    process.exit(1);
  });
