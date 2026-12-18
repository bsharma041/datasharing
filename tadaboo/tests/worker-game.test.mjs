// Santa game and coupon routes of the order inbox Worker (orders-worker/worker.js + game.js).
// In-memory KV fake, fixed clock (Date.now), stubbed fetch for the site's stock.json / prices.json.
import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../orders-worker/worker.js';
import { _resetGameCache } from '../orders-worker/game.js';

const R = globalThis.SantaRules;
const ORIGIN = 'https://www.tadaboo.com';
const SECRET = 'test-game-secret-0123456789';
const ADMIN = 'owner-token-xyz';
const PHONE = '9876543210';
const ADDRESS = '12 Snow Lane, Flat 3B';

// ---- fakes ----
function makeKV() {
  const m = new Map();
  let writes = 0;
  return {
    m,
    get writes() { return writes; },
    async get(k, type) { const e = m.get(k); if (!e) return null; return type === 'json' ? JSON.parse(e.v) : e.v; },
    async put(k, v, o = {}) { writes++; m.set(k, { v: String(v), metadata: o.metadata, ttl: o.expirationTtl }); },
    async delete(k) { writes++; m.delete(k); },
    async list({ prefix = '', cursor } = {}) {
      const all = [...m.keys()].filter((k) => k.startsWith(prefix)).sort();
      const start = cursor ? Number(cursor) : 0, page = all.slice(start, start + 2);   // small pages: exercise the cursor
      const done = start + 2 >= all.length;
      return { keys: page.map((name) => ({ name, metadata: m.get(name).metadata })), list_complete: done, cursor: done ? undefined : String(start + 2) };
    },
  };
}

const STOCK = {
  asOf: '2026-12-22T02:31Z',
  // fx: catalogue price fixed at 109 in prices.json (the Stockroom's 15 is not what the site charges).
  // sd: list 500 on a Stockroom sale at 300 (the sale beats the 10% offer, which doesn't stack).
  prices: { s1: 300, s2: 500, sjyw6kcu5knaynk3mtxv: 200, fx: 15, sd: 500 },
  bagPrices: { 'bag-a': 400 },
  sale: { sd: 300 },
  offers: [{ name: 'Christmas 10%', pct: 10, from: '2026-12-20', to: '2026-12-31', scope: 'all' }],
};
const PRICES = { items: { s1: { price: 300 }, s2: { price: 500 }, sjyw6kcu5knaynk3mtxv: { price: 200 }, fx: { price: 109, fixed: true }, sd: { price: 500 } }, bags: { 'bag-a': 400 } };
let fetchCalls = 0, siteDown = false;
globalThis.fetch = async (url) => {
  fetchCalls++;
  const u = String(url);
  if (siteDown) throw new Error('offline');
  if (u === 'https://www.tadaboo.com/stock.json') return new Response(JSON.stringify(STOCK), { headers: { 'content-type': 'application/json' } });
  if (u === 'https://www.tadaboo.com/prices.json') return new Response(JSON.stringify(PRICES), { headers: { 'content-type': 'application/json' } });
  return new Response('not found', { status: 404 });
};

const realNow = Date.now;
let clock = Date.parse('2026-12-22T10:00:00+05:30');
Date.now = () => clock;
const advance = (ms) => { clock += ms; };
test.after(() => { Date.now = realNow; });

function env(extra = {}) {
  return { ORDERS: makeKV(), ADMIN_TOKEN: ADMIN, GAME_SECRET: SECRET, ...extra };
}
function fresh() { _resetGameCache(); clock = Date.parse('2026-12-22T10:00:00+05:30'); siteDown = false; fetchCalls = 0; }

async function call(e, method, path, body, { origin = ORIGIN, owner = false, ip = '1.1.1.1' } = {}) {
  const headers = { 'cf-connecting-ip': ip };
  if (origin) headers.origin = origin;
  if (owner) headers.authorization = `Bearer ${ADMIN}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const req = new Request(`https://tadaboo-orders.example.workers.dev${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const res = await worker.fetch(req, e, { waitUntil() {} });
  const text = await res.text();
  let json = null; try { json = JSON.parse(text); } catch { /* empty */ }
  return { status: res.status, body: json, headers: res.headers };
}

const MIN_MS = { 1: 11000, 2: 14500, 3: 19500 }, TARGET = { 1: 12, 2: 18, 3: 25 };
async function winTicket(e, level) {
  const s = await call(e, 'POST', '/game/start', { level });
  assert.equal(s.status, 200, JSON.stringify(s.body));
  advance(MIN_MS[level] + 500);
  const c = await call(e, 'POST', '/game/clear', { token: s.body.token, caught: TARGET[level], ms: MIN_MS[level] + 200 });
  assert.equal(c.status, 200, JSON.stringify(c.body));
  return c.body.ticket;
}
async function claim(e, level, phone = PHONE) {
  const ticket = await winTicket(e, level);
  return call(e, 'POST', '/game/claim', { ticket, phone });
}

let orderSeq = 0;
function orderFields({ id, lines = 'i:s1:1:1:270,b:bag-a:1:1:360', items = 630, amount = 0, code, phone = PHONE, address = ADDRESS, pincode = '110001' } = {}) {
  id = id || `TB-261222-A${String(++orderSeq).padStart(3, '0')}`;
  const fee = items >= 999 ? 0 : (String(pincode).startsWith('78') ? 149 : 99);
  const f = { order_id: id, name: 'Asha', phone, address, pincode, items: 'stuff', total: String(items - amount + fee), order_code: `TB1|${id}|${lines}` };
  if (code) f.coupon = R.couponLine(code, amount);
  return f;
}
const placeOrder = (e, fields, opts, extra = {}) => call(e, 'POST', '/order', { fields, ...extra }, opts);
const couponRec = async (e, code) => e.ORDERS.get(`coupon:${code}`, 'json');

// ---- tests ----

