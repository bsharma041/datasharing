import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

await import('../website/santa-rules.js');
const R = globalThis.SantaRules;

test('normPhone', () => {
  assert.equal(R.normPhone('+91 98765 43210'), '9876543210');
  assert.equal(R.normPhone('098765-43210'), '9876543210');
  assert.equal(R.normPhone('9876543210'), '9876543210');
  assert.equal(R.normPhone('12345'), null);
  assert.equal(R.normPhone('5876543210'), null);
  assert.equal(R.normPhone(null), null);
});

test('normCode', () => {
  assert.equal(R.normCode(' santa 7kq2 '), 'SANTA-7KQ2');
  assert.equal(R.normCode('SANTA-7KQ2'), 'SANTA-7KQ2');
  assert.equal(R.normCode('SANTA-7KQ0'), null);
  assert.equal(R.normCode('SANTA-7KQ'), null);
  assert.ok(R.CODE_RE.test('SANTA-7KQ2'));
});

test('LEVELS and WINDOW are as specified and frozen', () => {
  assert.deepEqual(R.LEVELS.map(l => [l.level, l.amount, l.min, l.budget]),
    [[1, 50, 499, 150], [2, 100, 799, 80], [3, 200, 1299, 40]]);
  assert.deepEqual({ ...R.WINDOW }, { from: '2026-12-20', to: '2026-12-31' });
  assert.ok(Object.isFrozen(R));
});

test('gameAmount', () => {
  assert.equal(R.gameAmount(1, 498, 553, 498).short, 1);
  assert.equal(R.gameAmount(1, 498, 553, 498).amount, 0);
  assert.deepEqual({ ...R.gameAmount(1, 499, 554, 499) }, { amount: 50, short: 0 });
  assert.equal(R.gameAmount(3, 1299, 1443, 1299).amount, 200);
  assert.equal(R.gameAmount(3, 1300, 1300, 1100).amount, 125);
  assert.equal(R.gameAmount(9, 5000, 5000, 5000).amount, 0);
});

test('eligibleTotal skips excluded ids, counts bags in full', () => {
  assert.equal(R.EXCLUDED.length, 6);
  const lines = [
    { kind: 'item', ref: 'some-pencil', qty: 2, price: 100 },
    { kind: 'bag', ref: 'bag-1', qty: 1, units: 12, price: 300 },
    ...R.EXCLUDED.map(ref => ({ kind: 'item', ref, qty: 1, price: 199 })),
  ];
  assert.equal(R.eligibleTotal(lines), 500);
});

test('couponLine / parseCouponLine', () => {
  assert.equal(R.couponLine('SANTA-7KQ2', 100), 'Santa code: SANTA-7KQ2 −₹100');
  assert.deepEqual({ ...R.parseCouponLine('Santa code: SANTA-7KQ2 −₹100') }, { code: 'SANTA-7KQ2', amount: 100 });
  const wa = 'Hi!\nOrder TB1|abc\nSanta code: SANTA-7KQ2 −₹100\nThanks';
  assert.deepEqual({ ...R.parseCouponLine(wa) }, { code: 'SANTA-7KQ2', amount: 100 });
  assert.deepEqual({ ...R.parseCouponLine('Santa code: SANTA-7KQ2 -₹50') }, { code: 'SANTA-7KQ2', amount: 50 });
  assert.equal(R.parseCouponLine('no coupon here'), null);
  // only a line that starts with it counts, and only the game amounts
  assert.equal(R.parseCouponLine('note: Santa code: SANTA-AAAA −₹100'), null);
  assert.equal(R.parseCouponLine('thanks Santa code: SANTA-AAAA −₹100'), null);
  assert.equal(R.parseCouponLine('Santa code: SANTA-AAAA −₹500'), null);
  assert.deepEqual({ ...R.parseCouponLine('x\n  Santa code: SANTA-AAAA −₹200') }, { code: 'SANTA-AAAA', amount: 200 });
});

test('spread', () => {
  const ex = R.EXCLUDED[0];
  const lines = [
    { kind: 'item', ref: 'a', qty: 1, price: 333 },
    { kind: 'item', ref: 'b', qty: 3, price: 150 },
    { kind: 'bag', ref: 'c', qty: 1, price: 17 },
    { kind: 'item', ref: ex, qty: 1, price: 199 },
  ];
  for (const amount of [1, 50, 100, 200]) {
    const out = R.spread(lines, amount);
    assert.equal(out.length, lines.length);
    let off = 0;
    out.forEach((l, i) => {
      const d = Math.round((lines[i].price - l.price) * lines[i].qty);
      assert.ok(l.price >= 0);
      off += d;
    });
    assert.equal(off, amount);
    assert.equal(out[3].price, 199);
  }
  assert.equal(lines[0].price, 333, 'input not mutated');
});

