// TadaBoo Stockroom: UI + data layer.
// Every business event (purchase, sale, stock correction) is ONE db document.
// Stock and costs are derived from those events in calc.js on every snapshot.
import {
  landedLines, avgCosts, stockLevels, expandSale, saleTotals, summary,
  status, bagCapacity, kitPieces, suggestPackaging, inr,
} from './calc.js';

// ---------------------------------------------------------------- state
const COLLS = ['items', 'bags', 'purchases', 'sales', 'adjustments', 'orders', 'expenses'];
const S = {
  db: null, downloads: null, ready: false, conn: 'connecting', error: null,
  items: [], bags: [], purchases: [], sales: [], adjustments: [], orders: [], offers: [], customers: [], reviews: [], expenses: [], custFilter: 'all',
  settings: { giftKit: [], pouchKit: [], threshold: null, lowProduct: 5, lowPackaging: 10 },
  loaded: new Set(),
  tab: 'home', period: 'month',
  stock: { type: 'product', q: '', filter: 'all', archived: false, sort: 'category', dir: 'asc', cat: '' },
  more: 'history', historyLimit: 60,
  sell: null, buy: null, setDraft: null, ord: null,
  sheet: null,
};
let D = {}; // derived

const $ = (s, r = document) => r.querySelector(s);
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const n = (v) => (v === '' || v == null || !Number.isFinite(+v) ? 0 : +v);
const nOrNull = (v) => (v === '' || v == null || !Number.isFinite(+v) ? null : +v);
const today = () => { const d = new Date(); d.setMinutes(d.getMinutes() - d.getTimezoneOffset()); return d.toISOString().slice(0, 10); };
const nowIso = () => new Date().toISOString();
const pct = (x) => `${Math.round(x * 100)}%`;
// Returns escaped HTML: dates can be written by Claude or another device.
const fmtDate = (s) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s ?? ''));
  if (!m) return s ? esc(s) : 'no date';
  return `${+m[3]} ${['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'][+m[2] - 1] || '?'} ${m[1]}`;
};
const negative = (...vals) => vals.some((v) => n(v) < 0);
const changedFields = (now, was) => Object.fromEntries(Object.entries(now).filter(([k, v]) => JSON.stringify(v) !== JSON.stringify(was[k])));
const str = (v) => String(v ?? ''); // fields written elsewhere may not be strings
const clone = (o) => JSON.parse(JSON.stringify(o));

// ---------------------------------------------------------------- derived
function derive() {
  const items = S.items, bags = S.bags;
  const itemsById = Object.fromEntries(items.map((i) => [i.id, i]));
  const bagsById = Object.fromEntries(bags.map((b) => [b.id, b]));
  const costs = avgCosts(items, S.purchases);
  // Packaging counts when it is used: what is ticked on a sale, at its cost per piece, goes into that sale's
  // item cost (no separate line) unless Settings says to show it as its own cost. Unused packaging stays in stock.
  const packIn = S.settings.packCost !== 'perSale';
  // One gift kit at today's cost per piece: part of each gift bag's cost and margin.
  const kitCost = (S.settings.giftKit || []).reduce((a, k) => a + n(k.qty) * (costs[k.itemId] || 0), 0);
  const stock = stockLevels(items, S.purchases, S.sales, S.adjustments, bags);
  const lowAt = (it) => it.lowAt ?? (it.type === 'packaging' ? S.settings.lowPackaging ?? 10 : S.settings.lowProduct ?? 5);
  const st = (it) => status(stock[it.id], lowAt(it));
  const active = items.filter((i) => !i.archived);
  const t = today();
  const range = S.period === 'month' ? { from: t.slice(0, 8) + '01', to: t.slice(0, 8) + '31' } : {};
  const sum = summary(S.sales, costs, bags, range, packIn);
  const purchaseTotal = (p) => landedLines(p).reduce((a, l) => a + l.qty * l.landed, 0);
  const spent = S.purchases.filter((p) => !range.from || (p.date >= range.from && p.date <= range.to)).reduce((a, p) => a + purchaseTotal(p), 0);
  const stockValue = active.reduce((a, i) => a + Math.max(0, stock[i.id] || 0) * (costs[i.id] || 0), 0);  const alerts = active.filter((i) => st(i) !== 'ok').sort((a, b) => (stock[a.id] || 0) - (stock[b.id] || 0));
  const capacity = bags.filter((b) => !b.archived).map((b) => ({ bag: b, ...bagCapacity(b, stock, itemsById) })).sort((a, b) => a.count - b.count);
  const sumAll = S.period === 'all' ? sum : summary(S.sales, costs, bags, {}, packIn);
  D = { itemsById, bagsById, costs, packIn, kitCost, stock, lowAt, st, active, sum, sumAll, spent, stockValue, alerts, capacity, purchaseTotal,
    fixed: fixedTotal(range), fixedAll: fixedTotal({}) };
}
// One-time (fixed) costs such as a receipt printer: kept out of each sale's profit, shown against total profit.
const fixedTotal = (r) => S.expenses.filter((x) => !r.from || (str(x.date) >= r.from && str(x.date) <= r.to)).reduce((a, x) => a + n(x.amount), 0);
// Records can be written by Claude or another device, so a name may be missing.
const nameOf = (x) => (x?.name ? String(x.name) : '(no name)');
const byName = (a, b) => nameOf(a).localeCompare(nameOf(b));
const itemName = (id) => (D.itemsById[id] ? nameOf(D.itemsById[id]) : '(deleted item)');
const bagName = (id) => (D.bagsById[id] ? nameOf(D.bagsById[id]) : '(deleted bag)');

// ---------------------------------------------------------------- db
async function connect() {
  let db = null;
  if (window.claude?.use) {
    try { db = await window.claude.use('db'); S.downloads = await window.claude.use('downloads'); }
    catch (e) { console.error(e); db = null; }
  } else if (/^(localhost|127\.0\.0\.1)$/.test(location.hostname)) {
    db = (await import('./devdb.js')).createDevDb(); // local testing only, never published
    S.downloads = { save: async ({ filename, data }) => { console.log('download', filename); window.__lastDownload = data; return { status: 'saved' }; } };
  }
  if (!db) { S.conn = 'off'; renderAll(); return; }
  S.db = db;
  // Live website orders: the owner's WebsitePublisher connector (claude.ai), or a test double on localhost.
  (window.claude?.use ? window.claude.use('mcp').catch(() => null) : Promise.resolve(window.__devMcp || null)).then(startWebOrders);
  for (const c of COLLS) {
    db.collection(c).onSnapshot((snap) => {
      S[c] = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
      S.loaded.add(c); S.conn = 'live'; onData();
    }, (e) => { S.conn = 'err'; S.error = e; S.loaded.add(c); onData(); }); // show what loaded, flagged, instead of spinning forever
  }
  // Website offers (discounts for an occasion). Not needed for the rest of the app to open.
  // Per-customer choices the owner sets (e.g. replied STOP to offers), keyed by 10-digit phone.
  db.collection('customers').onSnapshot((snap) => { S.customers = snap.docs.map((d) => ({ id: d.id, ...d.data() })); onData(); }, () => {});
  // Customer reviews for the website (photo, quote, what they bought, consent).
  db.collection('reviews').onSnapshot((snap) => { S.reviews = snap.docs.map((d) => ({ id: d.id, ...d.data() })); onData(); }, () => {});
  db.collection('offers').onSnapshot((snap) => { S.offers = snap.docs.map((d) => ({ id: d.id, ...d.data() })); onData(); }, () => {});
  db.doc('settings/web').onSnapshot((snap) => { S.web = snap.exists ? snap.data() : {}; onData(); }, () => {});
  db.doc('settings/main').onSnapshot((snap) => {
    if (snap.exists) S.settings = { ...S.settings, ...snap.data() };
    if (!S.setDirty) S.setDraft = null; // show outside changes unless the owner is mid-edit
    S.loaded.add('settings'); onData();
  }, (e) => { S.conn = 'err'; S.error = e; S.loaded.add('settings'); onData(); });
}
// ---------------------------------------------------------------- website orders, live
// The order inbox (Cloudflare) files a copy of each www.tadaboo.com order in WebsitePublisher's lead capture.
// While the Stockroom is open it reads those leads through the owner's WebsitePublisher connector (on open,
// then every minute) and saves each new one as a "New" order: the same record Paste → Read order → Save order
// makes. Nothing changes stock until the owner confirms the order. The hourly task is the backup.
const WEB = { server: 'WebsitePublisher AI', project: 30289, form: 'tadaboo_order', everyMs: 60000, days: 30 };
const WEB_FIELDS = ['order_id', 'name', 'phone', 'delivery', 'address', 'pincode', 'note', 'items', 'total', 'order_code', 'offers_whatsapp'];
// Error codes that need the owner (allow, reconnect, add the connector): stop checking until they act.
const WEB_STOP = ['approval_required', 'not_in_manifest', 'needs_reauth', 'server_not_connected', 'selection_required', 'blocked_by_policy', 'not_granted', 'capability_disabled', 'capability_removed', 'consent_required'];
const leadText = (f) => [...WEB_FIELDS.filter((k) => k in f), ...Object.keys(f).filter((k) => !WEB_FIELDS.includes(k) && k !== 'website')]
  .map((k) => `${k}: ${str(f[k]).trim()}`).join('\n');
const leadList = (x) => {
  if (Array.isArray(x)) return x;
  if (x && typeof x === 'object') for (const k of ['data', 'result', 'leads']) if (x[k] != null) { const r = leadList(x[k]); if (r) return r; }
  return null;
};
let webMcp = null, webBusy = false, webTimer = null;
S.webIn = { state: 'off' };

async function startWebOrders(mcp) {
  webMcp = mcp;
  if (!mcp) { S.webIn = { state: 'off' }; scheduleRender(); return; }
  S.webIn = { state: 'checking' }; scheduleRender();
  checkWebOrders();
  webTimer = setInterval(() => { if (!document.hidden) checkWebOrders(); }, WEB.everyMs);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) checkWebOrders(); });
}

/** Read recent website orders and save the new ones. forced = the owner pressed "Check now". */
async function checkWebOrders(forced = false) {
  if (!webMcp || webBusy || (S.webIn.blocked && !forced)) return;
  if (!S.loaded.has('orders')) { setTimeout(() => checkWebOrders(forced), 1500); return; } // need saved orders to skip repeats
  webBusy = true;
  try {
    const from = new Date(Date.now() - WEB.days * 864e5).toISOString().slice(0, 10);
    const r = await webMcp.callTool(WEB.server, 'query_integration',
      { project_id: WEB.project, service: 'leads', endpoint: 'get-leads', input: { form_name: WEB.form, date_from: from, per_page: 100 } }, { cache: false });
    let pl = r?.payload;
    if (typeof pl === 'string') { try { pl = JSON.parse(pl); } catch { /* keep text */ } }
    if (pl?.success === false || pl?.data?.success === false) throw { code: 'tool_error', message: str(pl?.error?.message || pl?.data?.error?.message) };
    const leads = leadList(pl);
    if (!leads) throw { code: 'tool_error', message: 'Unexpected answer from WebsitePublisher' };
    const added = await importWebLeads(leads);
    S.webIn = { state: 'ok', at: nowIso(), added: (S.webIn.added || 0) + added };
  } catch (e) {
    console.error('website orders', e);
    const code = str(e?.code) || 'upstream_error';
    S.webIn = { state: 'err', code, at: S.webIn.at, blocked: WEB_STOP.includes(code) };
  } finally { webBusy = false; scheduleRender(); }
}

async function importWebLeads(leads) {
  const have = new Set(S.orders.map((o) => o.id));
  const ids = [];
  for (const lead of leads) {
    if (lead?.form_name && lead.form_name !== WEB.form) continue;
    let f = lead?.fields ?? lead?.data ?? {};
    if (typeof f === 'string') { try { f = JSON.parse(f); } catch { f = {}; } }
    if (!f || typeof f !== 'object') continue;
    const p = parseOrder(leadText(f), { coupon: f.coupon });
    if (p.error || have.has(p.id)) continue;
    have.add(p.id);
    const m = orderModel(p), at = nowIso();
    // leadId is the order inbox's id (= order id), which the hourly task uses to mark the inbox entry done.
    const body = { code: p.code, lines: p.lines, customer: p.customer, raw: p.raw, total: m.total, shippingCharged: shipDefault(p, m.listTotal), ...(p.coupon ? { coupon: p.coupon } : {}), ...(p.couponBad ? { couponBad: true } : {}),
      status: 'new', createdAt: at, updatedAt: at, history: [{ status: 'new', at, by: 'website (live)' }],
      source: 'website', leadId: p.id, ...(lead?.id != null ? { wpLeadId: str(lead.id) } : {}), ...(Date.parse(lead?.created_at) ? { placedAt: str(lead.created_at) } : {}) };
    if (await write(() => setDoc('orders', p.id, body))) ids.push(p.id);
  }
  if (ids.length) {
    toast(ids.length === 1 ? `New website order ${ids[0]} added to Orders` : `${ids.length} new website orders added to Orders`);
  }
  return ids.length;
}

/** One status line for the Orders screen. */
function webInLine() {
  const w = S.webIn, t = (iso) => (iso ? new Date(iso).toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit' }) : '');
  const btn = (label) => `<button class="btn ghost sm" data-act="webCheck">${label}</button>`;
  if (w.state === 'off') return '';
  if (w.state === 'checking') return `<div class="row small muted" role="status"><span class="dot"></span><span class="grow">Checking the website for new orders…</span></div>`;
  if (w.state === 'ok') return `<div class="row small muted" role="status"><span class="dot live"></span><span class="grow">Website orders come in by themselves while this is open · checked ${esc(t(w.at))}</span>${btn('Check now')}</div>`;
  const msg = {
    approval_required: 'Allow the WebsitePublisher connector so website orders come in by themselves.',
    not_in_manifest: 'The WebsitePublisher connector is turned off for the Stockroom. Turn it on in this page’s Permissions, then check again.',
    consent_required: 'Allow the WebsitePublisher connector so website orders come in by themselves.',
    needs_reauth: 'Reconnect WebsitePublisher AI in claude.ai Settings → Connectors, then check again.',
    server_not_connected: 'Add WebsitePublisher AI in claude.ai Settings → Connectors so website orders come in by themselves.',
    selection_required: 'Choose which WebsitePublisher connector to use when claude.ai asks, then check again.',
    blocked_by_policy: 'Your organization blocks the WebsitePublisher connector here. Website orders still arrive with the hourly update.',
  }[w.code] || (['not_granted', 'capability_disabled', 'capability_removed'].includes(w.code)
    ? 'Website orders can’t be read in this view. They still arrive with the hourly update.'
    : `Couldn’t reach the website orders just now${w.at ? ` (last checked ${esc(t(w.at))})` : ''}. Trying again every minute.`);
  const canRetry = !['blocked_by_policy', 'not_granted', 'capability_disabled', 'capability_removed'].includes(w.code);
  return `<div class="warn row" role="status"><span class="grow">${msg}</span>${canRetry ? btn(w.blocked ? 'Allow and check' : 'Check now') : ''}</div>`;
}

function onData() {
  S.ready = S.loaded.size >= COLLS.length + 1;
  derive(); // numbers stay current even while the screen redraw waits for typing to finish
  scheduleRender();
}

const errText = (e) => ({
  quota_exceeded: 'Storage is full. Delete old history entries, then try again.',
  invalid_argument: 'This entry could not be saved. You may only have view access to this stockroom.',
  revoked: 'Access to this stockroom was removed. Reload the page.',
}[e?.code] || 'Could not save. Check your connection and try again.');

/** Run one db write; retry once on a transient error. Returns true on success. */
async function write(fn, okMsg) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try { await fn(); if (okMsg) toast(okMsg); return true; } catch (e) {
      if (e?.code === 'unavailable' && attempt === 0) { await new Promise((r) => setTimeout(r, 300 + Math.random() * 500)); continue; }
      console.error(e); toast(errText(e), true); return false;
    }
  }
  return false;
}
const newId = (c) => S.db.collection(c).doc().id;
const setDoc = (c, id, body) => S.db.collection(c).doc(id).set(body);
const delDoc = (c, id) => S.db.collection(c).doc(id).delete();

// ---------------------------------------------------------------- render loop
let pending = false;
const editing = () => { const a = document.activeElement; return a && /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName); };
function scheduleRender() { if (editing()) { pending = true; return; } renderAll(); }
// Wait past the click that caused the blur, so a deferred re-render never swallows that tap.
document.addEventListener('focusout', () => setTimeout(() => { if (pending && !editing()) { pending = false; renderAll(); } }, 300));

// Redraws replace DOM nodes; put keyboard focus back on the equivalent control afterwards.
function focusKey() {
  const a = document.activeElement;
  if (!a || a === document.body) return null;
  const scope = a.closest('[data-draft]')?.dataset.draft || '';
  if (a.dataset.bind) return { scope, sel: `[data-bind="${CSS.escape(a.dataset.bind)}"]` };
  if (a.dataset.act) return { scope, sel: `[data-act="${CSS.escape(a.dataset.act)}"]${a.dataset.id ? `[data-id="${CSS.escape(a.dataset.id)}"]` : ''}${a.dataset.v ? `[data-v="${CSS.escape(a.dataset.v)}"]` : ''}` };
  return null;
}
function keepFocus(fn) {
  const k = focusKey(); fn();
  if (!k || (document.activeElement && document.activeElement !== document.body)) return; // focus survived or moved on purpose
  const root = k.scope ? document.querySelector(`[data-draft="${k.scope}"]`) : document;
  const el = (root || document).querySelector(k.sel);
  if (el && el !== document.activeElement) el.focus({ preventScroll: true });
}
function renderAll() { keepFocus(renderAllNow); }
function renderAllNow() {
  derive();
  renderSync(); renderNav();
  const v = $('#view');
  if (S.conn === 'off') v.innerHTML = `<div class="empty card"><h3>Sign in to see your stockroom</h3><p>Your stock and sales are stored in your Claude account. Open this page on claude.ai while signed in.</p></div>`;
  else if (!S.ready) v.innerHTML = `<div class="empty"><h3>Opening your stockroom…</h3><p>Loading stock, sales and purchases.</p></div>`;
  else v.innerHTML = ({ home: viewHome, orders: viewOrders, stock: viewStock, sell: viewSell, buy: viewBuy, more: viewMore })[S.tab]();
  renderSheetNow();
}
function renderSync() {
  const m = { connecting: ['', 'Connecting…'], live: ['live', 'Synced'], err: ['err', 'Sync problem: reload'], off: ['err', 'Offline'] }[S.conn];
  $('#sync').innerHTML = `<span class="dot ${m[0]}"></span><span>${m[1]}</span>`;
}

const ICONS = {
  home: '<path d="M3 11l9-7 9 7v9a1 1 0 0 1-1 1h-5v-6h-6v6H4a1 1 0 0 1-1-1z"/>',
  stock: '<path d="M3 7l9-4 9 4-9 4-9-4z"/><path d="M3 12l9 4 9-4"/><path d="M3 17l9 4 9-4"/>',
  sell: '<path d="M6 8h12l-1 12H7L6 8z"/><path d="M9 8V6a3 3 0 0 1 6 0v2"/>',
  orders: '<rect x="5" y="4" width="14" height="17" rx="2"/><path d="M9 4h6v3H9z"/><path d="M9 12h6M9 16h4"/>',
  buy: '<path d="M12 5v14M5 12h14"/>',
  more: '<circle cx="5" cy="12" r="1.6"/><circle cx="12" cy="12" r="1.6"/><circle cx="19" cy="12" r="1.6"/>',
};
const TABS = [['home', 'Home'], ['orders', 'Orders'], ['stock', 'Stock'], ['sell', 'Sell'], ['buy', 'Buy'], ['more', 'More']];
function renderNav() {
  $('#nav').innerHTML = TABS.map(([k, l]) => `<button class="tab" data-act="tab" data-v="${k}" ${S.tab === k ? 'aria-current="page"' : ''}>
    <span class="ico"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${ICONS[k]}</svg></span>${l}</button>`).join('');
}

// ---------------------------------------------------------------- shared bits
const chipFor = (s) => ({ ok: '<span class="chip ok">In stock</span>', low: '<span class="chip low">Low</span>', out: '<span class="chip out">Out</span>' }[s]);
const money = (v, cls = '') => `<span class="num ${cls}">${inr(v)}</span>`;
function itemOptions(selected, { type, includeNew } = {}) {
  const groups = {};
  for (const it of S.items) {
    if (type && it.type !== type) continue;
    if (it.archived && it.id !== selected) continue;
    const g = it.type === 'packaging' ? 'Packaging' : it.category || 'Other';
    (groups[g] ||= []).push(it);
  }
  const opts = Object.keys(groups).sort().map((g) => `<optgroup label="${esc(g)}">${groups[g].sort((a, b) => byName(a, b)).map((it) =>
    `<option value="${esc(it.id)}" ${it.id === selected ? 'selected' : ''}>${esc(nameOf(it))} (${D.stock[it.id] ?? 0})</option>`).join('')}</optgroup>`).join('');
  const gone = selected && selected !== '__new' && !S.items.some((i) => i.id === selected)
    ? `<option value="${esc(selected)}" selected>(deleted item): choose another</option>` : '';
  return `<option value="" ${!selected ? 'selected' : ''} disabled>Choose an item…</option>${gone}${includeNew ? `<option value="__new" ${selected === '__new' ? 'selected' : ''}>+ New item…</option>` : ''}${opts}`;
}
function bagOptions(selected) {
  return `<option value="" disabled ${!selected ? 'selected' : ''}>Choose a bag…</option>` + S.bags.filter((b) => !b.archived || b.id === selected)
    .sort((a, b) => byName(a, b))
    .map((b) => `<option value="${esc(b.id)}" ${b.id === selected ? 'selected' : ''}>${esc(nameOf(b))} · ${inr(b.price)}</option>`).join('');
}
// ---- categories: picked from the categories already in use, or a new one typed once
// Every category in use, A–Z, one spelling each (case and extra spaces ignored). `keep` is listed with its exact spelling.
function categoryList(keep = '') {
  const seen = new Map();
  const saved = Array.isArray(S.settings.categories) ? S.settings.categories : []; // added in More → Categories, maybe still empty
  for (const c of [str(keep).trim(), ...S.items.map((i) => str(i.category).trim()), ...saved.map((x) => str(x).trim())]) {
    if (c && c !== '__new' && !seen.has(c.toLowerCase())) seen.set(c.toLowerCase(), c);
  }
  return [...seen.values()].sort((a, b) => a.localeCompare(b));
}
// The category to store: the picked one, or the typed new name — reusing an existing spelling if it only differs in case/spaces.
function resolveCategory(pick, typed) {
  if (pick !== '__new') return str(pick).trim();
  const t = str(typed).trim().replace(/\s+/g, ' ');
  return categoryList().find((c) => c.toLowerCase() === t.toLowerCase()) || t;
}
// `choose`: start on a "Choose a category…" prompt instead of "No category" (bulk move must be a deliberate choice).
// `exclude`: leave one category out (e.g. the one being removed).
const categoryPicker = (bind, value, textBind, textVal, choose = false, exclude = '') => `<select class="input" data-bind="${bind}" aria-label="Category">
    ${choose ? `<option value="__choose" disabled ${value === '__choose' ? 'selected' : ''}>Choose a category…</option>` : ''}
    <option value="" ${!value ? 'selected' : ''}>No category</option>
    ${categoryList(value === '__choose' ? '' : value).filter((c) => !exclude || c.toLowerCase() !== exclude.toLowerCase()).map((c) => `<option value="${esc(c)}" ${c === value ? 'selected' : ''}>${esc(c)}</option>`).join('')}
    <option value="__new" ${value === '__new' ? 'selected' : ''}>+ New category…</option></select>
  ${value === '__new' ? `<input class="input" data-bind="${textBind}" value="${esc(textVal || '')}" placeholder="New category name" aria-label="New category name" autocomplete="off">` : ''}`;

const field = (label, bind, val, { type = 'text', ph = '', rupee = false, attrs = '' } = {}) =>
  `<label class="f">${label}<span class="${rupee ? 'prefix' : ''}"><input class="input" data-bind="${bind}" value="${esc(val ?? '')}" placeholder="${esc(ph)}"
   ${type === 'number' ? 'type="number" inputmode="decimal" step="any" min="0"' : `type="${type}"`} ${attrs}></span></label>`;
const kitLines = (draftKey, path, lines, type) => `${lines.map((l, i) => `<div class="row">
    <select class="input grow" data-bind="${path}.${i}.itemId" data-draft="${draftKey}" aria-label="Packaging item">${itemOptions(l.itemId, { type })}</select>
    <div class="qty"><input class="input" type="number" inputmode="numeric" min="1" data-bind="${path}.${i}.qty" value="${esc(l.qty)}" aria-label="Quantity"></div>
    <button class="icon-btn" data-act="rmLine" data-path="${path}" data-i="${i}" aria-label="Remove">×</button></div>${l.label ? `<div class="small muted">${esc(l.label)}</div>` : ''}`).join('')}
  <button class="btn ghost sm" data-act="addLine" data-path="${path}" data-kind="kit">+ Add piece</button>`;

// ---- Packaging given with a sale or order: every packaging item with a tick and a quantity.
// "Gift kit" / "Pouch" fill it from the kits in Settings; only what is ticked comes out of stock.
const packItems = () => {
  const inKit = new Set([...(S.settings.giftKit || []), ...(S.settings.pouchKit || [])].map((k) => k.itemId));
  return S.items.filter((i) => i.type === 'packaging' && !i.archived).sort((a, b) => (inKit.has(b.id) - inKit.has(a.id)) || byName(a, b));
};
const kitOf = (mode) => (mode === 'gift' ? S.settings.giftKit : mode === 'pouch' ? S.settings.pouchKit : []) || [];
const kitQty = (mode, times) => Object.fromEntries(kitOf(mode).filter((k) => k.itemId && n(k.qty) > 0).map((k) => [k.itemId, String(n(k.qty) * Math.max(0, n(times)))]).filter(([, v]) => n(v) > 0));
const packGiven = (q) => Object.fromEntries(Object.entries(q || {}).filter(([id, v]) => id && n(v) > 0).map(([id, v]) => [id, n(v)]));
/** 'gift' or 'pouch' when the ticks are exactly that kit (any number of kits), 'none' when nothing, else 'custom'. */
function packMode(q) {
  const has = packGiven(q), ids = Object.keys(has);
  if (!ids.length) return 'none';
  for (const mode of ['gift', 'pouch']) {
    const ks = kitOf(mode).filter((k) => k.itemId && n(k.qty) > 0);
    if (!ks.length || ks.length !== ids.length) continue;
    const t = n(has[ks[0].itemId]) / n(ks[0].qty);
    if (t > 0 && ks.every((k) => has[k.itemId] === n(k.qty) * t)) return mode;
  }
  return 'custom';
}
const packPieces = (q, snap) => Object.entries(packGiven(q)).map(([itemId, qty]) => ({ itemId, qty, cost: snap(D.costs[itemId] ?? null) }));
// A gift bag sold with no packaging ticked is most likely a missed tick: its cost would be understated.
const noPackWarn = (sale) => ((sale?.lines || []).some((l) => l.bagId) && !(sale.packaging?.pieces || []).length ? '<div class="warn">No packaging ticked for a gift bag. Tap “Gift kit” if you packed one.</div>' : '');
const packSummary = (pieces) => (pieces || []).map((x) => `${x.qty} × ${itemName(x.itemId)}`).join(', ');
function packChecklist(d, presets) {
  const mode = packMode(d.packQty), rows = packItems();
  return `<div class="seg" role="group" aria-label="Fill with">${presets.map(([k, l]) => `<button data-act="packPreset" data-v="${k}" aria-pressed="${mode === k}">${l}</button>`).join('')}</div>
    ${rows.length ? `<div class="list">${rows.map((it) => { const q = d.packQty?.[it.id] ?? '', on = n(q) > 0; return `<div class="li packrow" style="cursor:default">
      <label class="switch grow"><input type="checkbox" data-act="packTick" data-id="${esc(it.id)}" ${on ? 'checked' : ''}><span><span class="name">${esc(nameOf(it))}</span> <span class="meta">${esc(n(D.stock[it.id]))} in stock</span></span></label>
      <input class="input num" style="width:76px;text-align:center" type="number" inputmode="decimal" min="0" step="any" data-bind="packQty.${esc(it.id)}" value="${esc(q)}" placeholder="0" aria-label="How many ${esc(nameOf(it))}"></div>`; }).join('')}</div>`
      : '<p class="small muted">No packaging items yet. Add them in Stock → Packaging.</p>'}
    <p class="small muted">Tick only what went in with this order. Ticked items come out of stock${D.packIn ? ' and their cost goes into this sale’s item cost' : ' and count as this sale’s packaging cost'}.</p>`;
}

