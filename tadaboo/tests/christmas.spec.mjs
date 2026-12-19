// Christmas game page (website/christmas.html + christmas.js) in a real browser: local static server, Worker mocked.
// Run: PLAYWRIGHT_MODULE=<path to playwright-core> node --test tests/christmas.spec.mjs
// (uses the installed Google Chrome; set CHROME_CHANNEL= to override). Skips loudly if no playwright module resolves.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { chromium, skipReason as skip, serve, site, WORKER } from './christmas-helpers.mjs';

if (skip) console.error('\n!!!!!!!! christmas.spec.mjs SKIPPED: ' + skip + ' — the Christmas game browser tests did NOT run !!!!!!!!\n');

const GIFTS = JSON.parse(fs.readFileSync(path.join(site, 'xmas-gifts.json'), 'utf8')).gifts;
const IN = '2026-12-22T12:00:00%2B05:30';
const { server, base } = skip ? {} : await serve();
let browser;

async function open({ size = { width: 1280, height: 800 }, now = IN, status = { open: true, left: { 1: 150, 2: 3, 3: 0 } }, clear, claim, scheme = 'light', visitor = false, reduced = false } = {}) {
  browser ||= await chromium.launch({ channel: process.env.CHROME_CHANNEL ?? 'chrome' });
  const context = await browser.newContext({ viewport: size, colorScheme: scheme, reducedMotion: reduced ? 'reduce' : 'no-preference' });
  // visit.js skips automated browsers; `visitor` makes this one look like a person so its single hit is sent.
  if (visitor) await context.addInitScript(() => Object.defineProperty(Navigator.prototype, 'webdriver', { get: () => false }));
  const page = await context.newPage();
  const errors = [], calls = [], imgs = [];
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('request', (r) => { if (r.resourceType() === 'image') imgs.push(new URL(r.url()).pathname); });
  await page.route(WORKER + '/**', async (r) => {
    const u = new URL(r.request().url()), body = r.request().postData();
    calls.push({ path: u.pathname, body: body ? JSON.parse(body) : null });
    if (u.pathname === '/game/status') return r.fulfill({ json: status });
    if (u.pathname === '/game/start') return r.fulfill({ json: { token: 'tok-1' } });
    if (u.pathname === '/game/clear') return clear ? clear(r) : r.fulfill({ json: { ticket: 'ticket-1' } });
    if (u.pathname === '/game/claim') return claim ? claim(r) : r.fulfill({ json: { code: 'SANTA-7KQ2', level: 1, amount: 50, min: 499 } });
    if (u.pathname === '/hit') return r.fulfill({ status: 204 });
    return r.fulfill({ status: 404, json: {} });
  });
  await page.goto(`${base}christmas?test=1&seed=1&now=${now}`);
  return { page, errors, calls, imgs, context };
}
const flat = (s) => s.replace(/\s+/g, ' ').trim();

test.after(async () => { await browser?.close(); server?.close(); });

for (const size of [{ width: 1280, height: 800 }, { width: 375, height: 812 }]) {
  test(`loads with no console errors at ${size.width}x${size.height}`, { skip }, async () => {
    const { page, errors, context } = await open({ size });
    await page.waitForSelector('[data-left="1"]:not([hidden])');
    await page.waitForFunction(() => document.querySelectorAll('#gift-row img').length > 0);
    assert.deepEqual(errors, []);
    await context.close();
  });
}

test('no sideways scroll at 320 px (start, play, prize)', { skip }, async () => {
  const { page, context } = await open({ size: { width: 320, height: 640 } });
  const wide = () => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  await page.waitForSelector('[data-left="1"]:not([hidden])');
  assert.equal(await wide(), 0, 'start');
  await page.locator('[data-play="1"]').click();
  assert.equal(await wide(), 0, 'play');
  await page.evaluate(() => window.__sleigh.forceWin());
  await page.waitForSelector('#screen-win:not([hidden])');
  assert.equal(await wide(), 0, 'prize');
  // Levels 2 and 3 have hearts in the HUD: still no sideways scroll, and Pause fully on screen.
  await page.evaluate(() => { localStorage.setItem('tb_santa_progress', '2'); sessionStorage.clear(); });
  for (const lv of [2, 3]) {
    await page.reload();
    await page.waitForSelector('[data-left="1"]:not([hidden])');
    await page.locator(`[data-play="${lv}"]`).click();
    await page.waitForSelector('#hud-lives:not([hidden]) svg');
    assert.equal(await wide(), 0, 'play L' + lv);
    const r = await page.locator('#pause-btn').evaluate((el) => el.getBoundingClientRect().right);
    assert.ok(r <= 320, `Pause right edge ${r}`);
  }
  await context.close();
});

test('keyboard focus follows every screen change (play, pause, resume, win, lose, back to levels)', { skip }, async () => {
  const { page, context } = await open();
  const at = () => page.evaluate(() => document.activeElement.id || document.activeElement.tagName);
  await page.waitForSelector('[data-play="1"]');
  await page.locator('[data-play="1"]').focus();
  await page.keyboard.press('Enter');
  await page.waitForSelector('#screen-play:not([hidden])');
  assert.equal(await at(), 'game');
  await page.waitForFunction(() => window.__sleigh.game() && window.__sleigh.game().isRunning());
  await page.keyboard.press('Escape');
  assert.equal(await at(), 'resume-btn');
  await page.keyboard.press('Tab'); assert.equal(await at(), 'quit-btn');
  await page.keyboard.press('Tab'); assert.equal(await at(), 'resume-btn', 'Tab stays in the pause card');
  await page.keyboard.press('Enter');
  assert.equal(await at(), 'pause-btn');
  await page.evaluate(() => window.__sleigh.forceWin());
  await page.waitForSelector('#screen-win:not([hidden])');
  assert.equal(await at(), 'prize-title');
  await page.locator('#next-level').click();
  await page.waitForFunction(() => window.__sleigh.game() && window.__sleigh.game().isRunning());
  await page.evaluate(() => window.__sleigh.game().destroy());
  await page.locator('#pause-btn').click();
  await page.evaluate(() => { document.getElementById('quit-btn').click(); });
  await page.waitForSelector('#screen-start:not([hidden])');
  assert.equal(await at(), 'title');
  await context.close();
});

test('prize card: "Playing on gives up this ₹50 prize."; Play next level drops the ticket, so a reload does not offer it again', { skip }, async () => {
  const { page, context } = await winL1();
  assert.equal(await page.locator('#prize-forgo').textContent(), 'Playing on gives up this ₹50 prize.');
  assert.ok(await page.locator('#prize-forgo').isVisible());
  await page.locator('#next-level').click();
  await page.waitForSelector('#screen-play:not([hidden])');
  assert.equal(await page.evaluate(() => sessionStorage.getItem('tb_santa_ticket')), null);
  await page.reload();
  await page.waitForSelector('#screen-start:not([hidden])');
  assert.ok(await page.locator('#screen-win').isHidden());
  await context.close();
});

