// Turn new website orders (WebsitePublisher order inbox) into Stockroom "New" orders.
//
//   node tadaboo/scripts/import_orders.mjs <leads.json> <orders_dump_dir> <out.json> [<cancelled.json>]
//
// <leads.json>       the result of leads/get-leads (form tadaboo_order), as saved by the task
// <orders_dump_dir>  folder of existing Stockroom orders (ArtifactData list orders, out_dir) — may be empty
// <out.json>         written: { writes: [...ArtifactData batch entries], report: [...], retryRefund: [order ids] }
// <won.json>         optional 5th argument: `orders.sh list won` (orders the owner has confirmed). Read only to record
//                    Razorpay payments that landed after the owner confirmed; never imported as new orders.
//
// Razorpay payments (verified by the order inbox: Checkout signature or signed webhook) are written onto the Stockroom
// order as a 'pays' entry with by: "hourly" (the ledger shape in app.js, "payments ledger"), only when the Stockroom
// doesn't show that payment yet, the owner hasn't removed it (o.unmarked), nothing was refunded, and with if_version.
// A Stockroom order already paid another way is reported as "paid twice" instead. Never changes totals or delivery.
// <cancelled.json>   optional: `orders.sh list rejected`. Orders the buyer cancelled on the website (cancel.by "buyer"):
//                    not in the Stockroom yet → created there as "cancelled"; still "new" there → set to "cancelled"
//                    (with if_version, so an owner's confirm made at the same moment wins); already confirmed there →
//                    left alone and reported as "stop" (the owner cancels it in the Stockroom, which puts stock back).
//                    A refund that didn't go through is listed in retryRefund for `orders.sh refund <id>`.
//
// It reads each order with the Stockroom's OWN code (parseOrder, shipDefault, ... sliced out of
// tadaboo/stockroom/app.js), so an imported order is exactly what "Paste → Read order → Save order"
// would save. It only creates orders/<order id> with status "new"; it never writes a sale, so stock
// changes only when the owner presses "Confirm order and update stock" in the Stockroom.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const [leadsFile, ordersDir, outFile, cancelledFile, wonFile] = process.argv.slice(2);
if (!leadsFile || !ordersDir || !outFile) { console.error('usage: import_orders.mjs <leads.json> <orders_dump_dir> <out.json>'); process.exit(2); }

// ---- Load the Stockroom's order-reading functions from app.js
const here = path.dirname(fileURLToPath(import.meta.url));
const app = fs.readFileSync(path.join(here, '..', 'stockroom', 'app.js'), 'utf8');
const slice = (from, to) => {
  const a = app.indexOf(from), b = app.indexOf(to, a);
  if (a < 0 || b < 0) throw new Error(`app.js changed: can't find "${from}" … "${to}". Update import_orders.mjs.`);
  return app.slice(a, b);
};
const helpers = ['const n = ', 'const str = '].map((h) => app.slice(app.indexOf(h)).split('\n')[0]).join('\n');
const orderCode = slice('const DELIVERY = ', '// Gift kits default');
// eslint-disable-next-line no-new-func
const { parseOrder, shipDefault, spread, n } = new Function(`${helpers}\n${orderCode}\nreturn { parseOrder, shipDefault, spread, n };`)();
const ledger = slice('// ---------------------------------------------------------------- payments ledger', '// ---------------------------------------------------------------- end payments ledger');
// eslint-disable-next-line no-new-func
const { paysOf, payMirror, mainKind, refundOwed } = new Function(`${helpers}\n${ledger}\nreturn { paysOf, payMirror, mainKind, refundOwed };`)();

// ---- Inputs
const listOf = (x) => { if (Array.isArray(x)) return x; for (const k of ['data', 'result', 'leads']) if (x && x[k] != null) { const r = listOf(x[k]); if (r) return r; } return null; };
// One odd entry must never stop the run: keep only objects, and give list fields their expected shape.
const readLeads = (file) => (listOf(JSON.parse(fs.readFileSync(file, 'utf8'))) || []).filter((x) => x && typeof x === 'object' && !Array.isArray(x))
  .map((x) => ({ ...x, extra_payments: Array.isArray(x.extra_payments) ? x.extra_payments.filter((e) => e && typeof e === 'object') : [] }));
