// Checkout Santa code + home Christmas banner (website/index.html) in a real browser: local static server, Worker and
// stock.json mocked, the clock fixed with page.clock. Prices: catalogue prices with the "Christmas 10%" offer
// (20–31 Dec), e.g. Birthday Hamper · Boys ₹999 → ₹899, 3-in-1 Activity Set ₹199 → ₹179.
// Run: PLAYWRIGHT_MODULE=<path to playwright-core> node --test tests/checkout-santa.spec.mjs
// SHOTS=<dir> also saves the review screenshots (checkout-*.png, banner-*.png) there.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { chromium, skipReason as skip, serve, WORKER } from './christmas-helpers.mjs';

if (skip) console.error('\n!!!!!!!! checkout-santa.spec.mjs SKIPPED: ' + skip + ' — the checkout Santa code browser tests did NOT run !!!!!!!!\n');

const IN = '2026-12-22T12:00:00+05:30', BEFORE = '2026-12-16T12:00:00+05:30', AFTER = '2027-01-01T00:05:00+05:30';
const STOCK = { asOf: 'test', items: {}, bags: {}, prices: {}, bagPrices: {}, best: [], sale: {},
  offers: [{ name: 'Christmas 10%', pct: 10, scope: 'all', from: '2026-12-20', to: '2026-12-31' }] };
const FORM = { name: 'Asha Rao', phone: '+91 98765 43210', address: '12 MG Road, Bengaluru', pin: '560001' };
const PRIZE = { code: 'SANTA-7KQ2', level: 2, amount: 100, min: 799 };
const LINE = 'Santa code: SANTA-7KQ2 −₹100';
const { server, base } = skip ? {} : await serve();
let browser;

async function open({ size = { width: 1280, height: 800 }, now = IN, scheme = 'light', cart = { 'b:hamper-boys': 1 }, form = FORM,
  prize = PRIZE, check, order, noRules = false, path = '' } = {}) {
  browser ||= await chromium.launch({ channel: process.env.CHROME_CHANNEL ?? 'chrome' });
  const context = await browser.newContext({ viewport: size, colorScheme: scheme });
  await context.addInitScript(({ cart, form, prize }) => {
    if (cart === null) return;
    if (sessionStorage.getItem('seeded')) return;
    sessionStorage.setItem('seeded', '1');
    localStorage.setItem('tadaboo-bag-v1', JSON.stringify(cart));
    localStorage.setItem('tadaboo-bag-v1-form', JSON.stringify(form));
    if (prize) localStorage.setItem('tb-santa', JSON.stringify(prize));
  }, { cart, form, prize });
  const page = await context.newPage();
  await page.clock.setFixedTime(new Date(now));
  const errors = [], calls = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errors.push(m.text()); });
  await page.route('**/stock.json', (r) => r.fulfill({ json: STOCK }));
  if (noRules) await page.route('**/santa-rules.js*', (r) => r.abort());
  await page.route(WORKER + '/**', async (r) => {
    const u = new URL(r.request().url()), body = r.request().postData();
    calls.push({ path: u.pathname, body: body ? JSON.parse(body) : null });
    if (u.pathname === '/game/check') return check ? check(r) : r.fulfill({ json: { ok: true, level: 2, amount: 100, min: 799 } });
    if (u.pathname === '/order') return order ? order(r) : r.fulfill({ json: { success: true, id: JSON.parse(body).fields.order_id } });
    if (u.pathname === '/hit') return r.fulfill({ status: 204 });
    return r.fulfill({ status: 404, json: {} });
  });
  await page.route(/^https:\/\/(checkout\.razorpay\.com|cdn\.websitepublisher\.ai)\//, (r) => r.abort());
  await page.goto(base + path);
  await page.waitForFunction(() => document.querySelector('#fromPrice b')?.textContent.includes('₹'));
  return { page, context, errors, calls };
}
const flat = (s) => s.replace(/\s+/g, ' ').trim();
const openBag = async (page) => { await page.locator('#bagBtn').click(); await page.waitForSelector('#oform'); };
const totals = async (page) => flat(await page.locator('#totals').innerText());
const waText = async (page) => new URL(await page.locator('#sendWa').getAttribute('href')).searchParams.get('text');
const orders = (calls) => calls.filter((c) => c.path === '/order');