// ---------------------------------------------------------------- HOME
function viewHome() {
  const s = D.sum, costTotal = s.itemCost + s.packCost + s.courier;
  const label = S.period === 'month' ? new Date().toLocaleString('en-IN', { month: 'long', year: 'numeric' }) : 'All time';
  const bar = (v, c) => (costTotal > 0 ? `<i style="width:${(v / costTotal) * 100}%;background:${c}"></i>` : '');
  const alerts = D.alerts.slice(0, 12);
  return `<div class="stack">
  <div class="section-head"><div><div class="eyebrow">Money</div><h2>${esc(label)}</h2></div>
    <div class="seg" role="group" aria-label="Period"><button data-act="period" data-v="month" aria-pressed="${S.period === 'month'}">This month</button><button data-act="period" data-v="all" aria-pressed="${S.period === 'all'}">All time</button></div></div>
  ${S.orders.some((o) => o.status === 'new') ? `<button class="card li" data-act="tab" data-v="orders" style="border:0"><div class="grow"><div class="name">${S.orders.filter((o) => o.status === 'new').length} website order${S.orders.filter((o) => o.status === 'new').length === 1 ? '' : 's'} to confirm</div><div class="meta">Confirming updates stock and profit</div></div><span class="chip check">Orders</span></button>` : ''}
  <div class="kpis">
    <div class="kpi hero"><span class="eyebrow">Profit</span><span class="v">${inr(s.profit)}</span><span class="small muted">${s.revenue > 0 ? `${pct(s.margin)} margin` : 'No sales yet'}${D.fixed ? ` · ${inr(s.profit - D.fixed)} after ${inr(D.fixed)} fixed costs` : ''}</span></div>
    <div class="kpi"><span class="eyebrow">Revenue</span><span class="v">${inr(s.revenue)}</span><span class="small muted">${s.orders} order${s.orders === 1 ? '' : 's'}</span></div>
    <div class="kpi"><span class="eyebrow">Costs of sales</span><span class="v">${inr(costTotal)}</span><span class="small muted">${D.packIn ? 'items incl. packaging + courier' : 'items + packaging + courier'}</span></div>
    <div class="kpi"><span class="eyebrow">Stock value</span><span class="v">${inr(D.stockValue)}</span><span class="small muted">${inr(D.spent)} spent on stock ${S.period === 'month' ? 'this month' : 'so far'}</span></div>
  </div>
  ${costTotal > 0 ? `<div class="card stack"><div class="bars">${bar(s.itemCost - s.packShare, 'var(--accent)')}${bar(s.packCost + s.packShare, 'var(--teal)')}${bar(s.courier, 'var(--pink)')}</div>
    <div class="legend"><span><b style="background:var(--accent)"></b>Items ${inr(s.itemCost - s.packShare)}</span><span><b style="background:var(--teal)"></b>Packaging ${inr(s.packCost + s.packShare)}${D.packIn ? ' (in item cost)' : ''}</span><span><b style="background:var(--pink)"></b>Courier ${inr(s.courier)}</span></div></div>` : ''}
  ${D.fixedAll > 0 ? paybackCard() : ''}
  ${viewsCard()}
  <div class="two-col">
    <div class="card stack"><div class="section-head"><h3>Needs a refill</h3><span class="small muted">${D.alerts.length} item${D.alerts.length === 1 ? '' : 's'}</span></div>
      ${alerts.length ? `<div class="tbl" id="refill-list"><div class="trow thead r4"><span class="l">Item</span><span class="l">Category</span><span>Refill at</span><span>Stock</span></div>
        ${alerts.map((it) => {
          const s = D.st(it), cat = it.type === 'packaging' ? 'Packaging' : str(it.category) || 'Other', stk = n(D.stock[it.id]);
          return `<button class="li trow r4" data-act="editItem" data-id="${esc(it.id)}" aria-label="${esc(`${nameOf(it)}. ${cat}. Refill at ${D.lowAt(it)}. ${stk} in stock, ${SHORT[s][1]}.`)}">
        <span data-col="name"><span class="name">${esc(nameOf(it))}</span></span>
        <span data-col="type" class="ttype">${esc(cat)}</span>
        <span data-col="refill" class="tc">${esc(D.lowAt(it))}</span>
        <span data-col="stock" class="tc tstock"><span class="stockno st-${s}">${esc(stk)}</span>${chipXs(s)}</span></button>`;
        }).join('')}</div>
        ${D.alerts.length > alerts.length ? `<button class="btn ghost sm" data-act="gotoLow">See all ${D.alerts.length}</button>` : ''}`
        : '<p class="muted">Everything is above its refill level.</p>'}</div>
    <div class="card stack"><div class="section-head"><h3>Bags you can make now</h3></div>
      ${D.capacity.length ? `<div class="list">${D.capacity.map((c) => `<button class="li" data-act="editBag" data-id="${esc(c.bag.id)}">
        <div class="grow"><div class="name">${esc(nameOf(c.bag))}</div><div class="meta">${c.missing.length ? `Missing: ${esc(c.missing.map(itemName).join(', '))}` : c.limitingItemId ? `Limited by ${esc(itemName(c.limitingItemId))}` : ''}</div></div>
        <div class="right"><span class="stockno">${c.count}</span>${c.count === 0 ? '<span class="chip out">Can’t make</span>' : c.count <= 2 ? '<span class="chip low">Low</span>' : '<span class="chip ok">OK</span>'}</div></button>`).join('')}</div>`
        : '<p class="muted">No gift bags set up yet. Add them under More → Gift bags.</p>'}</div>
  </div></div>`;
}

// Visits to www.tadaboo.com, copied here from the order inbox by the hourly update (settings/web.views).
const istDay = (t = Date.now()) => new Date(t + 5.5 * 3600e3).toISOString().slice(0, 10);
// Where visitors came from and where they landed, last 30 days (labels set by website/visit.js).
const VIEW_SRC = { direct: 'Typed or saved link', google: 'Google', instagram: 'Instagram', whatsapp: 'WhatsApp', facebook: 'Facebook', youtube: 'YouTube', search: 'Other search', ai: 'AI assistants', share: 'Shared by a customer', campaign: 'Other tagged link', other: 'Other websites', unknown: 'Not recorded' };
const VIEW_LAND = { home: 'Home page', product: 'A product page', bag: 'A gift bag page', guide: 'A gift guide', game: 'The Christmas game', other: 'Other pages', unknown: 'Not recorded' };
function viewsBreakdown(days, dates) {
  const sum = (f) => { const t = {}; for (const d of dates) for (const [k, v] of Object.entries(days[d]?.[f] || {})) t[k] = (t[k] || 0) + n(v); return t; };
  const block = (title, t, names) => {
    const rows = Object.entries(t).filter(([k, v]) => v > 0 && k !== 'unknown').sort((a, b) => b[1] - a[1]), all = rows.reduce((a, r) => a + r[1], 0);
    if (!all) return '';
    return `<div><div class="eyebrow" style="margin-bottom:6px">${title}</div>${rows.map(([k, v]) => `<div style="display:flex;align-items:center;gap:8px;margin:4px 0"><span style="flex:0 0 46%;font-size:.9rem">${esc(names[k] || k)}</span><span style="flex:1;height:10px;background:var(--line,#eee);border-radius:6px;overflow:hidden"><i style="display:block;height:100%;width:${(v / all) * 100}%;background:var(--teal)"></i></span><span class="small" style="flex:0 0 auto;min-width:64px;text-align:right">${v} · ${pct(v / all)}</span></div>`).join('')}</div>`;
  };
  const a = block('Where visitors came from · 30 days', sum('src'), VIEW_SRC), b = block('Where they landed · 30 days', sum('land'), VIEW_LAND);
  return a || b ? `<div class="stack" style="gap:14px">${a}${b}</div>` : '';
}
function viewsCard() {
  const v = S.web?.views, days = v?.days && typeof v.days === 'object' ? v.days : null;
  if (!days) return '';
  const last = (k) => Array.from({ length: k }, (_, i) => istDay(Date.now() - i * 86400e3));
  const tot = (k, f = 'visits') => last(k).reduce((a, d) => a + n(days[d]?.[f]), 0);
  const start = Object.keys(days).filter((d) => n(days[d]?.visits)).sort()[0] || istDay();
  // Only orders placed since counting started, so the share of visits makes sense.
  const ordersIn = (k) => { const a = last(k).at(-1), from = a > start ? a : start; return S.orders.filter((o) => o.status !== 'cancelled' && istDay(Date.parse(o.createdAt || '') || 0) >= from).length; };
  const w = tot(7), o7 = ordersIn(7), spark = last(14).reverse(), top = Math.max(1, ...spark.map((d) => n(days[d]?.visits)));
  const when = v.at ? new Date(v.at).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }) : '';
  return `<div class="card stack"><div class="section-head"><div><div class="eyebrow">Website</div><h3>Visits to tadaboo.com</h3></div><span class="small muted">${when ? `Updated ${esc(when)}` : ''}</span></div>
    <div class="kpis">
      <div class="kpi"><span class="eyebrow">Today</span><span class="v">${tot(1)}</span></div>
      <div class="kpi"><span class="eyebrow">Last 7 days</span><span class="v">${w}</span><span class="small muted">${tot(7, 'new')} new visitor${tot(7, 'new') === 1 ? '' : 's'}</span></div>
      <div class="kpi"><span class="eyebrow">Last 30 days</span><span class="v">${tot(30)}</span></div>
      <div class="kpi"><span class="eyebrow">Orders, 7 days</span><span class="v">${o7}</span><span class="small muted">${!w ? 'No visits yet' : o7 <= w ? `${pct(o7 / w)} of visits` : 'since counting started'}</span></div>
    </div>
    <div role="img" aria-label="Visits per day, last 14 days: ${esc(spark.map((d) => n(days[d]?.visits)).join(', '))}" style="display:flex;align-items:flex-end;gap:3px;height:48px">${spark.map((d) => `<i title="${esc(fmtDate(d))}: ${n(days[d]?.visits)}" style="flex:1;min-height:2px;height:${(n(days[d]?.visits) / top) * 100}%;background:${d === istDay() ? 'var(--accent)' : 'var(--teal)'};border-radius:3px 3px 0 0"></i>`).join('')}</div>
    ${viewsBreakdown(days, last(30))}
    <p class="small muted">One visit = one person opening the site (repeat opens in the same browser session count once). Counting started ${esc(fmtDate(start))}.</p>
  </div>`;
}

// How much of the one-time costs the profit from sales (all time) has paid back.
function paybackCard() {
  const a = D.sumAll, total = D.fixedAll, paid = Math.max(0, Math.min(total, a.profit)), left = total - paid;
  const per = a.orders ? a.profit / a.orders : 0;
  const line = left <= 0 ? 'Fully paid back by profit from sales.'
    : per > 0 ? `About ${Math.ceil(left / per)} more order${Math.ceil(left / per) === 1 ? '' : 's'} at your average profit of ${inr(per)} an order.`
    : 'Profit from sales pays these back. No profit recorded yet.';
  return `<div class="card stack"><div class="section-head"><h3>Fixed costs paid back</h3><button class="btn ghost sm" data-act="gotoExpenses">See costs</button></div>
    <div class="bars" role="img" aria-label="${pct(paid / total)} paid back"><i style="width:${(paid / total) * 100}%;background:var(--teal)"></i></div>
    <div class="sum-row"><span>${inr(paid)} of ${inr(total)} (${pct(paid / total)})</span><b>${left > 0 ? `${inr(left)} to go` : 'Done'}</b></div>
    <p class="small muted">${line}</p></div>`;
}

// ---------------------------------------------------------------- STOCK
function viewStock() {
  fixStockCat(); // e.g. after moving every item out of the chosen category
  const f = S.stock;
  const ofType = S.items.filter((i) => i.type === f.type && !i.archived);
  const count = (k) => ofType.filter((i) => (k === 'check' ? i.check : D.st(i) === k)).length;
  return `<div class="stack">
  <div class="section-head"><div><div class="eyebrow">Inventory</div><h2>Stock</h2></div>
    <div class="row">${S.bulk ? '' : '<button class="btn ghost sm" data-act="bulkStart">Select</button>'}<button class="btn primary" data-act="newItem">+ Add ${f.type === 'packaging' ? 'packaging' : 'item'}</button></div></div>
  <div class="seg" role="group" aria-label="Item type"><button data-act="stockType" data-v="product" aria-pressed="${f.type === 'product'}">Products</button><button data-act="stockType" data-v="packaging" aria-pressed="${f.type === 'packaging'}">Packaging</button></div>
  <input class="input" type="search" id="stock-q" data-bind="q" data-draft="stockFilter" value="${esc(f.q)}" placeholder="Search by name, category or supplier" aria-label="Search stock">
  <div class="filters" role="group" aria-label="Filter">
    ${[['all', `All ${ofType.length}`], ['refill', `Refill ${ofType.filter((i) => D.st(i) !== 'ok').length}`], ['low', `Low ${count('low')}`], ['out', `Out ${count('out')}`], ['check', `⚠ Check ${count('check')}`]].map(([k, l]) => `<button data-act="stockFilter" data-v="${k}" aria-pressed="${f.filter === k}">${l}</button>`).join('')}
    <button data-act="stockArchived" aria-pressed="${f.archived}">Archived</button>
  </div>
  <div class="sortbar"><label for="stock-cat">Category</label>
    <select class="input" id="stock-cat" data-bind="cat" data-draft="stockFilter">${stockCatOptions()}</select></div>
  <div class="sortbar"><label for="stock-sort">Sort by</label>
    <select class="input" id="stock-sort" data-bind="sort" data-draft="stockFilter">${Object.entries(SORTS).map(([k, l]) => `<option value="${k}" ${f.sort === k ? 'selected' : ''}>${l}</option>`).join('')}</select>
    <button class="icon-btn" data-act="sortDir" aria-label="Sorted ${dirWords(f.sort, f.dir)}. Tap to reverse">${f.dir === 'asc' ? '↑' : '↓'}</button></div>
  <div class="card tbl-card" id="stock-list">${stockList()}</div>
  ${S.bulk ? `<div class="bulk-space"></div>${bulkBar()}` : ''}
  </div>`;
}
// ---- select several items and move them to one category
function bulkBar() {
  const b = S.bulk, nSel = b.ids.size;
  return `<div id="bulkbar" class="bulkbar" data-draft="bulk" role="region" aria-label="Move selected items">
    <div class="row between"><b class="num" aria-live="polite">${nSel} selected</b>
      <span class="row"><button class="btn ghost sm" data-act="bulkAll">Select all shown</button><button class="btn ghost sm" data-act="bulkCancel">Cancel</button></span></div>
    <div class="bulkmove"><label class="f grow">Move to category${categoryPicker('bulkCat', b.bulkCat, 'bulkNew', b.bulkNew, true)}</label>
      <button class="btn primary" data-act="bulkApply">Move</button></div></div>`;
}
// ---- Stock category filter: the categories of the items on the current tab (Products or Packaging), with counts.
const catKey = (it) => str(it.category).trim().toLowerCase();
const stockTabItems = () => S.items.filter((i) => i.type === S.stock.type && (S.stock.archived ? i.archived : !i.archived));
function stockCats() {
  const counts = new Map(); let none = 0;
  for (const it of stockTabItems()) {
    const c = str(it.category).trim();
    if (!c) { none++; continue; }
    const k = c.toLowerCase(), e = counts.get(k) || { name: c, n: 0 }; e.n++; counts.set(k, e);
  }
  return { cats: [...counts.values()].sort((a, b) => a.name.localeCompare(b.name)), none };
}
function stockCatOptions() {
  const { cats, none } = stockCats(), f = S.stock, all = stockTabItems().length;
  return `<option value="" ${!f.cat ? 'selected' : ''}>All categories (${all})</option>`
    + cats.map((c) => `<option value="${esc(c.name)}" ${f.cat && f.cat.toLowerCase() === c.name.toLowerCase() ? 'selected' : ''}>${esc(c.name)} (${c.n})</option>`).join('')
    + (none ? `<option value="__none" ${f.cat === '__none' ? 'selected' : ''}>No category (${none})</option>` : '');
}
// A chosen category that doesn't exist on this tab (e.g. after switching to Packaging) falls back to All.
function fixStockCat() {
  const f = S.stock; if (!f.cat) return;
  const { cats, none } = stockCats();
  if (f.cat === '__none' ? !none : !cats.some((c) => c.name.toLowerCase() === f.cat.toLowerCase())) f.cat = '';
}
const SORTS = { category: 'Category (A–Z)', name: 'Name (A–Z)', cost: 'Cost', sell: 'Sells', margin: 'Margin', stock: 'Stock' };
const SORT_DIR = { category: 'asc', name: 'asc', cost: 'desc', sell: 'desc', margin: 'desc', stock: 'asc' }; // the direction most useful first
const TEXT_SORT = { category: true, name: true };
const dirWords = (key, dir) => (TEXT_SORT[key] ? (dir === 'asc' ? 'A–Z' : 'Z–A') : dir === 'asc' ? 'lowest first' : 'highest first');
// The numbers shown in an item's row; null means not set. Values written elsewhere may be text, so coerce.
function rowVals(it) {
  const c = D.costs[it.id], cost = Number.isFinite(c) ? c : null, sell = nOrNull(it.sellPrice);
  return { cost, sell, margin: sell > 0 && cost != null ? (sell - cost) / sell : null, stock: n(D.stock[it.id]) };
}
function sortItems(list, key, dir) {
  const sign = dir === 'asc' ? 1 : -1;
  if (key === 'name') return list.sort((a, b) => sign * byName(a, b));
  if (key === 'category') {
    return list.sort((a, b) => {
      const x = str(a.category), y = str(b.category);
      if (!x !== !y) return x ? -1 : 1; // no category ("Other") goes last either way
      return sign * x.localeCompare(y) || byName(a, b);
    });
  }
  // Items without a value always go last, whichever direction is chosen.
  return list.sort((a, b) => {
    const x = rowVals(a)[key], y = rowVals(b)[key];
    if (x == null || y == null) return x == null && y == null ? byName(a, b) : x == null ? 1 : -1;
    return sign * (x - y) || byName(a, b);
  });
}
const dash = '<span class="unset" aria-hidden="true">–</span>';
const money2 = (v) => inr(v, v < 100 && v % 1 ? 2 : 0); // paise shown only where they matter
const costText = (v) => (v == null ? dash : inr(v, v < 100 ? 2 : 0));
const marginText = (m) => {
  if (m == null) return dash;
  const r = Math.round(m * 100); // colour follows the number shown
  return `<span class="${r < 0 ? 'neg' : r < 30 ? 'warnc' : 'pos'}">${r}%</span>`;
};
// What a screen reader says for a row (the visible row has no column names).
const rowLabel = (it, v, s) => `${nameOf(it)}. Cost ${v.cost == null ? 'not set' : costPlain(v.cost)}. Sells ${v.sell == null ? 'not set' : money2(v.sell)}. Margin ${v.margin == null ? 'not set' : `${Math.round(v.margin * 100)}%`}. ${v.stock} in stock, ${SHORT[s][1]}.${it.check ? ' Needs checking.' : ''}`;
const costPlain = (v) => inr(v, v < 100 ? 2 : 0);
const SHORT = { ok: ['ok', 'OK'], low: ['low', 'Low'], out: ['out', 'Out'] };
const chipXs = (s) => `<span class="chip xs ${SHORT[s][0]}">${SHORT[s][1]}</span>`;
// The table alone, so typing in search updates it without rebuilding the search box.
// The items the Stock table currently shows (tab, search, filters, category), in display order.
function shownStockItems() {
  const f = S.stock, q = f.q.trim().toLowerCase();
  let list = S.items.filter((i) => i.type === f.type && (f.archived ? i.archived : !i.archived));
  if (q) list = list.filter((i) => `${str(i.name)} ${str(i.category)} ${str(i.supplier)}`.toLowerCase().includes(q));
  if (f.filter === 'low') list = list.filter((i) => D.st(i) === 'low');
  if (f.filter === 'out') list = list.filter((i) => D.st(i) === 'out');
  if (f.filter === 'refill') list = list.filter((i) => D.st(i) !== 'ok');
  if (f.cat === '__none') list = list.filter((i) => !catKey(i));
  else if (f.cat) list = list.filter((i) => catKey(i) === f.cat.toLowerCase());
  if (f.filter === 'check') list = list.filter((i) => i.check);
  return sortItems(list, f.sort, f.dir);
}
function stockList() {
  const f = S.stock, list = shownStockItems(), bulk = S.bulk;
  if (!list.length) return `<div class="empty"><h3>${S.items.length ? 'Nothing matches' : 'No items yet'}</h3><p>${S.items.length ? 'Try a different search or filter.' : 'Tap “+ Add item” or record a purchase under Buy.'}</p></div>`;
  const hcell = (k, label, cls = '') => {
    const on = f.sort === k, arrow = on ? (f.dir === 'asc' ? '↑' : '↓') : '';
    const spoken = on ? `${label}, sorted ${dirWords(k, f.dir)}. Tap to reverse` : `Sort by ${label}`;
    return `<button class="${cls}" data-act="sortBy" data-v="${k}" aria-pressed="${on}" aria-label="${spoken}">${label}${arrow ? `<span class="arr" aria-hidden="true">${arrow}</span>` : ''}</button>`;
  };
  const head = `<div class="trow thead">${hcell('name', 'Item', 'l')}${hcell('cost', 'Cost')}${hcell('sell', 'Sells')}${hcell('margin', 'Margin')}${hcell('stock', 'Stock')}</div>`;
  const grouped = f.sort === 'category' && f.type === 'product';
  let lastCat = null;
  return `<div class="tbl">${head}${list.map((it) => {
    const cat = str(it.category), v = rowVals(it), s = D.st(it);
    const catHead = grouped && cat !== lastCat ? `<div class="cathead eyebrow">${esc((lastCat = cat) || 'Other')}</div>` : '';
    const cells = `<span data-col="cost" class="tc">${costText(v.cost)}</span>
      <span data-col="sell" class="tc">${v.sell == null ? dash : money2(v.sell)}</span>
      <span data-col="margin" class="tc">${marginText(v.margin)}</span>
      <span data-col="stock" class="tc tstock"><span class="stockno st-${s}">${esc(v.stock)}</span>${chipXs(s)}</span>`;
    const name = `<span class="name">${esc(nameOf(it))}</span>${it.check ? '<span class="chip check xs">⚠ check</span>' : ''}`;
    if (bulk) { // select mode: the row ticks/unticks instead of opening the editor
      const on = bulk.ids.has(it.id);
      return `${catHead}<div class="li trow pick${on ? ' on' : ''}" role="checkbox" aria-checked="${on}" tabindex="0" data-act="bulkToggle" data-id="${esc(it.id)}" aria-label="${esc(nameOf(it))}">
        <span data-col="name" class="pickname"><input type="checkbox" tabindex="-1" aria-hidden="true" ${on ? 'checked' : ''}><span>${name}</span></span>${cells}</div>`;
    }
    return `${catHead}<button class="li trow" data-act="editItem" data-id="${esc(it.id)}" aria-label="${esc(rowLabel(it, v, s))}">
      <span data-col="name">${name}</span>${cells}</button>`;
  }).join('')}</div>`;
}

function openItemSheet(id) {
  const it = id ? D.itemsById[id] : null;
  S.sheet = { kind: 'item', id, draft: it ? {
    name: it.name || '', type: it.type || 'product', category: str(it.category).trim(), newCat: '', unit: it.unit || 'pcs', sellPrice: it.sellPrice ?? '', lowAt: it.lowAt ?? '',
    costOverride: it.costOverride ?? '', supplier: it.supplier || '', note: it.note || '', check: !!it.check, best: !!it.best, salePrice: it.salePrice ?? '', packOf: it.packOf ?? '', packPrice: it.packPrice ?? '', stockCount: D.stock[id] ?? 0, stockAtOpen: D.stock[id] ?? 0,
  } : { name: '', type: S.stock.type, category: '', newCat: '', unit: 'pcs', sellPrice: '', lowAt: '', costOverride: '', supplier: '', note: '', check: false, best: false, salePrice: '', packOf: '', packPrice: '', stockCount: 0, stockAtOpen: 0 } };
  S.sheet.orig = JSON.stringify(S.sheet.draft);
  renderSheet();
}
function sheetItem() {
  const { id, draft: d } = S.sheet, it = id ? D.itemsById[id] : null;
  const avg = id ? avgCosts([{ id }], S.purchases)[id] : null;
  // Its own stock entries (opening stock, manual counts) don't block deleting a mistaken item;
  // purchases, sales, bags and kits do, because past money depends on them.
  const ownAdj = id ? S.adjustments.filter((a) => a.itemId === id).length : 0;
  const refs = id ? refsOf(id) - ownAdj : 0;
  const pk = d.type === 'packaging';
  return `<div class="section-head"><h2>${it ? 'Edit item' : pk ? 'New packaging' : 'New item'}</h2><button class="icon-btn" data-act="closeSheet" aria-label="Close">×</button></div>
  ${it?.check && it.note ? `<div class="warn">⚠ ${esc(it.note)}</div>` : ''}
  ${field('Name', 'name', d.name, { ph: pk ? 'e.g. Shipping box XL (14×12×6 in) or Bubble wrap' : 'e.g. Rabbit Eraser', attrs: 'id="item-name" autocomplete="off"' })}
  <div class="seg" role="group" aria-label="Type"><button data-act="setDraft" data-k="type" data-v="product" aria-pressed="${d.type === 'product'}">Product</button><button data-act="setDraft" data-k="type" data-v="packaging" aria-pressed="${d.type === 'packaging'}">Packaging</button></div>
  <label class="f catf">Category${categoryPicker('category', d.category, 'newCat', d.newCat)}</label>
  <div class="grid2">
    ${field(it ? 'Stock count now' : 'Stock you have now', 'stockCount', d.stockCount, { type: 'number' })}
    ${field(`Refill when at or below`, 'lowAt', d.lowAt, { type: 'number', ph: `default ${d.type === 'packaging' ? S.settings.lowPackaging ?? 10 : S.settings.lowProduct ?? 5}` })}
    ${field('Selling price', 'sellPrice', d.sellPrice, { type: 'number', rupee: true, ph: d.type === 'packaging' ? 'not sold' : 'not set' })}
    ${avg == null ? field('Cost per piece', 'costOverride', d.costOverride, { type: 'number', rupee: true, ph: 'not bought yet' })
      : `<label class="f">Cost per piece<span class="input num" aria-readonly="true">${inr(avg, 2)}</span></label>`}
    ${field('Unit', 'unit', d.unit, { ph: pk ? 'pcs, m or roll' : 'pcs' })}
  </div>
  ${pk ? '<p class="small muted">Packaging is used when you pack orders, never sold. Pick the unit you count when packing: boxes in pcs, bubble wrap or tape in metres. Tick it under “Packaging given” when you record a sale or confirm an order.</p>' : ''}
  <p class="small muted">${avg == null ? 'Cost is used until you record a purchase of this item.' : 'Cost comes from your purchases, including GST and shipping.'} Changing the stock count saves a “Manual count” entry in History.</p>  ${field('Supplier', 'supplier', d.supplier, { ph: 'optional' })}
  <label class="f">Note<textarea class="input" rows="2" data-bind="note">${esc(d.note)}</textarea></label>
  <label class="switch"><input type="checkbox" data-bind="check" ${d.check ? 'checked' : ''}> Mark “⚠ check” (needs my review)</label>
  ${d.type === 'product' ? `<label class="switch"><input type="checkbox" data-bind="best" ${d.best ? 'checked' : ''}> ★ Best seller on the website</label>
  ${field('Sale price on the website (optional)', 'salePrice', d.salePrice, { type: 'number', rupee: true, ph: 'no sale' })}
  <p class="small muted">The website shows the selling price struck through and this price instead. Clear it to end the sale.</p>
  <div class="grid2">
    ${field('Also sold as a box of (pieces)', 'packOf', d.packOf, { type: 'number', ph: 'no box' })}
    ${field('Box price', 'packPrice', d.packPrice, { type: 'number', rupee: true, ph: d.packOf > 1 && d.sellPrice !== '' ? `${n(d.sellPrice) * n(d.packOf)}` : 'not set' })}
  </div>
  <p class="small muted">Stock is counted in single pieces. With a box size, Record a sale asks “Box” or “Single”, and a box takes that many pieces out of stock.</p>` : ''}
  <button class="btn primary block" data-act="saveItem">Save item</button>
  ${it ? `<div class="row">
    <button class="btn ghost grow" data-act="archiveItem">${it.archived ? 'Restore from archive' : 'Archive (hide)'}</button>
    ${refs ? '' : `<button class="btn danger grow" data-act="deleteItem" data-confirm="Tap again to delete for good">Delete</button>`}</div>
    ${!refs && ownAdj ? `<p class="small muted">Deleting also removes its ${ownAdj} stock entr${ownAdj === 1 ? 'y' : 'ies'} (opening stock or counts).</p>` : ''}
    ${refs ? `<p class="small muted">Used in ${refs} record${refs === 1 ? '' : 's'}, so it can be archived but not deleted. Archiving keeps your past profit correct.</p>` : ''}` : ''}`;
}
function refsOf(id) {
  let c = 0;
  for (const p of S.purchases) if (p.lines?.some((l) => l.itemId === id)) c++;
  for (const s of S.sales) if (expandSale(s, S.bags).some((l) => l.itemId === id) || s.consumed?.some((l) => l.itemId === id) || s.packaging?.pieces?.some((l) => l.itemId === id)) c++;
  for (const a of S.adjustments) if (a.itemId === id) c++;
  for (const b of S.bags) if (b.contents?.some((l) => l.itemId === id)) c++;
  if ([...(S.settings.giftKit || []), ...(S.settings.pouchKit || [])].some((l) => l.itemId === id)) c++;
  return c;
}