test('primary buttons: navy text on orange (≥ 4.5:1), solid focus ring (≥ 3:1), light and dark', { skip }, async () => {
  for (const scheme of ['light', 'dark']) {
    const { page, context } = await open({ scheme });
    await page.waitForSelector('[data-play="1"]');
    const m = await page.evaluate(() => {
      const rgb = (c) => c.match(/\d+(\.\d+)?/g).slice(0, 3).map(Number);
      const lum = (c) => { const [r, g, b] = rgb(c).map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
      const ratio = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
      const b = document.querySelector('[data-play="1"]'); b.focus();
      const cs = getComputedStyle(b), bg = getComputedStyle(document.body).backgroundColor;
      const left = document.querySelector('.left'), card = getComputedStyle(left.closest('.card')).backgroundColor;
      return { text: ratio(cs.color, cs.backgroundColor), ring: ratio(cs.outlineColor, bg), ringW: parseFloat(cs.outlineWidth), left: ratio(getComputedStyle(left).color, card) };
    });
    assert.ok(m.text >= 4.5, `${scheme} button text ${m.text}`);
    assert.ok(m.ring >= 3 && m.ringW >= 3, `${scheme} focus ring ${m.ring}`);
    assert.ok(m.left >= 4.5, `${scheme} prizes-left text ${m.left}`);
    await context.close();
  }
});

test('start screen shows prizes left from /game/status', { skip }, async () => {
  const { page, context } = await open();
  await page.waitForSelector('[data-left="1"]:not([hidden])');
  assert.equal(await page.locator('[data-left="1"]').textContent(), '150 prizes left');
  assert.equal(await page.locator('[data-left="2"]').textContent(), '3 prizes left');
  assert.equal(await page.locator('[data-left="3"]').textContent(), 'Prizes for this level are all claimed');
  const l1 = flat(await page.locator('.level[data-level="1"]').textContent());
  assert.match(l1, /Warm-up/); assert.match(l1, /Catch 12 gifts in 40 seconds/); assert.match(l1, /₹50 off orders of ₹499\+/);
  assert.ok(await page.locator('[data-play="2"]').isDisabled(), 'level 2 locked until level 1 is cleared');
  await context.close();
});

test('forceWin on level 1: prize card with the exact copy, ticket kept for the claim step, play/clear counted', { skip }, async () => {
  const { page, errors, calls, context } = await open();
  await page.locator('[data-play="1"]').click();
  await page.waitForFunction(() => window.__sleigh.game() && window.__sleigh.game().isRunning());
  await page.evaluate(() => window.__sleigh.forceWin());
  await page.waitForSelector('#screen-win:not([hidden])');
  assert.equal(await page.locator('#prize-title').textContent(), 'You unlocked ₹50 off orders of ₹499+');
  assert.equal(await page.locator('#prize-copy').textContent(), 'Stop here and keep ₹50 off, or play on for more. TADA!');
  assert.equal(flat(await page.locator('#prize-one').textContent()), 'One prize per phone number. The minimum is on your item total after the 10% off. Offer terms');
  assert.equal(await page.locator('#prize-one a').getAttribute('href'), '/policies#santa-terms');
  assert.ok(await page.locator('#prize-amount').isVisible());
  assert.ok(await page.locator('#claim').isVisible());
  assert.equal(await page.locator('#claim').textContent(), 'Claim my prize');
  assert.ok(await page.locator('#next-level').isVisible());
  assert.equal(await page.locator('#next-level').textContent(), 'Play next level');
  const clear = calls.find((c) => c.path === '/game/clear');
  assert.equal(clear.body.token, 'tok-1');
  assert.ok(clear.body.caught >= 10 && clear.body.ms >= 10000, JSON.stringify(clear.body));
  assert.deepEqual(calls.find((c) => c.path === '/game/start').body, { level: 1 });
  const t = await page.evaluate(() => JSON.parse(sessionStorage.getItem('tb_santa_ticket')));
  assert.equal(t.level, 1); assert.equal(t.ticket, 'ticket-1');
  assert.equal(calls.filter((c) => c.path === '/hit').length, 0, 'the game itself sends no /hit');
  // Claim hook: a non-cancelable santa:claim event with the ticket; #claim-slot shown for the phone gate.
  const ev = await page.evaluate(() => new Promise((ok) => {
    document.addEventListener('santa:claim', (e) => ok({ detail: e.detail, cancelable: e.cancelable }), { once: true });
    document.getElementById('claim').click();
  }));
  assert.deepEqual(ev, { detail: { level: 1, ticket: 'ticket-1' }, cancelable: false });
  assert.ok(await page.locator('#claim-slot').evaluate((el) => !el.hidden));
  // Level 2 is now open.
  await page.locator('#next-level').click();
  await page.waitForSelector('#screen-play:not([hidden])');
  assert.deepEqual(errors, []);
  await context.close();
});

test('clear fails with a network error: Try again gets the ticket without replaying', { skip }, async () => {
  let n = 0;
  const { page, context } = await open({ clear: (r) => (++n === 1 ? r.abort() : r.fulfill({ json: { ticket: 'ticket-2' } })) });
  await page.locator('[data-play="1"]').click();
  await page.waitForFunction(() => window.__sleigh.game());
  await page.evaluate(() => window.__sleigh.forceWin());
  await page.waitForSelector('#retry-clear:not([hidden])');
  assert.ok(await page.locator('#claim').isHidden());
  await page.locator('#retry-clear').click();
  await page.waitForSelector('#claim:not([hidden])');
  assert.equal(await page.evaluate(() => JSON.parse(sessionStorage.getItem('tb_santa_ticket')).ticket), 'ticket-2');
  await context.close();
});

test('a sold-out level still plays and says the prizes are all claimed', { skip }, async () => {
  const { page, context } = await open({ status: { open: true, left: { 1: 0, 2: 80, 3: 40 } } });
  await page.waitForSelector('[data-left="1"]:not([hidden])');
  await page.locator('[data-play="1"]').click();
  await page.waitForFunction(() => window.__sleigh.game());
  await page.evaluate(() => window.__sleigh.forceWin());
  await page.waitForSelector('#screen-win:not([hidden])');
  // Cleared, but no prize to claim: no amount badge, no "you unlocked", honest copy, no "tomorrow" (season totals).
  assert.ok(await page.locator('#prize-amount').isHidden(), 'no prize badge');
  assert.equal(await page.locator('#prize-title').textContent(), 'Great flying! TADA!');
  assert.equal(await page.locator('#prize-kicker').textContent(), 'Level 1 cleared');
  assert.equal(await page.locator('#prize-copy').textContent(), 'All ₹50 prizes have been claimed. Your 10% Christmas discount still applies. Level 2 still has prizes.');
  const card = flat(await page.locator('#prize').textContent());
  assert.doesNotMatch(card, /unlocked|tomorrow|keep ₹50|play on for more/i);
  assert.ok(await page.locator('#prize-note').isHidden());
  assert.ok(await page.locator('#prize-one').isHidden());
  assert.ok(await page.locator('#claim').isHidden());
  assert.ok(await page.locator('#next-level').isVisible());
  await context.close();
});

for (const [now, title] of [['2026-12-19T12:00:00%2B05:30', "Santa's sleigh takes off on 20 December"], ['2027-01-01T00:30:00%2B05:30', 'See you next Christmas']]) {
  test(`outside the window (${decodeURIComponent(now).slice(0, 10)}): "${title}" with a shop link`, { skip }, async () => {
    const { page, errors, calls, context } = await open({ now, status: { open: false, left: { 1: 150, 2: 80, 3: 40 } } });
    await page.waitForSelector('#screen-closed:not([hidden])');
    assert.equal(await page.locator('#closed-title').textContent(), title);
    assert.equal(await page.locator('#screen-closed a[href="/"]').textContent(), 'Visit the shop');
    assert.ok(await page.locator('#screen-start').isHidden());
    assert.equal(calls.filter((c) => c.path === '/game/start').length, 0);
    assert.deepEqual(errors, []);
    await context.close();
  });
}

test('every gift image is from xmas-gifts.json', { skip }, async () => {
  const { page, imgs, context } = await open();
  await page.waitForFunction(() => window.__sleigh.giftSrcs().length >= 6);
  await page.locator('[data-play="1"]').click();
  await page.waitForFunction(() => window.__sleigh.game() && window.__sleigh.game().isRunning());
  await page.waitForTimeout(2500);                                     // let a few gifts fly in
  const allowed = new Set(GIFTS.map((g) => '/' + g.img));
  const srcs = await page.evaluate(() => [...window.__sleigh.giftSrcs(), ...[...document.querySelectorAll('#gift-row img')].map((i) => i.src)]);
  assert.ok(srcs.length >= 6);
  for (const s of srcs) assert.ok(allowed.has(new URL(s).pathname), s);
  for (const p of imgs.filter((p) => !p.startsWith('/img/xmas/') && p !== '/favicon.png')) assert.ok(allowed.has(p), `image request ${p}`);
  await context.close();
});

test('exactly one /hit per page load (the visit, land "game"), none on play or clear', { skip }, async () => {
  const { page, calls, context } = await open({ visitor: true });
  await page.waitForFunction(() => window.__sleigh);
  await page.waitForTimeout(300);
  let hits = calls.filter((c) => c.path === '/hit');
  assert.equal(hits.length, 1);
  assert.equal(hits[0].body.land, 'game');
  assert.equal(hits[0].body.src, 'direct');
  await page.locator('[data-play="1"]').click();
  await page.waitForFunction(() => window.__sleigh.game() && window.__sleigh.game().isRunning());
  await page.evaluate(() => window.__sleigh.forceWin());
  await page.waitForSelector('#screen-win:not([hidden])');
  await page.locator('#next-level').click();
  await page.waitForTimeout(300);
  hits = calls.filter((c) => c.path === '/hit');
  assert.equal(hits.length, 1, 'no extra /hit for play or clear');
  await context.close();
});

test('tab left open past 31 Dec 23:59 IST: the next action shows the closed state', { skip }, async () => {
  const { page, calls, context } = await open({ now: '2026-12-31T23:58:00%2B05:30' });
  await page.locator('[data-play="1"]').click();
  await page.waitForFunction(() => window.__sleigh.game());
  await page.evaluate(() => window.__sleigh.forceWin());
  await page.waitForSelector('#claim:not([hidden])');
  await page.evaluate(() => window.__sleigh.setNow('2027-01-01T00:00:30+05:30'));
  await page.locator('#claim').click();                                // Claim → closed
  await page.waitForSelector('#screen-closed:not([hidden])');
  assert.equal(await page.locator('#closed-title').textContent(), 'See you next Christmas');
  assert.ok(await page.locator('#claim-slot').evaluate((el) => el.hidden), 'no claim gate after the end');
  // Play from a fresh load just before the end, then the clock passes the end: Play → closed, no /game/start.
  await page.evaluate(() => sessionStorage.clear());                  // else the unclaimed win comes back on load
  await page.goto(page.url());
  await page.evaluate(() => window.__sleigh.setNow('2026-12-31T23:59:00+05:30'));
  await page.waitForSelector('#screen-start:not([hidden])');
  await page.evaluate(() => window.__sleigh.setNow('2027-01-01T00:00:01+05:30'));
  const starts = calls.filter((c) => c.path === '/game/start').length;
  await page.locator('[data-play="1"]').click();
  await page.waitForSelector('#screen-closed:not([hidden])');
  assert.equal(calls.filter((c) => c.path === '/game/start').length, starts);
  await context.close();
});

test('test hooks are off away from localhost', { skip }, async () => {
  const { context } = await open();
  const page = await context.newPage();
  await page.route('http://tadaboo.test/**', async (r) => {
    const u = new URL(r.request().url());
    const f = path.join(site, u.pathname === '/christmas' ? 'christmas.html' : u.pathname);
    if (!fs.existsSync(f)) return r.fulfill({ status: 404 });
    return r.fulfill({ body: fs.readFileSync(f), contentType: f.endsWith('.js') ? 'text/javascript' : f.endsWith('.css') ? 'text/css' : f.endsWith('.html') ? 'text/html' : undefined });
  });
  await page.goto('http://tadaboo.test/christmas?test=1&now=2027-06-01T12:00:00%2B05:30');
  await page.waitForFunction(() => window.SleighGame);
  assert.equal(await page.evaluate(() => typeof window.__sleigh), 'undefined');
  await context.close();
});

// ---- Task 6: prize claim (grown-up phone gate) ----
const LABEL = 'Grown-ups: enter your mobile to save this prize';
async function winL1(opts = {}) {
  const o = await open(opts);
  await o.page.locator('[data-play="1"]').click();
  await o.page.waitForFunction(() => window.__sleigh.game() && window.__sleigh.game().isRunning());
  await o.page.evaluate(() => window.__sleigh.forceWin());
  await o.page.waitForSelector('#claim:not([hidden])');
  return o;
}
const claims = (calls) => calls.filter((c) => c.path === '/game/claim');

test('claim: grown-up gate, bad number rejected inline, +91 number accepted, code with Copy and Shop now', { skip }, async () => {
  const { page, errors, calls, context } = await winL1();
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: base.replace(/\/$/, '') });
  await page.locator('#claim').click();
  await page.waitForSelector('#gate-phone');
  assert.equal(await page.locator('label[for="gate-phone"]').textContent(), LABEL);
  const attrs = await page.locator('#gate-phone').evaluate((el) => ({ type: el.type, ac: el.autocomplete, im: el.inputMode, focused: document.activeElement === el }));
  assert.deepEqual(attrs, { type: 'tel', ac: 'tel', im: 'numeric', focused: true });
  assert.match(flat(await page.locator('#gate-note').textContent()), /only.*link.*prize.*deleted after 31 Jan 2027/i);
  assert.equal(await page.locator('#gate-err').getAttribute('aria-live'), 'assertive');
  assert.ok(await page.locator('#claim').isHidden(), 'the gate replaces the Claim button');
  // 12345 → inline error, nothing sent.
  await page.locator('#gate-phone').fill('12345');
  await page.locator('#gate-go').click();
  assert.equal(await page.locator('#gate-err').textContent(), 'Please enter an Indian mobile number (10 digits, starting with 6, 7, 8 or 9), like 98765 43210.');
  assert.equal(await page.locator('#gate-phone').getAttribute('aria-invalid'), 'true');
  assert.equal(claims(calls).length, 0);
  // +91 98765 43210 → sent normalised with the ticket.
  await page.locator('#gate-phone').fill('+91 98765 43210');
  await page.locator('#gate-phone').press('Enter');
  await page.waitForSelector('#santa-code');
  assert.deepEqual(claims(calls).map((c) => c.body), [{ ticket: 'ticket-1', phone: '9876543210' }]);
  assert.equal(await page.locator('#santa-code').textContent(), 'SANTA-7KQ2');
  assert.ok(await page.locator('#santa-code').evaluate((el) => document.activeElement === el), 'focus moves to the code');
  assert.match(flat(await page.locator('#claim-slot').textContent()), /₹50 off orders of ₹499\+/);
  assert.equal(await page.locator('#shop-now').getAttribute('href'), '/?santa=1');
  assert.equal(await page.locator('#shop-now').textContent(), 'Shop now');
  await page.locator('#copy-code').click();
  await page.waitForFunction(() => document.getElementById('live').textContent === 'Copied');
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), 'SANTA-7KQ2');
  // Stored for checkout: code, level, amount, min. Never the phone, anywhere.
  assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem('tb-santa'))), { code: 'SANTA-7KQ2', level: 1, amount: 50, min: 499 });
  const dump = await page.evaluate(() => JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage }));
  assert.ok(!/98765|43210/.test(dump), dump);
  assert.equal(await page.evaluate(() => sessionStorage.getItem('tb_santa_ticket')), null, 'ticket used up');
  assert.equal(await page.locator('#claim-msg').textContent(), 'TADA! Your Santa code');
  assert.equal(await page.locator('#prize-copy').textContent(), 'Your prize is saved. Play on just for fun!');
  assert.ok(await page.locator('#prize-one').isVisible(), 'one prize per phone stays visible');
  assert.deepEqual(errors, []);
  await context.close();
});