test.after(async () => { await browser?.close(); server?.close(); });

test('code from the game is filled in, checked with the phone, and takes ₹100 off the total', { skip }, async () => {
  const { page, context, errors, calls } = await open();
  await openBag(page);
  await page.waitForSelector('.santa-r');
  assert.equal(await page.locator('#f-santa').inputValue(), 'SANTA-7KQ2');
  assert.deepEqual(calls.find((c) => c.path === '/game/check').body, { code: 'SANTA-7KQ2', phone: '9876543210' });
  const t = await totals(page);
  assert.match(t, /Items ₹899/); assert.match(t, /Delivery ₹99/);
  assert.match(t, /Santa code SANTA-7KQ2 −₹100/); assert.match(t, /Total ₹898/);
  assert.match(flat(await page.locator('#santaMsg').textContent()), /TADA! ₹100 off applied/);
  assert.match(await page.locator('#placeOrder').textContent(), /₹898/);
  // WhatsApp: the exact coupon line right after the TB1 order code line; TB1 unit prices unchanged (after-10% prices).
  const wa = (await waText(page)).split('\n'), i = wa.findIndex((l) => l.includes('TB1|'));
  assert.match(wa[i], /TB1\|TB-\d{6}-[A-Z0-9]{4}\|b:cat-hamper-boys:1:1:899$/);
  assert.equal(wa[i + 1], LINE);
  assert.ok(wa.includes('Santa discount: −₹100') && wa.includes('Total: ₹898'));
  await page.locator('#placeOrder').click();
  await page.waitForFunction(() => !document.querySelector('#oform'));
  const f = orders(calls)[0].body.fields;
  assert.equal(f.coupon, LINE);
  assert.equal(f.total, '898');
  assert.match(f.order_code, /\|b:cat-hamper-boys:1:1:899$/);
  assert.match(flat(await page.locator('#drawerBody').innerText()), /Santa code SANTA-7KQ2 −₹100/);
  assert.equal(await page.evaluate(() => localStorage.getItem('tb-santa')), null, 'a used code is not offered again on this phone');
  assert.deepEqual(errors, []);
  await context.close();
});