// ---------------------------------------------------------------- SELL
const blankSell = () => ({ date: today(), lines: [], shippingCharged: '', courierCost: '', packQty: {}, customer: '', note: '' });
// Items sold in boxes (packOf, e.g. 12 pencils): a Sell line is a box unless set to Single. Stock counts pieces.
const boxSize = (l) => (l.t === 'bag' ? 1 : Math.max(1, Math.floor(n(D.itemsById[l.id]?.packOf))));
const unitsPer = (l) => (l.unit === 'single' ? 1 : boxSize(l));
const unitPriceOf = (l) => {
  if (l.t === 'bag') return D.bagsById[l.id]?.price ?? 0;
  const it = D.itemsById[l.id], u = unitsPer(l);
  if (u > 1) return it?.packPrice ?? (it?.sellPrice != null ? n(it.sellPrice) * u : 0);
  return it?.sellPrice ?? 0;
};
function sellModel(d) {
  const lines = d.lines.filter((l) => l.id && n(l.qty) > 0).map((l) => (l.t === 'bag'
    ? { bagId: l.id, qty: n(l.qty), price: n(l.price), name: bagName(l.id) }
    : ((u) => ({ itemId: l.id, qty: n(l.qty) * u, price: n(l.price), name: u > 1 ? `${itemName(l.id)} (${n(l.qty)} × box of ${u})` : itemName(l.id) }))(unitsPer(l))));
  // Unknown costs stay null so the app can fill them in later instead of freezing ₹0.
  const snap = (c) => (c == null ? null : +(+c).toFixed(4));
  const consumed = expandSale({ lines }, S.bags).map((c) => ({ ...c, cost: snap(D.costs[c.itemId]) }));
  const pieces = packPieces(d.packQty, snap);
  const noCost = [...new Set([...consumed, ...pieces].filter((c) => c.cost == null).map((c) => itemName(c.itemId)))];
  const kinds = new Set(lines.map((l) => (l.bagId ? 'bag' : 'item')));
  const sale = { date: d.date || today(), kind: kinds.size > 1 ? 'custom' : kinds.has('bag') ? 'bag' : 'items', lines, consumed,
    packaging: { mode: packMode(d.packQty), pieces }, shippingCharged: n(d.shippingCharged), courierCost: n(d.courierCost), customer: d.customer.trim(), note: d.note.trim() };
  const need = {};
  for (const c of [...consumed, ...pieces]) need[c.itemId] = (need[c.itemId] || 0) + c.qty;
  const short = Object.entries(need).filter(([id, q]) => (D.stock[id] ?? 0) < q).map(([id, q]) => `${itemName(id)} (need ${q}, have ${D.stock[id] ?? 0})`);
  const noPrice = d.lines.filter((l) => l.t === 'item' && l.id && !l.priceEdited && D.itemsById[l.id]?.sellPrice == null && (unitsPer(l) === 1 || D.itemsById[l.id]?.packPrice == null)).map((l) => itemName(l.id));
  return { sale, totals: saleTotals(sale, D.costs, S.bags, D.packIn), short, noCost, noPrice, orderValue: lines.reduce((a, l) => a + l.price, 0) };
}
function viewSell() {
  const d = (S.sell ||= blankSell());
  const m = sellModel(d), t = m.totals;
  const sug = suggestPackaging(m.orderValue, S.settings.threshold);
  return `<div class="stack" data-draft="sell">
  <div class="section-head"><div><div class="eyebrow">New order</div><h2>Record a sale</h2></div><button class="btn ghost sm" data-act="resetSell">Clear</button></div>
  <div class="two-col">
   <div class="stack">
    <div class="card stack"><h3>What did they buy?</h3>
      ${d.lines.map((l, i) => `<div class="line">
        <div class="row"><span class="chip plain">${l.t === 'bag' ? 'Gift bag' : 'Item'}</span><span class="grow"></span><button class="icon-btn" data-act="rmLine" data-path="lines" data-i="${i}" aria-label="Remove line">×</button></div>
        <select class="input" data-bind="lines.${i}.id" data-rerender aria-label="${l.t === 'bag' ? 'Gift bag' : 'Item'}">${l.t === 'bag' ? bagOptions(l.id) : itemOptions(l.id, { type: 'product' })}</select>
        <div class="row"><div class="qty"><button class="icon-btn" data-act="step" data-i="${i}" data-d="-1" aria-label="One less">−</button><input class="input" type="number" inputmode="numeric" min="1" data-bind="lines.${i}.qty" value="${esc(l.qty)}" aria-label="Quantity"><button class="icon-btn" data-act="step" data-i="${i}" data-d="1" aria-label="One more">+</button></div>
        ${boxSize(l) > 1 ? `<select class="input" data-bind="lines.${i}.unit" data-rerender aria-label="Box or single"><option value="box" ${l.unit !== 'single' ? 'selected' : ''}>Box of ${boxSize(l)}</option><option value="single" ${l.unit === 'single' ? 'selected' : ''}>Single piece</option></select>` : ''}
        <label class="f grow">Price for ${l.qty || 0}${unitsPer(l) > 1 ? (n(l.qty) === 1 ? ' box' : ' boxes') : ''}<span class="prefix"><input class="input" type="number" inputmode="decimal" step="any" min="0" data-bind="lines.${i}.price" value="${esc(l.price)}"></span></label></div>
      </div>`).join('') || '<p class="muted">Add a gift bag or single items. Mix both for a “Curate Your Own” order.</p>'}
      <div class="row"><button class="btn ghost grow" data-act="addSellLine" data-t="bag">+ Gift bag</button><button class="btn ghost grow" data-act="addSellLine" data-t="item">+ Single item</button></div>
    </div>
    <div class="card stack"><h3>Delivery</h3><div class="grid2">
      ${field('Shipping charged to customer', 'shippingCharged', d.shippingCharged, { type: 'number', rupee: true, ph: '0' })}
      ${field('Courier cost you paid', 'courierCost', d.courierCost, { type: 'number', rupee: true, ph: '0' })}</div></div>
    <div class="card stack"><div class="section-head"><h3>Packaging given</h3>${sug !== 'none' && sug !== packMode(d.packQty) ? `<button class="chip check" data-act="packPreset" data-v="${sug}" style="border:0;cursor:pointer">Suggested: ${sug === 'gift' ? 'Gift kit' : 'Pouch'} · use</button>` : ''}</div>
      ${packChecklist(d, [['gift', 'Gift kit'], ['pouch', 'Pouch'], ['none', 'None']])}
    </div>
    <div class="card stack"><h3>Details</h3><div class="grid2">
      ${field('Date', 'date', d.date, { type: 'date' })}
      ${field('Customer', 'customer', d.customer, { ph: 'optional' })}</div>
      <label class="f">Note<input class="input" data-bind="note" value="${esc(d.note)}" placeholder="optional, e.g. Instagram order"></label></div>
   </div>
   <div class="card stack sticky" id="sell-preview">${sellPreview(m, t)}</div>
  </div>${recentSales()}</div>`;
}
// Past sales, newest first, so what has been recorded is visible on the Sell screen itself.
function recentSales() {
  const all = [...S.sales].sort((a, b) => str(b.date).localeCompare(str(a.date)) || str(b.createdAt).localeCompare(str(a.createdAt)));
  if (!all.length) return '';
  const list = all.slice(0, 20);
  return `<div class="card stack"><div class="section-head"><h3>Sales recorded</h3><span class="small muted">${all.length} sale${all.length === 1 ? '' : 's'}</span></div>
    <div class="list">${list.map((d) => { const t = saleTotals(d, D.costs, S.bags, D.packIn); return `<button class="li" data-act="openEntry" data-k="sales" data-id="${esc(d.id)}">
      <div class="grow"><div class="name">${esc(saleTitle(d))}</div><div class="meta">${fmtDate(d.date)}${d.customer ? ` · ${esc(d.customer)}` : ''}</div></div>
      <div class="right"><span class="num">${inr(t.revenue)}</span><span class="small ${t.profit >= 0 ? 'pos' : 'neg'}">profit ${inr(t.profit)}</span></div></button>`; }).join('')}</div>
    ${all.length > list.length ? `<button class="btn ghost block" data-act="gotoHistory">See all ${all.length} in History</button>` : ''}</div>`;
}
function sellPreview(m, t) {
  return `<h3>This sale</h3>
    <div class="sum-row"><span>Revenue</span><span>${inr(t.revenue)}</span></div>
    <div class="sum-row muted"><span>Item cost${D.packIn ? ` (incl. ${inr(t.packShare)} packaging)` : ''}</span><span>−${inr(t.itemCost)}</span></div>
    ${D.packIn ? '' : `<div class="sum-row muted"><span>Packaging</span><span>−${inr(t.packCost)}</span></div>`}
    ${noPackWarn(m.sale)}
    <div class="sum-row muted"><span>Courier</span><span>−${inr(t.courier)}</span></div>
    <div class="sum-row total"><span>Profit</span><span class="${t.profit >= 0 ? 'pos' : 'neg'}">${inr(t.profit)}</span></div>
    ${t.revenue > 0 ? `<p class="small muted">${pct(t.profit / t.revenue)} margin</p>` : ''}
    ${m.short.length ? `<div class="warn">Not enough stock: ${esc(m.short.join('; '))}. You can still save; stock will show as Out.</div>` : ''}
    ${m.noPrice.length ? `<div class="warn">No selling price for ${esc(m.noPrice.join(', '))}. Type the price on the line, or set it in Stock.</div>` : ''}
    ${m.noCost.length ? `<div class="warn">No cost set yet for ${esc(m.noCost.join(', '))}. Profit counts them as ₹0 until you add a cost in Stock; this sale updates when you do.</div>` : ''}
    <button class="btn primary block" data-act="saveSale" ${S.saving ? 'disabled' : ''}>Save sale</button>
    <button class="btn ghost block" data-act="sellToOrder">Save as a bulk or special order instead</button>
    <p class="small muted">For orders agreed on WhatsApp that are paid later. Nothing leaves stock until you confirm the order.</p>`;
}
// The Sell screen's lines as order lines (unit price = line price ÷ quantity), and the checks both saves share.
function sellProblem(d) {
  if (!d.lines.length) return 'Add at least one bag or item first.';
  if (d.lines.some((l) => !l.id)) return 'Choose a bag or item on every line, or remove the empty line.';
  if (d.lines.some((l) => !(n(l.qty) > 0))) return 'Every line needs a quantity of at least 1.';
  if (negative(d.shippingCharged, d.courierCost, ...d.lines.map((l) => l.price))) return 'Prices and delivery amounts can’t be negative.';
  return '';
}
const sellOrderLines = (d) => d.lines.filter((l) => l.id && n(l.qty) > 0).map((l) => ({ kind: l.t === 'bag' ? 'bag' : 'item', ref: l.id,
  qty: Math.floor(n(l.qty)), units: unitsPer(l), price: n(l.price) / Math.floor(n(l.qty)) }));
function sheetNewOrder() {
  const d = S.sheet.draft, lines = sellOrderLines(S.sell || blankSell()), bags = bagsIn(lines), total = lines.reduce((a, l) => a + l.qty * l.price, 0);
  const ship = d.type === 'bulk' ? 0 : ruleShip(d, total);
  return `<div class="section-head"><h2>New bulk or special order</h2><button class="icon-btn" data-act="closeSheet" aria-label="Close">×</button></div>
  <p class="small muted">${esc(orderCount(lines))} · items ${inr(total)}</p>
  <div class="filters" role="group" aria-label="Kind of order">${[['special', 'Special (under 20 bags)'], ['bulk', 'Bulk (20+ bags)']].map(([k, l]) => `<button data-act="newOrdType" data-v="${k}" aria-pressed="${d.type === k}">${l}</button>`).join('')}</div>
  ${d.type === 'bulk' && bags < BULK_BAGS ? `<div class="warn">Only ${bags} gift bag${bags === 1 ? '' : 's'}: under ${BULK_BAGS} is a special order by the policy.</div>` : ''}
  ${d.type === 'special' && bags >= BULK_BAGS ? `<div class="warn">${bags} gift bags is a bulk order by the policy (${BULK_BAGS} or more).</div>` : ''}
  <div class="grid2">${field('Customer name', 'name', d.name, { ph: 'e.g. Priya' })}${field('WhatsApp number', 'phone', d.phone, { type: 'tel', ph: '10 digits' })}</div>
  <div class="filters" role="group" aria-label="Delivery">${[['door', 'Door-to-door'], ['collect', 'Collect']].map(([k, l]) => `<button data-act="newOrdDel" data-v="${k}" aria-pressed="${d.delivery === k}">${l}</button>`).join('')}</div>
  ${d.delivery === 'door' ? `<div class="grid2">${field('Address', 'address', d.address, { ph: 'House, street, city' })}${field('PIN code', 'pin', d.pin, { ph: '6 digits', attrs: 'inputmode="numeric" maxlength="6"' })}</div>` : ''}
  <div class="grid2">${field('Needed by (party date)', 'neededBy', d.neededBy, { type: 'date' })}
    ${d.type === 'bulk' ? field('Packaging + delivery estimate you quoted', 'estimate', d.estimate, { type: 'number', rupee: true, ph: 'e.g. 600' }) : ''}</div>
  <div class="card stack">
    <div class="sum-row"><span>Items</span><span>${inr(total)}</span></div>
    ${d.type === 'bulk' ? `<div class="sum-row muted"><span>Packaging + delivery</span><span>paid later${n(d.estimate) > 0 ? `, about ${inr(d.estimate)}` : ''}</span></div>
      <div class="sum-row"><span>First payment (bags)</span><b>${inr(total)}</b></div>`
    : `<div class="sum-row muted"><span>Delivery (website rule)</span><span>${ship ? inr(ship) : 'Free'}</span></div>
      <div class="sum-row"><span>Customer pays</span><b>${inr(total + ship)}</b></div>`}</div>
  <button class="btn primary block" data-act="saveNewOrder">Save order</button>`;
}
function syncSell() {
  const d = S.sell;
  d.lines.forEach((l, i) => {
    if (!l.priceEdited) {
      l.price = +(unitPriceOf(l) * n(l.qty)).toFixed(2);
      const el = $(`[data-bind="lines.${i}.price"]`); if (el) el.value = l.price;
    }
  });
  const box = $('#sell-preview'); if (box) { const m = sellModel(d); box.innerHTML = sellPreview(m, m.totals); }
}

// ---------------------------------------------------------------- ORDERS (website)
// Every website order (placed on the site, or sent with its WhatsApp button) carries one machine-readable line:
//   Order code (please keep): TB1|TB-261013-AB12|b:cat-kuromi:1:1:259,i:it-labubu-gel-pen:2:1:20
// Each part is kind:stockroomId:qty:unitsPerQty:unitPrice (b = gift bag, i = single item; a box of
// 12 pencils is i:<pencil id>:1:12:109). Pasting the message here saves the order; confirming it
// records a normal sale, so stock and profit update exactly as for a sale typed on the Sell screen.
const ORDER_STEPS = [['new', 'New'], ['confirmed', 'Confirmed'], ['packed', 'Packed'], ['dispatched', 'Dispatched'], ['delivered', 'Delivered']];
const ORDER_LABEL = { ...Object.fromEntries(ORDER_STEPS), cancelled: 'Cancelled' };
const ORDER_NEXT = { confirmed: ['packed', 'Mark packed'], packed: ['dispatched', 'Mark dispatched'], dispatched: ['delivered', 'Mark delivered'] };
const orderChip = (s) => `<span class="chip ${s === 'new' ? 'check' : s === 'cancelled' ? 'out' : s === 'delivered' ? 'ok' : 'low'}">${esc(ORDER_LABEL[s] || s)}</span>`;
const blankOrd = () => ({ paste: '', parsed: null, filter: 'active' });
const orderCount = (lines = []) => {
  const b = lines.filter((l) => l.kind === 'bag').reduce((a, l) => a + n(l.qty), 0), i = lines.filter((l) => l.kind !== 'bag').reduce((a, l) => a + n(l.qty), 0);
  return [b && `${b} gift bag${b === 1 ? '' : 's'}`, i && `${i} item${i === 1 ? '' : 's'}`].filter(Boolean).join(' · ') || 'empty';
};
const ORDER_PREV = { packed: 'confirmed', dispatched: 'packed', delivered: 'dispatched' };
// Order kinds (policies.html#bulk). Website orders (the site, or its WhatsApp button) carry no type.
// Special (under 20 bags: more than the shop shows, or custom bags) and bulk (20 or more bags) orders are
// agreed on WhatsApp and typed in on the Sell screen. Special orders pay like website orders; bulk orders pay
// the bags first and packaging + delivery later (see BULK below).
const BULK_BAGS = 20;
const ORDER_TYPE = { special: 'Special order', bulk: 'Bulk order' };
// isBulk: see the payments ledger below.
const typeChip = (o) => (ORDER_TYPE[o?.type] ? `<span class="chip check">${o.type === 'bulk' ? 'Bulk' : 'Special'}</span>` : '');
const bagsIn = (lines = []) => lines.filter((l) => l.kind === 'bag').reduce((a, l) => a + n(l.qty), 0);
// A new order id like the website's: TB-yymmdd-XXXX (India date, 4 random letters/digits), never one already used.
function newOrderId() {
  const d = istDay().replace(/-/g, '').slice(2), abc = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  for (;;) {
    const r = crypto.getRandomValues(new Uint8Array(4));
    const id = `TB-${d}-${[...r].map((x) => abc[x % abc.length]).join('')}`;
    if (!S.orders.some((o) => o.id === id)) return id;
  }
}
// Delivery for a typed-in special order, by the website rule (bulk orders are charged later, when packed).
const ruleShip = (c, itemsTotal) => (c.delivery !== 'door' || n(itemsTotal) >= DELIVERY.freeFrom ? 0
  : DELIVERY.remote.some((p) => str(c.pin).startsWith(p)) ? DELIVERY.remoteFee : DELIVERY.fee);
let orderStepAt = 0; // a status button that appears under the finger right after a change ignores that tap
// After a status change the sheet redraws: keep focus on its next button and say what happened.
const afterOrderStep = (msg) => setTimeout(() => { ($('.sheet .btn.primary') || $('.sheet'))?.focus({ preventScroll: true }); $('#sr').textContent = msg; }, 60);
// Website stock is out of date once an order is confirmed or cancelled after the last stock file.
// A cancel only changes website stock when the order had been confirmed (it held a sale).
const stockStale = () => { const last = str(S.web?.stockExportedAt); return S.orders.filter((o) => (o.history || []).some((h) => h.status === 'confirmed' && str(h.at) > last) || (o.history || []).some((h) => h.status === 'cancelled' && str(h.at) > last) && (o.history || []).some((h) => h.status === 'confirmed')).length; };
// Website orders still New and unpaid a day after they came in. They hold no stock. Bulk and special orders
// are paid by link on WhatsApp's timing, and a paid order is never dropped here (its money would be kept).
const STALE_MS = 24 * 3600e3, STALE_NOTE = 'Unpaid for 24 hours';
const staleOrders = () => S.orders.filter((o) => o.status === 'new' && !o.type && !paysOf(o).length && Date.now() - Date.parse(o.createdAt || '') > STALE_MS).sort((a, b) => str(a.createdAt).localeCompare(str(b.createdAt)));
const ago = (iso) => { const h = Math.floor((Date.now() - Date.parse(iso)) / 3600e3); return h < 48 ? `${h} hours ago` : `${Math.floor(h / 24)} days ago`; };
function staleCard() {
  const list = staleOrders(); if (!list.length) return '';
  const k = list.length, s = k === 1 ? '' : 's';
  return `<div class="card stack" role="status" style="border:2px solid var(--low)">
    <div><h3>${k} order${s} unpaid for over 24 hours</h3><p class="small muted">Still New, so no stock is taken. Check WhatsApp for payment screenshots first: open and confirm any order that has paid.</p></div>
    <div class="list">${list.map((o) => `<button class="li" data-act="openOrder" data-id="${esc(o.id)}"><div class="grow"><div class="name">${esc(o.customer?.name || 'Customer')} · ${esc(o.id)}</div><div class="meta">${esc(ago(o.createdAt))} · ${orderCount(o.lines)}</div></div><div class="right"><span class="num">${inr(o.total)}</span></div></button>`).join('')}</div>
    <button class="btn danger block" data-act="cancelStale" data-confirm="Tap again to cancel ${k} order${s}">Cancel ${k === 1 ? 'this order' : `these ${k} orders`}</button>
  </div>`;
}

// Website delivery rule (keep in step with tadaboo/website/catalog.js → delivery): every order ships;
// ₹99, or ₹149 to the North East (PIN codes starting 78, 79, 737), free when the items total ₹999 or more.
// Used only when an order doesn't state its delivery charge.
const DELIVERY = { fee: 99, remoteFee: 149, remote: ['78', '79', '737'], freeFrom: 999 };
// The delivery charge written in the order, or null when it doesn't say. Formats:
// WhatsApp "Delivery: Door-to-door to Delhi · ₹99 · est. …" (or "· Free"); inbox "Door-to-door delivery to Delhi · ₹99 (items ₹349)";
// and the earlier site's "Delivery charge: ₹99" / "Door-to-door delivery (₹99)".
function feeInText(t) {
  const v = /^Delivery charge:[ \t]*(.+)$/mi.exec(t)?.[1]
    || /^Delivery:[ \t]*Door[^\n·]*·[ \t]*(Free|₹[ \t]*[\d,.]+)/mi.exec(t)?.[1]
    || /^Delivery:[ \t]*Door[^(\n]*\((free|₹[^)]*)\)/mi.exec(t)?.[1] || '';
  if (/^\s*free/i.test(v)) return 0;
  const m = /₹?\s*([\d,]+(?:\.\d+)?)/.exec(v); return m ? n(m[1].replace(/,/g, '')) : null;
}
// The 6-digit PIN code in the order's address, PIN or pincode line.
const pinIn = (t) => /^(?:Address|PIN|Pincode)\b[^\n]*?\b([1-8]\d{5})\b/mi.exec(str(t))?.[1] || '';
/** Delivery to charge for an order: what the order says, else the website rule. */
const shipDefault = (o, itemsTotal) => {
  const f = o.deliveryFee ?? (o.raw ? feeInText(o.raw) : null);
  if (f != null) return f;
  if (o.customer?.delivery !== 'door') return 0;
  if (n(itemsTotal) >= DELIVERY.freeFrom) return 0;
  const pin = pinIn(o.raw);
  return DELIVERY.remote.some((p) => pin.startsWith(p)) ? DELIVERY.remoteFee : DELIVERY.fee;
};
// copy of website/santa-rules.js — keep in step
// Santa's Sleigh Run coupon line, "Santa code: SANTA-7KQ2 −₹100". parseCouponLine reads it; spread shares the
// rupees over the eligible lines (each gets `off`, whole rupees off its line total). Unit `price` can turn
// fractional, so totals use `off`.
const SANTA_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const SANTA_LINE_RE = new RegExp('^[ \\t]*Santa code:[ \\t]*(SANTA-[' + SANTA_ALPHABET + ']{4})[ \\t]*[\\u2212\\-][ \\t]*\\u20B9[ \\t]*(\\d+)', 'im');
// Chocolate Bar Squishy, 7 Pcs Aesthetic Stationery Set, Dumpling Bun Squishy: catalog ids, then the Stockroom ids ("sid") order codes carry.
const EXCLUDED = ['chocolate-squishy', '7pc-aesthetic', 'dumpling-squishy', 'sjyw6kcu5knaynk3mtxv', 'it-7pc-aesthetic', '7j1kki5qus1llbyd2lbl'];
function santaEligible(l) { return !(l.kind === 'item' && EXCLUDED.indexOf(l.ref) !== -1); }
function parseCouponLine(text) {
  const m = SANTA_LINE_RE.exec(String(text == null ? '' : text));
  if (!m) return null;
  const amount = parseInt(m[2], 10);
  return amount === 50 || amount === 100 || amount === 200 ? { code: m[1].toUpperCase(), amount } : null;
}
function spread(lines, amount) {
  const idx = []; let total = 0;
  lines.forEach((l, i) => { if (santaEligible(l)) { idx.push(i); total += l.price * l.qty; } });
  const offs = {};
  if (total > 0 && amount > 0) {
    const take = Math.min(amount, total); let given = 0, big = idx[0];
    idx.forEach((i) => {
      const lt = lines[i].price * lines[i].qty;
      offs[i] = Math.min(lt, Math.floor(take * lt / total));
      given += offs[i];
      if (lt > lines[big].price * lines[big].qty) big = i;
    });
    offs[big] += take - given;
  }
  return lines.map((l, i) => {
    const o = {};
    Object.keys(l).forEach((k) => { o[k] = l[k]; });
    const off = offs[i] || 0;
    o.off = off;
    o.price = off ? l.price - off / l.qty : l.price;
    return o;
  });
}
// end copy of website/santa-rules.js
// The coupon line of an order. Website inbox leads: only the inbox's own `coupon` field counts (opts.coupon), never the
// buyer's free text. Pasted text: a line-start "Santa code" line AFTER the TB1| code line (the site writes it right after
// the code), the last one. `bad` = a Santa code line whose amount isn't a game amount, so it was ignored.
function couponOf(t, at, opts) {
  if (opts && 'coupon' in opts) {
    const v = str(opts.coupon), c = parseCouponLine(v);
    return { coupon: c, bad: !c && /^[ \t]*Santa code:/im.test(v) };
  }
  const lines = at < 0 ? [] : t.slice(at).split('\n').map((x) => x.replace(/^[ \t]*coupon:/i, ''));
  let bad = false;
  for (let i = lines.length - 1; i >= 0; i--) {
    const c = parseCouponLine(lines[i]);
    if (c) return { coupon: c, bad: false };
    if (/^[ \t]*Santa code:/i.test(lines[i])) bad = true;
  }
  return { coupon: null, bad };
}
function parseOrder(text, opts) {
  const t = str(text);
  // WhatsApp can wrap the long code line; take everything after "TB1|" up to a blank line, minus spaces.
  // In the website inbox other fields (e.g. offers_whatsapp) can follow the code line, so it also stops at the next field name.
  const at = t.indexOf('TB1|'), codeText = at < 0 ? '' : t.slice(at).split(/\n\s*\n|\n(?=[ \t]*(?:offers_whatsapp|Offers on WhatsApp|website|order_id|name|phone|delivery|address|pincode|note|items|total|coupon|Santa code)[ \t]*:)/i)[0].replace(/\s+/g, '');
  const m = /^TB1\|(TB-\d{6}-[A-Z0-9]{4})\|([^\s]+)/.exec(codeText);
  if (!m) return { error: 'No TadaBoo order code found. Paste the whole WhatsApp message, or the order’s details from the website order inbox, including the code that starts “TB1|”.' };
  const lines = [];
  for (const part of m[2].split(',')) {
    const f = part.split(':');
    const qty = Math.floor(n(f[2])), units = Math.max(1, Math.floor(n(f[3]))), price = n(f[4]);
    if (f.length !== 5 || !/^[bi]$/.test(f[0]) || !f[1] || !(qty > 0) || price < 0) return { error: `Part of the order code can’t be read: “${part}”. Ask the customer to resend the order from the website.` };
    lines.push({ kind: f[0] === 'b' ? 'bag' : 'item', ref: f[1], qty, units, price });
  }
  const line = (label) => (new RegExp(`^${label}:[ \\t]*(.+)$`, 'mi').exec(t)?.[1] || '').trim().slice(0, 300);
  return {
    id: m[1], code: m[0], lines, deliveryFee: feeInText(t), ...((cp) => ({ coupon: cp.coupon, ...(cp.bad ? { couponBad: true } : {}) }))(couponOf(t, at, opts)),
    customer: { name: line('Name'), phone: line('Phone'), delivery: /door/i.test(line('Delivery')) ? 'door' : 'collect', address: line('Address'), note: line('(?:Gift )?note'),
      offers: ((v) => (/^yes/i.test(v) ? 'yes' : /^no/i.test(v) ? 'no' : ''))(line('(?:Offers on WhatsApp|offers_whatsapp)')) },
    raw: t.slice(0, 4000),
  };
}
// Gift kits default to one per gift bag, plus one for the loose items of a custom bag.
const defaultKits = (lines) => lines.reduce((a, l) => a + (l.kind === 'bag' ? l.qty : 0), 0) + (lines.some((l) => l.kind === 'item') ? 1 : 0);
/** Lines with names and checks, and the sale this order would record. opts: pack, kits, shippingCharged, courierCost. */
function orderModel(o, opts = {}) {
  const lines = (o.lines || []).map((l) => {
    const rec = l.kind === 'bag' ? D.bagsById[l.ref] : D.itemsById[l.ref];
    return { ...l, name: rec ? nameOf(rec) : `Unknown ${l.kind === 'bag' ? 'gift bag' : 'item'} (${l.ref})`, known: !!rec && !rec.archived, total: n(l.qty) * n(l.price),
      priceDiff: !rec ? null : l.kind === 'bag' ? (rec.price != null && n(rec.price) !== n(l.price) ? n(rec.price) : null)
        : rec.sellPrice == null ? null : l.units === 1 ? (n(rec.sellPrice) !== n(l.price) ? n(rec.sellPrice) : null)
        : (n(l.price) / l.units < n(rec.sellPrice) / 2 || n(l.price) / l.units > n(rec.sellPrice) * 2 ? n(rec.sellPrice) * l.units : null) };
  });
  // Santa code: the discount comes off the eligible lines' totals (`off`), so sale prices, profit and the order total are after it.
  const cp = o.coupon && n(o.coupon.amount) > 0 ? o.coupon : null;
  const listTotal = lines.reduce((a, l) => a + l.total, 0);
  const offs = cp ? spread(lines.map((l) => ({ kind: l.kind, ref: l.ref, qty: l.qty, price: n(l.price) })), n(cp.amount)).map((x) => x.off) : [];
  lines.forEach((l, i) => { l.off = offs[i] || 0; l.paid = l.total - l.off; });
  const discount = lines.reduce((a, l) => a + l.off, 0);
  const snap = (c) => (c == null ? null : +(+c).toFixed(4));
  const saleLines = lines.filter((l) => l.known).map((l) => (l.kind === 'bag'
    ? { bagId: l.ref, qty: l.qty, price: l.paid, name: l.name }
    : { itemId: l.ref, qty: l.qty * l.units, price: l.paid, name: l.units > 1 ? `${l.name} (${l.qty} × box of ${l.units})` : l.name }));
  const consumed = expandSale({ lines: saleLines }, S.bags).map((c) => ({ ...c, cost: snap(D.costs[c.itemId]) }));
  // Packaging: what the owner ticked, or (before that) the order's kit × kits, by default one gift kit per bag.
  const packQty = opts.packQty || kitQty(opts.pack || 'gift', opts.kits ?? defaultKits(lines));
  const pieces = packPieces(packQty, snap), pack = packMode(packQty);
  const kinds = new Set(saleLines.map((l) => (l.bagId ? 'bag' : 'item')));
  const sale = { date: today(), kind: kinds.size > 1 ? 'custom' : kinds.has('bag') ? 'bag' : 'items', lines: saleLines, consumed,
    packaging: { mode: pack, pieces }, shippingCharged: n(opts.shippingCharged), courierCost: n(opts.courierCost),
    customer: str(o.customer?.name).trim(), note: `${ORDER_TYPE[o.type] || 'Website order'} ${o.id}`, orderId: o.id };
  const need = {};
  for (const c of [...consumed, ...pieces]) need[c.itemId] = (need[c.itemId] || 0) + c.qty;
  const short = Object.entries(need).filter(([id, q]) => (D.stock[id] ?? 0) < q).map(([id, q]) => `${itemName(id)} (need ${q}, have ${D.stock[id] ?? 0})`);
  return { lines, sale, totals: saleTotals(sale, D.costs, S.bags, D.packIn), short, unknown: lines.filter((l) => !l.known), total: listTotal - discount, listTotal, discount, coupon: cp ? { code: str(cp.code), amount: discount } : null, pack, pieces, packQty: packGiven(packQty) };
}
const orderLinesHtml = (m) => `<div class="list">${m.lines.map((l) => `<div class="li" style="cursor:default">
    <div class="grow"><div class="name">${esc(l.qty)} × ${esc(l.name)}</div>
      <div class="meta">${l.kind === 'bag' ? 'Gift bag' : l.units > 1 ? `Box of ${esc(l.units)}` : 'Item'} · ${inr(l.price)} each${l.priceDiff != null ? ` · <span class="warnc">Stockroom price ${inr(l.priceDiff)}${l.units > 1 ? ` (₹${esc(n(l.priceDiff) / l.units)} a piece)` : ''}</span>` : ''}</div></div>
    <div class="right"><span class="num">${inr(l.total)}</span>${l.known ? '' : '<span class="chip out">Not found</span>'}</div></div>`).join('')}</div>`;