test('happy path: status → start → clear → claim → check → order reserves → won marks used', async () => {
  fresh();
  const e = env();
  const st = await call(e, 'GET', '/game/status');
  assert.equal(st.status, 200);
  // 22 Dec is sale day 2: ceil(total × 3 / 12) released so far.
  assert.deepEqual(st.body, { open: true, left: { 1: 38, 2: 20, 3: 10 }, season: { 1: 150, 2: 80, 3: 40 }, lastDay: false });
  assert.match(st.headers.get('access-control-allow-methods'), /GET/);
  assert.equal(e.ORDERS.writes, 0, 'status writes nothing');

  const s = await call(e, 'POST', '/game/start', { level: 1 });
  assert.equal(s.status, 200);
  assert.equal(typeof s.body.token, 'string');
  advance(11500);
  const c = await call(e, 'POST', '/game/clear', { token: s.body.token, caught: 12, ms: 11200 });
  assert.equal(c.status, 200, JSON.stringify(c.body));
  assert.equal(e.ORDERS.writes, 0, 'start and clear write nothing');

  const cl = await call(e, 'POST', '/game/claim', { ticket: c.body.ticket, phone: '+91 98765 43210' });
  assert.equal(cl.status, 200, JSON.stringify(cl.body));
  assert.ok(R.CODE_RE.test(cl.body.code), cl.body.code);
  assert.equal(cl.body.level, 1);
  assert.equal(cl.body.amount, 50);
  assert.equal(cl.body.min, 499);
  assert.equal(e.ORDERS.writes, 5, 'claim: coupon, phone map, budget, used ticket, per-IP count');
  const code = cl.body.code;
  const rec = await couponRec(e, code);
  assert.equal(rec.status, 'issued');
  assert.equal(rec.level, 1);
  assert.match(rec.ph, /^[0-9a-f]{64}$/);
  assert.equal(await e.ORDERS.get('budget:1'), '1');

  const st2 = await call(e, 'GET', '/game/status');
  assert.deepEqual(st2.body.left, { 1: 37, 2: 20, 3: 10 });
  assert.deepEqual(st2.body.season, { 1: 149, 2: 80, 3: 40 });

  const before = e.ORDERS.writes;
  const ck = await call(e, 'POST', '/game/check', { code: code.toLowerCase().replace('-', ' '), phone: '098765-43210' });
  assert.deepEqual({ ok: ck.body.ok, amount: ck.body.amount, min: ck.body.min }, { ok: true, amount: 50, min: 499 });
  assert.equal(e.ORDERS.writes, before, 'successful check writes nothing');

  const f = orderFields({ code, amount: 50 });
  const o = await placeOrder(e, f);
  assert.equal(o.status, 200, JSON.stringify(o.body));
  const stored = await e.ORDERS.get(`order:${f.order_id}`, 'json');
  assert.ok(stored, 'order stored');
  assert.equal(stored.check, undefined, `total with the Santa code adds up (check: ${stored.check})`);
  const r2 = await couponRec(e, code);
  assert.equal(r2.status, 'reserved');
  assert.equal(r2.order, f.order_id);
  assert.match(r2.addr, /^[0-9a-f]{64}$/);
  assert.equal(await e.ORDERS.get(`caddr:${r2.addr}`), code);

  // Same order sent twice (lost reply): still fine.
  const again = await placeOrder(e, f);
  assert.equal(again.status, 200, JSON.stringify(again.body));

  const ck2 = await call(e, 'POST', '/game/check', { code, phone: PHONE });
  assert.deepEqual(ck2.body, { ok: false, reason: 'used' });

  const won = await call(e, 'POST', `/orders/${f.order_id}/status`, { status: 'won' }, { owner: true, origin: '' });
  assert.equal(won.status, 200);
  const r3 = await couponRec(e, code);
  assert.equal(r3.status, 'used');
  assert.equal(r3.order, f.order_id);

  const stats = await call(e, 'GET', '/game/stats', undefined, { owner: true, origin: '' });
  assert.equal(stats.status, 200);
  assert.deepEqual({ ...stats.body, left: undefined }, { left: undefined, issued: { 1: 1, 2: 0, 3: 0 }, reserved: 0, used: 1 });
});

test('clear refused: too fast, too few gifts, faked ms, old or tampered token', async () => {
  fresh();
  const e = env();
  const start = async (level = 1) => (await call(e, 'POST', '/game/start', { level })).body.token;

  let t = await start();
  advance(5000);
  let r = await call(e, 'POST', '/game/clear', { token: t, caught: 10, ms: 5000 });
  assert.equal(r.status, 422);
  assert.equal(r.body.error, 'not-cleared');
  assert.equal(r.headers.get('access-control-allow-origin'), ORIGIN, 'error carries CORS');

  t = await start();
  advance(2000);
  r = await call(e, 'POST', '/game/clear', { token: t, caught: 10, ms: 10000 });
  assert.equal(r.status, 422, 'client says 10 s but only 2 s passed on the server');

  t = await start();
  advance(12000);
  r = await call(e, 'POST', '/game/clear', { token: t, caught: 11, ms: 11500 });
  assert.equal(r.status, 422, 'too few gifts');

  t = await start(3);
  advance(20500);
  r = await call(e, 'POST', '/game/clear', { token: t, caught: 25, ms: 19499 });
  assert.equal(r.status, 422, 'L3 needs 19 500 ms');

  t = await start();
  advance(29 * 60e3);
  r = await call(e, 'POST', '/game/clear', { token: t, caught: 12, ms: 11500 });
  assert.equal(r.status, 200, 'a long pause (29 min) still counts');
  t = await start();
  advance(31 * 60e3);
  r = await call(e, 'POST', '/game/clear', { token: t, caught: 12, ms: 11500 });
  assert.equal(r.status, 422, 'token older than 30 min');

  t = await start(1);
  const [p, sig] = t.split('.');
  const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(p, 'base64url').toString()), level: 3 })).toString('base64url') + '.' + sig;
  advance(21000);
  r = await call(e, 'POST', '/game/clear', { token: forged, caught: 25, ms: 20500 });
  assert.equal(r.status, 422, 'tampered token');

  // A start token is not a ticket.
  t = await start(1);
  r = await call(e, 'POST', '/game/claim', { ticket: t, phone: PHONE });
  assert.equal(r.status, 422);
  assert.equal(r.body.error, 'ticket');

  r = await call(e, 'POST', '/game/start', { level: 4 });
  assert.equal(r.status, 422);
  assert.equal(e.ORDERS.writes, 0);
});

