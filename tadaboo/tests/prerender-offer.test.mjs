// The Google feed announces an occasion offer up to 7 days before it starts, with its dates, and its sale price
// is exactly what the shop page will show during the offer. The page price comes from applyStock() and
// applyDiscounts() lifted out of website/index.html and run as they are, with the clock set to the day in question.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const site = path.join(root, 'website');
const script = path.join(root, 'scripts', 'prerender.mjs');
const REAL = JSON.parse(fs.readFileSync(path.join(site, 'stock.json'), 'utf8'));
const XMAS = { name: 'Christmas 10%', pct: 10, scope: 'all', from: '2026-12-20', to: '2026-12-31' };
const XMAS_DATES = '2026-12-20T00:00+05:30/2027-01-01T00:00+05:30';   // whole India days, as the site applies it

function stockFile(extra) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'feed-'));
  const f = path.join(dir, 'stock.json');
  fs.writeFileSync(f, JSON.stringify({ ...REAL, ...extra }));
  return f;
}
function run(stock, today, file = 'google-feed.xml') {
  const r = spawnSync('node', [script, '--print', file], { env: { ...process.env, TADABOO_STOCK: stock, TADABOO_TODAY: today }, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return { out: r.stdout, err: r.stderr };
}
const feed = (stock, today) => run(stock, today).out;
function parse(xml) {
  const tag = (s, k) => (new RegExp(`<g:${k}>([^<]*)</g:${k}>`).exec(s) || [])[1];
  return xml.split('<item>').slice(1).map((s) => ({ id: tag(s, 'id'), price: tag(s, 'price'), sale: tag(s, 'sale_price'), dates: tag(s, 'sale_price_effective_date') }));
}
const inr = (n) => n.toFixed(2) + ' INR';

// The shop page's own pricing code, run on `stock` with the clock at midday India time on `day`.
const html = fs.readFileSync(path.join(site, 'index.html'), 'utf8');
const a = html.indexOf('  function applyStock() {'), z = html.indexOf('  setInterval(() => { if (STOCK && discDay');
assert.ok(a > 0 && z > a, 'applyStock/applyDiscounts not found in index.html');
const PAGE_PRICING = html.slice(a, z);
const CATALOG = fs.readFileSync(path.join(site, 'catalog.js'), 'utf8');
function sitePrices(stock, day) {
  const ctx = { window: {}, STOCK: JSON.parse(JSON.stringify(stock)) };
  vm.createContext(ctx);
  vm.runInContext(`Date.now = () => Date.parse("${day}T12:00:00+05:30");`, ctx);
  vm.runInContext(CATALOG, ctx);
  vm.runInContext(`const T = window.TADABOO; const isObj = (v) => !!v && typeof v === "object" && !Array.isArray(v);
    let BEST = new Set(), OFFERS = []; function renderOfferBar() {}
    ${PAGE_PRICING}
    applyStock();
    this.out = Object.fromEntries([...T.products.map((p) => [p.id, { list: p.list, price: p.price }]), ...T.bags.map((b) => ["bag-" + b.id, { list: b.list, price: b.price }])]);`, ctx);
  return ctx.out;
}

test('feed announces the Christmas offer on 18 Dec with its dates; every sale price is the page price during the offer', () => {
  const stock = { ...REAL, offers: [XMAS] }, f = stockFile({ offers: [XMAS] });
  const items = parse(feed(f, '2026-12-18'));
  assert.ok(items.length > 30, 'feed has items');
  const on20 = sitePrices(stock, '2026-12-20'), on31 = sitePrices(stock, '2026-12-31'), on19 = sitePrices(stock, '2026-12-19');
  const noOffer = sitePrices({ ...REAL, offers: [] }, '2026-12-19');
  for (const it of items) {
    const s = on20[it.id];
    assert.ok(s, `${it.id} is on the site`);
    assert.equal(it.price, inr(s.list), `${it.id} price`);
    assert.ok(s.price < s.list, `${it.id} is cheaper during the offer`);
    assert.equal(it.sale, inr(s.price), `${it.id} sale_price = page price on 20 Dec`);
    assert.equal(it.sale, inr(on31[it.id].price), `${it.id} sale_price = page price on 31 Dec`);
    assert.equal(s.price, Math.round(s.list * 0.9), `${it.id} is list x 0.9 rounded`);
    assert.equal(it.dates, XMAS_DATES, `${it.id} dates`);
    // The day before: the page shows the normal price, exactly as with no offer at all.
    assert.equal(on19[it.id].price, noOffer[it.id].price, `${it.id} unchanged on 19 Dec`);
    assert.equal(on19[it.id].price, on19[it.id].list, `${it.id} not discounted on 19 Dec`);
  }
});

test('product pages: today\'s price in meta and JSON-LD, both prices for the visible part, switched by price-date.js', () => {
  const f = stockFile({ offers: [XMAS] });
  const id = parse(feed(f, '2026-12-18')).find((x) => !x.id.startsWith('bag-')).id;
  const list = sitePrices(REAL, '2026-12-18')[id].list, offer = Math.round(list * 0.9);
  const page = run(f, '2026-12-19', `p/${id}.html`).out;
  assert.match(page, new RegExp(`"price":${list}\\b`));
  assert.doesNotMatch(page, new RegExp(`"price":${offer}\\b`));
  assert.match(page, new RegExp(`<meta property="product:price:amount" content="${list}">`));
  assert.match(page, /<main class="wrap" data-offer-from="2026-12-20" data-offer-to="2026-12-31">/);
  assert.match(page, new RegExp(`<p class="price" data-offer="in" hidden>₹${offer}<span class="was">₹${list}</span></p><p class="price" data-offer="out">₹${list}</p>`));
  assert.match(page, /<script src="\/price-date.js" defer><\/script>/);
  // During the offer the page is built the other way round: offer price visible, list price hidden.
  const during = run(f, '2026-12-25', `p/${id}.html`).out;
  assert.match(during, new RegExp(`<p class="price" data-offer="in">₹${offer}<span class="was">₹${list}</span></p><p class="price" data-offer="out" hidden>₹${list}</p>`));
  assert.match(during, new RegExp(`"price":${offer}\\b`));
});

test('with no offer coming up, an offer two months away changes nothing (no sale price, no dated markup)', () => {
  // The committed files now carry the live Christmas offer (stock.json from the Stockroom), so the
  // byte-identical check against them held only before the offer was added; it passed at 43f6fa6.
  const none = stockFile({ offers: [] }), offerLater = stockFile({ offers: [{ ...XMAS, from: '2027-02-20', to: '2027-02-28' }] });
  for (const file of ['google-feed.xml', 'p/butterfly-pen.html', 'bag/make-create.html', 'xmas-gifts.json', 'sitemap-products.xml']) {
    assert.equal(run(offerLater, '2026-12-18', file).out, run(none, '2026-12-18', file).out, file + ' (offer 2 months away)');
  }
  assert.doesNotMatch(run(none, '2026-12-18', 'google-feed.xml').out, /sale_price/);
  assert.doesNotMatch(run(none, '2026-12-18', 'p/butterfly-pen.html').out, /data-offer|price-date/);
});

test('feed is the same before and during the offer, and announces it from 7 days ahead only', () => {
  const f = stockFile({ offers: [XMAS] });
  const on18 = feed(f, '2026-12-18');
  assert.equal(feed(f, '2026-12-13'), on18);
  assert.equal(feed(f, '2026-12-20'), on18);
  assert.equal(feed(f, '2026-12-31'), on18);
  const none = feed(stockFile({ offers: [] }), '2026-12-12');
  assert.equal(feed(f, '2026-12-12'), none, '8 days ahead: not yet');
  assert.equal(feed(f, '2027-01-01'), none, 'after the offer: normal prices');
  assert.doesNotMatch(none, /sale_price/);
});

test('items already on a Stockroom sale: the feed follows what the page shows, before, during and after', () => {
  const ids = parse(feed(stockFile({ offers: [] }), '2026-12-18')).filter((x) => !x.id.startsWith('bag-')).map((x) => x.id);
  const T = sitePrices(REAL, '2026-12-18');
  const ctx = { window: {} }; vm.runInNewContext(CATALOG, ctx);
  const prod = (id) => ctx.window.TADABOO.products.find((p) => p.id === id);
  const eligible = ids.filter((id) => !prod(id).fixedPrice && (prod(id).units || 1) === 1 && T[id].list >= 100);
  const [deep, shallow] = eligible;
  const deepSale = Math.round(T[deep].list * 0.8), shallowSale = T[shallow].list - 1;   // 20% off beats 10%; ₹1 off loses to 10%
  const sale = { [prod(deep).sid]: deepSale, [prod(shallow).sid]: shallowSale };
  const stock = { ...REAL, sale, offers: [XMAS] }, f = stockFile({ sale, offers: [XMAS] });
  const items = Object.fromEntries(parse(feed(f, '2026-12-18')).map((x) => [x.id, x]));
  const now = sitePrices(stock, '2026-12-18'), during = sitePrices(stock, '2026-12-20'), after = sitePrices(stock, '2027-01-01');
  // Sale deeper than the offer: the page shows the sale price throughout, so the feed does too, undated.
  assert.equal(during[deep].price, deepSale); assert.equal(now[deep].price, deepSale);
  assert.deepEqual(items[deep], { id: deep, price: inr(T[deep].list), sale: inr(deepSale), dates: undefined });
  // Offer beats the sale: page shows the sale price now and after, the offer price during. Google shows `price`
  // outside the dates and `sale_price` inside them, so price = the sale price.
  assert.equal(now[shallow].price, shallowSale); assert.equal(after[shallow].price, shallowSale);
  assert.equal(during[shallow].price, Math.round(T[shallow].list * 0.9));
  assert.deepEqual(items[shallow], { id: shallow, price: inr(shallowSale), sale: inr(during[shallow].price), dates: XMAS_DATES });
  // And the feed does not change when the offer starts.
  assert.equal(feed(f, '2026-12-20'), feed(f, '2026-12-18'));
});

test('an offer for gift bags only leaves single items at their normal price', () => {
  const bags = { ...XMAS, scope: 'bags' }, f = stockFile({ offers: [bags] });
  const items = parse(feed(f, '2026-12-18')), during = sitePrices({ ...REAL, offers: [bags] }, '2026-12-20');
  for (const it of items) {
    if (it.id.startsWith('bag-')) assert.equal(it.sale, inr(during[it.id].price));
    else { assert.equal(it.sale, undefined); assert.equal(during[it.id].price, during[it.id].list); }
  }
});

test('the real stock.json still builds unchanged (no offer in it today)', () => {
  const r = spawnSync('node', [script, '--check'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
});

test('sync_stock.py keeps an offer that has not started yet (the page and feed filter by date)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sync-'));
  for (const c of ['items', 'bags', 'purchases', 'sales', 'adjustments', 'offers', 'reviews']) fs.mkdirSync(path.join(dir, c));
  fs.writeFileSync(path.join(dir, 'items', 'i1.json'), JSON.stringify({ data: { name: 'Pen', sellPrice: 100, type: 'product' } }));
  fs.writeFileSync(path.join(dir, 'offers', 'xmas.json'), JSON.stringify({ data: { ...XMAS, from: '2099-12-20', to: '2099-12-31', on: true } }));
  fs.writeFileSync(path.join(dir, 'offers', 'old.json'), JSON.stringify({ data: { ...XMAS, name: 'Old', from: '2020-01-01', to: '2020-01-02', on: true } }));
  fs.writeFileSync(path.join(dir, 'offers', 'off.json'), JSON.stringify({ data: { ...XMAS, name: 'Off', on: false } }));
  const out = path.join(dir, 'out', 'stock.json'); fs.mkdirSync(path.dirname(out));
  execFileSync('python3', [path.join(root, 'scripts', 'sync_stock.py'), dir, out], { stdio: 'pipe' });
  assert.deepEqual(JSON.parse(fs.readFileSync(out, 'utf8')).offers, [{ name: 'Christmas 10%', pct: 10, scope: 'all', from: '2099-12-20', to: '2099-12-31' }]);
});
