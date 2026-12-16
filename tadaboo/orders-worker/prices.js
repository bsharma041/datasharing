// What the shop charges for an item or gift bag today, worked out from the live site's files the same way
// index.html does (applyStock + applyDiscounts). Shared by priceCheck (worker.js) and the Santa code check (game.js).
//
//   base   Stockroom price (stock.json prices[sid] / bagPrices[id]) unless the catalogue price is fixed
//          (website/prices.json, made by prerender.mjs), else the catalogue price.
//   pre    base, or a lower Stockroom sale price (stock.json sale[ref]; never for fixed items): the price before any
//          occasion offer. The Santa 25% ceiling counts discounts from here, so the owner's own markdowns don't count.
//   floor  the lowest price it can have: base, a sale price, or any occasion offer (stock.json offers) counted from a
//          day before `from` to a day after `to`, for buyers on either side of midnight (India time).
// If index.html's pricing rules change, change this too.
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const shiftDay = (d, n) => new Date(Date.parse(d + 'T00:00:00Z') + n * 86400e3).toISOString().slice(0, 10);
const isObj = (x) => !!x && typeof x === 'object' && !Array.isArray(x);
const own = (o, k) => (isObj(o) && Object.hasOwn(o, k) ? o[k] : undefined);

// cat: prices.json { items: { sid: { price, fixed } }, bags: { id: price } }; st: stock.json; today: 'YYYY-MM-DD' (IST).
// Returns (kind 'i' | 'b', ref) → { base, pre, floor } or null when the catalogue doesn't know it.
export function shopPrices(cat, st, today) {
  const pr = isObj(st.prices) ? st.prices : {}, bp = isObj(st.bagPrices) ? st.bagPrices : {}, sale = isObj(st.sale) ? st.sale : {};
  const offers = (Array.isArray(st.offers) ? st.offers : []).filter((o) => isObj(o) && o.pct > 0 && o.pct < 90
    && DAY.test(String(o.from)) && DAY.test(String(o.to)) && shiftDay(o.from, -1) <= today && today <= shiftDay(o.to, 1));
  const priced = (base, saleV, isBag) => {
    const pre = Number.isFinite(saleV) && saleV > 0 && saleV < base ? saleV : base;
    let floor = pre;
    for (const o of offers) if (o.scope === 'all' || o.scope === (isBag ? 'bags' : 'items')) floor = Math.min(floor, Math.round(base * (1 - o.pct / 100)));
    return { base, pre, floor };
  };
  return (kind, id) => {
    if (kind === 'b') {
      const c = own(cat.bags, id), b = own(bp, id);
      return Number.isFinite(c) ? priced(Number.isFinite(b) && b > 0 ? b : c, own(sale, id), true) : null;
    }
    if (kind !== 'i') return null;
    const c = own(cat.items, id);
    if (!isObj(c) || !Number.isFinite(c.price)) return null;
    const p = own(pr, id);
    return priced(!c.fixed && Number.isFinite(p) && p > 0 ? p : c.price, c.fixed ? NaN : own(sale, id), false);
  };
}