const fieldsOf = (lead) => { let f = lead.fields ?? lead.data ?? lead.payload ?? lead; if (typeof f === 'string') { try { f = JSON.parse(f); } catch { f = {}; } } return f && typeof f === 'object' ? f : {}; };
const leads = readLeads(leadsFile);   // accept the full tool result or just the list
// versions.json (optional, in <orders_dump_dir>): { "<order id>": <version>, ... } as the ArtifactData list result showed them.
// ArtifactData's out_dir files hold only the document, so without it no existing order can be updated (if_version).
const dumpFiles = fs.existsSync(ordersDir)
  ? fs.readdirSync(ordersDir, { recursive: true }).filter((f) => String(f).endsWith('.json') && path.basename(String(f)) !== 'versions.json').map((f) => String(f))
  : [];
const versions = (() => { try { return JSON.parse(fs.readFileSync(path.join(ordersDir, 'versions.json'), 'utf8')) || {}; } catch { return {}; } })();
const existing = new Set(dumpFiles.map((f) => path.basename(f, '.json')));
// One Stockroom order from the dump: its fields and version (the dump may wrap the document).
const stockroomOrder = (id) => {
  const f = dumpFiles.find((x) => path.basename(x, '.json') === id);
  if (!f) return null;
  try {
    const j = JSON.parse(fs.readFileSync(path.join(ordersDir, f), 'utf8'));
    const doc = j && typeof j.data === 'object' && j.data ? j.data : j && typeof j.doc === 'object' && j.doc ? j.doc : j;
    const v = j?.version ?? j?._version ?? j?.meta?.version ?? versions[id] ?? null;
    const num = typeof v === 'number' ? v : typeof v === 'string' && /^\d+$/.test(v) ? +v : NaN;
    return { doc: doc && typeof doc === 'object' ? doc : {}, version: Number.isInteger(num) && num > 0 ? num : null };
  } catch { return { doc: {}, version: null }; }
};

// Inbox field order matches the website's form; this text is what the owner would otherwise paste.
const FIELD_ORDER = ['order_id', 'name', 'phone', 'delivery', 'address', 'pincode', 'note', 'items', 'total', 'order_code', 'coupon', 'offers_whatsapp'];
const asText = (fields) => {
  const keys = [...FIELD_ORDER.filter((k) => k in fields), ...Object.keys(fields).filter((k) => !FIELD_ORDER.includes(k) && k !== 'website')];
  return keys.map((k) => `${k}: ${String(fields[k] ?? '').trim()}`).join('\n');
};

// What the order inbox knows beyond the form: online payment, a flagged total or price, a second payment.
const online = (lead) => {
  const out = {};
  if (lead.payment?.status === 'paid') out.paid = `₹${lead.payment.amount} online (Razorpay ${lead.payment.id})${lead.payment.note ? `: ${lead.payment.note}` : ''}`;
  else out.paid = 'not paid yet';
  if (lead.check) out.check = `needs checking, can't be paid online: ${lead.check}`;
  if (lead.price_check) out.priceCheck = `prices not checked (${lead.price_check}): check them by hand`;
  if (Array.isArray(lead.extra_payments) && lead.extra_payments.length) out.refund = lead.extra_payments.map((x) => `paid twice: refund ₹${x.amount} (${x.id})`).join('; ');
  return out;
};
const writes = [], report = [];
// The inbox's verified Razorpay payment as a Stockroom ledger entry, or null when there is none to record.
const rzpPay = (lead, kind) => (lead.payment?.status === 'paid' && /^pay_\w{6,40}$/.test(String(lead.payment.id || '')) && n(lead.payment.amount) > 0
  ? { kind, amount: n(lead.payment.amount), via: 'razorpay', ref: lead.payment.id, id: lead.payment.id, at: lead.payment.at || new Date().toISOString(), by: 'hourly' } : null);
