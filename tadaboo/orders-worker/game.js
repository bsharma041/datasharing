// Santa's Sleigh Run: game and coupon routes of the order inbox (imported by worker.js).
//
//   GET  /game/status                public → { open, left: { 1, 2, 3 }, season: { 1, 2, 3 }, lastDay } (left = prizes
//                                    left today: each level's season budget is released evenly per IST day, unused
//                                    ones roll over: SantaRules.prizesLeft; season = left for the whole sale)
//   POST /game/start   { level }     public → { token }: signed { level, t, n }. No KV write.
//   POST /game/clear   { token, caught, ms }  public → { ticket } if the level was plausibly cleared:
//                                    ms ≥ MIN_MS and at least MIN_MS passed on this clock since start, caught ≥ TARGET,
//                                    token at most TOKEN_MIN old. Else 422 not-cleared. No KV write. The ticket keeps the
//                                    run token's nonce, so one run gives at most one code however often it is cleared.
//   POST /game/claim   { ticket, phone }  public → { code, level, amount, min } (existing: true if that phone already
//                                    has a code, whatever level); 409 sold-out (today: true if more are released
//                                    tomorrow); 409 ticket-used (each ticket gives one
//                                    code: tk:<nonce> → phone hash, kept 2 h; a spent ticket only answers for its own
//                                    number); 429 too-many after CLAIMS_PER_IP new codes per IP per IST day
//                                    (rlcl:<ip hmac>:<day>, 36 h); 410 closed. 5 KV writes on a new code.
//   POST /game/check   { code, phone }    public → { ok: true, level, amount, min } | { ok: false, reason }
//                                    (unknown | phone | used | expired). Failures other than expired count per IP per
//                                    hour (rlg:<ip>:<hour>); after CHECK_FAILS → 429. A successful check writes nothing.
//   POST /game/coupons/<CODE>/use { orderId }  owner → marks the code used on that order (WhatsApp orders); already used
//                                    on that order → 200 { already: true, changed: false }, no write
//   POST /game/coupons/<CODE>/release { orderId? } owner → back to issued (order and address cleared); with orderId only if
//                                    that order holds the code; already issued on no order → 200 { already: true }, no write
//   GET  /game/stats                           owner → { issued: { 1, 2, 3 }, reserved, used, left: { today, season } }
//
// /order with `fields.coupon` (the line "Santa code: SANTA-XXXX −₹N") calls couponForOrder, then reserveCoupon;
// setStatus calls couponOnStatus (won → used, rejected → issued again); so does a buyer cancel (/order/cancel).
// Minimum and 25% ceiling use the shop's own prices (prices.js, shared with priceCheck).
//
// KV: coupon:<CODE> { ph, level, amount, min, status: issued|reserved|used, at, order?, addr? } (metadata
// { level, status } for /game/stats), cph:<phone hmac> → code, caddr:<address hmac> → code, budget:<level> → count
// (read-then-write: a small overrun under load is accepted). All kept until 31 Jan 2027 (expirationTtl).
// Privacy: the phone is stored only as HMAC-SHA256(GAME_SECRET, "ph:" + 10 digits), the address only as
// HMAC-SHA256(GAME_SECRET, "addr:" + PIN + "|" + address in lower case, any script, punctuation squeezed out).
// Tokens and tickets are signed with the same secret under their own prefixes ("run." / "ticket.").
// Without secret GAME_SECRET every /game route answers 503 and /order refuses a coupon (orders without one are unchanged).
import '../website/santa-rules.js';
import { shopPrices } from './prices.js';

const R = globalThis.SantaRules;
const LEVEL = Object.fromEntries(R.LEVELS.map((l) => [l.level, l]));
// 1, 2 or 3 as a number only (never a key like __proto__ or constructor).
const levelOf = (x) => (Number.isInteger(x) && Object.hasOwn(LEVEL, x) ? LEVEL[x] : null);
const MIN_MS = { 1: 11000, 2: 14500, 3: 19500 }, TARGET = { 1: 12, 2: 18, 3: 25 };
const TOKEN_MIN = 30, TICKET_HOURS = 2, CHECK_FAILS = 20, CLAIMS_PER_IP = 5;
const KEEP_UNTIL = Date.parse('2027-01-31T23:59:59+05:30');
const keep = (extra = {}) => ({ ...extra, expirationTtl: Math.max(60, Math.floor((KEEP_UNTIL - Date.now()) / 1000)) });
const ORDER_ID = /^TB-\d{6}-[A-Z0-9]{4}$/;