test('claim fails with 500, then Try again saves the prize without replaying (ticket kept in sessionStorage)', { skip }, async () => {
  let n = 0;
  const { page, calls, context } = await winL1({ size: { width: 320, height: 640 },
    claim: (r) => (++n === 1 ? r.fulfill({ status: 500, json: { success: false, error: 'busy' } }) : r.fulfill({ json: { code: 'SANTA-AB23', level: 1, amount: 50, min: 499 } })) });
  await page.locator('#claim').click();
  await page.locator('#gate-phone').fill('098765-43210');
  await page.locator('#gate-go').click();
  await page.waitForFunction(() => document.getElementById('gate-err').textContent.includes("Couldn't save your prize"));
  assert.equal(await page.locator('#gate-err').textContent(), "Couldn't save your prize. Check your connection and tap Try again.");
  assert.equal(await page.evaluate(() => document.activeElement.id), 'gate-go', 'focus stays on the button, not <body>');
  assert.equal(await page.locator('#gate-go').textContent(), 'Try again');
  assert.equal(await page.evaluate(() => JSON.parse(sessionStorage.getItem('tb_santa_ticket')).ticket), 'ticket-1');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), 0, 'no sideways scroll at 320 px');
  await page.locator('#gate-go').click();
  await page.waitForSelector('#santa-code');
  assert.equal(await page.locator('#santa-code').textContent(), 'SANTA-AB23');
  assert.equal(claims(calls).length, 2);
  assert.ok(claims(calls).every((c) => c.body.ticket === 'ticket-1' && c.body.phone === '9876543210'));
  assert.equal(calls.filter((c) => c.path === '/game/start').length, 1, 'not replayed');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), 0, 'no sideways scroll at 320 px');
  await context.close();
});

