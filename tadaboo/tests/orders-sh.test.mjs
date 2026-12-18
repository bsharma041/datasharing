// scripts/orders.sh coupon/game commands against a local node http stub.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';

const SH = new URL('../scripts/orders.sh', import.meta.url).pathname;
const TOKEN = 'tok-123';

async function run(args, reply = [200, '{"success":true}']) {
  const reqs = [];
  const srv = http.createServer((q, r) => {
    let b = ''; q.on('data', (c) => (b += c));
    q.on('end', () => { reqs.push({ method: q.method, path: q.url, body: b, auth: q.headers.authorization }); r.statusCode = reply[0]; r.end(reply[1]); });
  });
  await new Promise((ok) => srv.listen(0, '127.0.0.1', ok));
  const env = { PATH: process.env.PATH, HOME: '/nonexistent', TADABOO_ORDERS_URL: `http://127.0.0.1:${srv.address().port}`, TADABOO_ORDERS_TOKEN: TOKEN };
  const out = await new Promise((ok) => {
    const p = spawn('bash', [SH, ...args], { env }); let o = '';
    p.stdout.on('data', (c) => (o += c)); p.stderr.on('data', (c) => (o += c));
    p.on('close', (code) => ok({ code, o }));
  });
  srv.close();
  return { ...out, reqs };
}

test('coupon use normalises the code and posts the order id', async () => {
  const r = await run(['coupon', 'use', ' santa-7kq2 ', 'TB-261220-AB12', '98765 43210', '100']);
  assert.equal(r.code, 0);
  assert.match(r.o, /HTTP 200/);
  assert.deepEqual(r.reqs, [{ method: 'POST', path: '/game/coupons/SANTA-7KQ2/use', body: '{"orderId":"TB-261220-AB12","phone":"9876543210","amount":100}', auth: `Bearer ${TOKEN}` }]);
});

test('coupon use normalises dashed, spaced and +91 phones to digits', async () => {
  for (const ph of ['98765-43210', '+91-98765-43210', '+91 98765 43210', '(+91) 98765 43210', '098765 43210']) {
    const r = await run(['coupon', 'use', 'SANTA-7KQ2', 'TB-261220-AB12', ph, '100']);
    assert.equal(r.code, 0, ph);
    assert.match(JSON.parse(r.reqs[0].body).phone, /^(91|0)?9876543210$/, ph);
  }
  const bad = await run(['coupon', 'use', 'SANTA-7KQ2', 'TB-261220-AB12', '12345', '100']);
  assert.equal(bad.code, 2);
  assert.match(bad.o, /bad phone/);
  assert.equal(bad.reqs.length, 0);
});

test('coupon use needs phone and amount, and a 422 is printed with its status and exits non-zero', async () => {
  const b = await run(['coupon', 'use', 'SANTA-7KQ2', 'TB-261220-AB12']);
  assert.equal(b.code, 2);
  assert.equal(b.reqs.length, 0);
  const r = await run(['coupon', 'use', 'SANTA-7KQ2', 'TB-261220-AB12', '9876543210', '100'], [422, '{"success":false,"error":"mismatch","reason":"phone"}']);
  assert.notEqual(r.code, 0);
  assert.match(r.o, /HTTP 422/);
  assert.match(r.o, /"reason":"phone"/);
});

test('code typed with a space instead of a dash is accepted', async () => {
  const r = await run(['coupon', 'release', 'santa 7kq2']);
  assert.equal(r.code, 0);
  assert.equal(r.reqs[0].path, '/game/coupons/SANTA-7KQ2/release');
  assert.equal(r.reqs[0].method, 'POST');
});

test('coupon release with an order id sends it; bad id exits 2', async () => {
  const r = await run(['coupon', 'release', 'SANTA-7KQ2', 'TB-261220-AB12']);
  assert.equal(r.code, 0);
  assert.deepEqual(r.reqs.map((q) => [q.method, q.path, q.body]), [['POST', '/game/coupons/SANTA-7KQ2/release', '{"orderId":"TB-261220-AB12"}']]);
  const b = await run(['coupon', 'release', 'SANTA-7KQ2', 'nope']);
  assert.equal(b.code, 2);
  assert.equal(b.reqs.length, 0);
});

test('game stats is a GET with the owner token', async () => {
  const r = await run(['game', 'stats'], [200, '{"issued":{"1":0,"2":0,"3":0},"reserved":0,"used":0}']);
  assert.equal(r.code, 0);
  assert.deepEqual(r.reqs.map((q) => [q.method, q.path, q.auth]), [['GET', '/game/stats', `Bearer ${TOKEN}`]]);
});

test('bad code, bad order id, missing sub-command: exit 2, no request', async () => {
  for (const a of [['coupon', 'use', 'SANTA-OOOO', 'TB-261220-AB12'], ['coupon', 'use', 'SANTA-7KQ', 'TB-261220-AB12'], ['coupon', 'use', 'SANTA-7KQ2', 'nope'], ['coupon', 'use', 'SANTA-7KQ2'], ['coupon', 'zap', 'SANTA-7KQ2'], ['game', 'x']]) {
    const r = await run(a);
    assert.equal(r.code, 2, a.join(' '));
    assert.equal(r.reqs.length, 0, a.join(' '));
  }
});

test('a 409 from the Worker shows its body and fails', async () => {
  const r = await run(['coupon', 'use', 'SANTA-7KQ2', 'TB-261220-AB12', '9876543210', '100'], [409, '{"error":"used"}']);
  assert.notEqual(r.code, 0);
  assert.match(r.o, /"error":"used"/);
  assert.match(r.o, /HTTP 409/);
});

test('coupon use/release already in that state: exit 0 (step 3b treats it as done, not STOP)', async () => {
  const u = await run(['coupon', 'use', 'SANTA-7KQ2', 'TB-261220-AB12', '9876543210', '100'], [200, '{"success":true,"status":"used","changed":false,"already":true}']);
  assert.equal(u.code, 0);
  assert.match(u.o, /already used on this order: nothing changed/);
  const r = await run(['coupon', 'release', 'SANTA-7KQ2', 'TB-261220-AB12'], [200, '{"success":true,"status":"issued","changed":false,"already":true}']);
  assert.equal(r.code, 0);
  assert.match(r.o, /"already":true/);
  const first = await run(['coupon', 'use', 'SANTA-7KQ2', 'TB-261220-AB12', '9876543210', '100'], [200, '{"success":true,"status":"used","changed":true}']);
  assert.equal(first.code, 0);
  assert.doesNotMatch(first.o, /already/);
});