test('claim twice with the same phone in another format → same code, nothing new written', async () => {
  fresh();
  const e = env();
  const a = await claim(e, 1, '9876543210');
  const w = e.ORDERS.writes;
  const b = await claim(e, 3, '+91 98765-43210');
  assert.equal(b.status, 200);
  assert.equal(b.body.code, a.body.code);
  assert.equal(b.body.existing, true);
  assert.equal(b.body.level, 1, 'keeps the first prize');
  assert.equal(b.body.amount, 50);
  assert.equal(e.ORDERS.writes, w + 1, 'no new code: only the second ticket is marked spent (tk:)');
  assert.equal(await e.ORDERS.get('budget:3'), null);
});

test('claim: bad phone → 422; level sold out → 409 sold-out, other levels still claimable', async () => {
  fresh();
  const e = env();
  let r = await claim(e, 1, '12345');
  assert.equal(r.status, 422);
  assert.equal(r.body.error, 'phone');

  await e.ORDERS.put('budget:2', '80');
  const ticket = await winTicket(e, 2);
  r = await call(e, 'POST', '/game/claim', { ticket, phone: '9123456780' });
  assert.equal(r.status, 409);
  assert.equal(r.body.error, 'sold-out');
  assert.equal(r.headers.get('access-control-allow-origin'), ORIGIN);
  assert.equal(await e.ORDERS.get('cph:x'), null);
  assert.equal([...e.ORDERS.m.keys()].filter((k) => k.startsWith('coupon:') || k.startsWith('cph:')).length, 0, 'nothing stored for a sold-out claim');

  const st = await call(e, 'GET', '/game/status');
  assert.equal(st.body.left[2], 0);

  r = await claim(e, 3, '9123456780');
  assert.equal(r.status, 200, 'the same player can still win the next level');
  assert.equal(r.body.amount, 200);
});

test('check: wrong phone, unknown code, rate limit after 20 failures per IP per hour', async () => {
  fresh();
  const e = env();
  const { body: { code } } = await claim(e, 2);
  let r = await call(e, 'POST', '/game/check', { code, phone: '9000000000' });
  assert.deepEqual(r.body, { ok: false, reason: 'phone' });
  r = await call(e, 'POST', '/game/check', { code: 'SANTA-2222', phone: PHONE });
  assert.deepEqual(r.body, { ok: false, reason: 'unknown' });
  r = await call(e, 'POST', '/game/check', { code: 'nonsense', phone: PHONE });
  assert.deepEqual(r.body, { ok: false, reason: 'unknown' });
  for (let i = 0; i < 17; i++) await call(e, 'POST', '/game/check', { code: 'SANTA-2222', phone: PHONE });
  r = await call(e, 'POST', '/game/check', { code, phone: PHONE });
  assert.equal(r.status, 429, 'after 20 failures even a right code waits');
  assert.equal(r.headers.get('access-control-allow-origin'), ORIGIN);
  r = await call(e, 'POST', '/game/check', { code, phone: PHONE }, { ip: '2.2.2.2' });
  assert.equal(r.body.ok, true, 'other IPs unaffected');
  // Failed checks don't eat into the order limit.
  const o = await placeOrder(e, orderFields());
  assert.equal(o.status, 200);
});

test('order below the minimum → 422 coupon/short; inflated prices do not reach it; nothing reserved or stored', async () => {
  fresh();
  const e = env();
  const { body: { code } } = await claim(e, 1);
  // s1 at 270 + excluded Chocolate Bar Squishy (sid) 2 × 180: items 630, eligible 270.
  let f = orderFields({ code, amount: 50, lines: 'i:s1:1:1:270,i:sjyw6kcu5knaynk3mtxv:2:1:180', items: 630 });
  let r = await placeOrder(e, f);
  assert.equal(r.status, 422);
  assert.deepEqual({ error: r.body.error, reason: r.body.reason }, { error: 'coupon', reason: 'short' });
  assert.equal(r.body.short, 229);
  assert.equal(r.headers.get('access-control-allow-origin'), ORIGIN);
  assert.equal(await e.ORDERS.get(`order:${f.order_id}`), null);

  // Buyer edits the order code to s1 at ₹600: counted at its real ₹270.
  f = orderFields({ code, amount: 50, lines: 'i:s1:1:1:600', items: 600 });
  r = await placeOrder(e, f);
  assert.equal(r.status, 422);
  assert.equal(r.body.reason, 'short');

  // Unknown refs count nothing.
  f = orderFields({ code, amount: 50, lines: 'i:zzz:1:1:600', items: 600 });
  r = await placeOrder(e, f);
  assert.equal(r.body.reason, 'short');

  assert.equal((await couponRec(e, code)).status, 'issued');
});

test('order: wrong phone, wrong amount, garbled line, used code, stock unreachable', async () => {
  fresh();
  const e = env();
  const { body: { code } } = await claim(e, 1);
  let r = await placeOrder(e, orderFields({ code, amount: 50, phone: '9000000001' }));
  assert.deepEqual([r.status, r.body.reason], [422, 'phone']);
  r = await placeOrder(e, orderFields({ code, amount: 100 }));
  assert.deepEqual([r.status, r.body.reason], [422, 'amount']);
  const g = orderFields(); g.coupon = 'Santa code: please';
  r = await placeOrder(e, g);
  assert.deepEqual([r.status, r.body.reason], [422, 'unknown']);
  r = await placeOrder(e, orderFields({ code: 'SANTA-2222', amount: 50 }));
  assert.deepEqual([r.status, r.body.reason], [422, 'unknown']);
  siteDown = true;
  r = await placeOrder(e, orderFields({ code, amount: 50 }));
  assert.deepEqual([r.status, r.body.reason], [422, 'busy']);
  siteDown = false;
  r = await placeOrder(e, orderFields({ code, amount: 50 }));
  assert.equal(r.status, 200);
  r = await placeOrder(e, orderFields({ code, amount: 50 }));
  assert.deepEqual([r.status, r.body.reason], [422, 'used'], 'one order per code');
});