const json = (body, status = 200, headers = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8', ...headers } });
const isObj = (x) => !!x && typeof x === 'object' && !Array.isArray(x);

// ---- crypto ----
const enc = new TextEncoder();
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
async function mac(secret, msg) {
  const k = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(await crypto.subtle.sign('HMAC', k, enc.encode(msg)));
}
// Constant-time compare (same as worker.js sameSecret).
const same = (a, b) => {
  if (typeof a !== 'string' || typeof b !== 'string' || !b || a.length !== b.length) return false;
  let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i); return d === 0;
};
const b64u = (s) => btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64u = (s) => atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4));
async function sign(env, kind, obj) {
  const p = b64u(JSON.stringify(obj));
  return `${p}.${await mac(env.GAME_SECRET, `${kind}.${p}`)}`;
}
async function verify(env, kind, s) {
  if (typeof s !== 'string' || s.length > 400) return null;
  const [p, sig, more] = s.split('.');
  if (more !== undefined || !p || !/^[0-9a-f]{64}$/.test(sig || '')) return null;
  if (!same(await mac(env.GAME_SECRET, `${kind}.${p}`), sig)) return null;
  try { const o = JSON.parse(unb64u(p)); return isObj(o) && levelOf(o.level) && Number.isFinite(o.t) && typeof o.n === 'string' && /^[0-9a-f-]{36}$/.test(o.n) ? o : null; } catch { return null; }
}
const phoneHash = (env, phone) => mac(env.GAME_SECRET, `ph:${phone}`);
const addrHash = (env, pin, address) => mac(env.GAME_SECRET,
  `addr:${String(pin || '').replace(/\D/g, '')}|${String(address || '').normalize('NFC').toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ').trim()}`);

// ---- window, codes ----
const today = () => R.istDay(Date.now());
const isOpen = () => R.inWindow(today());
function newCode() {
  const A = R.ALPHABET, out = [];
  while (out.length < 4) {
    const b = crypto.getRandomValues(new Uint8Array(8));
    for (const x of b) if (x < 248 && out.length < 4) out.push(A[x % 31]);     // 248 = 8 × 31: no bias
  }
  return `SANTA-${out.join('')}`;
}
const meta = (rec) => ({ metadata: { level: rec.level, status: rec.status } });
const putCoupon = (env, code, rec) => env.ORDERS.put(`coupon:${code}`, JSON.stringify(rec), keep(meta(rec)));

// ---- the site's prices (stock.json + prices.json), cached in this isolate for 10 minutes ----
const SITE = 'https://www.tadaboo.com', SHOP_MS = 10 * 60e3, STALE_MS = 60 * 60e3;
let shopCache = null;
export function _resetGameCache() { shopCache = null; }
async function siteJson(f) {
  const r = await fetch(`${SITE}/${f}`, { cf: { cacheTtl: 0 }, signal: AbortSignal.timeout(8000) });
  if (!r.ok) throw new Error(`${f}: HTTP ${r.status}`);
  const j = await r.json();
  if (!isObj(j)) throw new Error(`${f}: not an object`);
  return j;
}
// { cat, stock } or null if the site can't be read (a copy up to an hour old is used then).
async function getShop() {
  if (shopCache && Date.now() - shopCache.at < SHOP_MS) return shopCache;
  try {
    const [cat, stock] = await Promise.all([siteJson('prices.json'), siteJson('stock.json')]);
    shopCache = { at: Date.now(), cat, stock };
    return shopCache;
  } catch {
    return shopCache && Date.now() - shopCache.at < STALE_MS ? shopCache : null;
  }
}
function orderLines(code) {
  const out = [];
  for (const l of (String(code || '').split('|')[2] || '').split(',')) {
    const p = l.split(':'), qty = Number(p[2]), price = Number(p[4]);
    if (p.length !== 5 || !/^[bi]$/.test(p[0]) || !p[1] || !Number.isInteger(qty) || qty < 1 || !(price >= 0)) return null;
    out.push({ kind: p[0], ref: p[1], qty, price });
  }
  return out.length ? out : null;
}