test('claim on a network error keeps the ticket too', { skip }, async () => {
  let n = 0;
  const { page, context } = await winL1({ claim: (r) => (++n === 1 ? r.abort() : r.fulfill({ json: { code: 'SANTA-AB23', level: 1, amount: 50, min: 499 } })) });
  await page.locator('#claim').click();
  await page.locator('#gate-phone').fill('9876543210');
  await page.locator('#gate-go').click();
  await page.waitForFunction(() => document.getElementById('gate-err').textContent.includes("Couldn't save your prize"));
  assert.ok(await page.evaluate(() => sessionStorage.getItem('tb_santa_ticket')));
  await page.locator('#gate-go').click();
  await page.waitForSelector('#santa-code');
  await context.close();
});

test('claim 409 sold-out: friendly message, no code, Play next level still offered', { skip }, async () => {
  const { page, context } = await winL1({ claim: (r) => r.fulfill({ status: 409, json: { success: false, error: 'sold-out' } }) });
  await page.locator('#claim').click();
  await page.locator('#gate-phone').fill('9876543210');
  await page.locator('#gate-go').click();
  await page.waitForFunction(() => /claimed/.test(document.getElementById('claim-slot').textContent));
  assert.equal(await page.locator('#claim-slot').textContent(), 'Sorry! All ₹50 prizes for this level have just been claimed. Your 10% Christmas discount still applies. You can still play the next level.');
  assert.ok(await page.locator('#prize-amount').isHidden(), 'no prize badge once sold out');
  assert.doesNotMatch(await page.locator('#prize-title').textContent(), /unlocked/);
  assert.equal(await page.locator('#santa-code').count(), 0);
  assert.equal(await page.evaluate(() => localStorage.getItem('tb-santa')), null);
  assert.ok(await page.locator('#next-level').isVisible());
  await page.locator('#next-level').click();
  await page.waitForSelector('#screen-play:not([hidden])');
  await context.close();
});

test('claim: a number that already has a prize gets its existing code back', { skip }, async () => {
  const { page, context } = await winL1({ claim: (r) => r.fulfill({ json: { code: 'SANTA-XY45', level: 2, amount: 100, min: 799, existing: true } }) });
  await page.locator('#claim').click();
  await page.locator('#gate-phone').fill('98765 43210');
  await page.locator('#gate-go').click();
  await page.waitForSelector('#santa-code');
  assert.equal(flat(await page.locator('#claim-msg').textContent()), 'This number already has a prize: SANTA-XY45');
  assert.match(flat(await page.locator('#claim-slot').textContent()), /₹100 off orders of ₹799\+/);
  assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem('tb-santa'))), { code: 'SANTA-XY45', level: 2, amount: 100, min: 799 });
  await context.close();
});

