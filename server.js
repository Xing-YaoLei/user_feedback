#!/usr/bin/env node
// PRO-213 收音台启动入口：npm start -- --port <端口> [--host 127.0.0.1]
import { parseArgs } from 'node:util';
import { createServer } from './lib/server.js';

const { values } = parseArgs({
  args: process.argv.slice(2),
  options: {
    port: { type: 'string' },
    host: { type: 'string' },
  },
  allowPositionals: true,
});

const port = Number(values.port ?? process.env.PORT ?? 8123);
const host = values.host ?? process.env.HOST ?? '127.0.0.1';

if (!Number.isInteger(port) || port < 0 || port > 65535) {
  console.error(`无效端口: ${values.port ?? process.env.PORT}`);
  process.exit(2);
}

const server = createServer();
server.listen(port, host, () => {
  const actual = server.address().port;
  console.log('');
  console.log('  PRO-213 两路校准带收音台已启动');
  console.log(`  页面地址: http://${host}:${actual}/`);
  console.log(`  协议入口: GET /air/A , GET /air/B`);
  console.log('  按 Ctrl+C 停止');
  console.log('');
});

const shutdown = () => server.close(() => process.exit(0));
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