test('istDay / inWindow', () => {
  assert.equal(R.istDay(Date.UTC(2026, 11, 19, 18, 30)), '2026-12-20'); // 00:00 IST
  assert.equal(R.istDay(Date.UTC(2026, 11, 19, 18, 29)), '2026-12-19');
  assert.equal(R.inWindow('2026-12-19'), false);
  assert.equal(R.inWindow('2026-12-20'), true);
  assert.equal(R.inWindow('2026-12-31'), true);
  assert.equal(R.inWindow('2027-01-01'), false);
});

test('excluded ids exist in catalog.js', () => {
  const src = fs.readFileSync(fileURLToPath(new URL('../website/catalog.js', import.meta.url)), 'utf8');
  const sb = { window: {} };
  vm.runInNewContext(src, sb);
  const ids = new Map(sb.window.TADABOO.products.map(p => [p.id, p.name]));
  const sids = new Map(sb.window.TADABOO.products.map(p => [p.sid, p.id]));
  const catalogIds = ['7pc-aesthetic', 'chocolate-squishy', 'dumpling-squishy'];
  assert.deepEqual([...R.EXCLUDED].filter(x => ids.has(x)).sort(), catalogIds);
  // every other entry is the Stockroom id (sid) of one of those products, and each product's sid is listed
  const rest = [...R.EXCLUDED].filter(x => !ids.has(x));
  for (const sid of rest) assert.ok(catalogIds.includes(sids.get(sid)), sid);
  for (const id of catalogIds) assert.ok(R.EXCLUDED.includes(sb.window.TADABOO.products.find(p => p.id === id).sid), id + ' sid');
  assert.equal(ids.get('chocolate-squishy'), 'Chocolate Bar Squishy');
});

test('prize pacing: season totals released evenly per IST day, unused ones roll over', () => {
  // ceil(total × (d+1) / 12) on sale day d (0 = 20 Dec … 11 = 31 Dec)
  assert.deepEqual(['2026-12-20', '2026-12-21', '2026-12-25', '2026-12-30', '2026-12-31'].map((d) => R.LEVELS.map((l) => R.allowedSoFar(l.level, d))),
    [[13, 7, 4], [25, 14, 7], [75, 40, 20], [138, 74, 37], [150, 80, 40]]);
  assert.deepEqual(R.LEVELS.map((l) => R.allowedSoFar(l.level, '2026-12-19')), [0, 0, 0], 'before the sale: none');
  assert.deepEqual(R.LEVELS.map((l) => R.allowedSoFar(l.level, '2027-01-05')), [150, 80, 40], 'after: the season total');
  assert.equal(R.allowedSoFar(4, '2026-12-25'), 0);
  // left today = allowance so far − claimed so far (the season counter), never below 0; rollover is automatic
  assert.deepEqual(R.prizesLeft(3, '2026-12-20', 0), { today: 4, season: 40, lastDay: false });
  assert.deepEqual(R.prizesLeft(3, '2026-12-20', 4), { today: 0, season: 36, lastDay: false });
  assert.deepEqual(R.prizesLeft(3, '2026-12-22', 4), { today: 6, season: 36, lastDay: false }, 'unused days roll over');
  assert.deepEqual(R.prizesLeft(3, '2026-12-22', 12), { today: 0, season: 28, lastDay: false }, 'over-claimed (race) floors at 0');
  assert.deepEqual(R.prizesLeft(3, '2026-12-31', 39), { today: 1, season: 1, lastDay: true });
  assert.deepEqual(R.prizesLeft(1, '2026-12-31', 150), { today: 0, season: 0, lastDay: true });
  // IST day boundary: 23:59 IST on 20 Dec is still day 0; 00:00 IST on 21 Dec is day 1
  assert.equal(R.allowedSoFar(1, R.istDay(Date.parse('2026-12-20T23:59:59+05:30'))), 13);
  assert.equal(R.allowedSoFar(1, R.istDay(Date.parse('2026-12-21T00:00:00+05:30'))), 25);
});
