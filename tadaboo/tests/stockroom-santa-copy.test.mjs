// The Stockroom (a single-file artifact) carries a pasted copy of parseCouponLine/spread/EXCLUDED from
// website/santa-rules.js. Run both on the same fixtures and require identical output.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

await import('../website/santa-rules.js');
const R = globalThis.SantaRules;
const here = path.dirname(fileURLToPath(import.meta.url));
const app = fs.readFileSync(path.join(here, '..', 'stockroom', 'app.js'), 'utf8');
const START = '// copy of website/santa-rules.js — keep in step', END = '// end copy of website/santa-rules.js';
const a = app.indexOf(START), b = app.indexOf(END);
assert.ok(a >= 0 && b > a, 'app.js must hold the marked copy');
const C = new Function(`${app.slice(a, b)}\nreturn { parseCouponLine, spread, EXCLUDED };`)();

const ex = R.EXCLUDED;
const L = (kind, ref, qty, price) => ({ kind, ref, qty, price });
const FIXTURES = [
  { text: 'Santa code: SANTA-7KQ2 −₹100', lines: [L('item', 'a', 1, 333), L('item', 'b', 3, 150), L('bag', 'c', 1, 17), L('item', ex[0], 1, 199)], amount: 100 },
  { text: 'Hi!\nOrder TB1|abc\nSanta code: SANTA-7KQ2 −₹50\nThanks', lines: [L('item', 'a', 2, 250), L('bag', 'cat-x', 1, 599)], amount: 50 },
  { text: 'santa code: santa-ab23 - ₹ 200', lines: [L('item', 'a', 1, 700), L('item', ex[1], 2, 299), L('item', ex[2], 1, 249), L('item', 'z', 1, 701)], amount: 200 },
  { text: 'coupon: Santa code: SANTA-9ZZZ −₹1', lines: [L('item', 'a', 3, 7)], amount: 1 },
  { text: 'note: Santa code: SANTA-AAAA −₹100', lines: [L('item', 'a', 1, 500)], amount: 100 },
  { text: 'Santa code: SANTA-AAAA −₹500', lines: [L('item', 'a', 1, 500)], amount: 0 },
  { text: 'no coupon here', lines: [L('item', 'a', 1, 100)], amount: 0 },
];

test('pasted copy matches santa-rules.js on the fixtures', () => {
  assert.deepEqual([...C.EXCLUDED], [...ex], 'one excluded list: the copy equals the original');
  for (const f of FIXTURES) {
    assert.deepEqual(C.parseCouponLine(f.text) && { ...C.parseCouponLine(f.text) }, R.parseCouponLine(f.text) && { ...R.parseCouponLine(f.text) });
    assert.deepEqual(C.spread(f.lines, f.amount), R.spread(f.lines, f.amount));
  }
});

test('both lists exclude the Stockroom ids that order codes carry', () => {
  // Order codes carry the catalog `sid`, not the catalog `id`.
  const sids = ['sjyw6kcu5knaynk3mtxv', 'it-7pc-aesthetic', '7j1kki5qus1llbyd2lbl'];
  for (const S of [C, R]) {
  const out = S.spread([L('item', sids[0], 1, 199), L('item', sids[1], 1, 299), L('item', sids[2], 1, 249), L('item', 'z', 1, 800)], 100);
  assert.deepEqual(out.map((l) => l.off), [0, 0, 0, 100]);
  }
});
