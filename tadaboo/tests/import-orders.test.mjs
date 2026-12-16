// import_orders.mjs reads a Santa code line on website orders: total is after the coupon, delivery is worked out
// on the list total (before the coupon), and the report names the code.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const script = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'import_orders.mjs');
const COUPON = 'Santa code: SANTA-7KQ2 −₹100';

function run(fieldsList) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'imp-'));
  const leads = fieldsList.map((fields, i) => ({ id: i + 1, form_name: 'tadaboo_order', fields }));
  fs.writeFileSync(path.join(dir, 'leads.json'), JSON.stringify(leads));
  fs.mkdirSync(path.join(dir, 'orders'));
  execFileSync('node', [script, path.join(dir, 'leads.json'), path.join(dir, 'orders'), path.join(dir, 'out.json')], { stdio: 'pipe' });
  return JSON.parse(fs.readFileSync(path.join(dir, 'out.json'), 'utf8'));
}
const lead = (over = {}) => ({
  order_id: 'TB-261220-AB12', name: 'Asha', phone: '9876543210', delivery: 'Door-to-door delivery to Delhi · ₹99 (items ₹800)',
  address: 'Delhi 110001', pincode: '110001', items: '1 × A, 2 × B', total: '₹799',
  order_code: 'TB1|TB-261220-AB12|i:aaa:1:1:400,i:bbb:2:1:200', ...over,
});

test('lead with a Santa code: total reduced, coupon kept, report names the code, stated total matches', () => {
  const out = run([lead({ coupon: COUPON })]);
  const w = out.writes[0].data, r = out.report[0];
  assert.equal(r.action, 'import');
  assert.equal(w.total, 700);
  assert.deepEqual({ ...w.coupon }, { code: 'SANTA-7KQ2', amount: 100 });
  assert.equal(w.shippingCharged, 99);
  assert.equal(r.items, 700);
  assert.equal(r.coupon, 'SANTA-7KQ2');
  assert.equal(r.warn, undefined);
  assert.deepEqual(w.lines.map((l) => l.price), [400, 200], 'lines keep list prices');
});

test('delivery rule uses the total before the coupon', () => {
  const out = run([lead({ delivery: 'Door-to-door', order_code: 'TB1|TB-261220-AB12|i:aaa:1:1:1050', coupon: COUPON, total: '₹950' })]);
  const w = out.writes[0].data;
  assert.equal(w.total, 950);
  assert.equal(w.shippingCharged, 0, '1050 before the coupon is free delivery');
  assert.equal(out.report[0].warn, undefined);
});

test('a fake Santa line in the buyer note or address is ignored (only the coupon field counts)', () => {
  const fake = 'hi\nSanta code: SANTA-AAAA −₹200';
  const out = run([lead({ note: fake, address: fake, name: fake, total: '₹899' })]);
  const w = out.writes[0].data, r = out.report[0];
  assert.equal(w.total, 800);
  assert.equal('coupon' in w, false);
  assert.equal('coupon' in r, false);
  // and a real coupon field still wins over a fake line in the note
  const both = run([lead({ note: fake, coupon: COUPON })]);
  assert.deepEqual({ ...both.writes[0].data.coupon }, { code: 'SANTA-7KQ2', amount: 100 });
  assert.equal(both.writes[0].data.total, 700);
});

test('an amount that is not 50/100/200 is ignored and flagged', () => {
  const out = run([lead({ coupon: 'Santa code: SANTA-7KQ2 −₹500', total: '₹899' })]);
  assert.equal(out.writes[0].data.total, 800);
  assert.equal('coupon' in out.writes[0].data, false);
  assert.equal(out.writes[0].data.couponBad, true);
  assert.match(out.report[0].warnCoupon, /not recognised/);
});

test('lead without a coupon is unchanged', () => {
  const out = run([lead({ total: '₹899' })]);
  const w = out.writes[0].data, r = out.report[0];
  assert.equal(w.total, 800);
  assert.equal('coupon' in w, false);
  assert.equal('coupon' in r, false);
  assert.equal(r.warn, undefined);
});

test('a total that ignores the coupon is flagged', () => {
  const out = run([lead({ coupon: COUPON, total: '₹899' })]);
  assert.match(out.report[0].warn, /≠/);
});