// ---- checks shared by /game/check and /order ----
async function lookup(env, codeIn, phoneIn, orderId) {
  if (!isOpen()) return { reason: 'expired' };
  const code = R.normCode(codeIn);
  if (!code) return { reason: 'unknown' };
  const rec = await env.ORDERS.get(`coupon:${code}`, 'json');
  if (!isObj(rec)) return { reason: 'unknown' };
  const phone = R.normPhone(phoneIn);
  if (!phone || !same(await phoneHash(env, phone), rec.ph)) return { reason: 'phone' };
  // Reserved by this same order (its earlier attempt): still fine.
  if (rec.status !== 'issued' && !(orderId && rec.status === 'reserved' && rec.order === orderId)) return { reason: 'used' };
  return { code, rec };
}

// /order: is this Santa code good for this order? { ok, code, amount, rec, addr } or { ok: false, reason, short? }.
export async function couponForOrder(env, fields) {
  if (!env.GAME_SECRET) return { ok: false, reason: 'off' };
  const line = R.parseCouponLine(fields.coupon);
  if (!line) return { ok: false, reason: 'unknown' };
  const lk = await lookup(env, line.code, fields.phone, fields.order_id);
  if (lk.reason) return { ok: false, reason: lk.reason };
  const { code, rec } = lk;
  if (line.amount !== rec.amount) return { ok: false, reason: 'amount' };
  const lines = orderLines(fields.order_code);
  if (!lines) return { ok: false, reason: 'order' };
  const shop = await getShop();
  if (!shop) return { ok: false, reason: 'busy' };
  // Eligible total: each line at the lower of what the buyer's page says and the lowest price the shop charges today
  // (prices.js floor, the same rule as priceCheck), so a price edited upwards can't reach a minimum. Unknown items
  // count nothing. Excluded items are left out by eligibleTotal.
  // Ceiling: discounts count from the price before any occasion offer (a Stockroom sale price, else the list or
  // fixed catalogue price), so the owner's own markdowns don't use up the 25%.
  const price = shopPrices(shop.cat, shop.stock, today());
  let listTotal = 0, paid = 0;
  const priced = lines.map((l) => {
    const p = price(l.kind, l.ref);
    paid += l.qty * l.price;
    listTotal += l.qty * (p ? Math.max(p.pre, l.price) : l.price);
    return { kind: l.kind === 'b' ? 'bag' : 'item', ref: l.ref, qty: l.qty, price: p ? Math.min(p.floor, l.price) : 0 };
  });
  const g = R.gameAmount(rec.level, R.eligibleTotal(priced), listTotal, paid);
  if (g.short > 0) return { ok: false, reason: 'short', short: g.short };
  if (g.amount !== rec.amount) return { ok: false, reason: 'ceiling' };       // 25% safety ceiling: should never happen
  const addr = await addrHash(env, fields.pincode, fields.address);
  const other = await env.ORDERS.get(`caddr:${addr}`);
  if (other && other !== code) {
    const o = await env.ORDERS.get(`coupon:${other}`, 'json');
    if (isObj(o) && o.addr === addr && (o.status === 'reserved' || o.status === 'used')) return { ok: false, reason: 'address' };
  }
  return { ok: true, code, amount: rec.amount, rec, addr };
}
export async function reserveCoupon(env, c, orderId) {
  const { order: _o, addr: _a, ...rec } = c.rec;
  await putCoupon(env, c.code, { ...rec, status: 'reserved', order: orderId, addr: c.addr });
  await env.ORDERS.put(`caddr:${c.addr}`, c.code, keep());
}
async function release(env, code, rec) {
  const { order: _o, addr, ...rest } = rec;
  await putCoupon(env, code, { ...rest, status: 'issued' });
  if (addr && (await env.ORDERS.get(`caddr:${addr}`)) === code) await env.ORDERS.delete(`caddr:${addr}`);
}

