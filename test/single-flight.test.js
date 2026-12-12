// Offline check: upstream (Etherscan) is stubbed; no network calls.
const test = require('node:test'), assert = require('node:assert/strict'), Module = require('node:module');
let calls = 0, mode = 'ok';
const stub = { create: () => ({ get: async (url, config = {}) => {
  calls++;
  if (mode === 'stall') return new Promise((_, reject) => config.signal.addEventListener('abort', () => reject(new Error('aborted'))));
  await new Promise(r => setTimeout(r, 20));
  if (mode === 'fail') throw new Error('Etherscan HTTP 502');
  if (mode === 'notok') return { data: { status: '0', message: 'NOTOK', result: 'Max rate limit reached' } };
  return { data: { result: url.includes('tokensupply') ? '900000000000000000000000000' : '1000000000000000000' } };
} }) };
const load = Module._load;
Module._load = function (request, ...rest) { return request === 'axios' ? stub : load.call(this, request, ...rest); };
const express = require('express'), listen = express.application.listen;
let server;
const servers = [];
express.application.listen = function (_port, cb) { server = listen.call(this, 0, '127.0.0.1', cb); servers.push(server); return server; };
Object.assign(process.env, { CGPT_MAX_SUPPLY: '1000000000', CGPT_CONTRACT_ADDRESS: '0xtest', BSCSCAN_API_KEY: 'test',
  ETHERSCAN_REFRESH_DEADLINE_MS: '3500', ETHERSCAN_FAILURE_BACKOFF_MS: '60000' });
const realNow = Date.now;
let skew = 0;
Date.now = () => realNow() + skew; // node-cache TTLs and the failure backoff both read Date.now
// A fresh copy of the app: empty caches, no failure history.
async function boot() {
  delete require.cache[require.resolve('../index.js')];
  require('../index.js');
  await new Promise(r => server.listening ? r() : server.once('listening', r));
  const port = server.address().port;
  return path => fetch(`http://127.0.0.1:${port}${path}`).then(async r => [r.status, await r.text()]);
}
const routes = ['/supply', '/', '/burn', '/totalsupply'];

test.beforeEach(() => { calls = 0; mode = 'ok'; skew = 0; });
test.after(() => { Date.now = realNow; for (const s of servers) { s.closeAllConnections(); s.close(); } });

test('concurrent cold requests share one upstream refresh and keep response values', async () => {
  const get = await boot();
  const results = await Promise.all([...Array(20)].flatMap(() => routes.map(get)));
  assert.equal(calls, 10); // 9 balances + 1 total supply, not 9 per request
  const [supply, home, burn, total] = results.slice(0, 4);
  assert.deepEqual(supply, [200, '899999991']);
  assert.deepEqual(burn, [200, (100000000).toLocaleString()]);
  assert.deepEqual(total, [200, '900000000']);
  assert.equal(home[0], 200); assert.match(home[1], /Live Circulating Supply of \$CGPT: 899,999,991/);
});

test('C10 row 647: 100 simultaneous requests on an empty cache make one nine-balance refresh and one supply call', async () => {
  const get = await boot();
  const results = await Promise.all([...Array(100)].map(() => get('/supply')));
  assert.equal(calls, 10);
  assert.ok(results.every(r => r[0] === 200 && r[1] === '899999991'));
});

test('C10 row 647: once every cache entry expires, all routes hit together share one refresh', async () => {
  const get = await boot();
  await Promise.all(routes.map(get));
  assert.equal(calls, 10);
  skew += 601000; // past the 600 s TTL of every entry
  const results = await Promise.all([...Array(25)].flatMap(() => routes.map(get)));
  assert.equal(calls, 20);
  assert.ok(results.every(r => r[0] === 200));
});

test('C10 row 647: a failed refresh is negatively cached: serial requests during the backoff never call upstream', async () => {
  const get = await boot();
  mode = 'fail';
  assert.equal((await get('/totalsupply'))[0], 500);
  const afterFirst = calls;
  assert.equal(afterFirst, 1);
  for (let i = 0; i < 30; i++) assert.equal((await get(routes[i % 4]))[0], 500);
  assert.equal(calls, afterFirst + 1); // only the balance loop's own first failure, once; supply is backing off
  mode = 'ok';
  skew += 61000; // backoff over: exactly one new refresh
  await Promise.all([...Array(10)].map(() => get('/supply')));
  assert.equal(calls, afterFirst + 1 + 10);
});

test('C10 row 647: an Etherscan NOTOK answer is a failure, not a value', async () => {
  const get = await boot();
  mode = 'notok';
  assert.deepEqual(await get('/burn'), [500, 'Error fetching data']);
  for (let i = 0; i < 10; i++) await get('/burn');
  assert.equal(calls, 1);
});

test('C10 row 647: a stalled upstream holds one call until the deadline, then serves the last good value', async () => {
  const get = await boot();
  assert.deepEqual(await get('/totalsupply'), [200, '900000000']);
  calls = 0; mode = 'stall'; skew += 601000;
  const started = realNow();
  const results = await Promise.all([...Array(50)].map(() => get('/totalsupply')));
  assert.equal(calls, 1);                     // one in-flight upstream call, not 50
  assert.ok(realNow() - started < 6000);      // the 3.5 s deadline, not the hang
  assert.ok(results.every(r => r[0] === 200 && r[1] === '900000000')); // last good value (under the stale limit)
  for (let i = 0; i < 10; i++) await get('/totalsupply');
  assert.equal(calls, 1);                     // still one call: cached or backing off
});

test('C10 row 647: with no good value yet, a stalled upstream answers 500 at the deadline', async () => {
  const get = await boot();
  mode = 'stall';
  const started = realNow();
  const results = await Promise.all([...Array(20)].map(() => get('/totalsupply')));
  assert.equal(calls, 1);
  assert.ok(realNow() - started < 6000);
  assert.ok(results.every(r => r[0] === 500));
});
