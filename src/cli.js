#!/usr/bin/env node
/**
 * 命令行入口：
 *   config-rollout plan <spec.json>
 *       读取规格，输出初始状态下的首批规划 JSON（batch / decisions / blocked）。
 *   config-rollout run <spec.json> <script.json>
 *       用脚本化回执适配器跑完整下发，输出结果 JSON；
 *       全部恢复退出码 0，受阻/有失败实例退出码 2，用法或规格错误退出码 1。
 *
 * script.json 形状：
 * {
 *   "steps": [
 *     { "receipts": [ { "instanceId": "a1", "ok": true }, ... ] },
 *     [ ... ]
 *   ]
 * }
 * 每个 step 对应一次 pushBatch 调用；回执数组可只覆盖部分实例。
 */

import { readFile } from 'node:fs/promises';
import { validateSpec } from './spec.js';
import { createInitialState } from './state.js';
import { planBatch, formatBlockedReport } from './planner.js';
import { RolloutRunner } from './runner.js';
import { ScriptedAdapter } from './adapters/scripted.js';

const USAGE = `config-rollout — 冗余组感知的配置推送分批规划器

用法:
  config-rollout plan <spec.json>
      规划首批并输出 JSON（含 batch、decisions、blocked、groupStatus）。
  config-rollout run <spec.json> <script.json>
      按脚本回执驱动完整分批下发，输出结果 JSON。
  config-rollout report <plan.json>
      把 plan 输出中的 blocked 渲染为值班可读文本（也可直接管道）。

示例:
  npm run plan:headline
  npm run run:headline
  node src/cli.js plan examples/spec-stall.json | node src/cli.js report /dev/stdin
`;

async function readJson(path) {
  const text = await readFile(path, 'utf8');
  return JSON.parse(text);
}

function writeStdout(text) {
  return new Promise((resolve, reject) => {
    process.stdout.write(text, (err) => (err ? reject(err) : resolve()));
  });
}

async function cmdPlan(specPath) {
  if (!specPath) throw new Error('plan 需要参数 <spec.json>');
  const spec = validateSpec(await readJson(specPath));
  const plan = planBatch(createInitialState(spec), spec);
  await writeStdout(JSON.stringify(plan, null, 2) + '\n');
  if (plan.stalled) {
    process.stderr.write(`\n${formatBlockedReport(plan)}\n`);
  }
  return 0;
}

async function cmdRun(specPath, scriptPath) {
  if (!specPath || !scriptPath) throw new Error('run 需要参数 <spec.json> <script.json>');
  const spec = validateSpec(await readJson(specPath));
  const scenario = await readJson(scriptPath);
  const rawSteps = Array.isArray(scenario) ? scenario : Array.isArray(scenario.steps) ? scenario.steps : [];
  const script = rawSteps.map((step) => (Array.isArray(step) ? step : Array.isArray(step?.receipts) ? step.receipts : []));

  const runner = new RolloutRunner(spec, new ScriptedAdapter(script));
  const result = await runner.run();

  // 输出精简但完整的结果（events 中的 plan 已在 rounds 里，避免重复）。
  const output = {
    status: result.status,
    stopReason: result.stopReason,
    batches: result.batches,
    finalPhase: result.state.phase,
    report: result.report,
    rounds: result.rounds.map((r) => ({ round: r.round, batch: r.batch, receipts: r.receipts })),
    events: result.events.map((e) => ({ type: e.type, at: e.at, ...(e.batch ? { batch: e.batch } : {}), ...(e.receipts ? { receipts: e.receipts } : {}) })),
  };
  await writeStdout(JSON.stringify(output, null, 2) + '\n');

  if (result.status === 'stalled') {
    process.stderr.write(`\n${formatBlockedReport({ blocked: result.report.blockedInstances, batch: [] })}\n`);
    if (result.report.failures.length > 0) {
      process.stderr.write(`失败实例（需值班处理）: ${result.report.failures.map((f) => `${f.id}[${f.groups.join('+')}]${f.error ? ` — ${f.error}` : ''}`).join('; ')}\n`);
    }
    if (result.report.stillUpdating.length > 0) {
      process.stderr.write(`仍在途未回执: ${result.report.stillUpdating.map((f) => f.id).join(', ')}\n`);
    }
    return 2;
  }
  return 0;
}

async function cmdReport(planPath) {
  const plan = planPath === '/dev/stdin' ? JSON.parse(await readFile('/dev/stdin', 'utf8')) : await readJson(planPath);
  await writeStdout(formatBlockedReport(plan) + '\n');
  return 0;
}

async function main(argv) {
  const [command, ...args] = argv;
  if (!command || command === 'help' || command === '--help' || command === '-h') {
    await writeStdout(USAGE);
    return command ? 0 : 0;
  }
  if (command === 'plan') return cmdPlan(args[0]);
  if (command === 'run') return cmdRun(args[0], args[1]);
  if (command === 'report') return cmdReport(args[0]);
  process.stderr.write(`未知命令: ${command}\n\n${USAGE}`);
  return 1;
}

main(process.argv.slice(2))
  .then((code) => process.exit(code ?? 0))
  .catch(async (err) => {
    process.stderr.write(`错误: ${err?.stack ?? err}\n`);
    process.exit(1);
  });