// Santa code on an order: the "Santa code SANTA-XXXX −₹N" row, and a warning when another open order already carries the code.
const couponRowHtml = (m, o) => (m.coupon && m.discount ? `<div class="sum-row coupon-row"><span>Santa code ${esc(m.coupon.code)}</span><span>−${inr(m.discount)}</span></div>` : '')
  + (o?.couponBad ? '<div class="warn" role="alert">Santa code amount not recognised: no discount was taken off. Check the order with the customer.</div>' : '');
const couponClash = (code, id) => (code ? S.orders.find((x) => x.id !== id && x.status !== 'cancelled' && x.coupon?.code === code) : null);
const couponWarnHtml = (m, id) => { const c = m.coupon && couponClash(m.coupon.code, id); return c ? `<div class="warn" role="alert">This Santa code is already on order ${esc(c.id)}.</div>` : ''; };
// Delivery is worked out on the items total before the Santa code (today's after-10% total).
const listTotalOf = (o) => (o.coupon ? (o.lines || []).reduce((a, l) => a + n(l.qty) * n(l.price), 0) : n(o.total));
const customerHtml = (c) => `<div class="small muted">${[c?.name && `<b>${esc(c.name)}</b>`, c?.phone && esc(c.phone), c?.delivery === 'door' ? `Door-to-door${c.address ? `: ${esc(c.address)}` : ''}` : 'Collect / discuss', c?.note && `Gift note: “${esc(c.note)}”`, c?.offers === 'yes' && 'OK to send offers', c?.offers === 'no' && 'No offers please'].filter(Boolean).join(' · ')}</div>`;

function viewOrders() {
  const d = (S.ord ||= blankOrd());
  const p = d.parsed, m = p && !p.error ? orderModel(p) : null, dup = p && !p.error && S.orders.find((o) => o.id === p.id);
  const groups = { active: (o) => !['delivered', 'cancelled'].includes(o.status), typed: (o) => !!o.type && o.status !== 'cancelled', delivered: (o) => o.status === 'delivered', cancelled: (o) => o.status === 'cancelled', all: () => true };
  const list = S.orders.filter(groups[d.filter] || groups.active).sort((a, b) => str(b.createdAt).localeCompare(str(a.createdAt)));
  const waiting = S.orders.filter((o) => o.status === 'new').length;
  return `<div class="stack" data-draft="orders">
  <div class="section-head"><div><div class="eyebrow">Website</div><h2>Orders</h2></div>
    <button class="btn ghost sm" data-act="stockFile" ${S.downloads ? '' : 'hidden'}>Website stock file</button></div>
  ${webInLine()}
  ${staleCard()}
  ${attentionCard()}
  ${stockStale() ? `<div class="warn" role="status">Website stock is out of date: ${stockStale()} order${stockStale() === 1 ? '' : 's'} changed since the last stock file. ${S.downloads ? 'Tap “Website stock file” and upload it with the website, or a' : 'A'}sk Tadaboo to “refresh the website stock”.</div>` : ''}
  <div class="card stack"><h3>Add a website or WhatsApp order</h3>
    <label class="f">Paste the WhatsApp message, or the order from the website inbox<textarea class="input" rows="4" data-bind="paste" placeholder="Hi TadaBoo! I'd like to order (TB-…)">${esc(d.paste)}</textarea></label>
    <div class="row"><button class="btn primary grow" data-act="ordRead">Read order</button>${d.paste || p ? '<button class="btn ghost" data-act="ordClear">Clear</button>' : ''}</div>
    ${p?.error ? `<div class="err" role="alert">${esc(p.error)}</div>` : ''}
    ${m ? `<div class="stack">
      <div class="section-head"><h3>${esc(p.id)}</h3><span class="num"><b>${inr(m.total)}</b></span></div>
      ${customerHtml(p.customer)}
      ${orderLinesHtml(m)}
      ${couponRowHtml(m, p)}
      ${((f) => `<div class="sum-row muted"><span>Delivery${p.deliveryFee == null && p.customer.delivery === 'door' ? ' (website rule)' : ''}</span><span>${f ? inr(f) : 'Free'}</span></div>
      <div class="sum-row"><span>Customer pays</span><b>${inr(m.total + f)}</b></div>`)(shipDefault(p, m.listTotal))}
      ${couponWarnHtml(m, p.id)}
      ${dup ? `<div class="warn">This order is already saved (${esc(ORDER_LABEL[dup.status] || dup.status)}). <button class="btn ghost sm" data-act="openOrder" data-id="${esc(dup.id)}">Open it</button></div>` : ''}
      ${m.unknown.length ? `<div class="err">Not in the Stockroom: ${esc(m.unknown.map((l) => l.ref).join(', '))}. Add or restore them before confirming.</div>` : ''}
      ${m.short.length ? `<div class="warn">Not enough stock right now: ${esc(m.short.join('; '))}.</div>` : ''}
      ${m.lines.some((l) => l.priceDiff != null) ? '<div class="warn" role="alert">A price in this message differs from the Stockroom. Check it before confirming.</div>' : ''}
      ${dup ? '' : '<button class="btn primary block" data-act="saveOrder">Save order</button>'}
    </div>` : ''}
  </div>
  <div class="section-head"><h3>${waiting ? `${waiting} waiting to confirm` : 'All orders'}</h3></div>
  <div class="filters" role="group" aria-label="Show orders">${[['active', 'Open'], ['typed', 'Bulk & special'], ['delivered', 'Delivered'], ['cancelled', 'Cancelled'], ['all', 'All']].map(([k, l]) => `<button data-act="ordFilter" data-v="${k}" aria-pressed="${d.filter === k}">${l}</button>`).join('')}</div>
  ${list.length ? `<div class="card" style="padding-block:4px"><div class="list">${list.map((o) => `<button class="li" data-act="openOrder" data-id="${esc(o.id)}">
      <div class="grow"><div class="name">${esc(o.customer?.name || 'Customer')} · ${esc(o.id)}</div><div class="meta">${fmtDate(str(o.createdAt).slice(0, 10))} · ${orderCount(o.lines)}${o.neededBy ? ` · needed by ${fmtDate(o.neededBy)}` : ''}</div></div>
      <div class="right"><span class="num">${inr(o.total)}</span>${typeChip(o)}${orderChip(o.status)}${payChip(o)}</div></button>`).join('')}</div></div>`
    : `<div class="card empty"><h3>No ${d.filter === 'all' ? '' : esc({ active: 'open', typed: 'open bulk or special', delivered: 'delivered', cancelled: 'cancelled' }[d.filter] || '') + ' '}orders</h3><p>${d.filter === 'typed' ? 'Bulk and special orders are typed in on the Sell screen: add the bags, then “Save as a bulk or special order”.' : 'Paste an order above to add it.'}</p></div>`}
</div>`;
}
function openOrderSheet(id) {
  const o = S.orders.find((x) => x.id === id); if (!o) return toast('This order was removed elsewhere.', true);
  const draft = { shippingCharged: o.shippingCharged ?? (o.status === 'new' ? shipDefault(o, listTotalOf(o)) : ''), courierCost: o.courierCost ?? '', packQty: o.packQty ? Object.fromEntries(Object.entries(o.packQty).map(([k, v]) => [k, String(v)])) : kitQty(o.pack || 'gift', o.kits ?? defaultKits(o.lines || [])), tracking: o.tracking || '',
    payAmt: '', payVia: 'upi', payRef: '', payAt: localDT(),
    estimate: o.bulk?.estimate ?? '', charge: o.bulk?.charge ?? '', linkAt: o.bulk?.linkAt ? localDT(o.bulk.linkAt) : '', refundRef: '' };
  S.sheet = { kind: 'order', id, draft, orig: JSON.stringify(draft) }; renderSheet();
}
function sheetOrder() {
  const { id, draft: d } = S.sheet, o = S.orders.find((x) => x.id === id);
  if (!o) return `<div class="section-head"><h2>Order</h2><button class="icon-btn" data-act="closeSheet" aria-label="Close">×</button></div><p class="muted">This order was removed elsewhere.</p>`;
  const m = orderModel(o, d), t = m.totals, st = o.status, done = st === 'delivered' || st === 'cancelled';
  const stepAt = ORDER_STEPS.findIndex(([k]) => k === st);
  return `<div class="section-head"><h2>${esc(o.id)}</h2><button class="icon-btn" data-act="closeSheet" aria-label="Close">×</button></div>
  ${o.type ? `<div class="row">${typeChip(o)}<span class="small muted">${esc(ORDER_TYPE[o.type])} · agreed on WhatsApp${o.neededBy ? ` · needed by <b>${fmtDate(o.neededBy)}</b>` : ''}</span></div>` : ''}
  <div class="row">${orderChip(st)}<span class="small muted">${st === 'cancelled' ? (o.cancelReason ? `${esc(o.cancelReason)}. ` : '') + ((o.history || []).some((h) => h.status === 'confirmed') ? 'Stock was put back.' : 'It was never confirmed, so stock did not change.') : ORDER_STEPS.map(([k, l], i) => `<span style="${i <= stepAt ? 'color:var(--ink);font-weight:700' : ''}">${l}</span>`).join(' → ')}</span></div>
  ${customerHtml(o.customer)}
  ${o.cancelledByBuyer && st !== 'cancelled' ? `<div class="err" role="alert">The buyer cancelled this order on the website (${esc(fmtDT(o.cancelledByBuyer.at))}) and was refunded automatically. Don’t send it: press Cancel order to put the stock back.</div>` : ''}
  <div class="card" style="padding-block:4px">${orderLinesHtml(m)}</div>
  ${(m.coupon && m.discount) || o.couponBad ? `<div class="card" style="padding-block:8px">${couponRowHtml(m, o)}</div>` : ''}
  ${st === 'cancelled' ? '' : couponWarnHtml(m, o.id)}
  ${st === 'new' ? `
    ${m.unknown.length ? `<div class="err">Not in the Stockroom: ${esc(m.unknown.map((l) => l.ref).join(', '))}. Add or restore them, then confirm.</div>` : ''}
    ${m.short.length ? `<div class="warn">Not enough stock: ${esc(m.short.join('; '))}. You can still confirm; stock will show as Out.</div>` : ''}
    <div class="card stack"><h3>Packaging given</h3>
      ${packChecklist(d, [['gift', `Gift kit × ${Math.max(1, defaultKits(o.lines || []))}`], ['pouch', 'Pouch'], ['none', 'None']])}</div>
    ${isBulk(o) ? '<p class="small muted">Packaging + delivery for a bulk order is charged later, once it is packed (see below).</p>' : `<div class="card stack"><h3>Delivery</h3>
      <div class="grid2">
        ${field('Shipping charged', 'shippingCharged', d.shippingCharged, { type: 'number', rupee: true, ph: '0' })}
        ${field('Courier cost', 'courierCost', d.courierCost, { type: 'number', rupee: true, ph: '0' })}</div>
      <p class="small muted">Shipping charged is filled in from the order (₹${DELIVERY.fee}, ₹${DELIVERY.remoteFee} to the North East, free from ₹${DELIVERY.freeFrom}). Change it if needed.</p></div>`}
    <div class="card stack" id="order-preview">${orderPreview(m, t)}</div>
    <button class="btn primary block" data-act="saveOrderConfirm" ${m.unknown.length ? 'disabled' : ''}>Confirm order and update stock</button>`
  : `<div class="card stack"><div class="sum-row"><span>Order total</span><b>${inr(o.total)}</b></div>
      ${o.saleId && !S.sales.some((x) => x.id === o.saleId) && st !== 'cancelled' ? '<div class="warn">This order’s sale was deleted in History, so its stock is no longer taken off.</div>' : ''}
      ${o.saleId && S.sales.some((x) => x.id === o.saleId) ? `<div class="sum-row muted"><span>Recorded as a sale</span><button class="btn ghost sm" data-act="openEntry" data-k="sales" data-id="${esc(o.saleId)}">Open sale</button></div>` : ''}</div>
    ${st === 'packed' ? field('Courier / tracking (optional)', 'tracking', d.tracking, { ph: 'e.g. DTDC 7X123…' }) : o.tracking ? `<p class="small muted">Tracking: ${esc(o.tracking)}</p>` : ''}
    ${ORDER_NEXT[st] ? nextStepBtn(o, st) : ''}
    ${ORDER_PREV[st] ? `<button class="btn ghost sm" data-act="saveOrderBack">Undo: back to ${esc(ORDER_LABEL[ORDER_PREV[st]])}</button>` : ''}`}
  ${isBulk(o) && st !== 'cancelled' ? bulkCard(o, d) : ''}
  ${st === 'cancelled' ? refundCard(o, d) : paymentCard(o, d)}
  ${done ? '' : `<button class="btn danger block" data-act="deleteOrderCancel" data-confirm="${[o.saleId ? 'Tap again to cancel and put the stock back' : 'Tap again to cancel this order', owedOnCancel(o) > 0 ? `. You will need to refund ${inr(owedOnCancel(o))}` : ''].join('')}">Cancel order</button>`}`;
}
// Next status button. Bulk orders go out only once packaging + delivery is paid (policy). A website order can
// still be cancelled by the buyer for 2 hours after it was placed, so sending it sooner needs a second tap.
const CANCEL_WINDOW_MS = 2 * 3600e3;
function nextStepBtn(o, st) {
  const [to, label] = ORDER_NEXT[st];
  if (to === 'dispatched' && isBulk(o) && !kindDone(o, 'delivery'))
    return `<button class="btn primary block" disabled>${label}</button><p class="small muted">Bulk orders are sent only after packaging + delivery is paid.</p>`;
  const until = Date.parse(o.placedAt || o.createdAt || '') + CANCEL_WINDOW_MS, young = to === 'dispatched' && !o.type && Date.now() < until;
  return `<button class="btn primary block" data-act="saveOrderStatus" data-v="${to}" ${young ? 'data-confirm="Tap again only if the buyer said OK on WhatsApp: they can still cancel"' : ''}>${label}</button>
    ${young ? `<p class="small muted">The buyer can cancel this order on the website until ${esc(fmtDT(until))}. Send it after that.</p>` : ''}`;
}

// ---------------------------------------------------------------- payments ledger
// o.pays: [{ kind: 'order' | 'bags' | 'delivery', amount (₹ received), via: 'upi' | 'razorpay' | 'cash', ref, id?, at (ISO), by? }]
//   'order' = the one payment of a website or special order; a bulk order pays 'bags' first, 'delivery' (packaging +
//   delivery) later. by: 'hourly' = recorded by the hourly update from the order inbox (Razorpay, verified there).
// o.payment mirrors the first payment ({ paid, amount, ref, date, at, via, id }), as older orders and receipts read it;
//   an order with only o.payment (from before pays) reads as one 'order' payment by UPI.
// o.unmarked: [{ id, at }]: payments the owner removed, which the hourly update must not record again.
// o.refundDue: what the buyer must get back after a cancel; o.refunds: [{ amount, ref, at }] what was sent.
// tadaboo/scripts/import_orders.mjs slices this block out of app.js: keep it self-contained (uses only n, str).
const isBulk = (o) => o?.type === 'bulk';
const mainKind = (o) => (isBulk(o) ? 'bags' : 'order');
function paysOf(o) {
  if (Array.isArray(o?.pays)) return o.pays;
  const p = o?.payment;
  return p?.paid ? [{ kind: mainKind(o), amount: n(p.amount), via: p.via || 'upi', ref: str(p.ref), ...(p.id ? { id: p.id } : {}), at: p.date || p.at || '', ...(p.by ? { by: p.by } : {}) }] : [];
}
const hasPay = (o, kind) => paysOf(o).some((p) => p.kind === kind);
const mainPaid = (o) => kindDone(o, mainKind(o)); // kindDone (outside this block): paid in full; never called by the import script
const paidIn = (o) => paysOf(o).reduce((a, p) => a + n(p.amount), 0);
const refundOwed = (o) => Math.max(0, n(o?.refundDue) - (o?.refunds || []).reduce((a, r) => a + n(r.amount), 0));
const istDateOf = (iso) => { const t = Date.parse(iso); return Number.isFinite(t) ? new Date(t + 5.5 * 3600e3).toISOString().slice(0, 10) : ''; };
function payMirror(o, pays) {
  const p = pays.find((x) => x.kind === mainKind(o)), sum = pays.filter((x) => x.kind === mainKind(o)).reduce((a, x) => a + n(x.amount), 0);
  return p ? { paid: true, amount: sum, ref: str(p.ref), date: istDateOf(p.at), at: p.at, via: p.via, ...(p.id ? { id: p.id } : {}), ...(p.by ? { by: p.by } : {}) } : { paid: false };
}
// ---------------------------------------------------------------- end payments ledger

const VIA = { upi: 'UPI', razorpay: 'Razorpay', cash: 'Cash' };
const PAY_KIND = { order: 'Payment', bags: 'Bag payment', delivery: 'Packaging + delivery' };
// A local date-time box's value (YYYY-MM-DDTHH:MM) for an ISO time, or for now.
const localDT = (iso) => { const d = iso ? new Date(iso) : new Date(); if (Number.isNaN(+d)) return ''; d.setMinutes(d.getMinutes() - d.getTimezoneOffset()); return d.toISOString().slice(0, 16); };
const fmtDT = (t) => { const d = new Date(t); return Number.isNaN(+d) ? '' : d.toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }); };
const dueFor = (o, kind, d) => (kind === 'delivery' ? n(o.bulk?.charge) : kind === 'bags' ? n(o.total) : due(o, d));
const payKinds = (o) => (isBulk(o) ? ['bags', ...(o.bulk?.charge != null ? ['delivery'] : [])] : ['order']);
// Paid in full for one kind (part payments add up; within ₹1 counts). A kind with nothing due counts once anything is paid.
const paidFor = (o, kind) => paysOf(o).filter((p) => p.kind === kind).reduce((a, p) => a + n(p.amount), 0);
const kindDone = (o, kind) => { const due = dueFor(o, kind); return hasPay(o, kind) && paidFor(o, kind) >= due - 1; };
const nextPayKind = (o) => payKinds(o).find((k) => !kindDone(o, k));
function payChip(o) {
  if (o.status === 'cancelled') return refundOwed(o) > 0 ? '<span class="chip out">Refund due</span>' : '';
  if (!mainPaid(o)) return hasPay(o, mainKind(o)) ? '<span class="chip low">Part paid</span>' : `<span class="chip plain">${isBulk(o) ? 'Bags unpaid' : 'Unpaid'}</span>`;
  if (isBulk(o) && !kindDone(o, 'delivery')) return o.bulk?.linkAt ? '<span class="chip low">Delivery due</span>' : '<span class="chip ok">Bags paid</span>';
  return '<span class="chip ok">Paid</span>';
}

// ---------------------------------------------------------------- bulk orders (policies.html#bulk)
// Bags are paid first. Packaging + delivery is not in that payment: an estimate is given on WhatsApp before the
// buyer pays, the exact charge and a second payment link once the package is ready, and it ships after that is paid.
// Exact charge above the estimate: the buyer may opt out for a full refund. The 2-hour cancel window starts at
// the bag payment. Second link unpaid 24 hours after it was sent: held 7 days, then cancelled with no refund.
const DAY_MS = 24 * 3600e3, HOLD_DAYS = 7;
function bulkDates(o) {
  const bags = paysOf(o).find((p) => p.kind === 'bags'), link = Date.parse(o.bulk?.linkAt || '');
  const out = { cancelBy: bags ? Date.parse(bags.at) + CANCEL_WINDOW_MS : null };
  if (Number.isFinite(link)) { out.due = link + DAY_MS; out.holdEnd = out.due + HOLD_DAYS * DAY_MS; }
  return out;
}
// The bulk order's sale carries its packaging + delivery revenue. Returns false (and says so) if that write failed.
async function syncBulkSale(o, amount) {
  if (!o.saleId || !S.sales.some((x) => x.id === o.saleId)) return true;
  if (await write(() => S.db.collection('sales').doc(o.saleId).update({ shippingCharged: amount }))) return true;
  toast(`Payment saved, but the sale wasn’t updated. Tap “Fix sale” on the order.`, true); return false;
}
const saleOutOfStep = (o) => { const s = isBulk(o) && o.saleId && S.sales.find((x) => x.id === o.saleId); return !!s && n(s.shippingCharged) !== n(o.shippingCharged); };
// Identifies one payment for Undo. New payments carry a random uid; others fall back to everything they hold,
// so two rows share a key only when they are identical (and removing either gives the same result).
const payKey = (p) => str(p.uid || p.id || [p.ref, p.kind, p.amount, p.via, p.at].join('|'));
const higherThanEstimate = (o) => o.bulk?.estimate != null && o.bulk?.charge != null && n(o.bulk.charge) > n(o.bulk.estimate);
function bulkCard(o, d) {
  const b = o.bulk || {}, t = bulkDates(o), now = Date.now(), delPaid = kindDone(o, 'delivery'), confirmed = o.status !== 'new';
  const dateRow = (l, v, strong) => `<div class="sum-row${strong ? '' : ' muted'}"><span>${l}</span><span>${esc(fmtDT(v))}</span></div>`;
  let state;
  if (delPaid) state = '<div class="sum-row"><span>Packaging + delivery paid</span><span class="chip ok">Ready to send</span></div>';
  else if (!mainPaid(o)) state = '<p class="small muted">Waiting for the bag payment. Record it under Payment when it comes in.</p>';
  else if (!confirmed) state = '<p class="small muted">Bags paid. Confirm the order to take the bags out of stock, then pack it.</p>';
  else if (!t.due) state = '<p class="small muted">When the package is ready: type the exact packaging + delivery charge, send the buyer a Razorpay payment link for it, and save the time you sent it.</p>';
  else if (now < t.due) state = `<div class="warn">Second payment due by ${esc(fmtDT(t.due))} (${Math.max(1, Math.ceil((t.due - now) / 3600e3))} h left).</div>`;
  else if (now < t.holdEnd) state = `<div class="warn">Second payment is late. Holding the package until ${esc(fmtDT(t.holdEnd))}; after that the order is cancelled with no refund.</div>`;
  else state = '<div class="err">Held for 7 days and still not paid: cancel it with no refund.</div>';
  return `<div class="card stack"><div class="section-head"><h3>Packaging + delivery</h3>${b.estimate != null ? `<span class="small muted">estimate ${inr(b.estimate)}</span>` : ''}</div>
    ${state}
    ${t.cancelBy ? dateRow(now < t.cancelBy ? 'Buyer can cancel until' : 'Cancel window ended', t.cancelBy) : ''}
    ${t.due && !delPaid ? dateRow('Link sent', Date.parse(b.linkAt)) + dateRow('Due (24 hours)', t.due, now < t.due) + dateRow('Hold ends, cancel on', t.holdEnd, now >= t.due) : ''}
    ${delPaid ? '' : `<div class="grid2">
      ${b.linkAt ? '' : field('Estimate you quoted', 'estimate', d.estimate, { type: 'number', rupee: true, ph: 'e.g. 600' })}
      ${confirmed ? field('Exact charge', 'charge', d.charge, { type: 'number', rupee: true, ph: 'packaging + delivery' }) : ''}
      ${confirmed ? field('Payment link sent at', 'linkAt', d.linkAt, { type: 'datetime-local' }) : ''}</div>
      ${confirmed && n(d.charge) > 0 && str(d.estimate) !== '' && n(d.charge) > n(d.estimate) ? `<div class="warn">${inr(d.charge)} is more than the ${inr(d.estimate)} estimate. Tell the buyer first: they may cancel for a full refund of the bags.</div>` : ''}
      <div class="row"><button class="btn ghost grow" data-act="saveBulk">Save</button>${confirmed && !d.linkAt ? '<button class="btn ghost" data-act="saveBulkLinkNow">Link sent now</button>' : ''}</div>`}
    ${confirmed ? field('Courier cost you paid (for profit)', 'courierCost', d.courierCost, { type: 'number', rupee: true, ph: '0' }) + (delPaid ? '<button class="btn ghost sm" data-act="saveBulk">Save courier cost</button>' : '') : ''}
    ${saleOutOfStep(o) ? `<div class="warn row"><span class="grow">The sale still shows ${inr(S.sales.find((x) => x.id === o.saleId).shippingCharged)} for packaging + delivery, not ${inr(o.shippingCharged)}.</span><button class="btn ghost sm" data-act="saveFixSale">Fix sale</button></div>` : ''}
    ${confirmed && !delPaid && higherThanEstimate(o) && !(t.holdEnd && now >= t.holdEnd) ? `<button class="btn ghost block" data-act="bulkOptOut" data-confirm="Tap again: cancel, put the stock back, refund ${inr(paidIn(o))}">Buyer chose to cancel (charge above estimate): refund in full</button>` : ''}
    ${t.holdEnd && !delPaid && now >= t.holdEnd ? `<button class="btn danger block" data-act="bulkForfeit" data-confirm="Tap again: cancel with no refund, stock goes back">Cancel: unpaid after the hold (no refund)</button>` : ''}
  </div>`;
}
// Paid orders cancelled: what to send back, and where.
function refundCard(o, d) {
  const owed = refundOwed(o), done = o.refunds || [];
  if (!owed && !done.length) return '';
  const rz = paysOf(o).filter((p) => p.via === 'razorpay');
  return `<div class="card stack"><div class="section-head"><h3>Refund</h3>${owed ? `<span class="chip out">${inr(owed)} to refund</span>` : '<span class="chip ok">Refunded</span>'}</div>
    ${done.map((r) => `<div class="sum-row muted"><span>Refunded ${esc(fmtDT(r.at))}${r.ref ? ` · ${esc(r.ref)}` : ''}</span><span>${inr(r.amount)}</span></div>`).join('')}
    ${owed ? `<p class="small muted">${rz.length ? `Razorpay: Dashboard → Transactions → Payments → ${rz.map((p) => esc(p.id || p.ref || 'the payment')).join(', ')} → Refund. It goes back to how they paid.` : 'Send it back by UPI to the number they paid from.'} Then note it here.</p>
      <div class="grid2">${field('Amount refunded', 'refundAmt', d.refundAmt, { type: 'number', rupee: true, ph: String(owed) })}${field('Refund reference (optional)', 'refundRef', d.refundRef, { ph: 'e.g. rfnd_… or UPI ref' })}</div>
      <button class="btn primary block" data-act="markRefunded">Mark refund sent</button>` : ''}</div>`;
}
// Orders on the Orders screen that need the owner: refunds to send, bulk payments due or overdue.
function attentionCard() {
  const now = Date.now(), refunds = S.orders.filter((o) => refundOwed(o) > 0);
  const bulk = S.orders.filter((o) => isBulk(o) && o.status !== 'cancelled' && !kindDone(o, 'delivery') && bulkDates(o).due).sort((a, b) => bulkDates(a).due - bulkDates(b).due);
  if (!refunds.length && !bulk.length) return '';
  const li = (o, meta, right) => `<button class="li" data-act="openOrder" data-id="${esc(o.id)}"><div class="grow"><div class="name">${esc(o.customer?.name || 'Customer')} · ${esc(o.id)}</div><div class="meta">${meta}</div></div><div class="right">${right}</div></button>`;
  return `<div class="card stack" role="status" style="border:2px solid var(--low)"><h3>Needs you</h3><div class="list">
    ${refunds.map((o) => li(o, 'Cancelled after paying: refund it, then mark it refunded', `<span class="chip out">Refund ${inr(refundOwed(o))}</span>`)).join('')}
    ${bulk.map((o) => { const t = bulkDates(o); return li(o, now < t.due ? `Packaging + delivery due by ${esc(fmtDT(t.due))}` : now < t.holdEnd ? `Late: holding until ${esc(fmtDT(t.holdEnd))}` : 'Hold over: cancel with no refund',
      `<span class="chip ${now < t.due ? 'low' : 'out'}">${inr(o.bulk?.charge)}</span>`); }).join('')}
  </div></div>`;
}
// Cancel an order: its sale is deleted (stock back), any money still owed back is noted as refundDue.
// forfeit: bag money kept under the bulk policy, recorded as income (a sale with no items) so profit stays right.
// What cancelling would leave to refund. A buyer who cancelled on the website was already refunded by the
// order inbox for their Razorpay payment.
const owedOnCancel = (o) => Math.max(0, paysOf(o).filter((p) => !(o.cancelledByBuyer && p.via === 'razorpay')).reduce((a, p) => a + n(p.amount), 0)
  - (o.refunds || []).reduce((a, r) => a + n(r.amount), 0));
