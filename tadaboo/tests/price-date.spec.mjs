// Product pages built while the Christmas offer is coming up (or running) switch their visible price at India
// midnight on their own (price-date.js), so they agree with the feed's dated sale price before the next rebuild.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { chromium, skipReason as skip, site } from './christmas-helpers.mjs';

if (skip) console.error('\n!!!!!!!! price-date.spec.mjs SKIPPED: ' + skip + ' — the page price switch browser tests did NOT run !!!!!!!!\n');
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-'));
const stock = path.join(tmp, 'stock.json');
fs.writeFileSync(stock, JSON.stringify({ ...JSON.parse(fs.readFileSync(path.join(site, 'stock.json'), 'utf8')),
  offers: [{ name: 'Christmas 10%', pct: 10, scope: 'all', from: '2026-12-20', to: '2026-12-31' }] }));
const build = (today) => execFileSync('node', [path.join(root, 'scripts', 'prerender.mjs'), '--print', 'p/butterfly-pen.html'],
  { env: { ...process.env, TADABOO_STOCK: stock, TADABOO_TODAY: today }, encoding: 'utf8' });
const PAGES = { '/p/before': build('2026-12-18'), '/p/during': build('2026-12-25') };

let server, base, browser;
if (!skip) {
  server = http.createServer((req, res) => {
    const p = req.url.split('?')[0];
    if (PAGES[p]) { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end(PAGES[p]); }
    const f = path.join(site, p);
    if (!f.startsWith(site) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'content-type': f.endsWith('.js') ? 'text/javascript' : f.endsWith('.css') ? 'text/css' : 'application/octet-stream' });
    res.end(fs.readFileSync(f));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://localhost:${server.address().port}`;
}
after(async () => { await browser?.close(); server?.close(); fs.rmSync(tmp, { recursive: true, force: true }); });

async function open(url, ist) {
  browser ||= await chromium.launch({ channel: process.env.CHROME_CHANNEL ?? 'chrome' });
  const page = await browser.newPage();
  await page.clock.install({ time: new Date(ist) });
  await page.goto(base + url);
  return page;
}
const shown = async (page) => ({
  price: (await page.locator('p.price:visible').innerText()).replace(/\s+/g, ' '),
  add: await page.locator('a.cta[href^="/?add="]').innerText(),
  why: await page.locator('span.why:visible').count(),
});
const LIST = { price: '₹99', add: 'Add to bag · ₹99', why: 0 };
const OFFER = { price: '₹89₹99', add: 'Add to bag · ₹89', why: 1 };

test('page built on 18 Dec: list price on 19 Dec 23:59, offer price from 20 Dec 00:00 (also in an open tab)', { skip }, async () => {
  let page = await open('/p/before', '2026-12-19T23:59:00+05:30');
  assert.deepEqual(await shown(page), LIST);
  await page.clock.fastForward(61000);   // past midnight; the page checks every 30 s
  assert.deepEqual(await shown(page), OFFER);
  await page.close();
  page = await open('/p/before', '2026-12-20T00:00:00+05:30');
  assert.deepEqual(await shown(page), OFFER);
  await page.close();
});

test('offer price on 31 Dec 23:59, list price from 1 Jan 00:00 (page built before or during the offer)', { skip }, async () => {
  for (const url of ['/p/before', '/p/during']) {
    let page = await open(url, '2026-12-31T23:59:00+05:30');
    assert.deepEqual(await shown(page), OFFER, url);
    await page.clock.fastForward(61000);
    assert.deepEqual(await shown(page), LIST, url);
    await page.close();
    page = await open(url, '2027-01-01T00:00:00+05:30');
    assert.deepEqual(await shown(page), LIST, url);
    await page.close();
  }
});
