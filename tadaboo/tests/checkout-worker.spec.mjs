// End-to-end cross-check: the checkout in index.html (real browser) talks to the REAL order Worker
// (orders-worker/worker.js + game.js) instead of a mock. Each /game/check and /order request the page makes is
// passed to worker.fetch with an in-memory KV, the site's own prices.json and a stock.json with the Christmas 10%.
// Proves the page's total (items − Santa code + delivery), coupon line and TB1 code pass totalCheck, priceCheck and
// couponForOrder, and that the code ends up reserved for that order.
// Run: PLAYWRIGHT_MODULE=<path to playwright-core> node --test tests/checkout-worker.spec.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { chromium, skipReason as skip, serve, site, WORKER } from './christmas-helpers.mjs';
import worker from '../orders-worker/worker.js';

if (skip) console.error('\n!!!!!!!! checkout-worker.spec.mjs SKIPPED: ' + skip + ' — the checkout ↔ Worker cross-check did NOT run !!!!!!!!\n');

const NOW = Date.parse('2026-12-22T12:00:00+05:30');
const SECRET = 'cross-check-secret-0123456789';
const STOCK = { asOf: 'test', items: {}, bags: {}, prices: {}, bagPrices: {}, best: [], sale: {},
  offers: [{ name: 'Christmas 10%', pct: 10, scope: 'all', from: '2026-12-20', to: '2026-12-31' }] };
const PRICES = JSON.parse(fs.readFileSync(path.join(site, 'prices.json'), 'utf8'));
const FORM = { name: 'Asha Rao', phone: '+91 98765 43210', address: '12 MG Road, Bengaluru', pin: '560001' };

// The Worker's view of the world: this process's fetch (site files) and clock. Playwright doesn't use either.
globalThis.fetch = async (url) => {
  const u = String(url);
  if (u === 'https://www.tadaboo.com/stock.json') return new Response(JSON.stringify(STOCK));
  if (u === 'https://www.tadaboo.com/prices.json') return new Response(JSON.stringify(PRICES));
  return new Response('not found', { status: 404 });
};
const realNow = Date.now;
Date.now = () => NOW;

function kv() {
  const m = new Map();
  return { m, async get(k, type) { const v = m.get(k); return v == null ? null : type === 'json' ? JSON.parse(v) : v; },
    async put(k, v) { m.set(k, String(v)); }, async delete(k) { m.delete(k); }, async list() { return { keys: [], list_complete: true }; } };
}
function envWithCode(code, level, amount, min) {
  const e = { ORDERS: kv(), GAME_SECRET: SECRET, ADMIN_TOKEN: 'x' };
  const ph = crypto.createHmac('sha256', SECRET).update('ph:9876543210').digest('hex');
  e.ORDERS.m.set(`coupon:${code}`, JSON.stringify({ ph, level, amount, min, status: 'issued', at: new Date(NOW).toISOString() }));
  return e;
}

const { server, base } = skip ? {} : await serve();
let browser;
test.after(async () => { Date.now = realNow; await browser?.close(); server?.close(); });

async function checkout(e, cart, prize) {
  browser ||= await chromium.launch({ channel: process.env.CHROME_CHANNEL ?? 'chrome' });
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  await context.addInitScript(({ cart, form, prize }) => {
    if (sessionStorage.getItem('seeded')) return;
    sessionStorage.setItem('seeded', '1');
    localStorage.setItem('tadaboo-bag-v1', JSON.stringify(cart));
    localStorage.setItem('tadaboo-bag-v1-form', JSON.stringify(form));
    if (prize) localStorage.setItem('tb-santa', JSON.stringify(prize));
  }, { cart, form: FORM, prize });
  const page = await context.newPage();
  await page.clock.setFixedTime(new Date(NOW));
  const answers = [];
  await page.route('**/stock.json', (r) => r.fulfill({ json: STOCK }));
  await page.route(/^https:\/\/(checkout\.razorpay\.com|cdn\.websitepublisher\.ai)\//, (r) => r.abort());
  await page.route(WORKER + '/**', async (r) => {
    const u = new URL(r.request().url());
    if (u.pathname === '/hit') return r.fulfill({ status: 204 });
    const req = new Request(`https://tadaboo-orders.example.workers.dev${u.pathname}`, { method: r.request().method(),
      headers: { origin: 'https://www.tadaboo.com', 'content-type': 'application/json', 'cf-connecting-ip': '1.1.1.1' }, body: r.request().postData() || undefined });
    const res = await worker.fetch(req, e, { waitUntil() {} });
    const body = await res.text();
    answers.push({ path: u.pathname, status: res.status, body: JSON.parse(body || 'null'), sent: JSON.parse(r.request().postData() || 'null') });
    return r.fulfill({ status: res.status, body, headers: { 'content-type': 'application/json', 'access-control-allow-origin': '*' } });
  });
  await page.goto(base);
  await page.waitForFunction(() => document.querySelector('#fromPrice b')?.textContent.includes('₹'));
  await page.locator('#bagBtn').click();
  await page.waitForSelector('#oform');
  return { page, context, answers };
}

test('a Santa-code order from the checkout is accepted by the real Worker: total = items − code + delivery', { skip }, async () => {
  for (const [cart, total, free] of [[{ 'b:hamper-boys': 1 }, '898', false], [{ 'b:hamper-boys': 1, 'p:activity-set': 1 }, '978', true]]) {
    const e = envWithCode('SANTA-7KQ2', 2, 100, 799);
    const { page, context, answers } = await checkout(e, cart, { code: 'SANTA-7KQ2', level: 2, amount: 100, min: 799 });
    await page.waitForSelector('.santa-r');
    assert.deepEqual(answers.find((a) => a.path === '/game/check').body, { ok: true, level: 2, amount: 100, min: 799 });
    await page.locator('#placeOrder').click();
    await page.waitForFunction(() => !document.querySelector('#oform'));
    const o = answers.find((a) => a.path === '/order');
    assert.equal(o.status, 200, JSON.stringify(o.body));
    assert.equal(o.sent.fields.total, total);
    assert.equal(o.sent.fields.coupon, 'Santa code: SANTA-7KQ2 −₹100');
    const stored = JSON.parse(e.ORDERS.m.get(`order:${o.sent.fields.order_id}`));
    assert.equal(stored.check, undefined, `Worker total/price check flagged: ${stored.check}`);
    assert.equal(stored.fields.coupon, 'Santa code: SANTA-7KQ2 −₹100');
    const rec = JSON.parse(e.ORDERS.m.get('coupon:SANTA-7KQ2'));
    assert.equal(rec.status, 'reserved'); assert.equal(rec.order, o.sent.fields.order_id);
    assert.match(o.sent.fields.delivery, free ? /Free/ : /₹99/);
    await context.close();
  }
});

test('an order without a code still passes the real Worker unchanged', { skip }, async () => {
  const e = envWithCode('SANTA-7KQ2', 2, 100, 799);
  const { page, context, answers } = await checkout(e, { 'b:hamper-boys': 1 }, null);
  await page.locator('#placeOrder').click();
  await page.waitForFunction(() => !document.querySelector('#oform'));
  const o = answers.find((a) => a.path === '/order');
  assert.equal(o.status, 200); assert.equal(o.sent.fields.total, '998'); assert.equal(o.sent.fields.coupon, undefined);
  assert.equal(JSON.parse(e.ORDERS.m.get(`order:${o.sent.fields.order_id}`)).check, undefined);
  assert.equal(answers.filter((a) => a.path === '/game/check').length, 0);
  await context.close();
});