test('below the minimum: "Add ₹X more to use your ₹100 off", no discount; excluded loose items don\'t count', { skip }, async () => {
  const { page, context, errors } = await open({ cart: { 'p:activity-set': 2, 'p:chocolate-squishy': 1 } });
  await openBag(page);
  await page.waitForFunction(() => /Add/.test(document.querySelector('#santaMsg')?.textContent || ''));
  const msg = flat(await page.locator('#santaMsg').textContent());
  assert.match(msg, /^Add ₹441 more to use your ₹100 off/);          // eligible 2 × ₹179 = ₹358; min ₹799
  assert.match(msg, /don't count/);
  assert.equal(await page.locator('.santa-r').count(), 0);
  assert.match(await totals(page), /Items ₹537 Delivery ₹99 Total ₹636/);
  assert.ok(!(await waText(page)).includes('Santa code:'));
  assert.deepEqual(errors, []);
  await context.close();
});

test('items removed after the code was applied: discount goes live, order sent without the coupon (free delivery rule unchanged)', { skip }, async () => {
  const { page, context, calls } = await open({ cart: { 'b:hamper-boys': 1, 'p:activity-set': 1 } });
  await openBag(page);
  await page.waitForSelector('.santa-r');
  // ₹899 + ₹179 = ₹1,078 after the 10%: free delivery is decided before the code, so ₹978 still ships free.
  assert.match(await totals(page), /Items ₹1,078 Delivery Free Santa code SANTA-7KQ2 −₹100 Total ₹978/);
  await page.locator('#drawer [data-dec="b:hamper-boys"]').click();
  await page.waitForFunction(() => !document.querySelector('.santa-r'));
  assert.match(flat(await page.locator('#santaMsg').textContent()), /^Add ₹620 more to use your ₹100 off/);
  assert.match(await totals(page), /Items ₹179 Delivery ₹99 Total ₹278/);
  await page.locator('#drawer [data-inc="p:activity-set"]').click();
  await page.waitForFunction(() => /Total\s*₹457/.test(document.querySelector('#totals')?.innerText || ''));
  assert.ok(!(await waText(page)).includes('Santa code:'));
  await page.locator('#placeOrder').click();
  await page.waitForFunction(() => !document.querySelector('#oform'));
  const f = orders(calls)[0].body.fields;
  assert.equal(f.coupon, undefined);
  assert.equal(f.total, '457');
  await context.close();
});

test('order inbox refuses the code (422 coupon): message, order not placed, code field focused', { skip }, async () => {
  const { page, context, calls } = await open({ order: (r) => (JSON.parse(r.request().postData()).fields.coupon
    ? r.fulfill({ status: 422, json: { success: false, error: 'coupon', reason: 'used' } }) : r.fulfill({ json: { success: true } })) });
  await openBag(page);
  await page.waitForSelector('.santa-r');
  await page.locator('#placeOrder').click();
  await page.waitForSelector('#ferr:not([hidden])');
  const err = flat(await page.locator('#ferr').textContent());
  assert.match(err, /Your order wasn't placed\. This Santa code has already been used\./);
  assert.equal(await page.evaluate(() => document.activeElement.id), 'f-santa');
  assert.equal(await page.locator('#oform').count(), 1, 'still on the checkout');
  assert.equal(await page.locator('#bagCount').textContent(), '1', 'bag kept');
  assert.equal(await page.locator('.santa-r').count(), 0, 'discount taken off');
  // Placing again with the code still in the box asks to fix or remove it; Remove → order goes without it.
  await page.locator('#placeOrder').click();
  assert.match(flat(await page.locator('#ferr').textContent()), /tap Remove/);
  assert.equal(orders(calls).length, 1);
  await page.locator('#santaRemove').click();
  assert.equal(await page.locator('#f-santa').inputValue(), '');
  await page.locator('#placeOrder').click();
  await page.waitForFunction(() => !document.querySelector('#oform'));
  assert.equal(orders(calls)[1].body.fields.coupon, undefined);
  assert.equal(orders(calls)[1].body.fields.total, '998');
  await context.close();
});

test('expired code: "This Santa code has expired"', { skip }, async () => {
  const { page, context } = await open({ check: (r) => r.fulfill({ json: { ok: false, reason: 'expired' } }) });
  await openBag(page);
  await page.waitForFunction(() => /expired/.test(document.querySelector('#santaMsg')?.textContent || ''));
  assert.equal(flat(await page.locator('#santaMsg').textContent()), 'This Santa code has expired.');
  assert.equal(await page.locator('.santa-r').count(), 0);
  await context.close();
});

test('typed code: normalised, Apply checks it; wrong phone and network failure explained', { skip }, async () => {
  let n = 0;
  const { page, context, calls } = await open({ prize: null, check: (r) => (++n === 1 ? r.fulfill({ json: { ok: false, reason: 'phone' } }) : n === 2 ? r.abort() : r.fulfill({ json: { ok: true, level: 1, amount: 50, min: 499 } })) });
  await openBag(page);
  // No saved code: the row is a quiet text button, with no link out of the checkout.
  assert.equal(await page.locator('#santaBox').count(), 0);
  await page.locator('#santaOpen').click();
  assert.equal(await page.evaluate(() => document.activeElement.id), 'f-santa');
  assert.equal(await page.locator('#santaBox a[href="/christmas"]').count(), 0);
  await page.locator('#f-santa').fill('santa 7kq2');
  await page.waitForFunction(() => /different mobile number/.test(document.querySelector('#santaMsg')?.textContent || ''));
  assert.equal(calls.filter((c) => c.path === '/game/check')[0].body.code, 'SANTA-7KQ2');
  await page.locator('#f-phone').fill('98111 22333');
  await page.waitForFunction(() => /couldn't check/.test(document.querySelector('#santaMsg')?.textContent || ''));
  await page.locator('#santaApply').click();
  await page.waitForSelector('.santa-r');
  assert.match(await totals(page), /Santa code SANTA-7KQ2 −₹50/);
  await context.close();
});

test('a phone refusal keeps the saved code (wrong number typed); a used code is dropped', { skip }, async () => {
  const { page, context } = await open({ check: (r) => r.fulfill({ json: { ok: false, reason: 'phone' } }) });
  await openBag(page);
  await page.waitForFunction(() => /different mobile number/.test(document.querySelector('#santaMsg')?.textContent || ''));
  assert.equal(JSON.parse(await page.evaluate(() => localStorage.getItem('tb-santa'))).code, 'SANTA-7KQ2', 'code kept after a phone refusal');
  await context.close();
  const u = await open({ check: (r) => r.fulfill({ json: { ok: false, reason: 'used' } }) });
  await openBag(u.page);
  await u.page.waitForFunction(() => /already been used/.test(document.querySelector('#santaMsg')?.textContent || ''));
  assert.equal(await u.page.evaluate(() => localStorage.getItem('tb-santa')), null, 'used code dropped');
  await u.context.close();
});

test('no Santa row outside 20–31 Dec, and checkout still works if santa-rules.js fails to load', { skip }, async () => {
  for (const now of [BEFORE, AFTER]) {
    const { page, context, calls } = await open({ now });
    await openBag(page);
    assert.equal(await page.locator('#santaBox').count(), 0, now);
    assert.equal(calls.filter((c) => c.path === '/game/check').length, 0);
    await context.close();
  }
  const { page, context, errors, calls } = await open({ noRules: true });
  await openBag(page);
  assert.equal(await page.locator('#santaBox').count(), 0);
  assert.match(await totals(page), /Total ₹998/);
  await page.locator('#placeOrder').click();
  await page.waitForFunction(() => !document.querySelector('#oform'));
  assert.equal(orders(calls)[0].body.fields.coupon, undefined);
  assert.deepEqual(errors, []);
  await context.close();
});

test('home: one top bar with the 10% offer and the game link, only inside the window; no sideways scroll at 320 px', { skip }, async () => {
  const { page, context, errors } = await open({ size: { width: 320, height: 640 }, cart: {}, prize: null });
  await page.waitForSelector('#offerbar:not([hidden]) .ob-pct');
  const bar = flat(await page.locator('#offerbar').innerText());
  assert.match(bar, /Christmas 10%/); assert.match(bar, /Play Santa's Sleigh Run/);
  assert.equal(await page.locator('#offerbar a.ob-game').getAttribute('href'), '/christmas');
  assert.equal(await page.locator('.offerbar, .xmasbar').count(), 1, 'one bar, not two');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), 0);
  for (const sel of ['#offerbar a.ob-game', '#offerbar a.ob-cta']) {
    const h = await page.locator(sel).evaluate((el) => el.getBoundingClientRect().height);
    assert.ok(h >= 44, `${sel} tap height ${h}`);
  }
  assert.deepEqual(errors, []);
  await context.close();
  for (const now of [BEFORE, AFTER]) {
    const o = await open({ now, cart: {}, prize: null });
    await o.page.waitForTimeout(200);
    assert.equal(await o.page.locator('#offerbar .ob-game').count(), 0, now);
    await o.context.close();
  }
});

test('winner arriving from the game (?santa=1): the bar says the code is ready instead of "Play"', { skip }, async () => {
  const { page, context } = await open({ cart: {}, path: '?santa=1' });
  await page.waitForSelector('#obSanta');
  assert.match(flat(await page.locator('#obSanta').innerText()), /^Your Santa code SANTA-7KQ2 is ready at checkout: ₹100 off orders of ₹799\+\.$/);
  assert.equal(await page.locator('#offerbar a.ob-game').count(), 0);
  assert.equal(new URL(page.url()).search, '', 'the ?santa=1 is tidied away');
  await context.close();
});

test('Remove, or a final refusal, forgets the saved code: not filled in again after reload, Place order works', { skip }, async () => {
  for (const how of ['remove', 'used']) {
    const { page, context, calls } = await open(how === 'used' ? { check: (r) => r.fulfill({ json: { ok: false, reason: 'used' } }) } : {});
    await openBag(page);
    if (how === 'remove') { await page.waitForSelector('.santa-r'); await page.locator('#santaRemove').click(); }
    else await page.waitForFunction(() => /already been used/.test(document.querySelector('#santaMsg')?.textContent || ''));
    assert.equal(await page.evaluate(() => localStorage.getItem('tb-santa')), null, how);
    await page.reload();
    await page.waitForFunction(() => document.querySelector('#fromPrice b')?.textContent.includes('₹'));
    await openBag(page);
    assert.equal(await page.locator('#santaBox').count(), 0, how + ': collapsed, nothing filled in');
    assert.ok(await page.locator('#santaOpen').isVisible());
    await page.locator('#placeOrder').click();
    await page.waitForFunction(() => !document.querySelector('#oform'));
    assert.equal(orders(calls).at(-1).body.fields.coupon, undefined, how);
    await context.close();
  }
});

test('order inbox: "short" refusal explains the minimum; "busy" keeps the code applied', { skip }, async () => {
  for (const reason of ['short', 'busy']) {
    const { page, context } = await open({ order: (r) => r.fulfill({ status: reason === 'busy' ? 503 : 422, json: { success: false, error: 'coupon', reason, ...(reason === 'short' ? { short: 50 } : {}) } }) });
    await openBag(page);
    await page.waitForSelector('.santa-r');
    await page.locator('#placeOrder').click();
    await page.waitForSelector('#ferr:not([hidden])');
    const err = flat(await page.locator('#ferr').innerText());
    if (reason === 'busy') { assert.match(err, /couldn't check your Santa code just now/); assert.equal(await page.locator('.santa-r').count(), 1); }
    else { assert.match(err, /Your order wasn't placed\./); assert.equal(await page.locator('.santa-r').count(), 0); }
    await context.close();
  }
});

test('window ends while the tab is open: the code is dropped at Place order with "This Santa code has expired."', { skip }, async () => {
  const { page, context, calls } = await open({ now: '2026-12-31T23:59:00+05:30' });
  await openBag(page);
  await page.waitForSelector('.santa-r');
  await page.clock.setFixedTime(new Date(AFTER));
  await page.locator('#placeOrder').click();
  await page.waitForSelector('#ferr:not([hidden])');
  assert.match(flat(await page.locator('#ferr').innerText()), /^This Santa code has expired\. Your total is updated/);
  assert.equal(orders(calls).length, 0);
  assert.match(await totals(page), /Total ₹998/);
  await context.close();
});

test('review screenshots', { skip: skip || !process.env.SHOTS }, async () => {
  const dir = process.env.SHOTS; fs.mkdirSync(dir, { recursive: true });
  for (const scheme of ['light', 'dark']) for (const size of [{ width: 375, height: 812 }, { width: 1280, height: 800 }]) {
    const tag = `${size.width}-${scheme}`;
    const shot = async (name, opts, prep) => {
      const { page, context } = await open({ size, scheme, ...opts });
      await prep(page);
      await page.waitForTimeout(400);
      await page.screenshot({ path: path.join(dir, `${name}-${tag}.png`) });
      await context.close();
    };
    const toSanta = async (page, sel) => { await openBag(page); await page.waitForSelector(sel); await page.locator('#santaBox').evaluate((el) => el.scrollIntoView({ block: 'center' })); };
    await shot('checkout-applied', {}, (p) => toSanta(p, '.santa-r'));
    await shot('checkout-short', { cart: { 'p:activity-set': 2, 'p:chocolate-squishy': 1 } }, (p) => toSanta(p, '#santaMsg .short'));
    await shot('checkout-error', { check: (r) => r.fulfill({ json: { ok: false, reason: 'expired' } }) }, (p) => toSanta(p, '#santaMsg .no'));
    await shot('banner', { cart: {}, prize: null }, (p) => p.waitForSelector('#offerbar .ob-game'));
    await shot('banner-saved', { cart: {}, path: '?santa=1' }, (p) => p.waitForSelector('#obSanta'));
    await shot('checkout-collapsed', { prize: null }, async (p) => { await openBag(p); await p.locator('#santaOpen').evaluate((el) => el.scrollIntoView({ block: 'center' })); });
  }
});