// setStatus: the owner confirmed (won → used) or turned down (rejected → issued again) an order carrying a code.
export async function couponOnStatus(env, order, status) {
  const line = R.parseCouponLine(order?.fields?.coupon);
  if (!line) return;
  const rec = await env.ORDERS.get(`coupon:${line.code}`, 'json');
  if (!isObj(rec) || rec.order !== order.id) return;                     // not (or no longer) this order's code
  if (status === 'won' && rec.status !== 'used') await putCoupon(env, line.code, { ...rec, status: 'used' });
  else if (status === 'new' && rec.status === 'used') await putCoupon(env, line.code, { ...rec, status: 'reserved' });
  else if (status === 'rejected') await release(env, line.code, rec);
}

// ---- routes ----
async function readJson(req, max = 2000) {
  const text = await req.text();
  if (text.length > max) return null;
  try { const b = JSON.parse(text); return isObj(b) ? b : null; } catch { return null; }
}

// Prizes left per level: today (the paced allowance so far minus the season counter) and for the season.
async function prizesLeft(env) {
  const day = today(), used = await Promise.all(R.LEVELS.map((l) => env.ORDERS.get(`budget:${l.level}`)));
  const out = { today: {}, season: {}, lastDay: day >= R.WINDOW.to };
  R.LEVELS.forEach((l, i) => { const p = R.prizesLeft(l.level, day, used[i]); out.today[l.level] = p.today; out.season[l.level] = p.season; });
  return out;
}

async function status(env, h) {
  const p = await prizesLeft(env);
  return json({ open: isOpen(), left: p.today, season: p.season, lastDay: p.lastDay }, 200, h);
}

async function start(req, env, h) {
  if (!isOpen()) return json({ success: false, error: 'closed' }, 410, h);
  const b = await readJson(req);
  if (!levelOf(b?.level)) return json({ success: false, error: 'level' }, 422, h);
  return json({ token: await sign(env, 'run', { level: b.level, t: Date.now(), n: crypto.randomUUID() }) }, 200, h);
}

async function clear(req, env, h) {
  const b = await readJson(req);
  const tok = await verify(env, 'run', b?.token);
  const no = () => json({ success: false, error: 'not-cleared' }, 422, h);
  if (!tok) return no();
  const lv = tok.level, age = Date.now() - tok.t, ms = Number(b.ms), caught = Number(b.caught);
  if (age > TOKEN_MIN * 60e3 || age < MIN_MS[lv] || !(ms >= MIN_MS[lv]) || !Number.isInteger(caught) || caught < TARGET[lv]) return no();
  // The ticket carries the run's own nonce: clearing the same run again gives a ticket that tk:<n> already marks spent.
  return json({ ticket: await sign(env, 'ticket', { level: lv, t: Date.now(), n: tok.n }) }, 200, h);
}

