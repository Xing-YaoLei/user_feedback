'use strict';
/*
 * 启动入口：npm start -- --port <端口> [--rolls <目录>]
 * 默认把 sample/ 下的 A、B 两卷以及 workspace/rolls/ 下的同格式作业一并暴露。
 */
const path = require('path');
const fs = require('fs');
const { createServer } = require('./server');

function parseArgs(argv) {
  const args = { port: 0, rolls: null };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--port') args.port = Number(argv[++i]);
    else if (argv[i] === '--rolls') args.rolls = argv[++i];
  }
  return args;
}

function discoverRollRoots(extraDir) {
  const workspace = path.resolve(__dirname, '..');
  const candidates = [];
  // 随卷样本（保留只读，不修改）
  const sampleDir = path.join(workspace, 'sample');
  if (fs.existsSync(sampleDir)) {
    for (const name of fs.readdirSync(sampleDir)) {
      const dir = path.join(sampleDir, name);
      if (fs.existsSync(path.join(dir, 'input.json'))) candidates.push(dir);
    }
  }
  // 用户自定义作业目录：其下每个含 input.json 的子目录视为一卷
  const rollsDir = extraDir ? path.resolve(extraDir) : path.join(workspace, 'rolls');
  if (fs.existsSync(rollsDir)) {
    for (const name of fs.readdirSync(rollsDir)) {
      const dir = path.join(rollsDir, name);
      if (fs.existsSync(path.join(dir, 'input.json'))) candidates.push(dir);
    }
  }
  // 去重
  return [...new Set(candidates.map((d) => path.resolve(d)))];
}

(async () => {
  const args = parseArgs(process.argv.slice(2));
  const rollRoots = discoverRollRoots(args.rolls);
  if (rollRoots.length === 0) {
    console.warn('未发现含 input.json 的作业目录；请用 --rolls 指定，或在 rolls/ 下放置作业。');
  }
  const { port } = await createServer({
    publicDir: path.join(__dirname, 'public'),
    libDir: path.join(__dirname, 'lib'),
    rollRoots,
    port: args.port,
  });
  console.log('套色看样台已启动：http://127.0.0.1:' + port + '/');
  console.log('已载入作业：' + rollRoots.map((r) => path.basename(r)).join(', '));
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