async function cancelOrderNow(o, { reason = '', refund = true, forfeit = 0, msg } = {}) {
  const at = nowIso();
  if (o.saleId && S.sales.some((x) => x.id === o.saleId) && !(await write(() => delDoc('sales', o.saleId)))) return false;
  if (forfeit > 0 && !(await write(() => setDoc('sales', `forfeit-${o.id}`, { date: today(), kind: 'items', lines: [], consumed: [], packaging: { mode: 'none', pieces: [] },
    shippingCharged: forfeit, courierCost: 0, customer: str(o.customer?.name).trim(), note: `Kept bag payment: ${ORDER_TYPE[o.type] || 'order'} ${o.id} cancelled unpaid`, orderId: o.id, createdAt: at })))) return false;
  const owed = refund ? owedOnCancel(o) : 0;
  return write(() => S.db.collection('orders').doc(o.id).update({ status: 'cancelled', updatedAt: at, ...(reason ? { cancelReason: reason } : {}), ...(owed > 0 ? { refundDue: owed } : {}),
    history: [...(Array.isArray(o.history) ? o.history : []), { status: 'cancelled', at, ...(reason ? { note: reason } : {}) }] }),
    msg !== undefined ? msg || undefined : [o.saleId ? 'Order cancelled · stock put back' : 'Order cancelled', owed > 0 ? ` · refund ${inr(owed)}` : ''].join(''));
}
// ---------------------------------------------------------------- PAYMENT + RECEIPT
// Who issues receipts. Update after the company is registered (and add the GSTIN once there is one).
const SELLER = { name: 'Upasana Negi, sole proprietor, trading as TadaBoo', place: 'Ghaziabad, Uttar Pradesh, India', phone: '97306 24700', email: 'hello@tadaboo.com', web: 'www.tadaboo.com' };
// What the customer owes: items plus the delivery charge saved on the order.
const due = (o, d) => n(o.total) + n(o.status === 'new' && !isBulk(o) && d && 'shippingCharged' in d ? d.shippingCharged : o.shippingCharged);
function paymentCard(o, d) {
  const pays = paysOf(o), kind = nextPayKind(o), owed = kind ? Math.max(0, dueFor(o, kind, d) - paidFor(o, kind)) : 0;
  // Over or short, per kind of payment (part payments add up); shown on the last payment of that kind.
  const last = (p, i) => !pays.slice(i + 1).some((x) => x.kind === p.kind);
  const diff = (p, i) => { if (!last(p, i)) return ''; const x = paidFor(o, p.kind) - dueFor(o, p.kind, d); return Math.abs(x) < 1 ? '' : ` <span class="chip ${x < 0 ? 'out' : 'low'}">${x < 0 ? 'short' : 'over'} by ${inr(Math.abs(x))}</span>`; };
  const canUndo = (p) => !(p.kind === 'delivery' && ['dispatched', 'delivered'].includes(o.status));
  const rows = pays.map((p, i) => `<div class="sum-row"><span>${esc(PAY_KIND[p.kind] || 'Payment')} · ${esc(VIA[p.via] || 'UPI')}${p.ref ? ` ${esc(p.ref)}` : ''} · ${esc(/^\d{4}-\d{2}-\d{2}$/.test(str(p.at)) ? fmtDate(p.at) : fmtDT(p.at))}${p.by === 'hourly' ? ' · recorded automatically' : ''}${diff(p, i)}</span>
      <span class="row" style="gap:6px"><b>${inr(p.amount)}</b><button class="btn ghost sm" ${canUndo(p) ? '' : 'hidden'} data-act="payUndo" data-k="${esc(payKey(p))}" data-confirm="Tap again to remove this payment" aria-label="Remove this payment">Undo</button></span></div>`).join('');
  const where = { upi: `Check your UPI app for ${inr(owed)} with note ${esc(o.id)}.`, razorpay: 'Check Razorpay Dashboard → Transactions → Payments (or Payment Links).', cash: 'Count it before you mark it.' }[d.payVia] || '';
  const head = kind ? `<span class="chip plain">Awaiting ${esc((PAY_KIND[kind] || 'payment').toLowerCase())}</span>`
    : isBulk(o) && !kindDone(o, 'delivery') ? '<span class="chip ok">Bags paid</span>' : '<span class="chip ok">Paid</span>';
  return `<div class="card stack"><div class="section-head"><h3>Payment</h3>${head}</div>
    ${rows}
    ${kind ? `<h3 class="small">${esc(PAY_KIND[kind])}: ${inr(owed)}</h3>
    <p class="small muted" id="pay-due">${where}${!o.type ? ' Razorpay payments on the website are recorded here by the hourly update.' : ''}</p>
    <label class="f">Paid by<select class="input" data-bind="payVia" data-rerender aria-label="Paid by">${Object.entries(VIA).map(([k, l]) => `<option value="${k}" ${d.payVia === k ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
    <div class="grid3">${field('Amount received', 'payAmt', d.payAmt, { type: 'number', rupee: true, ph: String(owed) })}${field(d.payVia === 'razorpay' ? 'Payment ID (pay_…)' : d.payVia === 'cash' ? 'Note (optional)' : 'UPI reference (optional)', 'payRef', d.payRef, { ph: d.payVia === 'razorpay' ? 'pay_…' : 'optional' })}${field('Paid at', 'payAt', d.payAt, { type: 'datetime-local' })}</div>
    <button class="btn primary block" data-act="orderPaid">Mark ${esc((PAY_KIND[kind] || 'payment').toLowerCase())} received</button>` : ''}
    ${mainPaid(o) ? `<button class="btn ${kind ? 'ghost' : 'primary'} block" data-act="orderReceipt">Download receipt</button>
    <p class="small muted">A picture you can send on WhatsApp. In the Claude phone app it opens the share sheet.</p>` : ''}</div>`;
}
// Draws the receipt on a canvas (1080px wide) and returns a PNG Blob.
async function receiptPng(o) {
  try { await document.fonts.ready; } catch {}
  const m = orderModel(o, {}), p = o.payment || {}, ship = n(o.shippingCharged), c = o.customer || {};
  const W = 1080, P = 72, ink = '#2B2140', muted = '#6B6280', orange = '#E2541A';
  const disp = (w, s) => `${w} ${s}px Fredoka, "Trebuchet MS", sans-serif`, body = (w, s) => `${w} ${s}px Quicksand, "Segoe UI", sans-serif`;
  const cv = document.createElement('canvas'), x = cv.getContext('2d');
  const wrap = (t, maxW, font) => { x.font = font; const words = str(t).split(/\s+/), out = []; let line = ''; for (const w of words) { const tryL = line ? line + ' ' + w : w; if (x.measureText(tryL).width > maxW && line) { out.push(line); line = w; } else line = tryL; } if (line) out.push(line); return out; };
  // Lay out once to measure the height, then draw.
  const ops = []; let y = P;
  const text = (t, font, color, opts = {}) => { ops.push(() => { x.font = font; x.fillStyle = color; x.textAlign = opts.align || 'left'; x.fillText(t, opts.x ?? P, opts.y); }); };
  const row = (l, r, font, color, gap = 46) => { const ly = y + 30; const lines = wrap(l, W - 2 * P - 220, font); lines.forEach((ln, i) => text(ln, font, color, { y: ly + i * 38 })); text(r, font, color, { align: 'right', x: W - P, y: ly }); y += Math.max(gap, lines.length * 38 + 8); };
  const rule = (h = 2, color = '#EEDCC4') => { const ry = y + 10; ops.push(() => { x.fillStyle = color; x.fillRect(P, ry, W - 2 * P, h); }); y += 26; };
  // header
  ops.push(() => { x.font = disp('700', 64); x.textAlign = 'left'; x.fillStyle = '#FF7A45'; x.fillText('TADA', P, P + 56); const w = x.measureText('TADA').width; x.fillStyle = '#FFC93C'; x.font = disp('700', 32); x.fillText('✦', P + w + 4, P + 26); x.fillStyle = ink; x.font = disp('700', 64); x.fillText('BOO', P + w + 40, P + 56); });
  text('RECEIPT', disp('600', 40), ink, { align: 'right', x: W - P, y: P + 52 }); y += 96;
  text(`Receipt R-${o.id}`, body('700', 28), ink, { y: y + 10 }); text(`Paid ${fmtDate(p.date)}`, body('600', 28), muted, { align: 'right', x: W - P, y: y + 10 }); y += 50;
  rule();
  text('BILLED TO', body('700', 22), muted, { y: y + 20 }); text('FROM', body('700', 22), muted, { x: W / 2 + 20, y: y + 20 }); y += 34;
  const left = [c.name, c.phone, ...wrap(c.address || '', W / 2 - P - 30, body('600', 26))].filter(Boolean);
  const right = [...wrap(SELLER.name, W / 2 - P - 30, body('600', 26)), SELLER.place, SELLER.phone, SELLER.email];
  const hh = Math.max(left.length, right.length);
  left.forEach((t, i) => text(t, body(i ? '600' : '700', 26), ink, { y: y + 32 + i * 36 }));
  right.forEach((t, i) => text(t, body('600', 26), ink, { x: W / 2 + 20, y: y + 32 + i * 36 }));
  y += hh * 36 + 24; rule();
  text('ITEM', body('700', 22), muted, { y: y + 20 }); text('AMOUNT', body('700', 22), muted, { align: 'right', x: W - P, y: y + 20 }); y += 30;
  for (const l of m.lines) row(`${l.qty} × ${l.name}${l.units > 1 ? ` (box of ${l.units})` : ''}`, inr(l.total), body('600', 28), ink);
  rule();
  row('Items', inr(m.listTotal), body('600', 28), ink, 42);
  if (m.discount) row(`Santa code ${m.coupon.code}`, `−${inr(m.discount)}`, body('600', 28), ink, 42);
  row(isBulk(o) ? 'Packaging + delivery' : 'Delivery', isBulk(o) && !kindDone(o, 'delivery') ? 'billed separately' : ship ? inr(ship) : 'Free', body('600', 28), ink, 42);
  rule(3, ink);
  const pays = paysOf(o);
  row('Total paid', inr(pays.length ? paidIn(o) : m.total + ship), disp('600', 40), ink, 60);
  text(`Paid by ${[...new Set(pays.map((x) => VIA[x.via] || 'UPI'))].join(' + ') || 'UPI'}${pays.length === 1 && p.ref ? ` · ref ${p.ref}` : ''} · Order ${o.id}`, body('600', 24), muted, { y: y + 24 }); y += 60;
  ops.push(() => { x.fillStyle = '#FFF0C7'; x.beginPath(); x.roundRect(P, yThanks, W - 2 * P, 110, 22); x.fill(); });
  const yThanks = y + 10;
  text('Thank you for shopping with TadaBoo!', disp('600', 32), orange, { align: 'center', x: W / 2, y: yThanks + 50 });
  text('Little things that make you go TADA!', body('600', 24), ink, { align: 'center', x: W / 2, y: yThanks + 86 }); y += 140;
  text(`${SELLER.web} · This is a payment receipt, not a GST tax invoice.`, body('600', 20), muted, { align: 'center', x: W / 2, y: y + 20 }); y += 50;
  cv.width = W; cv.height = Math.ceil(y + P / 2);
  x.fillStyle = '#FFFFFF'; x.fillRect(0, 0, cv.width, cv.height);
  x.fillStyle = '#FF7A45'; x.fillRect(0, 0, W, 14);
  for (const op of ops) op();
  return await new Promise((res) => cv.toBlob(res, 'image/png'));
}

function orderPreview(m, t) {
  return `<h3>If you confirm</h3>
    <div class="sum-row"><span>Revenue</span><span>${inr(t.revenue)}</span></div>
    <div class="sum-row muted"><span>Item cost${D.packIn ? ` (incl. ${inr(t.packShare)} packaging: ${m.pieces.length ? esc(packSummary(m.pieces)) : 'none'})` : ''}</span><span>−${inr(t.itemCost)}</span></div>
    ${noPackWarn(m.sale)}
    ${D.packIn ? '' : `<div class="sum-row muted"><span>Packaging${m.pieces.length ? ` (${esc(packSummary(m.pieces))})` : ': none'}</span><span>−${inr(t.packCost)}</span></div>`}
    <div class="sum-row muted"><span>Courier</span><span>−${inr(t.courier)}</span></div>
    <div class="sum-row total"><span>Profit</span><span class="${t.profit >= 0 ? 'pos' : 'neg'}">${inr(t.profit)}</span></div>
    <p class="small muted">Confirming records this as a sale: stock goes down and it appears in History and on Home.</p>`;
}
/** The website's stock file: units per item and how many of each gift bag can be packed. */
function stockFileJson() {
  const items = {}, bags = {};
  for (const it of S.items) if (!it.archived) items[it.id] = Math.max(0, Math.floor(n(D.stock[it.id])));
  for (const c of D.capacity) bags[c.bag.id] = c.count;
  // Prices and best sellers travel with the stock, so the website shows what the Stockroom says.
  const prices = {}, bagPrices = {}, best = [], sale = {};
  const onSale = (id, price, sp) => { const v = nOrNull(sp); if (v > 0 && v < n(price)) sale[id] = v; };
  for (const it of S.items) if (!it.archived && (it.type || 'product') === 'product') { const v = nOrNull(it.sellPrice); if (v > 0) prices[it.id] = v; if (it.best) best.push(it.id); onSale(it.id, it.sellPrice, it.salePrice); }
  for (const b of S.bags) if (!b.archived) { const v = nOrNull(b.price); if (v > 0) bagPrices[b.id] = v; if (b.best) best.push(b.id); onSale(b.id, b.price, b.salePrice); }
  // Offers that are switched on and not over yet; the website checks the dates itself.
  const offers = S.offers.filter((o) => o.on && n(o.pct) > 0 && str(o.to) >= today()).map((o) => ({ name: str(o.name), pct: n(o.pct), scope: o.scope || 'all', from: str(o.from), to: str(o.to) }));
  return JSON.stringify({ asOf: nowIso(), items, bags, prices, bagPrices, best: best.sort(), sale, offers });
}

// ---------------------------------------------------------------- BUY
const blankBuy = () => ({ date: today(), supplier: '', ref: '', lines: [blankBuyLine()], extras: { gst: '', shipping: '', other: '' }, note: '' });
const blankBuyLine = () => ({ itemId: '', newName: '', newType: 'product', newCategory: '', newCatText: '', qty: '', unitPrice: '' });
function buyModel(d) {
  // Only lines with an item chosen count, exactly as saveBuy saves them.
  const used = d.lines.filter((l) => l.itemId);
  const lines = used.map((l) => ({ itemId: l.itemId, qty: n(l.qty), unitPrice: n(l.unitPrice) }));
  const landed = landedLines({ lines, extras: d.extras });
  const itemsTotal = lines.reduce((a, l) => a + l.qty * l.unitPrice, 0);
  const extras = n(d.extras.gst) + n(d.extras.shipping) + n(d.extras.other);
  return { used, landed, itemsTotal, extras, total: itemsTotal + extras };
}
function viewBuy() {
  const d = (S.buy ||= blankBuy());
  const sups = [...new Set([...S.purchases.map((p) => p.supplier), ...S.items.map((i) => i.supplier)].filter(Boolean))].sort();
  return `<div class="stack" data-draft="buy">
  <div class="section-head"><div><div class="eyebrow">Restock</div><h2>Record a purchase</h2></div><button class="btn ghost sm" data-act="resetBuy">Clear</button></div>
  <div class="two-col"><div class="stack">
    <div class="card stack"><div class="grid2">
      <label class="f">Supplier<input class="input" list="sups" data-bind="supplier" value="${esc(d.supplier)}" placeholder="e.g. 91Supplies"></label>
      ${field('Date', 'date', d.date, { type: 'date' })}</div>
      ${field('Invoice / order no.', 'ref', d.ref, { ph: 'optional' })}
      <datalist id="sups">${sups.map((s) => `<option value="${esc(s)}">`).join('')}</datalist></div>
    <div class="card stack"><h3>Items bought</h3><p class="small muted">Enter quantities in pieces you sell. Bought a box of 12 pens for ₹120? Enter 12 at ₹10.</p>
      ${d.lines.map((l, i) => `<div class="line">
        <div class="row"><select class="input grow" data-bind="lines.${i}.itemId" data-rerender aria-label="Item">${itemOptions(l.itemId, { includeNew: true })}</select>
        <button class="icon-btn" data-act="rmLine" data-path="lines" data-i="${i}" aria-label="Remove line">×</button></div>
        ${l.itemId === '__new' ? `<div class="stack">${field('New item name', `lines.${i}.newName`, l.newName, { ph: 'e.g. Panda Eraser' })}
          <label class="f">Category${categoryPicker(`lines.${i}.newCategory`, l.newCategory, `lines.${i}.newCatText`, l.newCatText)}</label></div>
          <div class="seg" role="group" aria-label="Type"><button data-act="buyNewType" data-i="${i}" data-v="product" aria-pressed="${l.newType === 'product'}">Product</button><button data-act="buyNewType" data-i="${i}" data-v="packaging" aria-pressed="${l.newType === 'packaging'}">Packaging</button></div>` : ''}
        <div class="grid2">${field('Quantity', `lines.${i}.qty`, l.qty, { type: 'number', ph: '0' })}${field('Price per piece', `lines.${i}.unitPrice`, l.unitPrice, { type: 'number', rupee: true, ph: '0' })}</div>
      </div>`).join('')}
      <button class="btn ghost" data-act="addBuyLine">+ Add another item</button></div>
    <div class="card stack"><h3>Extra charges</h3><p class="small muted">Spread across the items by value, so each item’s cost includes its share.</p>
      <div class="grid3">${field('GST', 'extras.gst', d.extras.gst, { type: 'number', rupee: true, ph: '0' })}${field('Shipping', 'extras.shipping', d.extras.shipping, { type: 'number', rupee: true, ph: '0' })}${field('Other', 'extras.other', d.extras.other, { type: 'number', rupee: true, ph: '0' })}</div>
      <label class="f">Note<input class="input" data-bind="note" value="${esc(d.note)}" placeholder="optional, e.g. paid by ICICI card"></label></div>
  </div>
  <div class="card stack sticky" id="buy-preview">${buyPreview(d)}</div></div></div>`;
}
function buyPreview(d) {
  const m = buyModel(d);
  return `<h3>This purchase</h3>
    ${m.landed.map((l, i) => ({ l, src: m.used[i] })).filter(({ l }) => l.qty > 0).map(({ l, src }) => {
      const nm = src.itemId === '__new' ? src.newName || 'New item' : itemName(src.itemId);
      return `<div class="sum-row small"><span class="grow">${esc(nm)} × ${l.qty}</span><span>${inr(l.landed, 2)} each</span></div>`;
    }).join('')}
    <div class="sum-row muted"><span>Items</span><span>${inr(m.itemsTotal)}</span></div>
    <div class="sum-row muted"><span>Extras</span><span>${inr(m.extras)}</span></div>
    <div class="sum-row total"><span>Total paid</span><span>${inr(m.total)}</span></div>
    <button class="btn primary block" data-act="saveBuy">Save purchase</button>`;
}

// ---------------------------------------------------------------- MORE
function viewMore() {
  const sub = [['history', 'History'], ['customers', 'Customers'], ['bags', 'Gift bags'], ['offers', 'Offers'], ['reviews', 'Reviews'], ['expenses', 'Fixed costs'], ['cats', 'Categories'], ['settings', 'Settings'], ['help', 'Ask Claude']];
  return `<div class="stack"><div class="section-head"><div><div class="eyebrow">Manage</div><h2>More</h2></div>
    <button class="btn ghost sm" data-act="export" ${S.downloads ? '' : 'hidden'}>Export to Excel</button></div>
  <div class="seg" role="group" aria-label="Section">${sub.map(([k, l]) => `<button data-act="more" data-v="${k}" aria-pressed="${S.more === k}">${l}</button>`).join('')}</div>
  ${({ history: moreHistory, customers: moreCustomers, bags: moreBags, offers: moreOffers, reviews: moreReviews, expenses: moreExpenses, cats: moreCats, settings: moreSettings, help: moreHelp })[S.more]()}</div>`;
}
// ---- More → Fixed costs: one-time costs (printer, stall fee, logo design) with a label and an amount
function moreExpenses() {
  const rows = [...S.expenses].sort((a, b) => str(b.date).localeCompare(str(a.date)) || str(b.createdAt).localeCompare(str(a.createdAt)));
  return `<div class="row between"><p class="muted small grow">One-time costs that aren’t stock or packaging, like a receipt printer. They don’t change stock or the profit on each sale; Home shows how much of them your sales have paid back.</p><button class="btn primary sm" data-act="newExpense">+ Add cost</button></div>
  <div class="card" style="padding-block:4px"><div class="list">${rows.map((x) => `<button class="li" data-act="editExpense" data-id="${esc(x.id)}"><div class="grow"><div class="name">${esc(str(x.label) || '(no label)')}</div>
    <div class="meta">${fmtDate(x.date)}${x.note ? ` · ${esc(x.note)}` : ''}</div></div><div class="right"><span class="stockno">${inr(n(x.amount))}</span></div></button>`).join('')
    || '<div class="empty"><h3>No fixed costs yet</h3><p>Add one-time costs, for example a receipt printer.</p></div>'}</div></div>
  ${rows.length ? `<div class="card"><div class="sum-row"><span>Total fixed costs</span><b>${inr(D.fixedAll)}</b></div></div>` : ''}`;
}
function openExpenseSheet(id) {
  const x = id ? S.expenses.find((e) => e.id === id) : null;
  S.sheet = { kind: 'expense', id, draft: x ? { label: str(x.label), amount: x.amount ?? '', date: str(x.date) || today(), note: str(x.note) } : { label: '', amount: '', date: today(), note: '' } };
  S.sheet.orig = JSON.stringify(S.sheet.draft);
  renderSheet();
}
function sheetExpense() {
  const { id, draft: d } = S.sheet, x = id ? S.expenses.find((e) => e.id === id) : null;
  return `<div class="section-head"><h2>${x ? 'Edit fixed cost' : 'New fixed cost'}</h2><button class="icon-btn" data-act="closeSheet" aria-label="Close">×</button></div>
  ${field('What it was for', 'label', d.label, { ph: 'e.g. Receipt printer', attrs: 'id="exp-label" autocomplete="off" maxlength="120"' })}
  <div class="grid2">${field('Cost', 'amount', d.amount, { type: 'number', rupee: true })}${field('Date paid', 'date', d.date, { type: 'date' })}</div>
  <label class="f">Note<textarea class="input" rows="2" data-bind="note">${esc(d.note)}</textarea></label>
  <p class="small muted">Counted once, not per order.</p>
  <button class="btn primary block" data-act="saveExpense">Save cost</button>
  ${x ? '<button class="btn danger block" data-act="deleteExpense" data-confirm="Tap again to delete">Delete</button>' : ''}`;
}
// ---------------------------------------------------------------- CUSTOMERS (from website and WhatsApp orders)
const phone10 = (v) => str(v).replace(/\D/g, '').replace(/^(?:91|0)(?=\d{10}$)/, '');
function customerList() {
  const by = {};
  for (const o of S.orders) {
    const ph = phone10(o.customer?.phone); if (ph.length !== 10) continue;
    const c = (by[ph] ||= { phone: ph, name: '', orders: [], spent: 0, last: '', offers: '', offersAt: '', note: '' });
    const at = str(o.createdAt);
    c.orders.push(o);
    if (o.status !== 'cancelled') c.spent += n(o.total);
    if (at >= c.last) { c.last = at; c.name = str(o.customer?.name).trim() || c.name; }
    const of = o.customer?.offers; if (of && at >= c.offersAt) { c.offers = of; c.offersAt = at; }
  }
  // The owner's own choice (e.g. they replied STOP) wins over an older order's tick-box.
  for (const x of S.customers) { const c = by[x.id]; if (!c) continue; if (typeof x.offers === 'boolean' && str(x.updatedAt) >= c.offersAt) { c.offers = x.offers ? 'yes' : 'no'; c.offersAt = str(x.updatedAt); } c.note = str(x.note); }
  for (const c of Object.values(by)) c.orders.sort((a, b) => str(b.createdAt).localeCompare(str(a.createdAt)));
  return Object.values(by).sort((a, b) => b.last.localeCompare(a.last));
}
const offerChip = (c) => (c.offers === 'yes' ? '<span class="chip ok">Offers: yes</span>' : c.offers === 'no' ? '<span class="chip plain">No offers</span>' : '<span class="chip plain">Not asked</span>');
function moreCustomers() {
  const all = customerList(), yes = all.filter((c) => c.offers === 'yes');
  const list = S.custFilter === 'offers' ? yes : S.custFilter === 'repeat' ? all.filter((c) => c.orders.filter((o) => o.status !== 'cancelled').length > 1) : all;
  return `<div class="tip"><b>Customers from website and WhatsApp orders</b><span class="small">Grouped by phone number. “Offers: yes” means they ticked “Send me offers on WhatsApp” at checkout. Only message those people with offers, and stop if anyone asks (open them and switch it off). Sales typed on the Sell screen have no phone number, so they don’t appear here.</span></div>
  <div class="filters" role="group" aria-label="Show"><button data-act="custFilter" data-v="all" aria-pressed="${S.custFilter === 'all'}">All (${all.length})</button><button data-act="custFilter" data-v="offers" aria-pressed="${S.custFilter === 'offers'}">OK to send offers (${yes.length})</button><button data-act="custFilter" data-v="repeat" aria-pressed="${S.custFilter === 'repeat'}">Bought more than once</button></div>
  ${yes.length ? `<button class="btn ghost block" data-act="copyOfferPhones">Copy the ${yes.length} number${yes.length === 1 ? '' : 's'} that said yes to offers</button>` : ''}
  ${list.length ? `<div class="card" style="padding-block:4px"><div class="list">${list.map((c) => `<button class="li" data-act="openCustomer" data-id="${c.phone}">
    <div class="grow"><div class="name">${esc(c.name || 'Customer')}</div><div class="meta">${esc(c.phone)} · ${c.orders.length} order${c.orders.length === 1 ? '' : 's'} · last ${fmtDate(c.last.slice(0, 10))}</div></div>
    <div class="right"><span class="num">${inr(c.spent)}</span>${offerChip(c)}</div></button>`).join('')}</div></div>`
  : `<div class="card empty"><h3>${all.length ? 'Nobody here yet' : 'No customers yet'}</h3><p>${all.length ? 'Try another filter.' : 'Customers appear when you save website or WhatsApp orders in Orders.'}</p></div>`}`;
}
function openCustomerSheet(phone) {
  const c = customerList().find((x) => x.phone === phone); if (!c) return toast('This customer has no saved orders any more.', true);
  S.sheet = { kind: 'customer', id: phone, draft: { offers: c.offers === 'yes', note: c.note } };
  S.sheet.orig = JSON.stringify(S.sheet.draft); renderSheet();
}
function sheetCustomer() {
  const c = customerList().find((x) => x.phone === S.sheet.id), d = S.sheet.draft;
  if (!c) return `<div class="section-head"><h2>Customer</h2><button class="icon-btn" data-act="closeSheet" aria-label="Close">×</button></div><p class="muted">No saved orders for this number any more.</p>`;
  return `<div class="section-head"><h2>${esc(c.name || 'Customer')}</h2><button class="icon-btn" data-act="closeSheet" aria-label="Close">×</button></div>
  <div class="row"><span class="num">${esc(c.phone)}</span>${offerChip(c)}<a class="btn ghost sm" href="https://wa.me/91${c.phone}" target="_blank" rel="noopener">WhatsApp</a><a class="btn ghost sm" href="tel:+91${c.phone}">Call</a></div>
  <div class="kpis"><div class="kpi"><span class="eyebrow">Orders</span><span class="v">${c.orders.filter((o) => o.status !== 'cancelled').length}</span></div><div class="kpi"><span class="eyebrow">Spent</span><span class="v">${inr(c.spent)}</span></div></div>
  <h3>Orders</h3>
  <div class="card" style="padding-block:4px"><div class="list">${c.orders.map((o) => `<button class="li" data-act="openOrder" data-id="${esc(o.id)}">
    <div class="grow"><div class="name">${esc(o.id)}</div><div class="meta">${fmtDate(str(o.createdAt).slice(0, 10))} · ${orderCount(o.lines)} · ${esc(ORDER_LABEL[o.status] || o.status || '')}</div></div>
    <div class="right"><span class="num">${inr(o.total)}</span></div></button>`).join('')}</div></div>
  <label class="switch"><input type="checkbox" data-bind="offers" ${d.offers ? 'checked' : ''}> OK to send them offers on WhatsApp</label>
  <p class="small muted">${c.offersAt ? `Last set ${fmtDate(c.offersAt.slice(0, 10))}.` : 'They have not been asked yet.'} Switch it off if they ask you to stop.</p>
  <label class="f">Note about this customer<textarea class="input" rows="2" data-bind="note" placeholder="e.g. birthday parties every March">${esc(d.note)}</textarea></label>
  <button class="btn primary block" data-act="saveCustomer">Save</button>`;
}

// ---------------------------------------------------------------- REVIEWS (testimonials on the website)
const boughtOptions = (sel) => `<option value="" ${!sel ? 'selected' : ''}>Not linked to an item</option>
  <optgroup label="Gift bags">${S.bags.filter((b) => !b.archived && b.id.startsWith('cat-')).sort(byName).map((b) => `<option value="b:${esc(b.id)}" ${sel === 'b:' + b.id ? 'selected' : ''}>${esc(nameOf(b))}</option>`).join('')}</optgroup>
  <optgroup label="Items">${S.items.filter((i) => !i.archived && (i.type || 'product') === 'product').sort(byName).map((i) => `<option value="i:${esc(i.id)}" ${sel === 'i:' + i.id ? 'selected' : ''}>${esc(nameOf(i))}</option>`).join('')}</optgroup>`;
const boughtName = (v) => (str(v).startsWith('b:') ? bagName(str(v).slice(2)) : str(v).startsWith('i:') ? itemName(str(v).slice(2)) : '');
const stars = (r) => (n(r) > 0 ? '★'.repeat(Math.round(n(r))) + '☆'.repeat(5 - Math.round(n(r))) : '');
const reviewPhoto = (src, size = 44) => src ? `<img src="${esc(src)}" alt="" width="${size}" height="${size}" style="width:${size}px;height:${size}px;border-radius:50%;object-fit:cover;flex:none">` : `<span style="width:${size}px;height:${size}px;border-radius:50%;background:var(--surface-2);display:grid;place-items:center;flex:none" aria-hidden="true">🙂</span>`;
function moreReviews() {
  const list = [...S.reviews].sort((a, b) => str(b.createdAt).localeCompare(str(a.createdAt)));
  const live = list.filter((r) => r.show && r.consent).length;
  return `<div class="tip"><b>Customer reviews for the website</b><span class="small">Add what a customer told you (WhatsApp, Instagram, in person) with a small photo. Only add a photo and name if the customer agreed; tick that box. Reviews marked “Show on website” appear in the Happy customers section after the next website update. ${live} showing now.</span></div>
  <button class="btn primary block" data-act="newReview">+ Add a review</button>
  ${list.length ? `<div class="card" style="padding-block:4px"><div class="list">${list.map((r) => `<button class="li" data-act="openReview" data-id="${esc(r.id)}">
    ${reviewPhoto(r.photo)}<div class="grow"><div class="name">${esc(r.name || 'Customer')}${r.city ? ` · ${esc(r.city)}` : ''}</div><div class="meta">${stars(r.rating) ? stars(r.rating) + ' · ' : ''}“${esc(str(r.quote).slice(0, 70))}${str(r.quote).length > 70 ? '…' : ''}”</div></div>
    <div class="right">${r.show && r.consent ? '<span class="chip ok">On website</span>' : '<span class="chip plain">Hidden</span>'}</div></button>`).join('')}</div></div>`
  : '<div class="card empty"><h3>No reviews yet</h3><p>When a happy customer messages you, add their words here.</p></div>'}`;
}
function openReviewSheet(id) {
  const r = id ? S.reviews.find((x) => x.id === id) : null;
  S.sheet = { kind: 'review', id, draft: r ? { name: r.name || '', city: r.city || '', quote: r.quote || '', bought: r.bought || '', rating: r.rating ?? '', photo: r.photo || '', consent: !!r.consent, show: !!r.show }
    : { name: '', city: '', quote: '', bought: '', rating: '', photo: '', consent: false, show: true } };
  S.sheet.orig = JSON.stringify(S.sheet.draft); renderSheet();
}
function sheetReview() {
  const { id, draft: d } = S.sheet;
  return `<div class="section-head"><h2>${id ? 'Edit review' : 'Add a review'}</h2><button class="icon-btn" data-act="closeSheet" aria-label="Close">×</button></div>
  <div class="row">${reviewPhoto(d.photo, 72)}<label class="btn ghost sm" style="cursor:pointer">${d.photo ? 'Change photo' : 'Add photo'}<input type="file" id="rv-photo" accept="image/*" class="sr-only"></label>${d.photo ? '<button class="btn ghost sm" data-act="rvNoPhoto">Remove photo</button>' : ''}</div>
  <p class="small muted">A face or the gift in their hands both work. It is shrunk to a small round picture.</p>
  <div class="grid2">${field('Name shown', 'name', d.name, { ph: 'e.g. Priya S.' })}${field('City (optional)', 'city', d.city, { ph: 'e.g. Pune' })}</div>
  <label class="f">What they said<textarea class="input" rows="4" maxlength="320" data-bind="quote" placeholder="e.g. The return-gift bags were a hit at Aanya’s party. Lovely packing and quick replies on WhatsApp!">${esc(d.quote)}</textarea></label>
  <label class="f">What they bought<select class="input" data-bind="bought">${boughtOptions(d.bought)}</select></label>
  <div class="seg" role="group" aria-label="Stars">${['', 5, 4, 3].map((v) => `<button data-act="setDraft" data-k="rating" data-v="${v}" aria-pressed="${String(d.rating) === String(v)}">${v ? '★'.repeat(v) : 'No stars'}</button>`).join('')}</div>
  <label class="switch"><input type="checkbox" data-bind="consent" ${d.consent ? 'checked' : ''}> The customer agreed to show this${d.photo ? ', with their photo,' : ''} on the website</label>
  <label class="switch"><input type="checkbox" data-bind="show" ${d.show ? 'checked' : ''}> Show on the website</label>
  <button class="btn primary block" data-act="saveReview">Save review</button>
  ${id ? `<button class="btn danger block" data-act="deleteReview" data-confirm="Tap again to delete this review">Delete review</button>` : ''}`;
}
// A chosen photo is cropped to a square and shrunk to 240px so it stays small in the database and on the website.
document.addEventListener('change', (e) => {
  if (e.target.id !== 'rv-photo' || S.sheet?.kind !== 'review') return;
  const f = e.target.files?.[0]; if (!f) return;
  if (!/^image\//.test(f.type)) return toast('Choose a photo file.', true);
  const img = new Image(), url = URL.createObjectURL(f);
  img.onload = () => {
    const side = Math.min(img.naturalWidth, img.naturalHeight), c = document.createElement('canvas'); c.width = c.height = 240;
    c.getContext('2d').drawImage(img, (img.naturalWidth - side) / 2, (img.naturalHeight - side) / 2, side, side, 0, 0, 240, 240);
    URL.revokeObjectURL(url);
    S.sheet.draft.photo = c.toDataURL('image/jpeg', 0.82); renderSheet();
  };
  img.onerror = () => { URL.revokeObjectURL(url); toast('That photo could not be opened. Try a JPG or PNG.', true); };
  img.src = url;
});

// ---------------------------------------------------------------- OFFERS (website discounts)
const OFFER_SCOPES = [['all', 'Everything'], ['bags', 'Gift bags only'], ['items', 'Single items only']];
const offerState = (o) => (!o.on ? ['Off', 'plain'] : str(o.to) < today() ? ['Ended', 'plain'] : str(o.from) > today() ? [`Starts ${fmtDate(o.from)}`, 'low'] : ['Live on the website', 'ok']);
function moreOffers() {
  const list = [...S.offers].sort((a, b) => str(b.from).localeCompare(str(a.from)));
  return `<div class="tip"><b>Offers for an occasion</b><span class="small">An offer takes a percentage off on the website between two dates, e.g. Diwali: 10% off gift bags. For a single item or bag, set its sale price instead (edit it in Stock or Gift bags). If an item has both, the lower price wins. Offers reach the website with the next stock refresh.</span></div>
  <button class="btn primary block" data-act="newOffer">+ New offer</button>
  ${list.length ? `<div class="card" style="padding-block:4px"><div class="list">${list.map((o) => { const [st, cls] = offerState(o); return `<button class="li" data-act="openOffer" data-id="${esc(o.id)}">
    <div class="grow"><div class="name">${esc(o.name || 'Offer')} · ${esc(n(o.pct))}% off</div><div class="meta">${esc((OFFER_SCOPES.find((x) => x[0] === o.scope) || OFFER_SCOPES[0])[1])} · ${fmtDate(o.from)} – ${fmtDate(o.to)}</div></div>
    <div class="right"><span class="chip ${cls}">${esc(st)}</span></div></button>`; }).join('')}</div></div>`
  : '<div class="card empty"><h3>No offers yet</h3><p>Create one for a festival, birthday season or back-to-school.</p></div>'}`;
}
function openOfferSheet(id) {
  const o = id ? S.offers.find((x) => x.id === id) : null;
  S.sheet = { kind: 'offer', id, draft: o ? { name: o.name || '', pct: o.pct ?? '', scope: o.scope || 'all', from: o.from || today(), to: o.to || today(), on: o.on !== false }
    : { name: '', pct: '', scope: 'all', from: today(), to: today(), on: true } };
  S.sheet.orig = JSON.stringify(S.sheet.draft);
  renderSheet();
}
function sheetOffer() {
  const { id, draft: d } = S.sheet;
  return `<div class="section-head"><h2>${id ? 'Edit offer' : 'New offer'}</h2><button class="icon-btn" data-act="closeSheet" aria-label="Close">×</button></div>
  ${field('Offer name (shown to buyers)', 'name', d.name, { ph: 'e.g. Diwali Sale' })}
  ${field('Percent off', 'pct', d.pct, { type: 'number', ph: 'e.g. 10' })}
  <div class="seg" role="group" aria-label="Applies to">${OFFER_SCOPES.map(([k, l]) => `<button data-act="setDraft" data-k="scope" data-v="${k}" aria-pressed="${d.scope === k}">${l}</button>`).join('')}</div>
  <div class="grid2">${field('From', 'from', d.from, { type: 'date' })}${field('To (last day)', 'to', d.to, { type: 'date' })}</div>
  <label class="switch"><input type="checkbox" data-bind="on" ${d.on ? 'checked' : ''}> Offer is on</label>
  <p class="small muted">Prices are rounded to the nearest rupee. Pencil boxes and the Reward Stamp Set (set prices) are included only through the website's own price.</p>
  <button class="btn primary block" data-act="saveOffer">Save offer</button>
  ${id ? `<button class="btn danger block" data-act="deleteOffer" data-confirm="Tap again to delete this offer">Delete offer</button>` : ''}`;
}
function historyEntries() {
  const e = [
    ...S.sales.map((s) => ({ kind: 'sale', doc: s, date: s.date, at: s.createdAt })),
    ...S.purchases.map((p) => ({ kind: 'purchase', doc: p, date: p.date, at: p.createdAt })),
    ...S.adjustments.map((a) => ({ kind: 'adjustment', doc: a, date: a.date, at: a.createdAt })),
  ];
  return e.sort((a, b) => str(b.date).localeCompare(str(a.date)) || str(b.at).localeCompare(str(a.at)));
}
const saleTitle = (s) => (s.lines || []).map((l) => `${l.qty} × ${l.name || (l.bagId ? bagName(l.bagId) : itemName(l.itemId))}`).join(', ') || s.note || 'Sale';
function moreHistory() {
  const sups = [...new Set(S.purchases.map((p) => str(p.supplier).trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b));
  const sf = sups.includes(S.histSupplier) ? S.histSupplier : '';
  const all = historyEntries().filter((e) => !sf || (e.kind === 'purchase' && str(e.doc.supplier).trim() === sf)), list = all.slice(0, S.historyLimit);
  const sp = sf ? S.purchases.filter((p) => str(p.supplier).trim() === sf) : [];
  const ex = (k) => sp.reduce((a, p) => a + n(p.extras?.[k]), 0);
  const supHead = sups.length ? `<div class="filters" role="group" aria-label="Filter by supplier"><button data-act="histSupplier" data-v="" aria-pressed="${!sf}">All</button>${sups.map((x) => `<button data-act="histSupplier" data-v="${esc(x)}" aria-pressed="${sf === x}">${esc(x)}</button>`).join('')}</div>` : '';
  const supSum = sf ? `<div class="card stack"><div class="sum-row"><span>${esc(sf)}: ${sp.length} purchase${sp.length === 1 ? '' : 's'}</span><b>${inr(sp.reduce((a, p) => a + D.purchaseTotal(p), 0))}</b></div>
    <div class="sum-row muted small"><span>of which GST ${inr(ex('gst'))} · shipping ${inr(ex('shipping'))} · other ${inr(ex('other'))}</span></div></div>` : '';
  if (!all.length) return supHead + supSum + '<div class="card empty"><h3>No history yet</h3><p>Sales, purchases and stock corrections will be listed here.</p></div>';
  return supHead + supSum + `<div class="card" style="padding-block:4px"><div class="list">${list.map((e) => {
    const d = e.doc;
    if (e.kind === 'sale') { const t = saleTotals(d, D.costs, S.bags, D.packIn); return `<button class="li" data-act="openEntry" data-k="sales" data-id="${esc(d.id)}">
      <div class="grow"><div class="name">${esc(saleTitle(d))}</div><div class="meta">Sale · ${fmtDate(d.date)}${d.customer ? ` · ${esc(d.customer)}` : ''}</div></div>
      <div class="right"><span class="num">${inr(t.revenue)}</span><span class="small ${t.profit >= 0 ? 'pos' : 'neg'}">profit ${inr(t.profit)}</span></div></button>`; }
    if (e.kind === 'purchase') return `<button class="li" data-act="openEntry" data-k="purchases" data-id="${esc(d.id)}">
      <div class="grow"><div class="name">${esc(d.supplier || 'Purchase')}${d.ref ? ` · ${esc(d.ref)}` : ''}</div><div class="meta">Purchase · ${fmtDate(d.date)} · ${(d.lines || []).length} items</div></div>
      <div class="right"><span class="num">${inr(D.purchaseTotal(d))}</span><span class="small muted">spent</span></div></button>`;
    return `<button class="li" data-act="openEntry" data-k="adjustments" data-id="${esc(d.id)}">
      <div class="grow"><div class="name">${esc(itemName(d.itemId))}</div><div class="meta">${esc(d.reason || 'Stock correction')} · ${fmtDate(d.date)}</div></div>
      <div class="right"><span class="num ${d.qty >= 0 ? 'pos' : 'neg'}">${d.qty >= 0 ? '+' : ''}${esc(d.qty)}</span></div></button>`;
  }).join('')}</div>${all.length > list.length ? `<button class="btn ghost block" data-act="moreHistory">Show older (${all.length - list.length} more)</button>` : ''}</div>`;
}
function sheetEntry() {
  const { k, id } = S.sheet, d = S[k].find((x) => x.id === id);
  if (!d) return `<div class="section-head"><h2>Entry removed</h2><button class="icon-btn" data-act="closeSheet" aria-label="Close">×</button></div>`;
  let body = '';
  if (k === 'sales') {
    const t = saleTotals(d, D.costs, S.bags, D.packIn);
    body = `<p class="muted">${fmtDate(d.date)}${d.customer ? ` · ${esc(d.customer)}` : ''}${d.note ? ` · ${esc(d.note)}` : ''}</p>
      ${str(d.id).startsWith('forfeit-') ? '<div class="warn">Bag payment kept after a bulk order was cancelled (income, no items). Deleting this removes that income from profit.</div>' : ''}
      ${(d.lines || []).map((l) => `<div class="sum-row"><span>${esc(l.qty)} × ${esc(l.name || (l.bagId ? bagName(l.bagId) : itemName(l.itemId)))}</span><span>${inr(l.price)}</span></div>`).join('')}
      <div class="sum-row muted"><span>Shipping charged</span><span>${inr(d.shippingCharged)}</span></div>
      <div class="sum-row muted"><span>Item cost${D.packIn ? ` (incl. ${inr(t.packShare)} packaging: ${d.packaging?.pieces?.length ? esc(packSummary(d.packaging.pieces)) : 'none'})` : ''}</span><span>−${inr(t.itemCost)}</span></div>
      ${D.packIn ? '' : `<div class="sum-row muted"><span>Packaging${d.packaging?.pieces?.length ? ` (${esc(packSummary(d.packaging.pieces))})` : ': none'}</span><span>−${inr(t.packCost)}</span></div>`}
      <div class="sum-row muted"><span>Courier</span><span>−${inr(t.courier)}</span></div>
      <div class="sum-row total"><span>Profit</span><span class="${t.profit >= 0 ? 'pos' : 'neg'}">${inr(t.profit)}</span></div>
      <p class="small muted">Deleting this sale puts its items and packaging back in stock.</p>`;
  } else if (k === 'purchases') {
    body = `<p class="muted">${fmtDate(d.date)}${d.ref ? ` · ${esc(d.ref)}` : ''}</p>${d.note ? `<p class="small">${esc(d.note)}</p>` : ''}
      ${landedLines(d).map((l) => `<div class="sum-row small"><span class="grow">${l.qty} × ${esc(itemName(l.itemId))} @ ${inr(l.unitPrice, 2)}</span><span>${inr(l.landed, 2)} landed</span></div>`).join('')}
      <div class="sum-row muted"><span>Extras (GST ${inr(d.extras?.gst)}, shipping ${inr(d.extras?.shipping)}, other ${inr(d.extras?.other)})</span></div>
      <div class="sum-row total"><span>Total</span><span>${inr(D.purchaseTotal(d))}</span></div>
      <button class="btn primary block" data-act="editPurchase" data-id="${esc(d.id)}">Edit costs &amp; details</button>
      <p class="small muted">Deleting this purchase removes its items from stock.</p>`;
  } else {
    body = `<p>${d.qty >= 0 ? '+' : ''}${esc(d.qty)} × ${esc(itemName(d.itemId))}</p><p class="muted">${esc(d.reason || '')} · ${fmtDate(d.date)}</p>`;
  }
  const title = { sales: 'Sale', purchases: d.supplier || 'Purchase', adjustments: 'Stock correction' }[k];
  return `<div class="section-head"><h2>${esc(title)}</h2><button class="icon-btn" data-act="closeSheet" aria-label="Close">×</button></div>${body}
    <button class="btn danger block" data-act="deleteEntry" data-confirm="Tap again to delete">Delete entry</button>`;
}

// ---- purchase editor: supplier, date, ref, GST / shipping / other, line quantities and prices
function openPurchaseSheet(id) {
  const p = S.purchases.find((x) => x.id === id); if (!p) return toast('This purchase was removed elsewhere.', true);
  const x = p.extras || {};
  S.sheet = { kind: 'purchase', id, draft: { supplier: str(p.supplier), date: str(p.date), ref: str(p.ref), note: str(p.note),
    extras: { gst: x.gst ?? '', shipping: x.shipping ?? '', other: x.other ?? '' },
    lines: (p.lines || []).map((l) => ({ itemId: l.itemId, qty: l.qty ?? '', unitPrice: l.unitPrice ?? '' })) } };
  S.sheet.orig = JSON.stringify(S.sheet.draft);
  renderSheet();
}
const purchaseFields = (x) => ({ supplier: x.supplier.trim(), date: x.date, ref: x.ref.trim(), note: x.note.trim(),
  extras: { gst: n(x.extras.gst), shipping: n(x.extras.shipping), other: n(x.extras.other) },
  lines: x.lines.filter((l) => l.itemId && n(l.qty) > 0).map((l) => ({ itemId: l.itemId, qty: n(l.qty), unitPrice: n(l.unitPrice) })) });
function purchaseEditPreview(d) {
  const f = purchaseFields(d), items = f.lines.reduce((a, l) => a + l.qty * l.unitPrice, 0), ex = f.extras.gst + f.extras.shipping + f.extras.other;
  return `<div class="sum-row muted"><span>Items</span><span>${inr(items)}</span></div><div class="sum-row muted"><span>GST + shipping + other</span><span>${inr(ex)}</span></div>
    <div class="sum-row total"><span>Total</span><span>${inr(items + ex)}</span></div>`;
}
function sheetPurchase() {
  const { draft: d } = S.sheet;
  const sups = [...new Set(S.purchases.map((p) => str(p.supplier).trim()).filter(Boolean))].sort();
  return `<div class="section-head"><h2>Edit purchase</h2><button class="icon-btn" data-act="closeSheet" aria-label="Close">×</button></div>
  <div class="grid2"><label class="f">Supplier<input class="input" list="sups-edit" data-bind="supplier" value="${esc(d.supplier)}"></label>${field('Date', 'date', d.date, { type: 'date' })}</div>
  <datalist id="sups-edit">${sups.map((s) => `<option value="${esc(s)}">`).join('')}</datalist>
  ${field('Invoice / order no.', 'ref', d.ref, { ph: 'optional' })}
  <h3>Cost components</h3>
  <div class="grid3">${field('GST', 'extras.gst', d.extras.gst, { type: 'number', rupee: true, ph: '0' })}${field('Shipping', 'extras.shipping', d.extras.shipping, { type: 'number', rupee: true, ph: '0' })}${field('Other', 'extras.other', d.extras.other, { type: 'number', rupee: true, ph: '0' })}</div>
  <h3>Items</h3>
  ${d.lines.map((l, i) => `<div class="line"><div class="row"><select class="input grow" data-bind="lines.${i}.itemId" aria-label="Item">${itemOptions(l.itemId)}</select>
    <button class="icon-btn" data-act="rmLine" data-path="lines" data-i="${i}" aria-label="Remove line">×</button></div>
    <div class="grid2">${field('Quantity', `lines.${i}.qty`, l.qty, { type: 'number', ph: '0' })}${field('Price per piece', `lines.${i}.unitPrice`, l.unitPrice, { type: 'number', rupee: true, ph: '0' })}</div></div>`).join('')}
  <button class="btn ghost" data-act="addLine" data-path="lines">+ Add another item</button>
  <label class="f">Note<input class="input" data-bind="note" value="${esc(d.note)}"></label>
  <div class="tip" id="pur-preview">${purchaseEditPreview(d)}</div>
  <p class="small muted">Stock and average costs update from the edited quantities and landed prices. Past sales keep the cost they were recorded with.</p>
  <button class="btn primary block" data-act="savePurchase">Save changes</button>`;
}
function moreBags() {
  const rows = S.bags.filter((b) => !b.archived).sort((a, b) => byName(a, b)), archived = S.bags.filter((b) => b.archived);
  const bagCost = (b) => (b.contents || []).reduce((a, c) => a + n(c.qty) * (D.costs[c.itemId] || 0), D.kitCost);
  return `<div class="row between"><p class="muted small grow">Price, contents and cost of each gift bag. Selling a bag takes its contents out of stock.</p><button class="btn primary sm" data-act="newBag">+ New bag</button></div>
  <div class="card" style="padding-block:4px"><div class="list">${rows.map((b) => { const c = bagCost(b), cap = D.capacity.find((x) => x.bag.id === b.id);
    return `<button class="li" data-act="editBag" data-id="${esc(b.id)}"><div class="grow"><div class="name">${esc(nameOf(b))}</div>
      <div class="meta">${(b.contents || []).length} items · cost ${inr(c)} incl. ${inr(D.kitCost)} gift kit · ${b.price ? pct((b.price - c) / b.price) : '–'} margin · can make ${cap?.count ?? 0}</div></div>
      <div class="right"><span class="stockno">${inr(b.price)}</span></div></button>`; }).join('') || '<div class="empty"><h3>No gift bags yet</h3></div>'}
    ${archived.map((b) => `<button class="li" data-act="editBag" data-id="${esc(b.id)}"><div class="grow"><div class="name muted">${esc(nameOf(b))}</div><div class="meta">Archived</div></div></button>`).join('')}</div></div>`;
}
function openBagSheet(id) {
  const b = id ? D.bagsById[id] : null;
  S.sheet = { kind: 'bag', id, draft: b ? { name: b.name || '', price: b.price ?? '', best: !!b.best, salePrice: b.salePrice ?? '', contents: clone(b.contents || []) } : { name: '', price: '', best: false, salePrice: '', contents: [{ itemId: '', qty: 1 }] } };
  S.sheet.orig = JSON.stringify(S.sheet.draft);
  renderSheet();
}
function sheetBag() {
  const { id, draft: d } = S.sheet, b = id ? D.bagsById[id] : null;
  const cost = d.contents.reduce((a, c) => a + n(c.qty) * (D.costs[c.itemId] || 0), D.kitCost);
  const cap = bagCapacity({ contents: d.contents.filter((c) => c.itemId) }, D.stock, D.itemsById);
  return `<div class="section-head"><h2>${b ? 'Edit gift bag' : 'New gift bag'}</h2><button class="icon-btn" data-act="closeSheet" aria-label="Close">×</button></div>
  <div class="grid2">${field('Bag name', 'name', d.name, { ph: 'e.g. Sweet Treats' })}${field('Selling price', 'price', d.price, { type: 'number', rupee: true })}</div>
  <h3>Contents</h3>${kitLines('sheet', 'contents', d.contents, 'product')}
  <div class="tip" id="bag-preview"><div class="sum-row"><span>Cost of contents</span><b>${inr(cost)}</b></div><div class="sum-row"><span>Margin</span><b>${n(d.price) ? `${inr(n(d.price) - cost)} (${pct((n(d.price) - cost) / n(d.price))})` : '–'}</b></div><div class="sum-row"><span>Can make now</span><b>${cap.count}</b></div></div>
  <label class="switch"><input type="checkbox" data-bind="best" ${d.best ? 'checked' : ''}> ★ Best seller on the website</label>
  ${field('Sale price on the website (optional)', 'salePrice', d.salePrice, { type: 'number', rupee: true, ph: 'no sale' })}
  <button class="btn primary block" data-act="saveBag">Save bag</button>
  ${b ? `<button class="btn ghost block" data-act="archiveBag">${b.archived ? 'Restore bag' : 'Archive bag'}</button>` : ''}`;
}
// ---- More → Categories: the category list, with rename / merge / remove applied to every item in it
const itemsInCat = (name) => S.items.filter((i) => catKey(i) === str(name).trim().toLowerCase()); // archived included
const savedCats = () => (Array.isArray(S.settings.categories) ? S.settings.categories.map((x) => str(x).trim()).filter(Boolean) : []);
function moreCats() {
  const cats = categoryList();
  return `<div class="row between"><p class="muted small grow">Rename a category to update every item in it, or remove it and move its items elsewhere.</p>
    <button class="btn primary sm" data-act="newCat">+ New category</button></div>
  <div class="card" style="padding-block:4px">${cats.length ? `<div class="list">${cats.map((c) => {
    const its = itemsInCat(c), arch = its.filter((i) => i.archived).length;
    return `<button class="li" data-act="editCat" data-cat="${esc(c)}"><div class="grow"><div class="name">${esc(c)}</div>
      <div class="meta">${its.length} item${its.length === 1 ? '' : 's'}${arch ? ` (${arch} archived)` : ''}</div></div><span class="muted" aria-hidden="true">›</span></button>`;
  }).join('')}</div>` : '<div class="empty"><h3>No categories yet</h3><p>Tap “+ New category”, or give an item a category in Stock.</p></div>'}</div>`;
}
function openCatSheet(name) {
  S.sheet = { kind: 'cat', id: name || null, draft: { name: name || '', moveTo: '__choose', moveNew: '' } };
  S.sheet.orig = JSON.stringify(S.sheet.draft);
  renderSheet();
}
// What saving would do: nothing, add, rename, or merge into an existing category.
function catPlan(d, old) {
  const name = str(d.name).trim().replace(/\s+/g, ' ');
  const other = categoryList().find((c) => c.toLowerCase() === name.toLowerCase() && c.toLowerCase() !== str(old).toLowerCase());
  return { name, other };
}
const catMergeNote = (d, old) => {
  const { name, other } = catPlan(d, old);
  return old && name && other ? `This will merge “${old}” into the existing category “${other}”.` : '';
};
function sheetCat() {
  const { id: old, draft: d } = S.sheet, its = old ? itemsInCat(old) : [];
  return `<div class="section-head"><h2>${old ? 'Edit category' : 'New category'}</h2><button class="icon-btn" data-act="closeSheet" aria-label="Close">×</button></div>
  ${field('Category name', 'name', d.name, { ph: 'e.g. Party Packs', attrs: 'autocomplete="off"' })}
  ${old ? `<p class="small muted">${its.length} item${its.length === 1 ? '' : 's'} in this category. Renaming updates all of them.</p>` : ''}
  <div class="warn" id="cat-merge" ${catMergeNote(d, old) ? '' : 'hidden'}>${esc(catMergeNote(d, old))}</div>
  <button class="btn primary block" data-act="saveCat">${old ? 'Save name' : 'Add category'}</button>
  ${old ? `<div class="card stack"><h3>Remove this category</h3>
    ${its.length ? `<label class="f">Move its ${its.length} item${its.length === 1 ? '' : 's'} to${categoryPicker('moveTo', d.moveTo, 'moveNew', d.moveNew, true, old)}</label>` : '<p class="small muted">No items use it.</p>'}
    <button class="btn danger block" data-act="removeCat" data-confirm="Tap again to remove">Remove category</button></div>` : ''}`;
}
// Move every item in `from` to `to` (category field only). Returns how many failed.
async function moveCategoryItems(from, to) {
  let failed = 0;
  for (const it of itemsInCat(from)) {
    if (str(it.category).trim() === to) continue;
    if (!(await write(() => S.db.collection('items').doc(it.id).update({ category: to })))) failed++;
  }
  return failed;
}
async function writeSavedCats(list) {
  const uniq = []; for (const c of list) if (c && !uniq.some((u) => u.toLowerCase() === c.toLowerCase())) uniq.push(c);
  if (JSON.stringify(uniq) === JSON.stringify(savedCats())) return true;
  return write(() => S.db.doc('settings/main').set({ ...S.settings, categories: uniq }));
}
function moreSettings() {
  const d = (S.setDraft ||= { packCost: S.settings.packCost === 'perSale' ? 'perSale' : 'spread', threshold: S.settings.threshold ?? '', lowProduct: S.settings.lowProduct ?? 5, lowPackaging: S.settings.lowPackaging ?? 10, giftKit: clone(S.settings.giftKit || []), pouchKit: clone(S.settings.pouchKit || []) });
  return `<div class="stack" data-draft="settings">
   <div class="card stack"><h3>Packaging cost</h3>
    <div class="seg" role="group" aria-label="Packaging cost">${[['spread', 'In item cost'], ['perSale', 'Separate line']].map(([k, l]) => `<button data-act="setPackCost" data-v="${k}" aria-pressed="${d.packCost === k}">${l}</button>`).join('')}</div>
    <p class="small muted">${d.packCost === 'spread' ? `Packaging counts when it is used: what you tick on a sale, at its cost per piece, goes into that sale’s item cost. Unused packaging stays in stock. Gift-bag costs include one gift kit (${inr(D.kitCost)} today).` : 'Each sale shows the packaging ticked for it as a separate cost line.'}</p></div>
   <div class="card stack"><h3>Packaging suggestion</h3>
    ${field('Suggest the gift kit for orders of at least', 'threshold', d.threshold, { type: 'number', rupee: true, ph: 'not decided yet' })}
    <p class="small muted">Packaging is never used automatically. When this is set, the Sell screen suggests Gift kit at or above it and Pouch below it.</p></div>
   <div class="card stack"><h3>Gift kit contents</h3>${kitLines('settings', 'giftKit', d.giftKit, 'packaging')}</div>
   <div class="card stack"><h3>Pouch contents</h3>${kitLines('settings', 'pouchKit', d.pouchKit, 'packaging')}</div>
   <div class="card stack"><h3>Refill levels</h3><div class="grid2">${field('Products: refill at', 'lowProduct', d.lowProduct, { type: 'number' })}${field('Packaging: refill at', 'lowPackaging', d.lowPackaging, { type: 'number' })}</div>
    <p class="small muted">Defaults for items without their own level.</p></div>
   <button class="btn primary block" data-act="saveSettings">Save settings</button></div>`;
}
function moreHelp() {
  return `<div class="card stack"><h3>Let Claude update this for you</h3>
    <p>This stockroom is stored in your Claude account, so Claude can read and update it. In the Claude app on your computer, say things like:</p>
    <div class="tip"><span>“<b>TadaBoo:</b> sold 2 Sweet Treats bags to Riya, she paid ₹60 shipping, courier was ₹70, gift kit”</span></div>
    <div class="tip"><span>“<b>TadaBoo:</b> bought 100 paper bags for ₹450 from Amazon”</span></div>
    <div class="tip"><span>“<b>TadaBoo:</b> add a fixed cost: receipt printer ₹3,000, paid today”</span></div>
    <div class="tip"><span>“<b>TadaBoo:</b> what’s running low?” or “how much profit this month?”</span></div>
    <div class="tip"><span>“<b>TadaBoo:</b> here’s a WhatsApp order, record it” or “refresh the website stock”</span></div>
    <p class="small muted">Claude shows you what it is about to record and waits for your OK before saving. Everything it adds appears in History and can be deleted.</p></div>`;
}

// ---------------------------------------------------------------- sheet + toast
let sheetOpener = null; // where keyboard focus goes back to when the panel closes
function renderSheet() { keepFocus(renderSheetNow); }
function renderSheetNow() {
  const host = $('#sheet');
  if (!S.sheet) {
    const was = !!host.dataset.key;
    host.innerHTML = ''; host.dataset.key = '';
    $('.app').inert = false;
    if (was && sheetOpener) { document.querySelector(sheetOpener.sel)?.focus({ preventScroll: true }); sheetOpener = null; }
    return;
  }
  // Redrawing the same panel (e.g. a background sync) keeps its scroll and skips the slide-in.
  const key = `${S.sheet.kind}:${S.sheet.k || ''}:${S.sheet.id || 'new'}`;
  const same = host.dataset.key === key, prevTop = same ? host.querySelector('.sheet')?.scrollTop || 0 : 0;
  if (!host.dataset.key) sheetOpener = focusKey();
  $('.app').inert = true; // the page behind an open panel can't be reached by keyboard or screen reader
  const body = { item: sheetItem, bag: sheetBag, entry: sheetEntry, purchase: sheetPurchase, cat: sheetCat, order: sheetOrder, newOrder: sheetNewOrder, offer: sheetOffer, customer: sheetCustomer, review: sheetReview, expense: sheetExpense }[S.sheet.kind]();
  host.innerHTML = `<div class="scrim" data-act="scrim"><div class="sheet${same ? ' still' : ''}" role="dialog" aria-modal="true" aria-labelledby="sheet-title" tabindex="-1" data-draft="sheet">${body}</div></div>`;
  const h = host.querySelector('.sheet h2'); if (h) h.id = 'sheet-title';
  host.dataset.key = key;
  if (prevTop) host.querySelector('.sheet').scrollTop = prevTop;
  if (!same) host.querySelector('.sheet').focus({ preventScroll: true });
  reapplyArmed(host);
}
let toastTimer;
function toast(msg, bad = false) {
  const t = $('#toast'); t.textContent = msg; t.className = 'toast' + (bad ? ' bad' : ''); t.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => (t.hidden = true), bad ? 6000 : 3000);
}

// ---------------------------------------------------------------- binding
const draftOf = (key) => ({ sell: S.sell, buy: S.buy, sheet: S.sheet?.draft, settings: S.setDraft, stockFilter: S.stock, bulk: S.bulk, orders: S.ord }[key]);
function setPath(obj, path, val) {
  const ks = path.split('.'); let o = obj;
  for (let i = 0; i < ks.length - 1; i++) o = o[ks[i]];
  o[ks.at(-1)] = val;
}
function getPath(obj, path) { return path.split('.').reduce((o, k) => o?.[k], obj); }
function onInput(e) {
  const el = e.target.closest('[data-bind]'); if (!el) return;
  // Text boxes already update on 'input'. Their 'change' fires when the user taps elsewhere,
  // and redrawing then would swallow that tap, so only selects and checkboxes use 'change'.
  // Date boxes are let through because older iPhones only report them on 'change'.
  if (e.type === 'change' && el.tagName !== 'SELECT' && el.type !== 'checkbox' && el.type !== 'date') return;
  if (e.type === 'input' && el.tagName === 'SELECT') return; // selects act once, on 'change'
  const key = el.dataset.draft || el.closest('[data-draft]')?.dataset.draft; const d = draftOf(key); if (!d) return;
  const path = el.dataset.bind;
  const val = el.type === 'checkbox' ? el.checked : el.value;
  setPath(d, path, val);
  if (path.startsWith('packQty.')) { const cb = el.closest('.packrow')?.querySelector('input[type="checkbox"]'); if (cb) cb.checked = n(val) > 0; }
  if (key === 'sell') {
    const m = path.match(/^lines\.(\d+)\.(price|id|unit)$/);
    if (m && m[2] === 'price') d.lines[+m[1]].priceEdited = true;
    if (m && (m[2] === 'id' || m[2] === 'unit')) d.lines[+m[1]].priceEdited = false;
    syncSell();
  }
  if (key === 'buy') { const box = $('#buy-preview'); if (box) box.innerHTML = buyPreview(d); }
  if (key === 'bulk' && path === 'bulkCat') { renderView(); if (val === '__new') $('#bulkbar [data-bind="bulkNew"]')?.focus(); }
  if (key === 'stockFilter' && path === 'cat') renderView();
  else if (key === 'stockFilter' && path === 'sort') { S.stock.dir = SORT_DIR[S.stock.sort] || 'asc'; renderView(); }
  else if (key === 'stockFilter') { const box = $('#stock-list'); if (box) box.innerHTML = stockList(); }
  if (key === 'settings') S.setDirty = true;
  // Picking "+ New category…" (or back) shows/hides the name box; put the cursor in it straight away.
  if (key === 'sheet' && S.sheet.kind === 'item' && path === 'category') { renderSheet(); if (val === '__new') $('[data-draft="sheet"] [data-bind="newCat"]')?.focus(); }
  if (key === 'buy' && /^lines\.\d+\.newCategory$/.test(path)) { renderView(); if (val === '__new') $(`[data-bind="${path.replace('newCategory', 'newCatText')}"]`)?.focus(); }
  if (key === 'sheet' && S.sheet.kind === 'cat') {
    if (path === 'name') { const m = $('#cat-merge'), note = catMergeNote(d, S.sheet.id); if (m) { m.textContent = note; m.hidden = !note; } }
    if (path === 'moveTo') { renderSheet(); if (val === '__new') $('[data-draft="sheet"] [data-bind="moveNew"]')?.focus(); }
  }
  if (key === 'sheet' && S.sheet.kind === 'bag') { if (el.tagName === 'SELECT') renderSheet(); else updateBagPreview(); }
  if (key === 'sheet' && S.sheet.kind === 'purchase') { if (el.tagName === 'SELECT') renderSheet(); else { const b = $('#pur-preview'); if (b) b.innerHTML = purchaseEditPreview(d); } }
  if (key === 'sheet' && S.sheet.kind === 'order') { const o = S.orders.find((x) => x.id === S.sheet.id), b = $('#order-preview'); if (o && b) { const m = orderModel(o, d); b.innerHTML = orderPreview(m, m.totals); }
    const pd = $('#pay-due'), pa = $('[data-bind="payAmt"]'); if (o && pd) { pd.textContent = `Check your UPI app for ${inr(due(o, d))} with note ${o.id}.`; if (pa) pa.placeholder = String(due(o, d)); } }
  if (el.hasAttribute('data-rerender') && e.type === 'change') renderAll();
}
function updateBagPreview() {
  const d = S.sheet.draft, cost = d.contents.reduce((a, c) => a + n(c.qty) * (D.costs[c.itemId] || 0), D.kitCost);
  const cap = bagCapacity({ contents: d.contents.filter((c) => c.itemId) }, D.stock, D.itemsById);
  const box = $('#bag-preview'); if (box) box.innerHTML = `<div class="sum-row"><span>Cost of contents</span><b>${inr(cost)}</b></div><div class="sum-row"><span>Margin</span><b>${n(d.price) ? `${inr(n(d.price) - cost)} (${pct((n(d.price) - cost) / n(d.price))})` : '–'}</b></div><div class="sum-row"><span>Can make now</span><b>${cap.count}</b></div>`;
}
function renderView() { keepFocus(renderViewNow); }
function renderViewNow() { derive(); $('#view').innerHTML =({ home: viewHome, orders: viewOrders, stock: viewStock, sell: viewSell, buy: viewBuy, more: viewMore })[S.tab](); }
document.addEventListener('input', onInput);
document.addEventListener('change', onInput);
// A mouse wheel over an active number box changes its value in desktop browsers; let go of the box instead.
document.addEventListener('wheel', (e) => { if (e.target === document.activeElement && e.target.type === 'number') e.target.blur(); }, { passive: true });

// ---------------------------------------------------------------- actions
// Two-tap confirm, keyed by action + record so it survives background re-renders.
const CONFIRM_MS = 6000, CONFIRM_GAP_MS = 400;
let armed = { key: null, at: 0 };
const armKey = (el) => `${el.dataset.act}:${S.sheet?.k || ''}:${S.sheet?.id || ''}`;
function needsConfirm(el) {
  if (!el.dataset.confirm) return false;
  const age = Date.now() - armed.at;
  if (armed.key === armKey(el) && age < CONFIRM_MS) {
    if (age < CONFIRM_GAP_MS) return true; // a double-tap or ghost click is not a confirmation
    armed = { key: null, at: 0 }; $('#sr').textContent = ''; return false;
  }
  armed = { key: armKey(el), at: Date.now() }; el.textContent = el.dataset.confirm;
  $('#sr').textContent = el.dataset.confirm; // announced by screen readers; cleared when the prompt ends
  const mine = armed;
  setTimeout(() => {
    if (armed !== mine) return; // confirmed, cancelled or re-armed since
    armed = { key: null, at: 0 }; $('#sr').textContent = '';
    if (!editing() && document.querySelector('#sheet [data-confirm]')) renderSheet(); // reset the label without stealing the keyboard
  }, CONFIRM_MS + 100);
  return true;
}
function reapplyArmed(root) {
  if (!armed.key || Date.now() - armed.at >= CONFIRM_MS) return;
  for (const b of root.querySelectorAll('[data-confirm]')) if (armKey(b) === armed.key) b.textContent = b.dataset.confirm;
}
const A = {
  tab: (el) => { dropSettingsDraft(); S.bulk = null; S.tab = el.dataset.v; S.sheet = null; renderAll(); window.scrollTo(0, 0); },
  newCat: () => openCatSheet(''),
  editCat: (el) => openCatSheet(el.dataset.cat),
  // Add a new (empty) category, or rename/merge an existing one across all its items.
  saveCat: async () => {
    const { id: old, draft: d } = S.sheet, { name, other } = catPlan(d, old);
    if (!name) return toast('Give the category a name.', true);
    if (!old) {
      if (other) return toast(`“${other}” already exists.`, true);
      if (await writeSavedCats([...savedCats(), name])) { toast(`Added “${name}”`); S.sheet = null; renderAll(); }
      return;
    }
    const target = other || name;
    if (target === old) { S.sheet = null; return renderAll(); }
    const total = itemsInCat(old).length, failed = await moveCategoryItems(old, target);
    if (failed) { toast(`Updated ${total - failed} of ${total} items. ${failed} couldn’t be saved: tap Save again to finish.`, true); return renderAll(); }
    const list = savedCats(), had = list.some((c) => c.toLowerCase() === old.toLowerCase());
    await writeSavedCats(had ? [...list.filter((c) => c.toLowerCase() !== old.toLowerCase()), target] : list);
    toast(other ? `Merged “${old}” into “${other}”` : `Renamed to “${target}”`);
    S.sheet = null; renderAll();
  },
  // Remove a category: its items go to the chosen destination first (two taps to confirm).
  removeCat: async (el) => {
    const { id: old, draft: d } = S.sheet, count = itemsInCat(old).length;
    if (count && d.moveTo === '__choose') return toast('Choose where its items should go first.', true);
    if (count && d.moveTo === '__new' && !str(d.moveNew).trim()) return toast('Type a name for the new category, or pick one from the list.', true);
    if (needsConfirm(el)) return;
    if (count) {
      const to = resolveCategory(d.moveTo, d.moveNew), failed = await moveCategoryItems(old, to);
      if (failed) { toast(`Moved ${count - failed} of ${count} items. ${failed} couldn’t be saved: tap Remove again to finish.`, true); return renderAll(); }
    }
    await writeSavedCats(savedCats().filter((c) => c.toLowerCase() !== old.toLowerCase()));
    toast(`Removed “${old}”`); S.sheet = null; renderAll();
  },
  bulkStart: () => { S.bulk = { ids: new Set(), bulkCat: '__choose', bulkNew: '' }; renderView(); },
  bulkCancel: () => { S.bulk = null; renderView(); },
  bulkToggle: (el) => { const id = el.dataset.id, ids = S.bulk?.ids; if (!ids) return; ids.has(id) ? ids.delete(id) : ids.add(id); renderView(); },
  bulkAll: () => { for (const it of shownStockItems()) S.bulk.ids.add(it.id); renderView(); },
  // Moves each ticked item with its own small update (category only). Items that fail stay ticked for a retry.
  bulkApply: async () => {
    const b = S.bulk; if (!b) return;
    if (!b.ids.size) return toast('Tick at least one item first.', true);
    if (b.bulkCat === '__choose') return toast('Choose a category to move them to.', true);
    if (b.bulkCat === '__new' && !str(b.bulkNew).trim()) return toast('Type a name for the new category, or pick one from the list.', true);
    const target = resolveCategory(b.bulkCat, b.bulkNew), label = target || 'No category';
    const ids = [...b.ids], failed = [];
    for (const id of ids) {
      const it = D.itemsById[id];
      if (!it) { b.ids.delete(id); continue; } // removed elsewhere meanwhile
      if (str(it.category).trim() === target) { b.ids.delete(id); continue; }
      if (await write(() => S.db.collection('items').doc(id).update({ category: target }))) b.ids.delete(id); else failed.push(id);
    }
    const done = ids.length - failed.length;
    if (!failed.length) { S.bulk = null; toast(`Moved ${done} item${done === 1 ? '' : 's'} to ${label}`); }
    else toast(`Moved ${done} of ${ids.length}. ${failed.length} couldn’t be saved and ${failed.length === 1 ? 'is' : 'are'} still ticked: tap Move to try again.`, true);
    renderAll();
  },
  period: (el) => { S.period = el.dataset.v; renderAll(); },
  editPurchase: (el) => openPurchaseSheet(el.dataset.id),
  histSupplier: (el) => { S.histSupplier = el.dataset.v; S.historyLimit = 60; renderAll(); },
  // "See all" on Home: everything Low or Out, starting with products (packaging if only packaging needs a refill).
  gotoHistory: () => { S.tab = 'more'; S.more = 'history'; S.histSupplier = ''; renderAll(); window.scrollTo(0, 0); },
  gotoLow: () => {
    const prod = D.alerts.some((i) => i.type === 'product');
    Object.assign(S.stock, { type: prod ? 'product' : 'packaging', q: '', archived: false, filter: 'refill', sort: 'stock', dir: 'asc', cat: '' });
    S.tab = 'stock'; renderAll(); window.scrollTo(0, 0);
  },
  stockType: (el) => { S.stock.type = el.dataset.v; S.stock.filter = 'all'; fixStockCat(); renderAll(); },
  stockFilter: (el) => { S.stock.filter = el.dataset.v; renderAll(); },
  sortDir: () => { S.stock.dir = S.stock.dir === 'asc' ? 'desc' : 'asc'; renderView(); },
  // Tapping a column header sorts by it; tapping the same header again flips the direction.
  sortBy: (el) => {
    const k = el.dataset.v;
    if (S.stock.sort === k) S.stock.dir = S.stock.dir === 'asc' ? 'desc' : 'asc';
    else { S.stock.sort = k; S.stock.dir = SORT_DIR[k] || 'asc'; }
    renderView();
  },
  stockArchived: () => { S.stock.archived = !S.stock.archived; fixStockCat(); renderAll(); },
  more: (el) => { if (el.dataset.v !== S.more) dropSettingsDraft(); S.more = el.dataset.v; renderAll(); },
  moreHistory: () => { S.historyLimit += 100; renderAll(); },
  newItem: () => openItemSheet(null),
  editItem: (el) => openItemSheet(el.dataset.id),
  newBag: () => openBagSheet(null),
  newExpense: () => openExpenseSheet(null),
  editExpense: (el) => openExpenseSheet(el.dataset.id),
  gotoExpenses: () => { dropSettingsDraft(); S.tab = 'more'; S.more = 'expenses'; S.sheet = null; renderAll(); window.scrollTo(0, 0); },
  editBag: (el) => openBagSheet(el.dataset.id),
  openEntry: (el) => { S.sheet = { kind: 'entry', k: el.dataset.k, id: el.dataset.id }; renderSheet(); },
  closeSheet: () => { S.sheet = null; armed = { key: null, at: 0 }; $('#sr').textContent = ''; renderSheet(); },
  // Tapping outside or Escape only closes a panel with nothing unsaved; the × always closes.
  scrim: (el, e) => { if (e.target === el) dismissSheet(); },
  setDraft: (el) => { S.sheet.draft[el.dataset.k] = el.dataset.v; renderSheet(); },
  addLine: (el) => {
    const key = el.closest('[data-draft]').dataset.draft, d = draftOf(key);
    getPath(d, el.dataset.path).push({ itemId: '', qty: 1 });
    if (key === 'settings') S.setDirty = true;
    key === 'sheet' ? renderSheet() : renderView();
  },
  rmLine: (el) => {
    const key = el.closest('[data-draft]').dataset.draft, d = draftOf(key);
    getPath(d, el.dataset.path).splice(+el.dataset.i, 1);
    if (key === 'settings') S.setDirty = true;
    key === 'sheet' ? renderSheet() : renderView();
  },
  // sell
  addSellLine: (el) => { S.sell.lines.push({ t: el.dataset.t, id: '', qty: 1, price: 0, priceEdited: false }); renderView(); },
  step: (el) => { const l = S.sell.lines[+el.dataset.i]; l.qty = Math.max(1, n(l.qty) + +el.dataset.d); syncSell(); renderView(); },
  setPackCost: (el) => { S.setDraft.packCost = el.dataset.v; S.setDirty = true; renderView(); },
  packPreset: (el) => { const key = packKey(el), d = draftOf(key); if (!d) return; d.packQty = kitQty(el.dataset.v, packTimes(key)); key === 'sell' ? renderView() : renderSheet(); },
  packTick: (el) => {
    const key = packKey(el), d = draftOf(key), id = el.dataset.id; if (!d || !id) return;
    d.packQty ||= {};
    if (n(d.packQty[id]) > 0) d.packQty[id] = '';
    else { const k = kitOf('gift').find((x) => x.itemId === id) || kitOf('pouch').find((x) => x.itemId === id); d.packQty[id] = String(k ? n(k.qty) * packTimes(key) : 1); }
    key === 'sell' ? renderView() : renderSheet();
  },
  resetSell: () => { S.sell = blankSell(); renderView(); },
  sellToOrder: () => {
    const bad = sellProblem(S.sell); if (bad) return toast(bad, true);
    const bags = bagsIn(sellOrderLines(S.sell));
    S.sheet = { kind: 'newOrder', draft: { type: bags >= BULK_BAGS ? 'bulk' : 'special', name: str(S.sell.customer).trim(), phone: '', delivery: 'door', address: '', pin: '', neededBy: '', estimate: '' } };
    renderSheet();
  },
  newOrdType: (el) => { S.sheet.draft.type = el.dataset.v; renderSheet(); },
  newOrdDel: (el) => { S.sheet.draft.delivery = el.dataset.v; renderSheet(); },
  saveNewOrder: async (el) => {
    const d = S.sheet.draft, bad = sellProblem(S.sell); if (bad) return toast(bad, true);
    const phone = str(d.phone).replace(/\D/g, '').replace(/^91(?=\d{10}$)/, '');
    if (!str(d.name).trim()) return toast('Type the customer’s name.', true);
    if (!/^[6-9]\d{9}$/.test(phone)) return toast('Type the customer’s 10-digit mobile number.', true);
    if (d.delivery === 'door' && (!str(d.address).trim() || !/^[1-8]\d{5}$/.test(str(d.pin).trim()))) return toast('Type the delivery address and its 6-digit PIN code.', true);
    if (d.type === 'bulk' && negative(d.estimate)) return toast('The estimate can’t be negative.', true);
    el.disabled = true;
    const lines = sellOrderLines(S.sell), total = lines.reduce((a, l) => a + l.qty * l.price, 0), at = nowIso();
    const id = (S.sheet.newId ||= newOrderId()); // kept on the sheet, so a retry after an unclear failure saves the same order
    const customer = { name: str(d.name).trim().slice(0, 80), phone, delivery: d.delivery === 'door' ? 'door' : 'collect',
      address: d.delivery === 'door' ? `${str(d.address).trim().slice(0, 240)} ${str(d.pin).trim()}` : '', note: '', offers: '' };
    const body = { type: d.type === 'bulk' ? 'bulk' : 'special', code: `TB1|${id}|${lines.map((l) => `${l.kind === 'bag' ? 'b' : 'i'}:${l.ref}:${l.qty}:${l.units}:${+l.price.toFixed(2)}`).join(',')}`,
      lines, customer, raw: '', total, shippingCharged: d.type === 'bulk' ? 0 : ruleShip({ delivery: customer.delivery, pin: str(d.pin).trim() }, total),
      status: 'new', createdAt: at, updatedAt: at, history: [{ status: 'new', at }], source: 'whatsapp',
      ...(d.neededBy ? { neededBy: d.neededBy } : {}),
      ...(d.type === 'bulk' ? { bulk: { estimate: nOrNull(d.estimate) } } : {}) };
    if (await write(() => setDoc('orders', id, body), `${ORDER_TYPE[body.type]} ${id} saved`)) {
      S.sell = blankSell(); S.tab = 'orders'; S.sheet = null; renderAll(); window.scrollTo(0, 0);
      if (S.orders.some((o) => o.id === id)) openOrderSheet(id);
    } else el.disabled = false;
  },
  saveSale: async (el) => {
    const m = sellModel(S.sell);
    if (!S.sell.lines.length) return toast('Add at least one bag or item first.', true);
    if (S.sell.lines.some((l) => !l.id)) return toast('Choose a bag or item on every line, or remove the empty line.', true);
    if (S.sell.lines.some((l) => !(n(l.qty) > 0))) return toast('Every line needs a quantity of at least 1.', true);
    if (negative(S.sell.shippingCharged, S.sell.courierCost, ...S.sell.lines.map((l) => l.price))) return toast('Prices and delivery amounts can’t be negative.', true);
    el.disabled = true;
    // The id lives on the draft until the save succeeds, so neither the automatic retry nor the
    // owner tapping Save again after an unclear failure can record the sale twice.
    const sid = (S.sell.id ||= newId('sales')), body = { ...m.sale, createdAt: nowIso() };
    const ok = await write(() => setDoc('sales', sid, body), `Sale saved · profit ${inr(m.totals.profit)}`);
    if (ok) { S.sell = blankSell(); renderAll(); } else el.disabled = false;
  },
  // buy
  addBuyLine: () => { S.buy.lines.push(blankBuyLine()); renderView(); },
  buyNewType: (el) => { S.buy.lines[+el.dataset.i].newType = el.dataset.v; renderView(); },
  resetBuy: () => { S.buy = blankBuy(); renderView(); },
  saveBuy: async (el) => {
    const d = S.buy, lines = d.lines.filter((l) => l.itemId && n(l.qty) > 0);
    if (!lines.length) return toast('Add at least one item with a quantity.', true);
    if (negative(d.extras.gst, d.extras.shipping, d.extras.other, ...d.lines.map((l) => l.unitPrice))) return toast('Prices and charges can’t be negative.', true);
    if (d.lines.some((l) => l.itemId && !(n(l.qty) > 0))) return toast('Every item needs a quantity above 0.', true);
    if (lines.some((l) => l.itemId === '__new' && !l.newName.trim())) return toast('Give each new item a name.', true);
    if (lines.some((l) => l.itemId === '__new' && l.newCategory === '__new' && !str(l.newCatText).trim())) return toast('Type a name for the new category, or pick one from the list.', true);
    el.disabled = true;
    const out = [];
    for (const l of lines) {
      let id = l.itemId;
      if (id === '__new') {
        id = newId('items');
        const ok = await write(() => setDoc('items', id, { name: l.newName.trim(), type: l.newType, category: resolveCategory(l.newCategory, l.newCatText), unit: 'pcs', sellPrice: null, lowAt: null, costOverride: null, supplier: d.supplier.trim(), note: '', check: false, archived: false, createdAt: nowIso() }));
        if (!ok) { el.disabled = false; return; }
        l.itemId = id; // a retry will not create it twice
      }
      out.push({ itemId: id, qty: n(l.qty), unitPrice: n(l.unitPrice) });
    }
    const doc = { date: d.date || today(), supplier: d.supplier.trim(), ref: d.ref.trim(), lines: out,
      extras: { gst: n(d.extras.gst), shipping: n(d.extras.shipping), other: n(d.extras.other) }, note: d.note.trim(), createdAt: nowIso() };
    const pid = (d.id ||= newId('purchases')); // kept on the draft until saved: no duplicate on re-tap
    const ok = await write(() => setDoc('purchases', pid, doc), `Purchase saved · ${inr(buyModel(d).total)}`);
    if (ok) { S.buy = blankBuy(); renderAll(); } else el.disabled = false;
  },
  // item sheet
  saveItem: async (el) => {
    const { id, draft: d } = S.sheet;
    if (!d.name.trim()) return toast('Give the item a name.', true);
    if (negative(d.sellPrice, d.costOverride, d.lowAt, d.salePrice, d.packPrice)) return toast('Prices, cost and refill level can’t be negative.', true);
    if (d.type === 'product' && nOrNull(d.packOf) != null && !(Number.isInteger(+d.packOf) && +d.packOf >= 2)) return toast('Box size must be a whole number of 2 or more, or empty.', true);
    if (nOrNull(d.salePrice) != null && !(nOrNull(d.salePrice) < n(d.sellPrice))) return toast('The sale price must be lower than the selling price.', true);
    if (d.category === '__new' && !str(d.newCat).trim()) return toast('Type a name for the new category, or pick one from the list.', true);
    el.disabled = true;
    const iid = id || newId('items');
    const fields = (x) => ({ name: x.name.trim(), type: x.type, category: resolveCategory(x.category, x.newCat), unit: x.unit.trim() || 'pcs', sellPrice: nOrNull(x.sellPrice), lowAt: nOrNull(x.lowAt),
      costOverride: nOrNull(x.costOverride), supplier: x.supplier.trim(), note: x.note.trim(), check: !!x.check, best: x.type === 'product' && !!x.best, salePrice: x.type === 'product' ? nOrNull(x.salePrice) : null,
      packOf: x.type === 'product' && nOrNull(x.packOf) >= 2 ? Math.floor(+x.packOf) : null, packPrice: x.type === 'product' && nOrNull(x.packOf) >= 2 ? nOrNull(x.packPrice) : null });
    if (id) {
      // Write only what the owner changed, so edits made meanwhile by Claude or another device survive.
      const changed = changedFields(fields(d), fields(JSON.parse(S.sheet.orig)));
      if (Object.keys(changed).length && !(await write(() => S.db.collection('items').doc(iid).update(changed)))) { el.disabled = false; return; }
    } else if (!(await write(() => setDoc('items', iid, { ...fields(d), archived: false, createdAt: nowIso() })))) { el.disabled = false; return; }
    if (!id) { S.sheet.id = iid; S.sheet.orig = JSON.stringify({ ...d, stockCount: d.stockAtOpen }); } // a retry after a failed stock write must not create the item again
    // Only a count the owner actually changed becomes an adjustment; the delta is taken
    // against live stock so sales synced while the sheet was open are not undone.
    if (Math.abs(n(d.stockCount) - n(d.stockAtOpen)) > 1e-9) {
      const delta = n(d.stockCount) - (D.stock[iid] ?? 0), aid = newId('adjustments');
      if (Math.abs(delta) > 1e-9) {
        const ok = await write(() => setDoc('adjustments', aid, { date: today(), itemId: iid, qty: delta, reason: id ? 'Manual count' : 'Opening stock', createdAt: nowIso() }));
        if (!ok) { el.disabled = false; return; }
      }
    }
    toast(id ? 'Item saved' : 'Item added'); S.sheet = null; renderAll();
  },
  archiveItem: async () => { const it = D.itemsById[S.sheet.id]; if (!it) return toast('This item was removed elsewhere.', true); if (await write(() => S.db.collection('items').doc(it.id).update({ archived: !it.archived }), it.archived ? 'Restored' : 'Archived')) { S.sheet = null; renderAll(); } },
  deleteItem: async (el) => {
    if (needsConfirm(el)) return;
    const id = S.sheet.id, own = S.adjustments.filter((a) => a.itemId === id);
    if (refsOf(id) - own.length) return toast('This item is used in purchases, sales or bags. Archive it instead.', true);
    for (const a of own) {
      // Entries go first, so a failure never leaves stock entries pointing at a deleted item.
      if (!(await write(() => delDoc('adjustments', a.id)))) return toast('Only partly deleted. Tap Delete again to finish.', true);
    }
    if (await write(() => delDoc('items', id), 'Item deleted')) { S.sheet = null; renderAll(); }
  },
  // bags
  custFilter: (el) => { S.custFilter = el.dataset.v; renderAll(); },
  openCustomer: (el) => openCustomerSheet(el.dataset.id),
  copyOfferPhones: async () => {
    const nums = customerList().filter((c) => c.offers === 'yes').map((c) => `+91 ${c.phone}`).join('\n');
    try { await navigator.clipboard.writeText(nums); toast('Numbers copied. Paste them into a WhatsApp Business broadcast list.'); } catch { toast('Couldn’t copy here. Open each customer instead.', true); }
  },
  saveCustomer: async (el) => {
    const { id, draft: d } = S.sheet, before = JSON.parse(S.sheet.orig);
    if (d.offers === before.offers && d.note === before.note) { S.sheet = null; return renderAll(); }
    el.disabled = true;
    const body = { note: str(d.note).trim(), updatedAt: nowIso(), ...(d.offers !== before.offers ? { offers: !!d.offers } : {}) };
    const ref = S.db.collection('customers').doc(id), exists = S.customers.some((x) => x.id === id);
    if (await write(() => (exists ? ref.update(body) : ref.set(body)), 'Customer saved')) { S.sheet = null; renderAll(); } else el.disabled = false;
  },
  newReview: () => openReviewSheet(null),
  openReview: (el) => openReviewSheet(el.dataset.id),
  rvNoPhoto: () => { S.sheet.draft.photo = ''; renderSheet(); },
  saveReview: async (el) => {
    const { id, draft: d } = S.sheet;
    if (!d.name.trim()) return toast('Add the name to show, e.g. Priya S.', true);
    if (!d.quote.trim()) return toast('Add what the customer said.', true);
    if (d.show && !d.consent) return toast('Tick that the customer agreed before showing it on the website.', true);
    el.disabled = true;
    const body = { name: d.name.trim().slice(0, 60), city: d.city.trim().slice(0, 40), quote: d.quote.trim().slice(0, 320), bought: d.bought || '', rating: d.rating === '' ? null : n(d.rating), photo: d.photo || '', consent: !!d.consent, show: !!d.show, updatedAt: nowIso() };
    const save = id ? () => S.db.collection('reviews').doc(id).update(body) : () => setDoc('reviews', S.sheet.newId ||= newId('reviews'), { ...body, createdAt: nowIso() });
    if (await write(save, d.show ? 'Review saved. It appears on the website after the next update.' : 'Review saved (hidden).')) { S.sheet = null; renderAll(); } else el.disabled = false;
  },
  deleteReview: async (el) => {
    if (needsConfirm(el)) return;
    if (await write(() => delDoc('reviews', S.sheet.id), 'Review deleted')) { S.sheet = null; renderAll(); }
  },
  newOffer: () => openOfferSheet(null),
  openOffer: (el) => openOfferSheet(el.dataset.id),
  saveOffer: async (el) => {
    const { id, draft: d } = S.sheet, pct = n(d.pct);
    if (!d.name.trim()) return toast('Give the offer a name buyers will see, e.g. Diwali Sale.', true);
    if (!(pct > 0 && pct < 90)) return toast('Percent off must be between 1 and 89.', true);
    if (!d.from || !d.to || d.to < d.from) return toast('The last day must be on or after the first day.', true);
    el.disabled = true;
    const body = { name: d.name.trim(), pct, scope: d.scope, from: d.from, to: d.to, on: !!d.on };
    const save = id ? () => S.db.collection('offers').doc(id).update(body) : () => setDoc('offers', S.sheet.newId ||= newId('offers'), { ...body, createdAt: nowIso() });
    if (await write(save, 'Offer saved. It reaches the website with the next stock refresh.')) { S.sheet = null; renderAll(); } else el.disabled = false;
  },
  deleteOffer: async (el) => {
    if (needsConfirm(el)) return;
    if (await write(() => delDoc('offers', S.sheet.id), 'Offer deleted')) { S.sheet = null; renderAll(); }
  },
  saveBag: async (el) => {
    const { id, draft: d } = S.sheet, prev = id ? D.bagsById[id] : null;
    if (!d.name.trim()) return toast('Give the bag a name.', true);
    if (!d.contents.some((c) => c.itemId && n(c.qty) > 0)) return toast('Add at least one item to the bag.', true);
    if (negative(d.price, d.salePrice)) return toast('The price can’t be negative.', true);
    if (nOrNull(d.salePrice) != null && !(nOrNull(d.salePrice) < n(d.price))) return toast('The sale price must be lower than the selling price.', true);
    el.disabled = true;
    const fields = (x) => ({ name: x.name.trim(), price: n(x.price), best: !!x.best, salePrice: nOrNull(x.salePrice), contents: x.contents.filter((c) => c.itemId && n(c.qty) > 0).map((c) => ({ itemId: c.itemId, qty: n(c.qty), ...(c.label ? { label: String(c.label) } : {}) })) });
    const save = id && prev
      ? (() => { const changed = changedFields(fields(d), fields(JSON.parse(S.sheet.orig))); return Object.keys(changed).length ? S.db.collection('bags').doc(id).update(changed) : Promise.resolve(); })
      : (() => setDoc('bags', id || (S.sheet.newId ||= newId('bags')), { ...fields(d), archived: false, createdAt: nowIso() }));
    if (await write(save, 'Bag saved')) { S.sheet = null; renderAll(); } else el.disabled = false;
  },
  saveExpense: async (el) => {
    const { id, draft: d } = S.sheet;
    if (!str(d.label).trim()) return toast('Say what the cost was for.', true);
    if (!(n(d.amount) > 0)) return toast('Enter the cost in rupees.', true);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(str(d.date))) return toast('Pick the date you paid.', true);
    el.disabled = true;
    const body = { label: str(d.label).trim().slice(0, 120), amount: n(d.amount), date: d.date, note: str(d.note).trim() };
    const save = id && S.expenses.some((x) => x.id === id)
      ? () => S.db.collection('expenses').doc(id).update(body)
      : () => setDoc('expenses', S.sheet.newId ||= newId('expenses'), { ...body, createdAt: nowIso() });
    if (await write(save, 'Fixed cost saved')) { S.sheet = null; renderAll(); } else el.disabled = false;
  },
  deleteExpense: async (el) => { if (needsConfirm(el)) return; if (await write(() => delDoc('expenses', S.sheet.id), 'Fixed cost deleted')) { S.sheet = null; renderAll(); } },
  archiveBag: async () => { const b = D.bagsById[S.sheet.id]; if (!b) return toast('This bag was removed elsewhere.', true); if (await write(() => S.db.collection('bags').doc(b.id).update({ archived: !b.archived }), b.archived ? 'Bag restored' : 'Bag archived')) { S.sheet = null; renderAll(); } },
  savePurchase: async (el) => {
    const { id, draft: d } = S.sheet;
    if (!S.purchases.some((p) => p.id === id)) return toast('This purchase was removed elsewhere.', true);
    if (negative(d.extras.gst, d.extras.shipping, d.extras.other, ...d.lines.map((l) => l.unitPrice))) return toast('Prices and charges can’t be negative.', true);
    if (d.lines.some((l) => l.itemId && !(n(l.qty) > 0))) return toast('Every item needs a quantity above 0.', true);
    if (!purchaseFields(d).lines.length) return toast('Keep at least one item with a quantity.', true);
    const changed = changedFields(purchaseFields(d), purchaseFields(JSON.parse(S.sheet.orig)));
    if (!Object.keys(changed).length) { S.sheet = null; return renderSheet(); }
    if (await write(() => S.db.collection('purchases').doc(id).update(changed), 'Purchase updated')) { S.sheet = null; renderAll(); }
  },
  // history
  deleteEntry: async (el) => { if (needsConfirm(el)) return; const { k, id } = S.sheet; if (await write(() => delDoc(k, id), 'Deleted. Stock updated.')) { S.sheet = null; renderAll(); } },
  // settings
  saveSettings: async (el) => {
    const d = S.setDraft, kit = (k) => k.filter((x) => x.itemId && n(x.qty) > 0).map((x) => ({ itemId: x.itemId, qty: n(x.qty) }));
    el.disabled = true;
    const body = { packCost: d.packCost === 'perSale' ? 'perSale' : 'spread', giftKit: kit(d.giftKit), pouchKit: kit(d.pouchKit), threshold: nOrNull(d.threshold), lowProduct: nOrNull(d.lowProduct) ?? 5, lowPackaging: nOrNull(d.lowPackaging) ?? 10 };
    if (negative(body.threshold, body.lowProduct, body.lowPackaging)) { el.disabled = false; return toast('Amounts and refill levels can’t be negative.', true); }
    // Keep fields this screen doesn't edit (e.g. the saved category list) instead of replacing the whole record.
    if (await write(() => S.db.doc('settings/main').set({ ...S.settings, ...body }), 'Settings saved')) { S.setDraft = null; S.setDirty = false; renderAll(); } else el.disabled = false;
  },
  // orders (website)
  webCheck: async (el) => { el.disabled = true; S.webIn = { ...S.webIn, state: 'checking' }; renderView(); await checkWebOrders(true); },
  ordRead: () => { const d = S.ord; d.parsed = str(d.paste).trim() ? parseOrder(d.paste) : { error: 'Paste the order first.' }; renderView(); },
  ordClear: () => { S.ord = { ...blankOrd(), filter: S.ord.filter }; renderView(); },
  ordFilter: (el) => { S.ord.filter = el.dataset.v; renderView(); },
  openOrder: (el) => openOrderSheet(el.dataset.id),
  saveOrder: async () => {
    const p = S.ord?.parsed; if (!p || p.error) return toast('Read an order first.', true);
    if (S.orders.some((o) => o.id === p.id)) return toast('This order is already saved.', true);
    const m = orderModel(p), at = nowIso();
    const body = { code: p.code, lines: p.lines, customer: p.customer, raw: p.raw, total: m.total, shippingCharged: shipDefault(p, m.listTotal), ...(p.coupon ? { coupon: p.coupon } : {}), ...(p.couponBad ? { couponBad: true } : {}), status: 'new', createdAt: at, updatedAt: at, history: [{ status: 'new', at }] };
    if (await write(() => setDoc('orders', p.id, body), `Order ${p.id} saved`)) {
      S.ord = { ...blankOrd(), filter: 'active' }; renderAll();
      if (S.orders.some((o) => o.id === p.id)) openOrderSheet(p.id);
    }
  },
  saveOrderConfirm: async () => {
    const { id, draft: d } = S.sheet, o = S.orders.find((x) => x.id === id);
    if (!o || o.status !== 'new') return toast('This order has already been confirmed or cancelled.', true);
    if (negative(d.shippingCharged, d.courierCost, ...Object.values(d.packQty || {}))) return toast('Amounts and packaging counts can’t be negative.', true);
    if (!(o.lines || []).length) return toast('This order has no items, so it can’t be confirmed. Cancel it and add it again.', true);
    const m = orderModel(o, d); if (m.unknown.length) return toast('Some lines are not in the Stockroom. Add them first.', true);
    // The sale id comes from the order id, so a retry or a second tap can never record it twice.
    const saleId = `${o.type ? 'ord' : 'web'}-${o.id}`, at = nowIso();
    if (isBulk(o)) { d.shippingCharged = 0; m.sale.shippingCharged = 0; }
    if (!(await write(() => setDoc('sales', saleId, { ...m.sale, createdAt: at })))) return;
    const ok = await write(() => S.db.collection('orders').doc(id).update({ status: 'confirmed', saleId, pack: m.pack, packQty: m.packQty, shippingCharged: n(d.shippingCharged), courierCost: n(d.courierCost),
      updatedAt: at, history: [...(Array.isArray(o.history) ? o.history : []), { status: 'confirmed', at }] }), `Confirmed · stock updated · profit ${inr(m.totals.profit)}`);
    if (ok) { orderStepAt = Date.now(); S.sheet.orig = JSON.stringify(S.sheet.draft); renderAll(); afterOrderStep('Order confirmed. Stock updated. Website stock file is now out of date.'); }
  },
  orderPaid: async (el) => {
    const { id, draft: d } = S.sheet, o = S.orders.find((x) => x.id === id);
    if (!o) return toast('This order was removed elsewhere.', true);
    const kind = nextPayKind(o); if (!kind) return toast('All payments for this order are already recorded.', true);
    const amount = str(d.payAmt).trim() === '' ? Math.max(0, dueFor(o, kind, d) - paidFor(o, kind)) : n(d.payAmt);
    if (!(amount > 0)) return toast('Enter the amount you received.', true);
    const when = new Date(d.payAt || Date.now());
    if (Number.isNaN(+when) || +when > Date.now() + 10 * 60e3) return toast('Check the date and time it was paid.', true);
    const ref = str(d.payRef).trim().slice(0, 60), via = /^(pay|plink)_\w{6,40}$/.test(ref) ? 'razorpay' : VIA[d.payVia] ? d.payVia : 'upi';
    if (via === 'razorpay' && ref && !/^(pay|plink)_\w{6,40}$/.test(ref)) return toast('A Razorpay payment ID looks like pay_… (or plink_… for a link).', true);
    if (ref && S.orders.some((x) => paysOf(x).some((p) => p.ref === ref || p.id === ref))) return toast('This payment reference is already recorded on an order.', true);
    el.disabled = true;
    const pays = [...paysOf(o), { uid: newId('orders'), kind, amount, via, ref, ...(via === 'razorpay' && /^pay_/.test(ref) ? { id: ref } : {}), at: when.toISOString() }];
    const body = { pays, payment: payMirror(o, pays), updatedAt: nowIso(), ...(kind === 'delivery' ? { shippingCharged: paidFor(o, 'delivery') + amount } : {}) };
    if (!(await write(() => S.db.collection('orders').doc(id).update(body), `${PAY_KIND[kind]} recorded`))) { el.disabled = false; return; }
    // Packaging + delivery is the bulk order's delivery revenue: put it on its sale so profit is right.
    if (kind === 'delivery') await syncBulkSale(o, paidFor(o, 'delivery') + amount);
    Object.assign(S.sheet.draft, { payAmt: '', payRef: '', payAt: localDT() }); renderAll();
  },
  payUndo: async (el) => {
    if (needsConfirm(el)) return;
    const { id } = S.sheet, o = S.orders.find((x) => x.id === id); if (!o) return;
    const all = paysOf(o), at = all.findIndex((x) => payKey(x) === el.dataset.k), p = all[at];
    if (!p) return toast('This payment changed meanwhile. Close and reopen the order.', true);
    const pays = all.filter((_, i) => i !== at), mark = p.id || p.ref;
    const body = { pays, payment: payMirror(o, pays), updatedAt: nowIso(), ...(mark ? { unmarked: [...(o.unmarked || []), { id: mark, at: nowIso() }] } : {}), ...(p.kind === 'delivery' ? { shippingCharged: Math.max(0, paidFor(o, 'delivery') - n(p.amount)) } : {}) };
    if (!(await write(() => S.db.collection('orders').doc(id).update(body), 'Payment removed'))) return;
    if (p.kind === 'delivery') await syncBulkSale(o, Math.max(0, paidFor(o, 'delivery') - n(p.amount)));
    renderAll();
  },
  saveBulk: async () => {
    const { id, draft: d } = S.sheet, o = S.orders.find((x) => x.id === id); if (!o) return;
    if (negative(d.estimate, d.charge)) return toast('Amounts can’t be negative.', true);
    const linkAt = d.linkAt ? new Date(d.linkAt) : null;
    if (linkAt && (Number.isNaN(+linkAt) || +linkAt > Date.now() + 10 * 60e3)) return toast('Check the time the link was sent.', true);
    if (linkAt && !(n(d.charge) > 0)) return toast('Type the exact charge before the link time.', true);
    const bagsAt = Date.parse(paysOf(o).find((p) => p.kind === 'bags')?.at || '');
    const linkChanged = str(d.linkAt) !== (o.bulk?.linkAt ? localDT(o.bulk.linkAt) : '');
    if (linkAt && linkChanged && !(+linkAt >= bagsAt - 60e3)) return toast('The link can only be sent after the bags are paid: check the time.', true);
    if (negative(d.courierCost)) return toast('Courier cost can’t be negative.', true);
    const bulk = { ...(o.bulk || {}), estimate: o.bulk?.linkAt ? o.bulk?.estimate ?? null : nOrNull(d.estimate),
      ...(o.status !== 'new' ? { charge: nOrNull(d.charge), linkAt: linkAt ? linkAt.toISOString() : null } : {}) };
    const courier = o.status !== 'new' && str(d.courierCost).trim() !== '' ? n(d.courierCost) : null;
    if (!(await write(() => S.db.collection('orders').doc(id).update({ bulk, updatedAt: nowIso(), ...(courier != null ? { courierCost: courier } : {}) }), 'Saved'))) return;
    if (courier != null && o.saleId && S.sales.some((x) => x.id === o.saleId && n(x.courierCost) !== courier)
      && !(await write(() => S.db.collection('sales').doc(o.saleId).update({ courierCost: courier })))) toast(`Saved, but the sale’s courier cost wasn’t updated: open the sale and set it to ${inr(courier)}.`, true);
    renderAll();
  },
  saveBulkLinkNow: () => { S.sheet.draft.linkAt = localDT(); return A.saveBulk(); },
  saveFixSale: async () => { const o = S.orders.find((x) => x.id === S.sheet.id); if (o && (await syncBulkSale(o, n(o.shippingCharged)))) { toast('Sale updated'); renderAll(); } },
  bulkOptOut: async (el) => {
    if (needsConfirm(el)) return;
    const o = S.orders.find((x) => x.id === S.sheet.id); if (!o || !higherThanEstimate(o) || hasPay(o, 'delivery')) return toast('This order changed. Close and reopen it.', true);
    if (await cancelOrderNow(o, { reason: 'Buyer cancelled: packaging + delivery came to more than the estimate', refund: true })) { orderStepAt = Date.now(); renderAll(); afterOrderStep('Order cancelled. Refund the buyer in full.'); }
  },
  bulkForfeit: async (el) => {
    if (needsConfirm(el)) return;
    const o = S.orders.find((x) => x.id === S.sheet.id), t = o && bulkDates(o);
    if (!o || hasPay(o, 'delivery') || !(t.holdEnd <= Date.now())) return toast('This order changed. Close and reopen it.', true);
    if (await cancelOrderNow(o, { reason: 'Packaging + delivery unpaid 7 days after the deadline: cancelled, no refund (bulk order policy)', refund: false, forfeit: paidIn(o),
      msg: 'Cancelled with no refund · stock put back · bag payment kept as income' })) { orderStepAt = Date.now(); renderAll(); afterOrderStep('Order cancelled with no refund'); }
  },
  markRefunded: async (el) => {
    const { id, draft: d } = S.sheet, o = S.orders.find((x) => x.id === id), owed = o && refundOwed(o); if (!owed) return;
    const amt = str(d.refundAmt).trim() === '' ? owed : n(d.refundAmt);
    if (!(amt > 0) || amt > owed + 0.5) return toast(`Type the amount refunded (up to ${inr(owed)}).`, true);
    el.disabled = true;
    const refunds = [...(o.refunds || []), { amount: amt, ref: str(d.refundRef).trim().slice(0, 60), at: nowIso() }];
    if (await write(() => S.db.collection('orders').doc(id).update({ refunds, updatedAt: nowIso() }), `Refund of ${inr(amt)} noted`)) { Object.assign(S.sheet.draft, { refundAmt: '', refundRef: '' }); renderAll(); } else el.disabled = false;
  },
  orderReceipt: async (el) => {
    const o = S.orders.find((x) => x.id === S.sheet?.id); if (!o?.payment?.paid) return;
    if (!S.downloads) return toast('Downloads are not available here.', true);
    el.disabled = true;
    try {
      const png = await receiptPng(o);
      await S.downloads.save({ filename: `TadaBoo receipt ${o.id}.png`, data: png });
      toast('Receipt ready. Send it to the customer on WhatsApp.');
    } catch (e) { if (e?.code !== 'declined') toast('Couldn’t make the receipt here. Try again.', true); }
    el.disabled = false;
  },
  saveOrderStatus: async (el) => {
    if (Date.now() - orderStepAt < 1200) return; // the tap that confirmed or moved the order, landing on the new button
    if (needsConfirm(el)) return;
    const { id, draft: d } = S.sheet, o = S.orders.find((x) => x.id === id), to = el.dataset.v, at = nowIso();
    if (!o || ORDER_NEXT[o.status]?.[0] !== to) return toast('This order changed elsewhere. Close and reopen it.', true);
    const body = { status: to, updatedAt: at, history: [...(Array.isArray(o.history) ? o.history : []), { status: to, at }], ...(o.status === 'packed' ? { tracking: str(d.tracking).trim() } : {}) };
    if (await write(() => S.db.collection('orders').doc(id).update(body), `Marked ${ORDER_LABEL[to].toLowerCase()}`)) { orderStepAt = Date.now(); S.sheet.orig = JSON.stringify(S.sheet.draft); renderAll(); afterOrderStep(`Order ${ORDER_LABEL[to].toLowerCase()}`); }
  },
  saveOrderBack: async () => {
    if (Date.now() - orderStepAt < 1200) return;
    const id = S.sheet.id, o = S.orders.find((x) => x.id === id), to = ORDER_PREV[o?.status], at = nowIso(); if (!to) return;
    if (await write(() => S.db.collection('orders').doc(id).update({ status: to, updatedAt: at, history: [...(Array.isArray(o.history) ? o.history : []), { status: to, at, undo: true }] }), `Back to ${ORDER_LABEL[to].toLowerCase()}`)) { orderStepAt = Date.now(); renderAll(); afterOrderStep(`Order back to ${ORDER_LABEL[to].toLowerCase()}`); }
  },
  deleteOrderCancel: async (el) => {
    if (needsConfirm(el)) return;
    const o = S.orders.find((x) => x.id === S.sheet.id); if (!o) return;
    // Deleting the order's sale puts its items and packaging back into stock; money paid becomes a refund to send.
    const owed = owedOnCancel(o);
    if (await cancelOrderNow(o)) { orderStepAt = Date.now(); S.sheet.orig = JSON.stringify(S.sheet.draft); renderAll(); afterOrderStep(owed > 0 ? `Order cancelled. Refund ${inr(owed)}.` : 'Order cancelled'); }
  },
  cancelStale: async (el) => {
    if (needsConfirm(el)) return;
    const list = staleOrders(); let done = 0;
    for (const o of list) {
      // Same path as Cancel order, so any money recorded meanwhile becomes a refund to send.
      if (await cancelOrderNow(o, { reason: STALE_NOTE, msg: '' })) done++;
      else break;
    }
    if (done) { toast(`${done} unpaid order${done === 1 ? '' : 's'} cancelled`); orderStepAt = Date.now(); renderAll(); }
  },
  stockFile: async () => {
    if (!S.downloads) return;
    derive();
    try {
      await S.downloads.save({ filename: 'stock.json', data: stockFileJson() });
      await write(() => S.db.doc('settings/web').set({ ...(S.web || {}), stockExportedAt: nowIso() }));
      toast('Saved stock.json. Upload it with the website (next to index.html).');
    }
    catch (e) { if (e?.code !== 'declined') toast('Could not save the stock file.', true); }
  },
  export: () => exportXlsx(),
};
document.addEventListener('click', (e) => {
  const el = e.target.closest('[data-act]'); if (!el || el.disabled) return;
  const act = el.dataset.act, f = A[act]; if (!f) return;
  if (act !== 'scrim') e.preventDefault();
  // One write action at a time: re-renders during a save redraw enabled buttons,
  // so a second tap must be refused here rather than by el.disabled.
  if (/^(save|delete|archive|bulkApply|removeCat|orderPaid|payUndo|bulkOptOut|bulkForfeit|markRefunded)/.test(act)) {
    if (S.saving) return;
    S.saving = true;
    Promise.resolve(f(el, e)).finally(() => { S.saving = false; });
    return;
  }
  f(el, e);
});
// Which draft a packaging tick belongs to, and how many kits a preset fills (one per gift bag, plus one for loose items).
const packKey = (el) => el.closest('[data-draft]')?.dataset.draft;
function packTimes(key) {
  if (key === 'sell') { const ls = (S.sell?.lines || []).filter((l) => l.id && n(l.qty) > 0); return Math.max(1, ls.reduce((a, l) => a + (l.t === 'bag' ? n(l.qty) : 0), 0) + (ls.some((l) => l.t !== 'bag') ? 1 : 0)); }
  const o = S.orders.find((x) => x.id === S.sheet?.id); return Math.max(1, defaultKits(o?.lines || []));
}
// Leaving Settings without saving discards the draft, so later changes from elsewhere show up.
function dropSettingsDraft() { S.setDraft = null; S.setDirty = false; }
const sheetDirty = () => !!(S.sheet?.draft && S.sheet.orig && JSON.stringify(S.sheet.draft) !== S.sheet.orig);
function dismissSheet() {
  if (sheetDirty()) return toast('You have unsaved changes. Save them, or tap × to discard.');
  A.closeSheet();
}
document.addEventListener('keydown', (e) => {
  // Tick rows in select mode act like checkboxes: Space or Enter toggles.
  const pick = e.target.closest?.('[role="checkbox"][data-act="bulkToggle"]');
  if (pick && (e.key === ' ' || e.key === 'Enter')) { e.preventDefault(); A.bulkToggle(pick); return; }
  if (!S.sheet) return;
  if (e.key === 'Escape') return dismissSheet();
  if (e.key !== 'Tab') return;
  // Keep Tab cycling inside the open panel.
  const sheet = $('.sheet'); if (!sheet) return;
  const f = [...sheet.querySelectorAll('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])')].filter((x) => !x.disabled && !x.hidden);
  if (!f.length) return;
  const first = f[0], last = f[f.length - 1], at = document.activeElement;
  if (e.shiftKey && (at === first || at === sheet)) { e.preventDefault(); last.focus(); }
  else if (!e.shiftKey && at === last) { e.preventDefault(); first.focus(); }
});

// ---------------------------------------------------------------- export
async function exportXlsx() {
  if (!window.XLSX) return toast('Excel export could not load. Check your connection and try again.', true);
  derive();
  const X = window.XLSX, wb = X.utils.book_new();
  const add = (name, rows) => X.utils.book_append_sheet(wb, X.utils.json_to_sheet(rows), name);
  const r2 = (v) => Math.round(v * 100) / 100;
  add('Stock', S.items.map((i) => ({ Name: i.name, Type: i.type, Category: i.category, Stock: D.stock[i.id] ?? 0, Status: i.archived ? 'archived' : D.st(i), 'Refill at': D.lowAt(i),
    'Avg cost': r2(D.costs[i.id] || 0), 'Sell price': i.sellPrice ?? '', 'Stock value': r2(Math.max(0, D.stock[i.id] || 0) * (D.costs[i.id] || 0)), Supplier: i.supplier, Check: i.check ? 'yes' : '', Note: i.note })));
  add('Sales', [...S.sales].sort((a, b) => String(a.date || '').localeCompare(String(b.date || ''))).map((s) => { const t = saleTotals(s, D.costs, S.bags, D.packIn); return { Date: s.date, What: saleTitle(s), Customer: s.customer, Packaging: s.packaging?.mode,
    'Item sales': r2(t.revenue - n(s.shippingCharged)), 'Shipping charged': n(s.shippingCharged), Revenue: r2(t.revenue), 'Item cost': r2(t.itemCost), 'Packaging cost': r2(t.packCost), Courier: r2(t.courier), Profit: r2(t.profit), Note: s.note }; }));
  add('Purchases', S.purchases.flatMap((p) => landedLines(p).map((l) => ({ Date: p.date, Supplier: p.supplier, Ref: p.ref, Item: itemName(l.itemId), Qty: l.qty, 'Unit price': r2(l.unitPrice), 'Landed cost': r2(l.landed), 'Line total': r2(l.qty * l.landed) }))));
  add('Stock corrections', S.adjustments.map((a) => ({ Date: a.date, Item: itemName(a.itemId), Change: a.qty, Reason: a.reason })));
  add('Gift bags', S.bags.map((b) => { const c = (b.contents || []).reduce((a, x) => a + n(x.qty) * (D.costs[x.itemId] || 0), D.kitCost); return { Bag: nameOf(b), Price: n(b.price), Cost: r2(c), Margin: r2(n(b.price) - c), 'Can make': bagCapacity(b, D.stock, D.itemsById).count, Contents: (b.contents || []).map((x) => `${x.qty} × ${itemName(x.itemId)}`).join('; '), Archived: b.archived ? 'yes' : '' }; }));
  add('Fixed costs', [...S.expenses].sort((a, b) => str(a.date).localeCompare(str(b.date))).map((x) => ({ Date: x.date, 'What for': x.label, Cost: n(x.amount), Note: x.note })));
  const monR = { from: today().slice(0, 8) + '01', to: today().slice(0, 8) + '31' };
  const mon = summary(S.sales, D.costs, S.bags, monR, D.packIn), all = summary(S.sales, D.costs, S.bags, {}, D.packIn);
  mon.fixed = fixedTotal(monR); all.fixed = fixedTotal({}); mon.net = mon.profit - mon.fixed; all.net = all.profit - all.fixed;
  add('Summary', ['revenue', 'itemCost', 'packCost', 'courier', 'profit', 'fixed', 'net', 'orders'].map((k) => ({ Measure: { revenue: 'Revenue', itemCost: 'Item cost', packCost: 'Packaging cost', courier: 'Courier', profit: 'Profit', fixed: 'Fixed costs', net: 'Profit after fixed costs', orders: 'Orders' }[k], 'This month': r2(mon[k]), 'All time': r2(all[k]) })));
  const data = X.write(wb, { bookType: 'xlsx', type: 'array' });
  try { await S.downloads.save({ filename: `TadaBoo-stockroom-${today()}.xlsx`, data }); toast('Excel file saved'); }
  catch (e) { if (e?.code !== 'declined') toast('Could not save the Excel file.', true); }
}

// Table headings stick just below the app bar; measure it (it is not sticky on short screens).
function syncBarHeight() {
  const bar = $('.top');
  const h = getComputedStyle(bar).position === 'sticky' ? bar.offsetHeight : 0;
  document.documentElement.style.setProperty('--bar-h', `${h}px`);
}
try { new ResizeObserver(syncBarHeight).observe($('.top')); } catch { /* very old browsers: headings simply scroll */ }
window.addEventListener('resize', syncBarHeight);
syncBarHeight();

// ---------------------------------------------------------------- boot
renderAll();
connect();