async function claim(req, env, h) {
  if (!isOpen()) return json({ success: false, error: 'closed' }, 410, h);
  const b = await readJson(req);
  const tk = await verify(env, 'ticket', b?.ticket);
  if (!tk || Date.now() - tk.t > TICKET_HOURS * 3600e3 || tk.t > Date.now()) return json({ success: false, error: 'ticket' }, 422, h);
  const phone = R.normPhone(b.phone);
  if (!phone) return json({ success: false, error: 'phone' }, 422, h);
  const ph = await phoneHash(env, phone);
  // tk:<nonce> holds the phone hash the ticket was spent on: one ticket serves one number, so a spent ticket can't
  // be used to look up other numbers' codes. The same number retrying (lost reply) gets its code back.
  const spent = await env.ORDERS.get(`tk:${tk.n}`);
  if (spent && spent !== ph) return json({ success: false, error: 'ticket-used' }, 409, h);
  const had = await env.ORDERS.get(`cph:${ph}`);
  if (had) {
    const rec = await env.ORDERS.get(`coupon:${had}`, 'json');
    if (isObj(rec)) {
      if (!spent) await env.ORDERS.put(`tk:${tk.n}`, ph, { expirationTtl: TICKET_HOURS * 3600 + 60 });
      return json({ code: had, level: rec.level, amount: rec.amount, min: rec.min, existing: true }, 200, h);
    }
  }
  if (spent) return json({ success: false, error: 'ticket-used' }, 409, h);
  // At most CLAIMS_PER_IP new codes per connection per India day. The key holds an HMAC of the IP, never the IP.
  const ip = req.headers.get('cf-connecting-ip') || 'unknown';
  const rk = `rlcl:${(await mac(env.GAME_SECRET, `ip:${ip}`)).slice(0, 32)}:${today()}`;
  const claims = Number(await env.ORDERS.get(rk)) || 0;
  if (claims >= CLAIMS_PER_IP) return json({ success: false, error: 'too-many' }, 429, h);
  const lv = levelOf(tk.level), used = Number(await env.ORDERS.get(`budget:${lv.level}`)) || 0;
  // Paced: only the prizes released so far (see SantaRules.prizesLeft). today: true = more come at IST midnight.
  const left = R.prizesLeft(lv.level, today(), used);
  if (left.today <= 0) return json({ success: false, error: 'sold-out', ...(left.season > 0 && !left.lastDay ? { today: true } : {}) }, 409, h);
  let code = '';
  for (let i = 0; i < 8 && !code; i++) { const c = newCode(); if (!(await env.ORDERS.get(`coupon:${c}`))) code = c; }
  if (!code) return json({ success: false, error: 'busy' }, 503, h);
  const rec = { ph, level: lv.level, amount: lv.amount, min: lv.min, status: 'issued', at: new Date(Date.now()).toISOString() };
  await putCoupon(env, code, rec);
  await env.ORDERS.put(`cph:${ph}`, code, keep());
  await env.ORDERS.put(`budget:${lv.level}`, String(used + 1), keep());
  await env.ORDERS.put(`tk:${tk.n}`, ph, { expirationTtl: TICKET_HOURS * 3600 + 60 });
  await env.ORDERS.put(rk, String(claims + 1), { expirationTtl: 36 * 3600 });
  return json({ code, level: rec.level, amount: rec.amount, min: rec.min }, 200, h);
}

async function check(req, env, h) {
  const ip = req.headers.get('cf-connecting-ip') || 'unknown';
  const rl = `rlg:${ip}:${new Date(Date.now()).toISOString().slice(0, 13)}`;
  const fails = Number(await env.ORDERS.get(rl)) || 0;
  if (fails >= CHECK_FAILS) return json({ ok: false, reason: 'busy', error: 'too-many' }, 429, h);
  const b = await readJson(req);
  const lk = await lookup(env, b?.code, b?.phone);
  if (lk.reason) {
    if (lk.reason !== 'expired') await env.ORDERS.put(rl, String(fails + 1), { expirationTtl: 3700 });   // after the window: nothing to guess
    return json({ ok: false, reason: lk.reason }, 200, h);
  }
  return json({ ok: true, level: lk.rec.level, amount: lk.rec.amount, min: lk.rec.min }, 200, h);
}

async function ownerUse(req, env, code) {
  const b = await readJson(req);
  const orderId = String(b?.orderId || '');
  if (!ORDER_ID.test(orderId)) return json({ success: false, error: 'orderId' }, 422);
  const rec = await env.ORDERS.get(`coupon:${code}`, 'json');
  if (!isObj(rec)) return json({ success: false, error: 'unknown' }, 404);
  // The pasted WhatsApp text is buyer-editable: the code must belong to this phone and carry exactly this amount.
  const phone = R.normPhone(b?.phone);
  if (!phone || !same(await phoneHash(env, phone), rec.ph)) return json({ success: false, error: 'mismatch', reason: 'phone' }, 422);
  if (Number(b?.amount) !== rec.amount) return json({ success: false, error: 'mismatch', reason: 'amount' }, 422);
  if (rec.status !== 'issued' && rec.order !== orderId) return json({ success: false, error: 'used', status: rec.status, order: rec.order || '' }, 409);
  const done = { success: true, code, status: 'used', order: orderId, level: rec.level, amount: rec.amount, min: rec.min };
  // Already used on this very order (the hourly step 3b repeats itself): nothing to write.
  if (rec.status === 'used' && rec.order === orderId) return json({ ...done, changed: false, already: true });
  await putCoupon(env, code, { ...rec, status: 'used', order: orderId });
  return json({ ...done, changed: true });
}