test('stock.json is fetched once per 10 minutes', async () => {
  fresh();
  const e = env();
  const { body: { code } } = await claim(e, 1);
  await placeOrder(e, orderFields({ code: 'SANTA-2222', amount: 50 }));   // refused before pricing
  await placeOrder(e, orderFields({ code, amount: 50, phone: '9000000001' }));
  const stockFetches = () => fetchCalls;
  fetchCalls = 0;
  const o1 = orderFields({ code, amount: 50 });
  await placeOrder(e, o1);
  const n1 = stockFetches();
  await call(e, 'POST', `/orders/${o1.order_id}/status`, { status: 'rejected' }, { owner: true, origin: '' });
  fetchCalls = 0;
  await placeOrder(e, orderFields({ code, amount: 50, address: 'Another house 9' }));
  const n2 = fetchCalls;
  assert.ok(n2 < n1, `second coupon order within 10 min reuses the cached stock.json (${n1} then ${n2} fetches)`);
});

test('one coupon per delivery address: a second code to the same address → 422 address', async () => {
  fresh();
  const e = env();
  const a = (await claim(e, 1, '9876543210')).body.code;
  const b = (await claim(e, 1, '9123456789')).body.code;
  let r = await placeOrder(e, orderFields({ code: a, amount: 50 }));
  assert.equal(r.status, 200);
  r = await placeOrder(e, orderFields({ code: b, amount: 50, phone: '9123456789', address: '  12 snow lane,  FLAT 3b ' }));
  assert.equal(r.status, 422);
  assert.equal(r.body.reason, 'address');
  assert.equal((await couponRec(e, b)).status, 'issued');
  // Another address is fine.
  r = await placeOrder(e, orderFields({ code: b, amount: 50, phone: '9123456789', address: '7 Holly Road' }));
  assert.equal(r.status, 200);
});

test('rejected order → coupon issued again (order and address cleared) and usable again', async () => {
  fresh();
  const e = env();
  const code = (await claim(e, 1)).body.code;
  const f = orderFields({ code, amount: 50 });
  await placeOrder(e, f);
  const addr = (await couponRec(e, code)).addr;
  const r = await call(e, 'POST', `/orders/${f.order_id}/status`, { status: 'rejected' }, { owner: true, origin: '' });
  assert.equal(r.status, 200);
  const rec = await couponRec(e, code);
  assert.equal(rec.status, 'issued');
  assert.equal(rec.order, undefined);
  assert.equal(rec.addr, undefined);
  assert.equal(await e.ORDERS.get(`caddr:${addr}`), null);
  const ck = await call(e, 'POST', '/game/check', { code, phone: PHONE });
  assert.equal(ck.body.ok, true);
  const f2 = orderFields({ code, amount: 50 });
  assert.equal((await placeOrder(e, f2)).status, 200, 'same address again after release');
  // A status change on an order without a coupon leaves coupons alone.
  const plain = orderFields();
  await placeOrder(e, plain);
  await call(e, 'POST', `/orders/${plain.order_id}/status`, { status: 'rejected' }, { owner: true, origin: '' });
  assert.equal((await couponRec(e, code)).status, 'reserved');
  // Rejecting the first (already released) order again doesn't touch the code now held by the second.
  await call(e, 'POST', `/orders/${f.order_id}/status`, { status: 'rejected' }, { owner: true, origin: '' });
  assert.equal((await couponRec(e, code)).order, f2.order_id);
});

test('after 31 Dec IST: start/claim 410 closed, check and order say expired; before 20 Dec closed too', async () => {
  fresh();
  const e = env();
  const code = (await claim(e, 1)).body.code;
  const ticket = await winTicket(e, 2);
  clock = Date.parse('2027-01-01T00:00:30+05:30');
  let r = await call(e, 'POST', '/game/claim', { ticket, phone: '9123456789' });
  assert.equal(r.status, 410);
  assert.equal(r.body.error, 'closed');
  r = await call(e, 'POST', '/game/start', { level: 1 });
  assert.equal(r.status, 410);
  r = await call(e, 'POST', '/game/check', { code, phone: PHONE });
  assert.deepEqual(r.body, { ok: false, reason: 'expired' });
  r = await placeOrder(e, orderFields({ code, amount: 50 }));
  assert.deepEqual([r.status, r.body.reason], [422, 'expired']);
  r = await call(e, 'GET', '/game/status');
  assert.equal(r.body.open, false);

  // Last minute of the window still works.
  clock = Date.parse('2026-12-31T23:59:00+05:30');
  r = await call(e, 'POST', '/game/check', { code, phone: PHONE });
  assert.equal(r.body.ok, true);

  clock = Date.parse('2026-12-19T23:59:00+05:30');
  r = await call(e, 'GET', '/game/status');
  assert.equal(r.body.open, false);
  r = await call(e, 'POST', '/game/start', { level: 1 });
  assert.equal(r.status, 410);
});

test('raw phone and address never stored; coupon keys expire by 31 Jan 2027', async () => {
  fresh();
  const e = env();
  const code = (await claim(e, 1, '+91 98765 43210')).body.code;
  const f = orderFields({ code, amount: 50 });
  await placeOrder(e, f);
  await call(e, 'POST', '/game/check', { code, phone: '9000000002' });   // a failed check writes the rate-limit key
  await call(e, 'POST', `/orders/${f.order_id}/status`, { status: 'won' }, { owner: true, origin: '' });
  for (const [k, { v, metadata }] of e.ORDERS.m) {
    if (k.startsWith('order:')) continue;   // the order itself carries the buyer's phone and address, as today
    const all = k + v + JSON.stringify(metadata || {});
    for (const s of ['9876543210', '9000000002', 'Snow Lane', 'snow lane', '110001'])
      assert.ok(!all.includes(s), `${s} found in ${k}`);
  }
  const limit = (Date.parse('2027-01-31T23:59:59+05:30') - Date.now()) / 1000;
  for (const [k, { ttl }] of e.ORDERS.m) {
    if (!/^(coupon|cph|caddr|budget):/.test(k)) continue;
    assert.ok(ttl >= 60 && ttl <= limit + 1, `${k} ttl ${ttl}`);
  }
});