// Everything paid on the inbox order (main + duplicates) minus what Razorpay says was refunded.
const leadPaid = (lead) => [lead.payment?.status === 'paid' ? lead.payment.amount : 0, ...(lead.extra_payments || []).map((x) => x.amount)].reduce((a, x) => a + (Number(x) || 0), 0);
// Duplicate payments (extra_payments) not yet covered by Razorpay's refunds: the main payment is kept on purpose.
const extrasOwed = (lead) => (lead.extra_payments || []).reduce((a, x) => a + (Number(x.amount) || 0), 0) > (Number(lead.refunded_total) || 0) + 0.001;
// The main payment counts as refunded when the buyer cancelled, or refunds exceed what the duplicates could account for.
const refunded = (lead) => !!lead.cancel?.by || leadPaid(lead) - (Number(lead.refunded_total) || 0) < n(lead.payment?.amount) - 0.001;
// Put an inbox payment on an order already in the Stockroom (see the header). Returns a report entry or null.
function recordPayment(lead, id) {
  const sr = stockroomOrder(id); if (!sr) return null;
  const doc = sr.doc, p = rzpPay(lead, mainKind(doc)); if (!p) return null;
  const pays = paysOf(doc), at = new Date().toISOString();
  if (pays.some((x) => x.id === p.id || x.ref === p.id)) return null;                    // already there
  if (refunded(lead)) return { orderId: id, action: 'payment not recorded', why: `Razorpay payment ${p.id} was refunded or the buyer cancelled` };
  if ((doc.unmarked || []).some((u) => u.id === p.id)) return { orderId: id, action: 'payment not recorded', why: `you removed Razorpay payment ${p.id} in the Stockroom; left as you set it` };
  if (sr.version == null) return { orderId: id, action: 'payment not recorded', why: `couldn't read the Stockroom order's version: press "Mark payment received" with ${p.id}` };
  const upd = (data) => writes.push({ op: 'update', collection: 'orders', doc_id: id, if_version: sr.version, data: { ...data, updatedAt: at } });
  // Marked paid by hand before payments were recorded automatically (no Razorpay id, same amount): the same payment.
  // Only orders from before the ledger (no "pays"): a payment typed by hand later is a real second payment ("paid twice").
  // A UPI reference means it really was UPI money: then it is a second payment, reported below.
  const same = Array.isArray(doc.pays) ? -1 : pays.findIndex((x) => x.kind === p.kind && !x.id && !String(x.ref || '').trim() && Math.abs(n(x.amount) - p.amount) < 1);
  if (same >= 0) {
    const next = pays.map((x, i) => (i === same ? { ...x, via: 'razorpay', id: p.id, ref: p.id } : x));
    upd({ pays: next, payment: payMirror(doc, next) });
    return null;
  }
  if (doc.status === 'cancelled') {                                    // landed after the cancel: owed back, tracked in the Stockroom
    const next = [...pays, p];
    upd({ pays: next, payment: payMirror(doc, next), refundDue: n(doc.refundDue) + p.amount });
    return { orderId: id, action: 'payment on a cancelled order', paid: `₹${p.amount} online (Razorpay ${p.id})`, refund: `paid online after it was cancelled in the Stockroom: refund ₹${p.amount} (${p.id}); it is listed under Needs you` };
  }
  if (pays.some((x) => x.kind === p.kind)) return { orderId: id, action: 'paid twice', paid: `₹${p.amount} online (Razorpay ${p.id})`, refund: `already marked paid in the Stockroom another way, and Razorpay also took ₹${p.amount} (${p.id}): refund one` };
  const next = [...pays, p];
  upd({ pays: next, payment: payMirror(doc, next) });
  return { orderId: id, action: 'payment recorded', paid: `₹${p.amount} online (Razorpay ${p.id})` };
}
for (const lead of leads) {
  const leadId = lead.id ?? lead.lead_id ?? null;
  const fields = fieldsOf(lead);
  if (lead.form_name && lead.form_name !== 'tadaboo_order') continue;
  const p = parseOrder(asText(fields), { coupon: fields.coupon });
  if (p.error) { report.push({ leadId, action: 'skipped', why: p.error }); continue; }
  if (existing.has(p.id)) { const r = recordPayment(lead, p.id); report.push({ leadId, orderId: p.id, action: 'already in Stockroom', ...online(lead), ...(r ? { payment: r.action, ...(r.why ? { paymentNote: r.why } : {}), ...(r.refund ? { refund: r.refund } : {}) } : {}) }); continue; }
  if (writes.some((w) => w.doc_id === p.id)) { report.push({ leadId, orderId: p.id, action: 'duplicate lead, skipped' }); continue; }
  // A Santa code takes its amount off the eligible lines; delivery is still worked out on the total before it.
  const listTotal = p.lines.reduce((a, l) => a + n(l.qty) * n(l.price), 0);
  const total = p.coupon ? listTotal - spread(p.lines, p.coupon.amount).reduce((a, l) => a + l.off, 0) : listTotal;
  const ship = shipDefault(p, listTotal);
  const at = new Date().toISOString();
  // Same body as saveOrder in app.js, plus where it came from.
  const pay = refunded(lead) ? null : rzpPay(lead, 'order');
  const body = { code: p.code, lines: p.lines, customer: p.customer, raw: p.raw, total, shippingCharged: ship, ...(p.coupon ? { coupon: p.coupon } : {}), ...(p.couponBad ? { couponBad: true } : {}),
    status: 'new', createdAt: at, updatedAt: at, history: [{ status: 'new', at, by: 'website inbox' }],
    source: 'website', ...(leadId != null ? { leadId } : {}), ...(lead.created_at ? { placedAt: lead.created_at } : {}),
    ...(pay ? { pays: [pay], payment: payMirror({}, [pay]) } : {}) };
  writes.push({ op: 'set', collection: 'orders', doc_id: p.id, data: body });
  const stated = n(String(fields.total ?? '').replace(/[^\d.]/g, ''));
  report.push({ leadId, orderId: p.id, action: 'import', customer: p.customer.name, lines: p.lines.length, items: total, delivery: ship, ...(p.coupon ? { coupon: p.coupon.code } : {}), ...(p.couponBad ? { warnCoupon: 'Santa code amount not recognised: no discount taken' } : {}), ...online(lead),
    ...(stated && Math.abs(stated - (total + ship)) > 0.5 ? { warn: `buyer's total ₹${stated} ≠ items ₹${total} + delivery ₹${ship}` } : {}) });
}
// ---- Orders the buyer cancelled on the website
const retryRefund = [];
const CANCEL_NOTE = 'Cancelled by the buyer on the website';
// Refund figures are Razorpay's own (the order inbox works them out from Razorpay after every refund).
const paidOf = (lead) => [lead.payment?.status === 'paid' ? lead.payment.amount : 0, ...(lead.extra_payments || []).map((x) => x.amount)].reduce((a, x) => a + (Number(x) || 0), 0);
// More paid than refunded: a payment landed after the cancel was last checked. Treated as not finished.
const owes = (lead) => paidOf(lead) > (Number(lead.refunded_total) || 0) + 0.001;
const refundLine = (lead) => {
  const got = Number(lead.refunded_total) || 0;
  if (lead.refund_pending || owes(lead)) return `${got > 0 ? `₹${got} refunded so far, ` : ''}refund not finished${lead.refund_error ? ` (${String(lead.refund_error).slice(0, 120)})` : ''}`;
  if (lead.awaiting_capture) return 'a payment is still being processed by Razorpay; it is refunded automatically once it goes through';
  return got > 0 ? `refunded ₹${got} automatically` : lead.refund_checked && !paidOf(lead) ? 'nothing was paid' : 'refund not checked yet';
};
if (cancelledFile && fs.existsSync(cancelledFile)) {
  const recent = Date.now() - 30 * 86400e3;
  for (const lead of readLeads(cancelledFile)) {
    // Rejected by the owner (not the buyer) after a Razorpay payment: the money is owed back, tracked in the Stockroom.
    if (lead?.cancel?.by !== 'buyer' && Date.parse(lead?.created_at) > recent) {
      // Already refunded by the order inbox: nothing to record or report (it would repeat every hour).
      const oid = String(lead?.id || ''), r = /^TB-\d{6}-[A-Z0-9]{4}$/.test(oid) && !refunded(lead) ? recordPayment(lead, oid) : null;
      if (r) report.push({ leadId: lead.id, ...r });
      continue;
    }
    if (lead?.cancel?.by !== 'buyer' || !(Date.parse(lead.cancel.at) > recent)) continue;
    const fields = fieldsOf({ ...lead, fields: lead.fields ?? lead.data ?? lead.payload ?? {} });
    const p = parseOrder(asText(fields), { coupon: fields.coupon });
    if (p.error) { report.push({ leadId: lead.id, action: 'cancelled by buyer, not readable', why: p.error, refundStatus: refundLine(lead) }); continue; }
    // Ask the inbox to check again: refunds not finished, payments still being processed, or not checked yet.
    if (lead.refund_pending || lead.awaiting_capture || !lead.refund_checked || owes(lead)) retryRefund.push(lead.id);
    // Cancelled between the two inbox lists: it is in leads.json too. Drop its "new" import; the cancel replaces it.
    for (let i = writes.length - 1; i >= 0; i--) if (writes[i].op === 'set' && writes[i].doc_id === p.id) writes.splice(i, 1);
    for (let i = report.length - 1; i >= 0; i--) if (report[i].orderId === p.id && report[i].action === 'import') report.splice(i, 1);
    const at = new Date().toISOString(), refundStatus = refundLine(lead), sr = stockroomOrder(p.id);
    // No Stockroom orders read at all: a whole-document "set" could overwrite an order the owner already confirmed.
    if (!sr && !dumpFiles.length) {
      report.push({ leadId: lead.id, orderId: p.id, action: 'cancelled by buyer, not marked', customer: p.customer.name, refundStatus,
        stop: `the buyer cancelled at ${lead.cancel.at}, and I couldn't read the Stockroom orders. If it's there, press Cancel order on it; don't send it.` });
      continue;
    }
    const hist = { status: 'cancelled', at, by: 'website inbox', note: `${CANCEL_NOTE} at ${lead.cancel.at}` };
    if (!sr) {
      const total = p.lines.reduce((a, l) => a + n(l.qty) * n(l.price), 0);
      writes.push({ op: 'set', collection: 'orders', doc_id: p.id, data: { code: p.code, lines: p.lines, customer: p.customer, raw: p.raw, total,
        shippingCharged: shipDefault(p, total), status: 'cancelled', cancelReason: CANCEL_NOTE, createdAt: at, updatedAt: at,
        history: [{ status: 'new', at: lead.created_at || at, by: 'website inbox' }, hist], source: 'website', leadId: lead.id } });
      report.push({ leadId: lead.id, orderId: p.id, action: 'cancelled by buyer before import', customer: p.customer.name, refundStatus });
    } else if (sr.doc.status === 'new' && sr.version == null) {
      // Without the version the update could overwrite a confirm the owner made at the same moment.
      report.push({ leadId: lead.id, orderId: p.id, action: 'cancelled by buyer, not marked', customer: p.customer.name, refundStatus,
        stop: `the buyer cancelled at ${lead.cancel.at}. Open it in the Stockroom and press Cancel order; don't send it.` });
    } else if (sr.doc.status === 'new') {
      writes.push({ op: 'update', collection: 'orders', doc_id: p.id, if_version: sr.version,
        data: { status: 'cancelled', cancelReason: CANCEL_NOTE, updatedAt: at, history: [...(Array.isArray(sr.doc.history) ? sr.doc.history : []), hist],
          // The order inbox refunds only Razorpay payments; UPI or cash the owner recorded is owed back by hand.
          ...((v) => (v > 0 ? { refundDue: n(sr.doc.refundDue) + v } : {}))(paysOf(sr.doc).filter((x) => x.via !== 'razorpay').reduce((a, x) => a + n(x.amount), 0)) } });
      const byHand = paysOf(sr.doc).filter((x) => x.via !== 'razorpay').reduce((a, x) => a + n(x.amount), 0);
      report.push({ leadId: lead.id, orderId: p.id, action: 'cancelled by buyer', customer: p.customer.name,
        refundStatus: byHand > 0 ? `${refundStatus}; ₹${byHand} paid by UPI or cash must be refunded by hand, then press Mark refunded in the Stockroom` : refundStatus });
    } else if (sr.doc.status !== 'cancelled') {
      // Mark it, so cancelling it in the Stockroom doesn't ask for a refund the order inbox already made.
      if (sr.version != null && !sr.doc.cancelledByBuyer) writes.push({ op: 'update', collection: 'orders', doc_id: p.id, if_version: sr.version, data: { cancelledByBuyer: { at: lead.cancel.at }, updatedAt: at } });
      report.push({ leadId: lead.id, orderId: p.id, action: 'cancelled by buyer after you confirmed', customer: p.customer.name, refundStatus,
        stop: `the buyer cancelled at ${lead.cancel.at}: don't send it. Open it in the Stockroom and press Cancel order to put the stock back.` });
    } else if (lead.refund_pending || lead.awaiting_capture || owes(lead)) {
      report.push({ leadId: lead.id, orderId: p.id, action: 'cancelled by buyer, refund pending', refundStatus });
    }
  }
}
// ---- Payments that landed after the owner confirmed (inbox status "won")
if (wonFile && fs.existsSync(wonFile)) {
  const since = Date.now() - 30 * 864e5;
  for (const lead of readLeads(wonFile)) {
    const id = String(lead.id || fieldsOf(lead).order_id || '');
    if (!/^TB-\d{6}-[A-Z0-9]{4}$/.test(id) || Date.parse(lead.created_at) <= since || writes.some((w) => w.doc_id === id)
      || report.some((r) => r.orderId === id && r.action === 'already in Stockroom')) continue; // no date: checked anyway; in both lists: done once
    const r = recordPayment(lead, id); if (r) report.push({ leadId: lead.id, ...r });
    if (Array.isArray(lead.extra_payments) && lead.extra_payments.length && extrasOwed(lead)) report.push({ leadId: lead.id, orderId: id, action: 'paid twice', refund: lead.extra_payments.map((x) => `paid twice: refund ₹${x.amount} (${x.id})`).join('; ') });
  }
}
// ---- Stockroom orders that need the owner: refunds to send, bulk packaging + delivery payments due or overdue
const DAY = 864e5;
for (const f of dumpFiles) {
  const id = path.basename(f, '.json'), sr = stockroomOrder(id); if (!sr) continue;
  const o = sr.doc, owed = refundOwed(o);
  if (owed > 0) report.push({ orderId: id, action: 'refund to send', customer: o.customer?.name || '', refund: `cancelled after paying: refund ₹${owed}, then press "Mark refunded" in the Stockroom` });
  const link = Date.parse(o.bulk?.linkAt || '');
  if (o.type === 'bulk' && !['cancelled', 'dispatched', 'delivered'].includes(o.status) && Number.isFinite(link) && !paysOf(o).some((p) => p.kind === 'delivery')) {
    const amt = o.bulk?.charge != null ? `₹${o.bulk.charge}` : '(charge not typed in yet)';
    const due = link + DAY, hold = due + 7 * DAY, now = Date.now(), ist = (t) => new Date(t + 5.5 * 3600e3).toISOString().slice(0, 16).replace('T', ' ');
    // push: only at a change (due within 2 hours, just went late, hold just ended), so the owner isn't pinged every hour.
    const H = 3600e3, push = (due - now > 0 && due - now <= H) || (now - due >= 0 && now - due < H) || (now - hold >= 0 && now - hold < H);
    report.push({ orderId: id, action: 'bulk delivery payment', customer: o.customer?.name || '', ...(push ? { push: true } : {}),
      bulk: now < due ? `packaging + delivery ${amt} due by ${ist(due)} IST` : now < hold ? `packaging + delivery ${amt} is late: holding until ${ist(hold)} IST, then cancel with no refund`
        : `held 7 days and still unpaid: cancel it in the Stockroom (no refund)` });
  }
}
// Two updates to one order in a run would carry the same if_version, so the second would always be refused: merge them.
for (let i = writes.length - 1; i > 0; i--) {
  const w = writes[i], first = writes.findIndex((x) => x.op === 'update' && w.op === 'update' && x.doc_id === w.doc_id);
  if (first < 0 || first >= i) continue;
  // Both built from one Stockroom read: if they touch the same money field, keep the first; the other is redone next hour.
  const clash = Object.keys(w.data).some((k) => k !== 'updatedAt' && k in writes[first].data);
  if (!clash) writes[first].data = { ...writes[first].data, ...w.data };
  writes.splice(i, 1);
}
// The same line can come from two lists (leads.json and won.json): report it once.
{ const seen = new Set(); for (let i = 0; i < report.length; i++) { const k = JSON.stringify(report[i]); if (seen.has(k)) report.splice(i--, 1); else seen.add(k); } }
fs.writeFileSync(outFile, JSON.stringify({ writes, report, retryRefund }, null, 2));
const cancels = report.filter((r) => String(r.action).startsWith('cancelled by buyer')).length;
console.log(`${leads.length} lead(s): ${writes.length} Stockroom write(s), ${cancels} buyer cancellation(s), ${report.length - cancels} other report line(s)`);
for (const r of report) console.log(' -', JSON.stringify(r));
