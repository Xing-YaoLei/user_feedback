// HTTP smoke test against a running server: node tools/smoke.js [port]
const base = 'http://127.0.0.1:' + (process.argv[2] || 8197);
const key = 'smoke-' + Date.now();

async function get(p, opts = {}) {
  const res = await fetch(base + p, { headers: { 'X-Replay-Session': key, ...opts.headers }, cache: 'no-store' });
  return res;
}

(async () => {
  const checks = [];
  const expect = async (name, cond, detail = '') => {
    checks.push([name, await cond, detail]);
  };

  const index = await get('/');
  await expect('GET / -> 200 text/html', index.ok && index.headers.get('content-type').includes('text/html'));
  const html = await index.text();
  await expect('index 引用 app.js / solver.js / png.js',
    html.includes('app.js') && html.includes('lib/solver.js') && html.includes('lib/png.js'));

  const app = await get('/app.js');
  await expect('GET /app.js -> 200', app.ok);
  const sol = await get('/lib/solver.js');
  await expect('GET /lib/solver.js -> 200', sol.ok);
  const pnglib = await get('/lib/png.js');
  await expect('GET /lib/png.js -> 200', pnglib.ok);

  const rolls = await (await get('/rolls')).json();
  await expect('/rolls 返回 [A,B]', JSON.stringify(rolls) === '["A","B"]', JSON.stringify(rolls));

  const input = await get('/data/A/input.json');
  await expect('原件口 input.json 200 + no-store', input.ok && input.headers.get('cache-control') === 'no-store');
  const inputBytes = (await input.arrayBuffer()).byteLength;

  const plate = await get('/data/A/plate/0-2.bin');
  await expect('原件口盘片 200，长度 1024', plate.ok && (await plate.arrayBuffer()).byteLength === 1024);

  const meters = await (await get('/meters')).json();
  await expect('计量累计 2 次、字节=input+1024',
    meters.reads === 2 && meters.bytes === inputBytes + 1024, JSON.stringify({ reads: meters.reads, bytes: meters.bytes }));
  await expect('额度 75776 且未超额', meters.quotaBytes === 75776 && meters.overQuota === false);

  const trav = await get('/data/' + encodeURIComponent('..') + '/' + encodeURIComponent('..') + '/server.js');
  await expect('编码后的目录穿越返回 404', trav.status === 404, String(trav.status));

  const missing = await get('/data/A/plate/1-4.bin'); // available=false 的盘，文件本来就不在
  await expect('缺盘文件 404（前端按目录 available 标注，不实际请求）', missing.status === 404);

  let fail = 0;
  for (const [name, ok, detail] of checks) {
    console.log((ok ? '✓ ' : '✗ ') + name + (detail ? '  [' + detail + ']' : ''));
    if (!ok) fail++;
  }
  console.log(fail ? '\nSMOKE FAIL ' + fail : '\nSMOKE OK');
  process.exit(fail ? 1 : 0);
})();