test('no GAME_SECRET: /game routes 503, /order with a coupon 422, /order without one unchanged', async () => {
  fresh();
  const e = env({ GAME_SECRET: undefined });
  for (const [m, p] of [['GET', '/game/status'], ['POST', '/game/start'], ['POST', '/game/clear'], ['POST', '/game/claim'], ['POST', '/game/check']]) {
    const r = await call(e, m, p, m === 'POST' ? { level: 1 } : undefined);
    assert.equal(r.status, 503, p);
    assert.equal(r.headers.get('access-control-allow-origin'), ORIGIN, p);
    assert.equal(typeof r.body.error, 'string');
  }
  assert.equal((await call(e, 'GET', '/game/stats', undefined, { owner: true, origin: '' })).status, 503);
  const r = await placeOrder(e, orderFields({ code: 'SANTA-2222', amount: 50 }));
  assert.deepEqual([r.status, r.body.error], [422, 'coupon']);
  const plain = orderFields();
  const ok = await placeOrder(e, plain);
  assert.equal(ok.status, 200);
  const stored = await e.ORDERS.get(`order:${plain.order_id}`, 'json');
  assert.equal(stored.check, undefined);
  assert.equal(stored.fields.coupon, undefined);
});

test('order without a coupon: total check exactly as before (a discount without a code is flagged)', async () => {
  fresh();
  const e = env();
  const f = orderFields();
  f.total = String(630 - 50 + 99);
  const r = await placeOrder(e, f);
  assert.equal(r.status, 200);
  const stored = await e.ORDERS.get(`order:${f.order_id}`, 'json');
  assert.match(stored.check, /doesn't match/);
});

test('owner routes: use / release a code for WhatsApp orders; stats; auth', async () => {
  fresh();
  const e = env();
  const code = (await claim(e, 2)).body.code;
  let r = await call(e, 'POST', `/game/coupons/${code}/use`, { orderId: 'TB-261222-WA01', phone: PHONE, amount: 100 });
  assert.equal(r.status, 401, 'owner only');
  r = await call(e, 'GET', '/game/stats');
  assert.equal(r.status, 401);
  r = await call(e, 'POST', `/game/coupons/${code}/use`, { orderId: 'TB-261222-WA01', phone: PHONE, amount: 100 }, { owner: true, origin: '' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  let rec = await couponRec(e, code);
  assert.deepEqual([rec.status, rec.order], ['used', 'TB-261222-WA01']);
  r = await call(e, 'POST', `/game/coupons/${code}/use`, { orderId: 'TB-261222-WA02', phone: PHONE, amount: 100 }, { owner: true, origin: '' });
  assert.equal(r.status, 409, 'already used on another order');
  r = await call(e, 'POST', `/game/coupons/${code}/use`, { orderId: 'TB-261222-WA01', phone: PHONE, amount: 100 }, { owner: true, origin: '' });
  assert.equal(r.status, 200, 'same order again is fine');
  r = await call(e, 'POST', '/game/coupons/SANTA-2222/use', { orderId: 'TB-261222-WA01', phone: PHONE, amount: 100 }, { owner: true, origin: '' });
  assert.equal(r.status, 404);
  r = await call(e, 'POST', `/game/coupons/${code}/use`, { orderId: 'nope', phone: PHONE, amount: 100 }, { owner: true, origin: '' });
  assert.equal(r.status, 422);
  r = await call(e, 'GET', '/game/stats', undefined, { owner: true, origin: '' });
  assert.deepEqual({ ...r.body, left: undefined }, { left: undefined, issued: { 1: 0, 2: 1, 3: 0 }, reserved: 0, used: 1 });
  r = await call(e, 'POST', `/game/coupons/${code}/release`, {}, { owner: true, origin: '' });
  assert.equal(r.status, 200);
  rec = await couponRec(e, code);
  assert.equal(rec.status, 'issued');
  assert.equal(rec.order, undefined);
  r = await call(e, 'GET', '/game/stats', undefined, { owner: true, origin: '' });
  assert.deepEqual({ ...r.body, left: undefined }, { left: undefined, issued: { 1: 0, 2: 1, 3: 0 }, reserved: 0, used: 0 });
});

test('owner use checks the phone and amount before marking the code used', async () => {
  fresh();
  const e = env();
  const code = (await claim(e, 2)).body.code;   // ₹100, claimed by PHONE
  const O = { owner: true, origin: '' }, use = (body) => call(e, 'POST', `/game/coupons/${code}/use`, { orderId: 'TB-261222-WA01', ...body }, O);
  let r = await use({ phone: '9123456780', amount: 100 });
  assert.deepEqual([r.status, r.body.reason], [422, 'phone'], 'wrong phone');
  r = await use({ phone: PHONE, amount: 200 });
  assert.deepEqual([r.status, r.body.reason], [422, 'amount'], 'wrong amount');
  r = await use({ amount: 100 });
  assert.equal(r.status, 422, 'no phone');
  r = await use({ phone: PHONE });
  assert.equal(r.status, 422, 'no amount');
  assert.equal((await couponRec(e, code)).status, 'issued', 'refusals leave the code unused');
  r = await call(e, 'POST', '/game/coupons/SANTA-2222/use', { orderId: 'TB-261222-WA01', phone: PHONE, amount: 100 }, O);
  assert.equal(r.status, 404, 'unknown code');
  r = await use({ phone: '+91 98765 43210', amount: 100 });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const rec = await couponRec(e, code);
  assert.deepEqual([rec.status, rec.order], ['used', 'TB-261222-WA01']);
});

test('owner release with an orderId only frees the order that holds the code', async () => {
  fresh();
  const e = env();
  const code = (await claim(e, 2)).body.code;
  const O = { owner: true, origin: '' };
  await call(e, 'POST', `/game/coupons/${code}/use`, { orderId: 'TB-261222-WA01', phone: PHONE, amount: 100 }, O);
  let r = await call(e, 'POST', `/game/coupons/${code}/release`, { orderId: 'TB-261222-WA02' }, O);
  assert.equal(r.status, 200);
  assert.equal(r.body.changed, false);
  assert.equal(r.body.status, 'used');
  let rec = await couponRec(e, code);
  assert.deepEqual([rec.status, rec.order], ['used', 'TB-261222-WA01'], 'other order untouched');
  r = await call(e, 'POST', `/game/coupons/${code}/release`, { orderId: 'nope' }, O);
  assert.equal(r.status, 422);
  r = await call(e, 'POST', `/game/coupons/${code}/release`, { orderId: 'TB-261222-WA01' }, O);
  assert.equal(r.status, 200);
  assert.equal(r.body.status, 'issued');
  rec = await couponRec(e, code);
  assert.deepEqual([rec.status, rec.order], ['issued', undefined]);
  // Used again on another order, then the first order's release is repeated by the next hourly run: no-op.
  await call(e, 'POST', `/game/coupons/${code}/use`, { orderId: 'TB-261222-WA03', phone: PHONE, amount: 100 }, O);
  r = await call(e, 'POST', `/game/coupons/${code}/release`, { orderId: 'TB-261222-WA01' }, O);
  assert.equal(r.body.changed, false);
  rec = await couponRec(e, code);
  assert.deepEqual([rec.status, rec.order], ['used', 'TB-261222-WA03']);
});

test('CORS: game routes refuse other origins, answer preflight with GET and POST', async () => {
  fresh();
  const e = env();
  let r = await call(e, 'POST', '/game/start', { level: 1 }, { origin: 'https://evil.example' });
  assert.equal(r.status, 403);
  assert.equal(r.body.success, false);
  r = await call(e, 'OPTIONS', '/game/status');
  assert.equal(r.status, 204);
  assert.match(r.headers.get('access-control-allow-methods'), /GET/);
  r = await call(e, 'OPTIONS', '/order');
  assert.equal(r.headers.get('access-control-allow-methods'), 'POST, OPTIONS', '/order preflight unchanged');
  r = await call(e, 'POST', '/game/claim', 'not an object');
  assert.equal(r.status, 422);
  assert.equal(r.headers.get('access-control-allow-origin'), ORIGIN);
});

test('addresses in other scripts are told apart (one code per address, not per PIN)', async () => {
  fresh();
  const e = env();
  const a = (await claim(e, 1, '9876543210')).body.code;
  const b = (await claim(e, 1, '9123456789')).body.code;
  assert.equal((await placeOrder(e, orderFields({ code: a, amount: 50, address: 'मकान, शिव गली' }))).status, 200);
  const r = await placeOrder(e, orderFields({ code: b, amount: 50, phone: '9123456789', address: 'दुकान, राम बाज़ार' }));
  assert.equal(r.status, 200, JSON.stringify(r.body));
});

test('KV failing during a coupon order → JSON error with CORS, no order stored', async () => {
  fresh();
  const e = env();
  const code = (await claim(e, 1)).body.code;
  const f = orderFields({ code, amount: 50 });
  const put = e.ORDERS.put;
  e.ORDERS.put = async (k, v, o) => { if (k.startsWith('coupon:')) throw new Error('KV down'); return put.call(e.ORDERS, k, v, o); };
  const r = await placeOrder(e, f);
  e.ORDERS.put = put;
  assert.equal(r.status, 503);
  assert.deepEqual([r.body.error, r.body.reason], ['coupon', 'busy']);
  assert.equal(r.headers.get('access-control-allow-origin'), ORIGIN);
  assert.equal(await e.ORDERS.get(`order:${f.order_id}`), null);
});

test('fixed catalogue prices count at what the site charges (prices.json), not the Stockroom price', async () => {
  fresh();
  const e = env();
  const code = (await claim(e, 1)).body.code;
  // fx: fixed 109, 10% off → 98 a unit; 6 × 98 = 588 ≥ 499.
  const f = orderFields({ code, amount: 50, lines: 'i:fx:6:1:98', items: 588 });
  const r = await placeOrder(e, f);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal((await e.ORDERS.get(`order:${f.order_id}`, 'json')).check, undefined);
  // The shared floor still flags a fixed item sold below its catalogue price (no coupon).
  const low = orderFields({ lines: 'i:fx:6:1:60', items: 360 });
  await placeOrder(e, low);
  assert.match((await e.ORDERS.get(`order:${low.order_id}`, 'json')).check, /price below shop price: fx at 60, lowest price 98/);
});

test('25% ceiling counts from the sale price, so a deep Stockroom sale + 10% offer + L2 code is accepted', async () => {
  fresh();
  const e = env();
  const code = (await claim(e, 2)).body.code;
  // sd 3 × 300 (sale) + s1 270 (10% off 300): items 1170, eligible 1170 ≥ 799; free delivery.
  const f = orderFields({ code, amount: 100, lines: 'i:sd:3:1:300,i:s1:1:1:270', items: 1170 });
  const r = await placeOrder(e, f);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal((await couponRec(e, code)).status, 'reserved');
  assert.equal((await e.ORDERS.get(`order:${f.order_id}`, 'json')).check, undefined);
});

test('25% ceiling still guards against prices cut in the order code', async () => {
  fresh();
  const e = env();
  const code = (await claim(e, 1)).body.code;
  // s2 2 × 450 (honest) + s1 10 × ₹1 (edited): eligible 910 ≥ 499, but list 4000 vs paid 910.
  const r = await placeOrder(e, orderFields({ code, amount: 50, lines: 'i:s2:2:1:450,i:s1:10:1:1', items: 910 }));
  assert.deepEqual([r.status, r.body.reason], [422, 'ceiling']);
  assert.equal((await couponRec(e, code)).status, 'issued');
});

test('tickets are single-use: another phone → 409 ticket-used; the same phone retrying gets its code', async () => {
  fresh();
  const e = env();
  const ticket = await winTicket(e, 1);
  const a = await call(e, 'POST', '/game/claim', { ticket, phone: PHONE });
  assert.equal(a.status, 200);
  const used = [...e.ORDERS.m.entries()].filter(([k]) => k.startsWith('tk:'));
  assert.equal(used.length, 1);
  assert.ok(used[0][1].ttl >= 7200 && used[0][1].ttl <= 7300, `tk ttl ${used[0][1].ttl}`);
  const b = await call(e, 'POST', '/game/claim', { ticket, phone: '9123456789' });
  assert.equal(b.status, 409);
  assert.equal(b.body.error, 'ticket-used');
  assert.equal(b.headers.get('access-control-allow-origin'), ORIGIN);
  const again = await call(e, 'POST', '/game/claim', { ticket, phone: '+91 98765 43210' });
  assert.equal(again.status, 200, 'reply lost, "Try again": same code');
  assert.equal(again.body.code, a.body.code);
  assert.equal(again.body.existing, true);
  assert.equal(await e.ORDERS.get('budget:1'), '1');
});

test('buyer cancel on /order/cancel releases a reserved Santa code', async () => {
  fresh();
  const e = env();
  const code = (await claim(e, 1)).body.code;
  const key = 'ab'.repeat(32);
  const hash = Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key))).toString('hex');
  const f = orderFields({ code, amount: 50 });
  assert.equal((await placeOrder(e, f, undefined, { cancel_hash: hash })).status, 200);
  const addr = (await couponRec(e, code)).addr;
  // placeOrder stamps created_at with new Date() (real time), not the stubbed Date.now: line it up with the test clock.
  const o = await e.ORDERS.get(`order:${f.order_id}`, 'json');
  await e.ORDERS.put(`order:${f.order_id}`, JSON.stringify({ ...o, created_at: new Date(clock - 60e3).toISOString() }), { metadata: { status: 'new' } });
  const r = await call(e, 'POST', '/order/cancel', { order_id: f.order_id, key, confirm: true });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.cancelled, true);
  const rec = await couponRec(e, code);
  assert.equal(rec.status, 'issued');
  assert.equal(rec.order, undefined);
  assert.equal(await e.ORDERS.get(`caddr:${addr}`), null);
  assert.equal((await call(e, 'POST', '/game/check', { code, phone: PHONE })).body.ok, true);
});

