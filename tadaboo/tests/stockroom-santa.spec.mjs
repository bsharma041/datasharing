// Stockroom reads the Santa code: Orders tab in a real browser, localhost + devdb.js (seeded in the test).
// Run: PLAYWRIGHT_MODULE=<path to playwright-core> node --test tests/stockroom-santa.spec.mjs
// (uses the installed Google Chrome; set CHROME_CHANNEL= to override). Skips if no playwright module resolves.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import http from 'node:http';
import fs from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'stockroom');
let pw = null;
try { pw = await import(process.env.PLAYWRIGHT_MODULE ? pathToFileURL(process.env.PLAYWRIGHT_MODULE).href : 'playwright'); } catch { /* skipped below */ }
const chromium = pw && (pw.chromium || pw.default?.chromium);
const skip = chromium ? false : 'playwright module not found (set PLAYWRIGHT_MODULE)';
if (skip) console.error('\n!!!!!!!! stockroom-santa.spec.mjs SKIPPED: ' + skip + ' — the Stockroom browser tests did NOT run !!!!!!!!\n');

const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.json': 'application/json', '.css': 'text/css' };
const server = http.createServer((req, res) => {
  const f = path.join(dir, decodeURIComponent(req.url.split('?')[0]).replace(/^\/$/, '/index.html'));
  if (!f.startsWith(dir) || !fs.existsSync(f)) { res.writeHead(404); return res.end(); }
  res.writeHead(200, { 'content-type': TYPES[path.extname(f)] || 'application/octet-stream' }); res.end(fs.readFileSync(f));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://localhost:${server.address().port}/`;

const SEED = {
  items: {
    'it-a': { name: 'Test Pen', type: 'product', category: 'Pens', sellPrice: 400 },
    'it-b': { name: 'Test Eraser', type: 'product', category: 'Erasers', sellPrice: 200 },
  },
  purchases: { p1: { date: '2026-12-01', lines: [{ itemId: 'it-a', qty: 20, unitPrice: 100 }, { itemId: 'it-b', qty: 20, unitPrice: 50 }] } },
  bags: {}, sales: {}, adjustments: {}, orders: {}, expenses: {}, customers: {}, reviews: {}, offers: {},
};
const order = (id, coupon) => `Hi TadaBoo! I'd like to order (${id})
Name: Asha
Phone: 9876543210
Delivery: Door-to-door to Delhi · ₹99 · est. 5-7 days
Address: Delhi 110001
Order code (please keep): TB1|${id}|i:it-a:1:1:400,i:it-b:2:1:200${coupon ? `\n${coupon}` : ''}`;
const COUPON = 'Santa code: SANTA-7KQ2 −₹100';

let browser;
async function open() {
  browser ||= await chromium.launch({ channel: process.env.CHROME_CHANNEL ?? 'chrome' });
  const page = await (await browser.newContext()).newPage();
  const errors = [];
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.route('**/seed.json', (r) => r.fulfill({ json: SEED }));
  await page.goto(base);
  await page.locator('#nav [data-v="orders"]').click();
  return { page, errors };
}
const read = async (page, text) => { await page.locator('[data-bind="paste"]').fill(text); await page.locator('[data-act="ordRead"]').click(); };
const flat = (s) => s.replace(/\s+/g, ' ');

test.after(async () => { await browser?.close(); server.close(); });

test('order with a Santa code: row, Customer pays, sale prices sum to items − 100', { skip }, async () => {
  const { page, errors } = await open();
  await read(page, order('TB-261220-AB12', COUPON));
  const txt = flat(await page.locator('#view, main, body').first().innerText());
  assert.match(txt, /Santa code SANTA-7KQ2 −₹100/);
  assert.match(txt, /Customer pays ₹799/, 'items 800 − 100 + delivery 99');
  await page.locator('[data-act="saveOrder"]').click();
  await page.waitForSelector('[data-act="saveOrderConfirm"]');
  const saved = await page.evaluate(() => Object.values(JSON.parse(localStorage.getItem('devdb-state')).orders)[0]);
  assert.equal(saved.total, 700);
  assert.deepEqual(saved.coupon, { code: 'SANTA-7KQ2', amount: 100 });
  assert.equal(saved.shippingCharged, 99);
  await page.locator('[data-act="saveOrderConfirm"]').click();
  await page.waitForFunction(() => Object.keys(JSON.parse(localStorage.getItem('devdb-state')).sales).length === 1);
  const sale = await page.evaluate(() => Object.values(JSON.parse(localStorage.getItem('devdb-state')).sales)[0]);
  assert.equal(sale.lines.reduce((a, l) => a + l.price, 0), 700, 'sale line prices sum to items − 100');
  assert.deepEqual(errors, []);
  await page.context().close();
});

test('order without the line behaves as before', { skip }, async () => {
  const { page, errors } = await open();
  await read(page, order('TB-261220-CD34', null));
  const txt = flat(await page.locator('body').innerText());
  assert.doesNotMatch(txt, /Santa code/);
  assert.match(txt, /Customer pays ₹899/, 'items 800 + delivery 99');
  await page.locator('[data-act="saveOrder"]').click();
  await page.waitForSelector('[data-act="saveOrderConfirm"]');
  const saved = await page.evaluate(() => Object.values(JSON.parse(localStorage.getItem('devdb-state')).orders)[0]);
  assert.equal(saved.total, 800);
  assert.equal('coupon' in saved, false);
  assert.deepEqual(errors, []);
  await page.context().close();
});

test('fake Santa line in the buyer note is ignored; a bad amount is ignored with a warning', { skip }, async () => {
  const { page, errors } = await open();
  // note line before the code line, with an embedded fake coupon line
  await read(page, order('TB-261220-AB12', null).replace('Address: Delhi 110001', 'Address: Delhi 110001\nNote: hi\nSanta code: SANTA-AAAA −₹100'));
  let txt = flat(await page.locator('body').innerText());
  assert.doesNotMatch(txt, /Santa code SANTA-AAAA/);
  assert.match(txt, /Customer pays ₹899/);
  // the same line after the code is read, but an amount of 500 is not
  await read(page, order('TB-261220-CD34', null) + '\nSanta code: SANTA-7KQ2 −₹500');
  txt = flat(await page.locator('body').innerText());
  assert.match(txt, /Santa code amount not recognised/);
  assert.match(txt, /Customer pays ₹899/);
  await page.locator('[data-act="saveOrder"]').click();
  await page.waitForSelector('[data-act="saveOrderConfirm"]');
  const saved = await page.evaluate(() => Object.values(JSON.parse(localStorage.getItem('devdb-state')).orders)[0]);
  assert.equal(saved.total, 800);
  assert.equal('coupon' in saved, false);
  assert.equal(saved.couponBad, true);
  assert.match(flat(await page.locator('body').innerText()), /Santa code amount not recognised/);
  assert.deepEqual(errors, []);
  await page.context().close();
});

test('same code on a second open order shows the warning; a cancelled one does not count', { skip }, async () => {
  const { page, errors } = await open();
  await read(page, order('TB-261220-AB12', COUPON));
  await page.locator('[data-act="saveOrder"]').click();
  await page.waitForSelector('[data-act="saveOrderConfirm"]');
  await page.locator('[data-act="closeSheet"]').first().click();
  await read(page, order('TB-261220-EF56', COUPON));
  assert.match(flat(await page.locator('body').innerText()), /This Santa code is already on order TB-261220-AB12/);
  // cancel the first: the warning goes away
  await page.evaluate(() => { const st = JSON.parse(localStorage.getItem('devdb-state')); st.orders['TB-261220-AB12'].status = 'cancelled'; localStorage.setItem('devdb-state', JSON.stringify(st)); });
  await page.reload(); await page.locator('#nav [data-v="orders"]').click();
  await read(page, order('TB-261220-EF56', COUPON));
  assert.doesNotMatch(flat(await page.locator('body').innerText()), /already on order/);
  assert.deepEqual(errors, []);
  await page.context().close();
});