for (const [status, body, re] of [
  [409, { success: false, error: 'ticket-used' }, /already been saved/],
  [422, { success: false, error: 'ticket' }, /play the level again/],
  [422, { success: false, error: 'phone' }, /Indian mobile number/],
  [403, { success: false, error: 'Origin not allowed' }, /can't be saved/],
]) {
  test(`claim ${status} ${body.error}: friendly message`, { skip }, async () => {
    const { page, errors, context } = await winL1({ claim: (r) => r.fulfill({ status, json: body }) });
    await page.locator('#claim').click();
    await page.locator('#gate-phone').fill('9876543210');
    await page.locator('#gate-go').click();
    await page.waitForFunction((src) => new RegExp(src).test(document.getElementById('claim-slot').textContent), re.source);
    assert.equal(await page.locator('#santa-code').count(), 0);
    assert.deepEqual(errors.filter((e) => !/Failed to load resource/.test(e)), [], 'no page errors (the 4xx itself is logged by the browser)');
    await context.close();
  });
}

test('claim 410: the game has closed', { skip }, async () => {
  const { page, context } = await winL1({ claim: (r) => r.fulfill({ status: 410, json: { success: false, error: 'closed' } }) });
  await page.locator('#claim').click();
  await page.locator('#gate-phone').fill('9876543210');
  await page.locator('#gate-go').click();
  await page.waitForSelector('#screen-closed:not([hidden])');
  await context.close();
});

test('claim: 10 digits not starting 6-9 get the Indian-mobile message, not a digit count', { skip }, async () => {
  const { page, calls, context } = await winL1();
  await page.locator('#claim').click();
  await page.locator('#gate-phone').fill('5876543210');
  await page.locator('#gate-go').click();
  assert.match(await page.locator('#gate-err').textContent(), /starting with 6, 7, 8 or 9/);
  assert.equal(claims(calls).length, 0);
  await context.close();
});

test('claim: lost reply, retry returns existing:true for this win → normal success heading', { skip }, async () => {
  let n = 0;
  const { page, context } = await winL1({ claim: (r) => (++n === 1 ? r.abort() : r.fulfill({ json: { code: 'SANTA-AB23', level: 1, amount: 50, min: 499, existing: true } })) });
  await page.locator('#claim').click();
  await page.locator('#gate-phone').fill('9876543210');
  await page.locator('#gate-go').click();
  await page.waitForFunction(() => /Couldn't save/.test(document.getElementById('gate-err').textContent));
  await page.locator('#gate-go').click();
  await page.waitForSelector('#santa-code');
  assert.equal(await page.locator('#claim-msg').textContent(), 'TADA! Your Santa code');
  assert.equal(await page.evaluate(() => sessionStorage.getItem('tb_santa_ticket')), null);
  await context.close();
});

test('reload after a failed claim: the prize card comes back and the claim succeeds with the same ticket, no replay', { skip }, async () => {
  let n = 0;
  const { page, calls, context } = await winL1({ claim: (r) => (++n === 1 ? r.fulfill({ status: 500, json: {} }) : r.fulfill({ json: { code: 'SANTA-AB23', level: 1, amount: 50, min: 499 } })) });
  await page.locator('#claim').click();
  await page.locator('#gate-phone').fill('9876543210');
  await page.locator('#gate-go').click();
  await page.waitForFunction(() => /Couldn't save/.test(document.getElementById('gate-err').textContent));
  await page.reload();
  await page.waitForSelector('#screen-win:not([hidden])');
  assert.ok(await page.locator('#screen-start').isHidden());
  assert.equal(await page.locator('#prize-title').textContent(), 'You unlocked ₹50 off orders of ₹499+');
  assert.ok(await page.locator('#claim').isVisible());
  await page.locator('#claim').click();
  await page.locator('#gate-phone').fill('9876543210');
  await page.locator('#gate-go').click();
  await page.waitForSelector('#santa-code');
  assert.equal(await page.locator('#santa-code').textContent(), 'SANTA-AB23');
  assert.deepEqual(claims(calls).map((c) => c.body.ticket), ['ticket-1', 'ticket-1']);
  assert.equal(calls.filter((c) => c.path === '/game/start').length, 1, 'one /game/start in all');
  // Claimed: a further reload shows the start screen again.
  await page.reload();
  await page.waitForSelector('#screen-start:not([hidden])');
  await context.close();
});

test('reload with a ticket older than 2 h: start screen, ticket dropped', { skip }, async () => {
  const { page, context } = await open();
  await page.evaluate(() => sessionStorage.setItem('tb_santa_ticket', JSON.stringify({ level: 1, ticket: 'old', at: Date.now() - 2 * 3600e3 - 1000 })));
  await page.reload();
  await page.waitForSelector('#screen-start:not([hidden])');
  assert.ok(await page.locator('#screen-win').isHidden());
  assert.equal(await page.evaluate(() => sessionStorage.getItem('tb_santa_ticket')), null);
  await context.close();
});

// ---- obstacle penalty: a touch costs 1 gift (never below 0, once per touch); Levels 2-3 also cost a life ----
// In the page: a bot chases gifts until `want` are caught, then dives to the floor into the next chimney.
async function penaltyRun(level, { reduced = false, want = 3 } = {}) {
  const { page, context } = await open();
  await page.waitForSelector('[data-play="1"]'); await page.locator('[data-play="1"]').click();
  const out = await page.evaluate(({ level, reduced, want }) => {
    window.__sleigh.game().destroy();
    const base = window.SleighGame.LEVEL_CFG[level];
    const cfg = Object.assign({}, base, { sway: 0, wind: false, seconds: 600, target: 999, minMs: 0, lives: level === 1 ? Infinity : 3 });
    const hits = [];
    let ended = null;
    const g = window.SleighGame.create(document.getElementById('game'), cfg, { seed: 3, manual: true, reduced,
      onCrash: (lives, caught) => hits.push({ lives, caught, t: g.state().t }), onEnd: (r) => { ended = r; } });
    g.start();
    let before = null, fx0 = null, shakeAfter = 0, fxAfter = null;
    for (let i = 0; i < 60 * 60 && !ended && !(before != null && g.state().t > hits[0]?.t + 600); i++) {
      const s = g.state();
      if (before == null && s.caught >= want) before = s.caught;
      if (before == null) {
        let best = null, bd = Infinity;
        for (const gf of s.gifts) { if (gf.x < s.sleigh.x - 12) continue; const d = Math.hypot(gf.x - s.sleigh.x, gf.y - s.sleigh.y); if (d < bd) { bd = d; best = gf; } }
        if (best) g.setTarget(best.y);
      } else g.setTarget(94);
      const n = hits.length;
      g.step(1 / 60);
      if (hits.length > n && !fx0) { const a = g.state(); fx0 = a.fx.find((f) => f.kind === 'minus'); shakeAfter = a.shake; }
    }
    const fin = g.state(); fxAfter = fin.fx.find((f) => f.kind === 'minus') || null;
    g.destroy();
    return { before, hits, fx0, fxAfter, shakeAfter, caught: fin.caught, lives: fin.lives, ended };
  }, { level, reduced, want });
  await context.close();
  return out;
}

for (const level of [1, 2, 3]) {
  test(`level ${level}: touching an obstacle costs exactly 1 gift${level === 1 ? ' and never ends the run (lives stay unlimited)' : ' and 1 life'}`, { skip }, async () => {
    const r = await penaltyRun(level);
    assert.ok(r.before >= 3 && r.hits.length >= 1, JSON.stringify(r));
    assert.equal(r.hits[0].caught, r.before - 1, 'net count drops by 1');
    if (level === 1) { assert.equal(r.lives, Infinity, 'unlimited lives'); assert.equal(r.ended, null, 'run still going'); }
    else assert.equal(r.hits[0].lives, 2, 'one life lost');
    // grace window: at most one touch per 1.5 s, so the next hit (if any) is at least 1.5 s later
    for (let i = 1; i < r.hits.length; i++) assert.ok(r.hits[i].t - r.hits[i - 1].t >= 1500, 'invulnerability between touches');
  });
}

// On a phone the stage is narrow, so the sleigh takes longer than the 1.5 s grace to pass a chimney's roof: the same
// obstacle must still cost at most 1 gift (and 1 life), however long the sleigh stays on it.
test('375 px, sleigh held low: each obstacle costs at most 1 gift and 1 life', { skip }, async () => {
  const { page, context } = await open({ size: { width: 375, height: 812 } });
  await page.waitForSelector('[data-play="1"]'); await page.locator('[data-play="1"]').click();
  const out = await page.evaluate(() => {
    window.__sleigh.game().destroy();
    const res = [];
    for (const level of [1, 2, 3]) {
      for (let seed = 1; seed <= 8; seed++) {
        const base = window.SleighGame.LEVEL_CFG[level];
        const cfg = Object.assign({}, base, { lives: Infinity, wind: false, seconds: 50, target: 999 });
        const per = new Map();
        let crashes = 0, g = null;
        g = window.SleighGame.create(document.getElementById('game'), cfg, { seed, manual: true, onCrash: () => {
          crashes++;
          // The obstacle that just hit is the one now marked hit and not yet counted; none means one hit twice.
          const fresh = g.state().obstacles.filter((o) => o.hit && !per.has(o.id));
          if (fresh.length !== 1) per.set('again' + crashes, 2);
          else per.set(fresh[0].id, 1);
        } });
        g.start(); g.setTarget(93);
        for (let i = 0; i < 60 * 50; i++) g.step(1 / 60);
        const st = g.state();
        g.destroy();
        res.push({ level, seed, crashes, most: Math.max(0, ...per.values()), ids: per.size, W: st.W });
      }
    }
    return res;
  });
  assert.ok(out[0].W < 100, `phone stage is narrow (W ${out[0].W})`);
  assert.ok(out.some((r) => r.crashes > 0), 'the low sleigh does hit things');
  for (const r of out) {
    assert.ok(r.most <= 1, `L${r.level} seed ${r.seed}: one obstacle hit ${r.most} times (${r.crashes} hits from ${r.ids} obstacles)`);
  }
  await context.close();
});

test('level 2/3: losing all 3 lives ends the run with reason crash', { skip }, async () => {
  const r = await penaltyRun(2, { want: 0 });          // dive straight away; keep the run going until it ends
  assert.ok(r.hits.length >= 1);
  const { page, context } = await open();
  await page.waitForSelector('[data-play="1"]'); await page.locator('[data-play="1"]').click();
  const end = await page.evaluate(() => {
    window.__sleigh.game().destroy();
    let res = null; const hits = [];
    const g = window.SleighGame.create(document.getElementById('game'), window.SleighGame.LEVEL_CFG[3], { seed: 5, manual: true, onEnd: (x) => { res = x; }, onCrash: (l) => hits.push(l) });
    g.start(); g.setTarget(94);
    for (let i = 0; i < 60 * 60 && !res; i++) g.step(1 / 60);
    return { res, hits };
  });
  assert.equal(end.res.reason, 'crash'); assert.deepEqual(end.hits, [2, 1, 0]); assert.equal(end.res.won, false);
  await context.close();
});

test('the count never goes below 0 and a win needs the net count', { skip }, async () => {
  const { page, context } = await open();
  await page.waitForSelector('[data-play="1"]'); await page.locator('[data-play="1"]').click();
  const r = await page.evaluate(() => {
    window.__sleigh.game().destroy();
    const cfg = Object.assign({}, window.SleighGame.LEVEL_CFG[1], { spawnMs: 1e7, lives: Infinity, obstacleMs: 600 });
    const hits = [], kinds = new Set(); let g = null;
    g = window.SleighGame.create(document.getElementById('game'), cfg, { seed: 2, manual: true, onCrash: (l, c, lost) => {
      hits.push(c); for (const f of g.state().fx) kinds.add(f.kind); if (lost) kinds.add('lost'); } });
    g.start(); g.setTarget(94);
    for (let i = 0; i < 60 * 40; i++) g.step(1 / 60);
    return { hits, caught: g.state().caught, kinds: [...kinds] };
  });
  assert.ok(r.hits.length >= 2, 'several touches with no gifts');
  assert.ok(r.hits.every((c) => c === 0) && r.caught === 0);
  assert.deepEqual(r.kinds.sort(), ['bump'], 'at 0 gifts a touch shows "Bump!", never "−1", and loses nothing');
  await context.close();
});

test('hit feedback: floating "-1" and shake normally; with reduced motion it stays put, no shake', { skip }, async () => {
  const motion = await penaltyRun(2);
  const calm = await penaltyRun(2, { reduced: true });
  assert.ok(motion.fx0 && calm.fx0, 'a -1 effect appears near the sleigh in both modes');
  assert.ok(motion.shakeAfter > 0, 'shake with motion'); assert.equal(calm.shakeAfter, 0, 'no shake when reduced');
  assert.ok(motion.fxAfter === null || motion.fxAfter.y < motion.fx0.y, 'floats up with motion');
  assert.equal(calm.fxAfter === null ? calm.fx0.y : calm.fxAfter.y, calm.fx0.y, 'does not float when reduced');
});

for (const reduced of [false, true]) {
  test(`page hit: heart lost and HUD count updated; HUD "hit" animation ${reduced ? 'off' : 'on'} (reduced motion ${reduced})`, { skip }, async () => {
    const { page, context } = await open({ reduced });
    await page.evaluate(() => { localStorage.setItem('tb_santa_progress', '2'); });
    await page.reload();
    await page.waitForSelector('[data-left="1"]:not([hidden])');
    await page.locator('[data-play="2"]').click();
    await page.waitForFunction(() => window.__sleigh.game() && window.__sleigh.game().isRunning());
    await page.evaluate(() => window.__sleigh.game().setTarget(94));
    await page.waitForSelector('#hud-lives .heart.lost', { timeout: 20000 });
    assert.equal(await page.locator('.pill-gifts.hit').count(), reduced ? 0 : 1);
    assert.match(await page.locator('#live').textContent(), /^Bump!/);
    await context.close();
  });
}

test('rules copy tells players a bump costs a gift (all levels) and a life (Levels 2-3)', { skip }, async () => {
  const { page, context } = await open();
  await page.waitForSelector('[data-play="1"]');
  assert.match(flat(await page.locator('.how').textContent()), /costs you 1 gift \(and 1 life in Levels 2 and 3\)/);
  const levels = flat(await page.locator('#levels').textContent());
  assert.match(levels, /bump costs a gift\./); assert.match(levels, /costs a gift and a life/);
  await context.close();
});

// ---- fix wave 2: honest prize card, terms, share, small design fixes ----
for (const [name, opts, re] of [
  ['run did not count (422)', { clear: (r) => r.fulfill({ status: 422, json: { success: false, error: 'not-cleared' } }) }, /didn't count, so there's no prize this time/],
  ['server down (500)', { clear: (r) => r.fulfill({ status: 500, json: {} }) }, /Tap Try again/],
]) {
  test(`cleared but ${name}: no prize badge, no "you unlocked"`, { skip }, async () => {
    const { page, context } = await open(opts);
    await page.locator('[data-play="1"]').click();
    await page.waitForFunction(() => window.__sleigh.game() && window.__sleigh.game().isRunning());
    await page.evaluate(() => window.__sleigh.forceWin());
    await page.waitForSelector('#screen-win:not([hidden])');
    assert.ok(await page.locator('#prize-amount').isHidden());
    assert.equal(await page.locator('#prize-title').textContent(), 'Nice flying!');
    assert.ok(await page.locator('#prize-copy').isHidden());
    assert.match(await page.locator('#prize-note').textContent(), re);
    assert.doesNotMatch(flat(await page.locator('#prize').textContent()), /unlocked|keep ₹50/);
    await context.close();
  });
}

test('claim 429 too-many: plain message, no code, prize badge gone', { skip }, async () => {
  const { page, context } = await winL1({ claim: (r) => r.fulfill({ status: 429, json: { success: false, error: 'too-many' } }) });
  await page.locator('#claim').click();
  await page.locator('#gate-phone').fill('9876543210');
  await page.locator('#gate-go').click();
  await page.waitForSelector('#claim-msg');
  assert.match(await page.locator('#claim-msg').textContent(), /Lots of prizes have been saved from this internet connection today/);
  assert.equal(await page.locator('#santa-code').count(), 0);
  assert.ok(await page.locator('#prize-amount').isHidden());
  await context.close();
});

test('won card: minimum after the 10%, 11:59 pm deadline, terms link; gate privacy link; start screen terms', { skip }, async () => {
  const { page, context } = await winL1();
  assert.match(flat(await page.locator('.how').textContent()), /minimums are on your item total after the 10% Christmas discount.*Lost your code\? Clear any level again and enter the same mobile number/);
  assert.equal(await page.locator('.how a').getAttribute('href'), '/policies#santa-terms');
  await page.locator('#claim').click();
  assert.equal(await page.locator('#gate-note a').getAttribute('href'), '/policies#christmas-game');
  await page.locator('#gate-phone').fill('9876543210');
  await page.locator('#gate-go').click();
  await page.waitForSelector('#santa-code');
  assert.equal(flat(await page.locator('.won-terms').textContent()), '₹50 off orders of ₹499+ (item total after the 10% off). Use it at checkout with the same mobile number by 11:59 pm on 31 December. Offer terms');
  assert.equal(await page.locator('.won-terms a').getAttribute('href'), '/policies#santa-terms');
  await context.close();
});

test('policies page has the Santa offer terms block with its anchor', { skip }, async () => {
  const html = fs.readFileSync(path.join(site, 'policies.html'), 'utf8');
  const m = /<section id="santa-terms">([\s\S]*?)<\/section>/.exec(html);
  assert.ok(m, 'section #santa-terms');
  const t = flat(m[1].replace(/<[^>]+>/g, ' '));
  for (const re of [/one Santa code per mobile number/i, /single use/i, /one code per order/i, /delivery address/i, /after the Christmas 10%/i,
    /11:59 pm.*31 December 2026/i, /while prizes last/i, /released each day/i, /carry over/i, /next day, until 31 December/i, /Chocolate Bar Squishy/, /Dumpling/, /7 Pcs Aesthetic/]) assert.match(t, re);
  assert.match(html, /href="#santa-terms"/, 'in the page contents');
  assert.match(html, /Last updated: 18 December 2026/);
});

test('Share the game: shares the page link only (navigator.share), else copies it', { skip }, async () => {
  const { page, context } = await open();
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: base.replace(/\/$/, '') });
  await page.waitForSelector('[data-share]');
  await page.evaluate(() => { window.__shared = []; navigator.share = (d) => { window.__shared.push(d); return Promise.resolve(); }; });
  await page.locator('.share-row [data-share]').click();
  assert.deepEqual(await page.evaluate(() => window.__shared), [{ title: "Santa's Sleigh Run · TadaBoo", url: 'https://www.tadaboo.com/christmas' }]);
  await page.evaluate(() => { navigator.share = undefined; });
  await page.locator('.share-row [data-share]').click();
  await page.waitForFunction(() => document.querySelector('.share-row [data-share]').textContent === 'Link copied!');
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), 'https://www.tadaboo.com/christmas');
  const h = await page.locator('.share-row [data-share]').evaluate((el) => el.getBoundingClientRect().height);
  assert.ok(h >= 44, `tap height ${h}`);
  // Also on the lose card.
  await page.locator('[data-play="1"]').click();
  await page.waitForFunction(() => window.__sleigh.game() && window.__sleigh.game().isRunning());
  const st = await page.evaluate(() => { const g = window.__sleigh.game(); g.setTarget(6); for (let i = 0; i < 2000 && !g.state().over; i++) g.step(0.05); return g.state(); });
  assert.ok(st.over && !st.won, JSON.stringify({ over: st.over, won: st.won, caught: st.caught }));
  await page.waitForSelector('#screen-lose:not([hidden]) [data-share]');
  await context.close();
});