test('level must be a real level number: "__proto__", "constructor", "1", 0 → 422', async () => {
  fresh();
  const e = env();
  for (const level of ['__proto__', 'constructor', 'toString', '1', 0, 1.5, null]) {
    const r = await call(e, 'POST', '/game/start', { level });
    assert.equal(r.status, 422, String(level));
  }
  assert.equal(e.ORDERS.writes, 0);
});

test('an "expired" check writes nothing', async () => {
  fresh();
  const e = env();
  const code = (await claim(e, 1)).body.code;
  clock = Date.parse('2027-01-02T10:00:00+05:30');
  const w = e.ORDERS.writes;
  for (let i = 0; i < 3; i++) assert.equal((await call(e, 'POST', '/game/check', { code, phone: PHONE })).body.reason, 'expired');
  assert.equal(e.ORDERS.writes, w);
});

test('/hit: a visit to the game page is counted as land "game" (one write), unknown labels stay unknown', async () => {
  fresh();
  const e = env();
  const hit = (body) => worker.fetch(new Request('https://tadaboo-orders.example.workers.dev/hit', { method: 'POST', headers: { origin: ORIGIN, 'content-type': 'text/plain' }, body: JSON.stringify(body) }), e, { waitUntil() {} });
  assert.equal((await hit({ new: true, src: 'direct', land: 'game' })).status, 204);
  assert.equal((await hit({ new: false, src: 'direct', land: 'arcade' })).status, 204);
  assert.equal(e.ORDERS.writes, 2);
  const keys = [...e.ORDERS.m.keys()].filter((k) => k.startsWith('v:')).map((k) => k.split(':').slice(2, 5).join(':')).sort();
  assert.deepEqual(keys, ['n:direct:game', 'r:direct:unknown']);
});

