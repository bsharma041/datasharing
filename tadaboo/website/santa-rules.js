// Santa's Sleigh Run: shared coupon rules. Classic script (no import/export); sets globalThis.SantaRules.
// Used by the site, the order Worker and the Node tests. The Stockroom carries a pasted copy of
// eligibleTotal and gameAmount, so change them here and there together.
(function (root) {
  'use strict';
  var ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  var CODE_RE = new RegExp('^SANTA-[' + ALPHABET + ']{4}$');
  // Anchored to the start of a line: a buyer's note or address must not be able to forge the line mid-text.
  var LINE_RE = new RegExp('^[ \\t]*Santa code:[ \\t]*(SANTA-[' + ALPHABET + ']{4})[ \\t]*[\\u2212\\-][ \\t]*\\u20B9[ \\t]*(\\d+)', 'im');
  var LEVELS = Object.freeze([
    Object.freeze({ level: 1, amount: 50, min: 499, budget: 150 }),
    Object.freeze({ level: 2, amount: 100, min: 799, budget: 80 }),
    Object.freeze({ level: 3, amount: 200, min: 1299, budget: 40 }),
  ]);
  var WINDOW = Object.freeze({ from: '2026-12-20', to: '2026-12-31' });
  // Chocolate Bar Squishy, 7 Pcs Aesthetic Stationery Set, Dumpling Bun Squishy: catalog ids, then the Stockroom
  // ids ("sid") that TB1 order codes carry. One list, copied into stockroom/app.js.
  var EXCLUDED = Object.freeze(['chocolate-squishy', '7pc-aesthetic', 'dumpling-squishy', 'sjyw6kcu5knaynk3mtxv', 'it-7pc-aesthetic', '7j1kki5qus1llbyd2lbl']);
  var CEILING = 0.25;

  function normPhone(s) {
    var d = String(s == null ? '' : s).replace(/\D/g, '');
    if (d.length === 12 && d.slice(0, 2) === '91') d = d.slice(2);
    else if (d.length === 11 && d[0] === '0') d = d.slice(1);
    return /^[6-9]\d{9}$/.test(d) ? d : null;
  }

  function normCode(s) {
    var c = String(s == null ? '' : s).toUpperCase().replace(/[\s-]+/g, '');
    if (c.slice(0, 5) !== 'SANTA') return null;
    var out = 'SANTA-' + c.slice(5);
    return CODE_RE.test(out) ? out : null;
  }

  function isEligible(l) {
    return !(l.kind === 'item' && EXCLUDED.indexOf(l.ref) !== -1);
  }

  function eligibleTotal(lines) {
    var t = 0;
    (lines || []).forEach(function (l) { if (isEligible(l)) t += l.price * l.qty; });
    return t;
  }

  function gameAmount(level, eligible, listTotal, paidItems) {
    var lv = null;
    LEVELS.forEach(function (x) { if (x.level === level) lv = x; });
    if (!lv) return { amount: 0, short: 0 };
    var short = Math.max(0, lv.min - eligible);
    if (short > 0) return { amount: 0, short: short };
    var allowed = Math.floor(listTotal * CEILING) - (listTotal - paidItems);
    return { amount: Math.max(0, Math.min(lv.amount, allowed)), short: 0 };
  }

  function couponLine(code, amount) {
    return 'Santa code: ' + code + ' −₹' + amount;
  }

  function parseCouponLine(text) {
    var m = LINE_RE.exec(String(text == null ? '' : text));
    if (!m) return null;
    var amount = parseInt(m[2], 10);
    // Only the three game amounts count; anything else is not a Santa code.
    return amount === 50 || amount === 100 || amount === 200 ? { code: m[1].toUpperCase(), amount: amount } : null;
  }

  // Takes `amount` rupees off the eligible lines in proportion to each line's total (price * qty),
  // whole rupees per line, remainder on the largest line. Each returned line keeps its fields, gains
  // `off` (rupees taken off the line total) and has `price` (unit) lowered by off / qty.
  function spread(lines, amount) {
    var idx = [], total = 0;
    lines.forEach(function (l, i) { if (isEligible(l)) { idx.push(i); total += l.price * l.qty; } });
    var offs = {};
    if (total > 0 && amount > 0) {
      var take = Math.min(amount, total), given = 0, big = idx[0];
      idx.forEach(function (i) {
        var lt = lines[i].price * lines[i].qty;
        offs[i] = Math.min(lt, Math.floor(take * lt / total));
        given += offs[i];
        if (lt > lines[big].price * lines[big].qty) big = i;
      });
      offs[big] += take - given;
    }
    return lines.map(function (l, i) {
      var o = {};
      Object.keys(l).forEach(function (k) { o[k] = l[k]; });
      var off = offs[i] || 0;
      o.off = off;
      o.price = off ? l.price - off / l.qty : l.price;
      return o;
    });
  }

  function istDay(t) {
    return new Date((t == null ? Date.now() : t) + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
  }

  function inWindow(day) {
    return day >= WINDOW.from && day <= WINDOW.to;
  }

  // Prize pacing: each level's season budget is released evenly over the sale days (IST), unused prizes roll over.
  // On sale day d (0 = WINDOW.from) the prizes allowed so far are ceil(budget × (d + 1) / days); the whole budget
  // from the last day on, none before the first.
  var DAY_MS = 864e5;
  var SALE_DAYS = Math.round((Date.parse(WINDOW.to) - Date.parse(WINDOW.from)) / DAY_MS) + 1;
  function allowedSoFar(level, day) {
    var lv = null;
    LEVELS.forEach(function (x) { if (x.level === level) lv = x; });
    if (!lv || !(day >= WINDOW.from)) return 0;
    var d = Math.round((Date.parse(day) - Date.parse(WINDOW.from)) / DAY_MS);
    return d >= SALE_DAYS - 1 ? lv.budget : Math.ceil(lv.budget * (d + 1) / SALE_DAYS);
  }
  // claimed: codes given so far this season (the Worker's budget:<level> counter).
  function prizesLeft(level, day, claimed) {
    var lv = null, c = Number(claimed) || 0;
    LEVELS.forEach(function (x) { if (x.level === level) lv = x; });
    var season = lv ? Math.max(0, lv.budget - c) : 0;
    return { today: Math.min(season, Math.max(0, allowedSoFar(level, day) - c)), season: season, lastDay: day >= WINDOW.to };
  }

  root.SantaRules = Object.freeze({
    LEVELS: LEVELS, WINDOW: WINDOW, EXCLUDED: EXCLUDED, CODE_RE: CODE_RE, ALPHABET: ALPHABET,
    normPhone: normPhone, normCode: normCode, eligibleTotal: eligibleTotal, gameAmount: gameAmount,
    couponLine: couponLine, parseCouponLine: parseCouponLine, spread: spread, istDay: istDay, inWindow: inWindow,
    SALE_DAYS: SALE_DAYS, allowedSoFar: allowedSoFar, prizesLeft: prizesLeft,
  });
})(globalThis);
