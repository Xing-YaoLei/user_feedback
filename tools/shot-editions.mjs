// Screenshot the built standalone editions with real Chrome for visual review.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const root = process.cwd();
const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
for (const roll of ['a', 'b']) {
  const file = path.join(root, 'dist', `edition-${roll}.html`);
  const out = `/tmp/cast-edition-${roll}.png`;
  const r = spawnSync(CHROME, [
    '--headless=new', '--disable-gpu', '--no-first-run',
    '--window-size=1280,2300', '--virtual-time-budget=4000',
    `--screenshot=${out}`, pathToFileURL(file).href,
  ], { encoding: 'utf8' });
  console.log(roll, 'status', r.status, 'shot', fs.existsSync(out) ? fs.statSync(out).size : 0, 'bytes');
  if (r.status !== 0) console.error(r.stderr.slice(0, 400));
}