test('Christmas link preview: og:image and twitter:image point at a 1200x630 JPG that exists', { skip }, async () => {
  const html = fs.readFileSync(path.join(site, 'christmas.html'), 'utf8');
  assert.match(html, /<meta property="og:image" content="https:\/\/www\.tadaboo\.com\/img\/og-christmas\.jpg">/);
  assert.match(html, /<meta name="twitter:image" content="https:\/\/www\.tadaboo\.com\/img\/og-christmas\.jpg">/);
  assert.match(html, /<meta name="twitter:card" content="summary_large_image">/);
  const buf = fs.readFileSync(path.join(site, 'img', 'og-christmas.jpg'));
  assert.equal(buf.readUInt16BE(0), 0xFFD8, 'JPEG');
  let i = 2, size = null;                                     // find the SOF0/SOF2 frame header
  while (i < buf.length) { const mk = buf.readUInt16BE(i), len = buf.readUInt16BE(i + 2); if (mk === 0xFFC0 || mk === 0xFFC2) { size = [buf.readUInt16BE(i + 7), buf.readUInt16BE(i + 5)]; break; } i += 2 + len; }
  assert.deepEqual(size, [1200, 630]);
  assert.ok(buf.length < 300 * 1024, `${buf.length} bytes`);
});

test('design fixes: TADA! fits a 320 px stage; lost hearts are outlined in the muted colour', { skip }, async () => {
  const { page, context } = await open({ size: { width: 320, height: 640 } });
  await page.evaluate(() => localStorage.setItem('tb_santa_progress', '1'));
  await page.reload();
  await page.locator('[data-play="2"]').click();
  await page.waitForFunction(() => window.__sleigh.game() && window.__sleigh.game().isRunning());
  await page.evaluate(() => { document.getElementById('tada').hidden = false; });
  const fit = await page.evaluate(() => ({ t: document.querySelector('.tada-big').getBoundingClientRect().width, s: document.getElementById('stage').getBoundingClientRect().width }));
  assert.ok(fit.t <= fit.s - 16, JSON.stringify(fit));
  await page.evaluate(() => { document.getElementById('tada').hidden = true; window.__sleigh.game().setTarget(94); });
  await page.waitForSelector('#hud-lives .heart.lost', { timeout: 20000 });
  const st = await page.locator('#hud-lives .heart.lost').first().evaluate((el) => { const c = getComputedStyle(el); return { fill: c.fill, stroke: c.stroke }; });
  assert.equal(st.fill, 'none');
  assert.equal(st.stroke, 'rgb(107, 110, 138)');
  await context.close();
});

