// Check server /meters accounting and path traversal protection.
const base = process.argv[2] || "http://127.0.0.1:8123";
(async () => {
  const session = "test-" + Date.now();
  const opt = { headers: { "X-Replay-Session": session }, cache: "no-store" };
  await fetch(`${base}/A/input.json`, opt);
  await fetch(`${base}/A/shift/0.json`, opt);
  const meters = await (await fetch(`${base}/meters`, { headers: { "X-Replay-Session": session } })).json();
  console.log("meters:", JSON.stringify(meters));
  if (meters.reads !== 2) throw new Error("reads should be 2");
  if (meters.bytes !== 1299 + 992) throw new Error("bytes mismatch");

  // app assets are not metered as source
  const meters2 = await (await fetch(`${base}/meters`, { headers: { "X-Replay-Session": session + "x" } })).json();
  await fetch(`${base}/engine.js`, { headers: { "X-Replay-Session": session + "x" } });
  const meters3 = await (await fetch(`${base}/meters`, { headers: { "X-Replay-Session": session + "x" } })).json();
  if (meters3.bytes !== 0) throw new Error("app assets must not count toward source bytes");

  // traversal is blocked
  const bad = await fetch(`${base}/A/../../package.json`);
  console.log("traversal status:", bad.status);
  if (bad.status !== 404 && bad.status !== 403) throw new Error("traversal not blocked");
  console.log("SERVER METER OK");
})().catch((e) => { console.error("FAIL", e); process.exit(1); });