// ---- fix wave 2 ----

test('owner use/release are idempotent: already in that state → 200 already, no KV write', async () => {
  fresh();
  const e = env();
  const code = (await claim(e, 2)).body.code;
  const O = { owner: true, origin: '' };
  let r = await call(e, 'POST', `/game/coupons/${code}/release`, { orderId: 'TB-261222-WA01' }, O);
  assert.equal(r.status, 200);
  assert.deepEqual([r.body.already, r.body.changed, r.body.status], [true, false, 'issued'], 'never used: already issued');
  let w = e.ORDERS.writes;
  r = await call(e, 'POST', `/game/coupons/${code}/release`, {}, O);
  assert.deepEqual([r.status, r.body.already], [200, true]);
  assert.equal(e.ORDERS.writes, w, 'release of an issued code writes nothing');
  r = await call(e, 'POST', `/game/coupons/${code}/use`, { orderId: 'TB-261222-WA01', phone: PHONE, amount: 100 }, O);
  assert.deepEqual([r.status, r.body.already, r.body.changed], [200, undefined, true]);
  w = e.ORDERS.writes;
  for (let i = 0; i < 3; i++) {                     // the hourly step 3b repeating itself
    r = await call(e, 'POST', `/game/coupons/${code}/use`, { orderId: 'TB-261222-WA01', phone: PHONE, amount: 100 }, O);
    assert.deepEqual([r.status, r.body.success, r.body.already, r.body.changed, r.body.status, r.body.order], [200, true, true, false, 'used', 'TB-261222-WA01']);
  }
  assert.equal(e.ORDERS.writes, w, 'use on the same order again writes nothing');
  // The checks still come first: a wrong phone or amount is refused even when the code is already used on this order.
  r = await call(e, 'POST', `/game/coupons/${code}/use`, { orderId: 'TB-261222-WA01', phone: '9123456780', amount: 100 }, O);
  assert.equal(r.status, 422);
  r = await call(e, 'POST', `/game/coupons/${code}/release`, { orderId: 'TB-261222-WA01' }, O);
  assert.deepEqual([r.status, r.body.status, r.body.already], [200, 'issued', undefined], 'a real release still writes');
  assert.ok(e.ORDERS.writes > w);
});

test('a run gives one prize: clearing the same token again gives a ticket that is already spent', async () => {
  fresh();
  const e = env();
  const s = await call(e, 'POST', '/game/start', { level: 3 });
  advance(MIN_MS[3] + 500);
  const t1 = (await call(e, 'POST', '/game/clear', { token: s.body.token, caught: 25, ms: 20000 })).body.ticket;
  const t2 = (await call(e, 'POST', '/game/clear', { token: s.body.token, caught: 25, ms: 20000 })).body.ticket;
  assert.ok(t1 && t2);
  let r = await call(e, 'POST', '/game/claim', { ticket: t1, phone: PHONE });
  assert.equal(r.status, 200);
  r = await call(e, 'POST', '/game/claim', { ticket: t2, phone: '9123456780' });
  assert.deepEqual([r.status, r.body.error], [409, 'ticket-used'], 'second ticket from the same run');
  assert.equal(await e.ORDERS.get('budget:3'), '1');
});