async function ownerRelease(req, env, code) {
  const b = await readJson(req).catch(() => null);                       // body is optional: {} or none = manual release
  const orderId = b && b.orderId != null ? String(b.orderId) : '';
  if (orderId && !ORDER_ID.test(orderId)) return json({ success: false, error: 'orderId' }, 422);
  const rec = await env.ORDERS.get(`coupon:${code}`, 'json');
  if (!isObj(rec)) return json({ success: false, error: 'unknown' }, 404);
  // With an orderId, free the code only if that order holds it (same guard as couponOnStatus): repeating a
  // release for a cancelled order must never free a code that has since gone to another order.
  if (orderId && rec.order && rec.order !== orderId) return json({ success: true, code, status: rec.status, changed: false, order: rec.order, note: 'held by another order: unchanged' });
  // Already free (issued, on no order): nothing to write.
  if (rec.status === 'issued' && !rec.order) return json({ success: true, code, status: 'issued', changed: false, already: true });
  await release(env, code, rec);
  return json({ success: true, code, status: 'issued' });
}

async function stats(env) {
  const out = { issued: { 1: 0, 2: 0, 3: 0 }, reserved: 0, used: 0 };
  let cursor;
  do {
    const page = await env.ORDERS.list({ prefix: 'coupon:', cursor });
    for (const k of page.keys) {
      const m = k.metadata || {};
      if (Object.hasOwn(out.issued, m.level)) out.issued[m.level]++;
      if (m.status === 'reserved') out.reserved++;
      if (m.status === 'used') out.used++;
    }
    cursor = page.list_complete ? null : page.cursor;
  } while (cursor);
  const p = await prizesLeft(env);
  return json({ ...out, left: { today: p.today, season: p.season } });
}

// Every /game/* request. h: CORS headers for this origin (null if not allowed); owner: owner token given.
export async function gameRoute(req, env, url, { h, owner }) {
  const p = url.pathname, m = req.method;
  const own = /^\/game\/coupons\/([A-Za-z0-9-]{1,20})\/(use|release)$/.exec(p);
  if (own || p === '/game/stats') {
    if (!owner) return json({ success: false, error: 'Unauthorized' }, 401);
    if (!env.GAME_SECRET) return json({ success: false, error: 'game off' }, 503);
    try {
      if (p === '/game/stats' && m === 'GET') return await stats(env);
      if (own && m === 'POST') {
        const code = R.normCode(own[1]);
        if (!code) return json({ success: false, error: 'unknown' }, 404);
        return await (own[2] === 'use' ? ownerUse(req, env, code) : ownerRelease(req, env, code));
      }
      return json({ success: false, error: 'Not found' }, 404);
    } catch (e) { return json({ success: false, error: `error: ${String(e?.message || e).slice(0, 80)}` }, 500); }
  }
  if (!h) return json({ success: false, error: 'Origin not allowed' }, 403);
  if (!env.GAME_SECRET) return json({ success: false, error: 'game off' }, 503, h);
  try {
    if (p === '/game/status' && m === 'GET') return await status(env, h);
    if (m === 'POST') {
      if (p === '/game/start') return await start(req, env, h);
      if (p === '/game/clear') return await clear(req, env, h);
      if (p === '/game/claim') return await claim(req, env, h);
      if (p === '/game/check') return await check(req, env, h);
    }
    return json({ success: false, error: 'Not found' }, 404, h);
  } catch { return json({ success: false, error: 'busy' }, 500, h); }
}
