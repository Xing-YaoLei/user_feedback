import { spawnSync } from 'node:child_process';

let failures = 0;
for (let i = 1; i <= 6; i += 1) {
  const run = spawnSync('npm', ['test'], { encoding: 'utf8' });
  const pass = /^ℹ pass (\d+)$/m.exec(run.stdout)?.[1] ?? '?';
  const fail = /^ℹ fail (\d+)$/m.exec(run.stdout)?.[1] ?? '?';
  console.log(`run ${i}: exit=${run.status} pass=${pass} fail=${fail}`);
  if (run.status !== 0) failures += 1;
}
console.log(failures === 0 ? 'STABLE' : `UNSTABLE (${failures} failing runs)`);
process.exit(failures === 0 ? 0 : 1);