// ---- prize pacing: prizes released per IST day ----
test('paced: start screen says "left today"; a level out for today says more come tomorrow', { skip }, async () => {
  const { page, context } = await open({ status: { open: true, left: { 1: 12, 2: 0, 3: 0 }, season: { 1: 140, 2: 60, 3: 0 }, lastDay: false } });
  await page.waitForSelector('[data-left="1"]:not([hidden])');
  assert.equal(await page.locator('[data-left="1"]').textContent(), '12 prizes left today');
  assert.equal(await page.locator('[data-left="2"]').textContent(), "Today's prizes are all claimed. More tomorrow!");
  assert.equal(await page.locator('[data-left="3"]').textContent(), 'Prizes for this level are all claimed', 'season gone: no "tomorrow"');
  await context.close();
});

test('paced: cleared when today\'s prizes are gone → come back tomorrow (not on the last day)', { skip }, async () => {
  const { page, context } = await open({ status: { open: true, left: { 1: 0, 2: 5, 3: 2 }, season: { 1: 100, 2: 60, 3: 30 }, lastDay: false } });
  await page.waitForSelector('[data-left="1"]:not([hidden])');
  await page.locator('[data-play="1"]').click();
  await page.waitForFunction(() => window.__sleigh.game());
  await page.evaluate(() => window.__sleigh.forceWin());
  await page.waitForSelector('#screen-win:not([hidden])');
  assert.ok(await page.locator('#prize-amount').isHidden());
  assert.ok(await page.locator('#claim').isHidden());
  assert.equal(await page.locator('#prize-copy').textContent(), "Today's ₹50 prizes are all claimed. New prizes come every day, so come back tomorrow! Your 10% Christmas discount still applies. Level 2 still has prizes today.");
  await context.close();
  const last = await open({ now: '2026-12-31T12:00:00%2B05:30', status: { open: true, left: { 1: 0, 2: 5, 3: 2 }, season: { 1: 0, 2: 5, 3: 2 }, lastDay: true } });
  await last.page.waitForSelector('[data-left="1"]:not([hidden])');
  assert.equal(await last.page.locator('[data-left="2"]').textContent(), '5 prizes left', 'last day: no "today"');
  await last.page.locator('[data-play="1"]').click();
  await last.page.waitForFunction(() => window.__sleigh.game());
  await last.page.evaluate(() => window.__sleigh.forceWin());
  await last.page.waitForSelector('#screen-win:not([hidden])');
  const copy = await last.page.locator('#prize-copy').textContent();
  assert.match(copy, /^All ₹50 prizes have been claimed/); assert.doesNotMatch(copy, /tomorrow/);
  await last.context.close();
});