test('a spent ticket cannot look up another phone\'s code', async () => {
  fresh();
  const e = env();
  const other = (await claim(e, 1, '9123456780')).body.code;     // someone else's prize
  const ticket = await winTicket(e, 2);
  let r = await call(e, 'POST', '/game/claim', { ticket, phone: PHONE });
  assert.equal(r.status, 200);
  r = await call(e, 'POST', '/game/claim', { ticket, phone: '9123456780' });
  assert.deepEqual([r.status, r.body.error, r.body.code], [409, 'ticket-used', undefined], 'no code for another number');
  // A fresh ticket and a number that already has a prize: that number's code comes back (lost code), once per ticket.
  const t2 = await winTicket(e, 1);
  r = await call(e, 'POST', '/game/claim', { ticket: t2, phone: '+91 91234 56780' });
  assert.deepEqual([r.status, r.body.code, r.body.existing], [200, other, true]);
  r = await call(e, 'POST', '/game/claim', { ticket: t2, phone: PHONE });
  assert.equal(r.status, 409, 'that ticket is now spent on the first number');
});

test('at most 5 new prizes per internet connection per India day (hashed key, short TTL)', async () => {
  fresh();
  const e = env();
  const phones = ['9000000001', '9000000002', '9000000003', '9000000004', '9000000005', '9000000006'];
  for (let i = 0; i < 5; i++) assert.equal((await claim(e, 1, phones[i])).status, 200, `claim ${i + 1}`);
  let r = await claim(e, 1, phones[5]);
  assert.deepEqual([r.status, r.body.error], [429, 'too-many']);
  assert.equal(r.headers.get('access-control-allow-origin'), ORIGIN);
  assert.equal(await e.ORDERS.get('budget:1'), '5', 'the refused claim used no prize');
  r = await claim(e, 1, phones[0]);
  assert.equal(r.status, 200, 'a number that already has a prize still gets it back');
  const keys = [...e.ORDERS.m.keys()].filter((k) => k.startsWith('rlcl:'));
  assert.equal(keys.length, 1);
  assert.ok(!keys[0].includes('1.1.1.1'), 'IP is not stored in the key');
  const ttl = e.ORDERS.m.get(keys[0]).ttl;
  assert.ok(ttl > 0 && ttl <= 2 * 86400, `ttl ${ttl}`);
  const t = await winTicket(e, 1);
  r = await call(e, 'POST', '/game/claim', { ticket: t, phone: phones[5] }, { ip: '2.2.2.2' });
  assert.equal(r.status, 200, 'another connection is not affected');
  advance(24 * 3600e3);
  r = await claim(e, 1, '9000000007');
  assert.equal(r.status, 200, 'next India day: allowed again');
});

// ---- prize pacing (owner: spread per day) ----
const at = (iso) => { clock = Date.parse(iso); };

test('pacing: today\'s prizes run out → 409 sold-out with today: true; next IST midnight releases more (rollover)', async () => {
  fresh();
  const e = env();
  at('2026-12-20T10:00:00+05:30');                                   // day 0: L3 has ceil(40/12) = 4
  let st = await call(e, 'GET', '/game/status');
  assert.deepEqual([st.body.left, st.body.season, st.body.lastDay], [{ 1: 13, 2: 7, 3: 4 }, { 1: 150, 2: 80, 3: 40 }, false]);
  await e.ORDERS.put('budget:3', '4');
  const ticket = await winTicket(e, 3);
  let r = await call(e, 'POST', '/game/claim', { ticket, phone: PHONE });
  assert.deepEqual([r.status, r.body.error, r.body.today], [409, 'sold-out', true]);
  assert.equal(await e.ORDERS.get('budget:3'), '4', 'nothing given');
  st = await call(e, 'GET', '/game/status');
  assert.deepEqual([st.body.left[3], st.body.season[3]], [0, 36]);
  at('2026-12-20T23:59:00+05:30');
  st = await call(e, 'GET', '/game/status');
  assert.equal(st.body.left[3], 0, 'still 20 Dec in India');
  at('2026-12-21T00:00:30+05:30');                                   // day 1: 7 so far, 4 used → 3
  st = await call(e, 'GET', '/game/status');
  assert.equal(st.body.left[3], 3);
  at('2026-12-23T09:00:00+05:30');                                   // day 3 with nothing claimed since: 14 − 4 = 10
  st = await call(e, 'GET', '/game/status');
  assert.equal(st.body.left[3], 10, 'unused days roll over');
  r = await claim(e, 3);
  assert.equal(r.status, 200);
  assert.equal(await e.ORDERS.get('budget:3'), '5');
});

test('pacing: last day releases the whole season; season gone → sold-out without today', async () => {
  fresh();
  const e = env();
  at('2026-12-31T20:00:00+05:30');
  await e.ORDERS.put('budget:1', '149');
  let st = await call(e, 'GET', '/game/status');
  assert.deepEqual([st.body.left[1], st.body.season[1], st.body.lastDay], [1, 1, true]);
  let r = await claim(e, 1, '9000000001');
  assert.equal(r.status, 200, 'the 150th prize on 31 Dec');
  r = await claim(e, 1, '9000000002');
  assert.deepEqual([r.status, r.body.error, r.body.today], [409, 'sold-out', undefined]);
  st = await call(e, 'GET', '/game/status');
  assert.deepEqual([st.body.left[1], st.body.season[1]], [0, 0]);
  // Season gone earlier than the last day: no "today" either (nothing more will come).
  fresh();
  const e2 = env();
  at('2026-12-26T10:00:00+05:30');
  await e2.ORDERS.put('budget:2', '80');
  r = await claim(e2, 2);
  assert.deepEqual([r.status, r.body.error, r.body.today], [409, 'sold-out', undefined]);
});

test('owner stats show prizes left today and for the season', async () => {
  fresh();
  const e = env();
  await claim(e, 2);
  const r = await call(e, 'GET', '/game/stats', undefined, { owner: true, origin: '' });
  assert.deepEqual(r.body.left, { today: { 1: 38, 2: 19, 3: 10 }, season: { 1: 150, 2: 79, 3: 40 } });
  assert.deepEqual(r.body.issued, { 1: 0, 2: 1, 3: 0 });
});