test('paced: claim 409 sold-out with today: true → come back tomorrow', { skip }, async () => {
  const { page, context } = await winL1({ claim: (r) => r.fulfill({ status: 409, json: { success: false, error: 'sold-out', today: true } }) });
  await page.locator('#claim').click();
  await page.locator('#gate-phone').fill('9876543210');
  await page.locator('#gate-go').click();
  await page.waitForSelector('#claim-msg');
  assert.equal(await page.locator('#claim-msg').textContent(), "Sorry! Today's ₹50 prizes are all claimed. New prizes come every day, so come back tomorrow! Your 10% Christmas discount still applies. You can still play the next level.");
  await context.close();
});

// ---- re-review N1: a cached "0 left" from an earlier IST day never hides the claim ----
for (const refresh of ['fresh', 'fails']) {
  test(`0 left on 22 Dec, clock moves to 23 Dec, L3 cleared → claim form shown (status re-read ${refresh})`, { skip }, async () => {
    let n = 0;
    const { page, calls, context } = await open({ now: '2026-12-22T23:59:00%2B05:30' });
    await page.unroute(WORKER + '/**');
    await page.route(WORKER + '/**', async (r) => {
      const u = new URL(r.request().url()).pathname, body = r.request().postData();
      calls.push({ path: u, body: body ? JSON.parse(body) : null });
      if (u === '/game/status') {
        if (++n === 1) return r.fulfill({ json: { open: true, left: { 1: 5, 2: 3, 3: 0 }, season: { 1: 100, 2: 50, 3: 20 }, lastDay: false } });
        return refresh === 'fresh' ? r.fulfill({ json: { open: true, left: { 1: 9, 2: 6, 3: 3 }, season: { 1: 100, 2: 50, 3: 20 }, lastDay: false } }) : r.abort();
      }
      if (u === '/game/start') return r.fulfill({ json: { token: 'tok-1' } });
      if (u === '/game/clear') return r.fulfill({ json: { ticket: 'ticket-1' } });
      return r.fulfill({ status: 204 });
    });
    await page.evaluate(() => localStorage.setItem('tb_santa_progress', '2'));
    await page.reload();
    await page.waitForSelector('[data-left="3"]:not([hidden])');
    assert.match(await page.locator('[data-left="3"]').textContent(), /Today's prizes are all claimed/);
    await page.evaluate(() => window.__sleigh.setNow('2026-12-23T00:01:00+05:30'));
    await page.locator('[data-play="3"]').click();
    await page.waitForFunction(() => window.__sleigh.game() && window.__sleigh.game().isRunning());
    assert.ok(calls.filter((c) => c.path === '/game/status').length >= 2, 'status re-read when a run starts');
    await page.evaluate(() => window.__sleigh.forceWin());
    await page.waitForSelector('#screen-win:not([hidden])');
    assert.ok(await page.locator('#claim').isVisible(), 'claim offered');
    assert.ok(await page.locator('#prize-amount').isVisible());
    await context.close();
  });
}

test('IP-cap message on 31 Dec does not say tomorrow', { skip }, async () => {
  const { page, context } = await winL1({ now: '2026-12-31T20:00:00%2B05:30', claim: (r) => r.fulfill({ status: 429, json: { success: false, error: 'too-many' } }) });
  await page.locator('#claim').click();
  await page.locator('#gate-phone').fill('9876543210');
  await page.locator('#gate-go').click();
  await page.waitForSelector('#claim-msg');
  const t = await page.locator('#claim-msg').textContent();
  assert.match(t, /Lots of prizes have been saved from this internet connection today/);
  assert.doesNotMatch(t, /tomorrow/);
  await context.close();
});
