// Product and gift bag pages (p/, bag/) built while an offer is running or about to start carry both prices:
// elements marked data-offer="in" (during the offer) and data-offer="out" (before and after it). This shows the
// right ones for today's India date, with the shop's whole-day rule (from <= today <= to, as applyDiscounts in
// index.html), and checks again every 30 s so a page left open switches at midnight. Written by prerender.mjs.
(() => {
  const m = document.querySelector("[data-offer-from]");
  if (!m) return;
  const from = m.dataset.offerFrom, to = m.dataset.offerTo;
  const run = () => {
    const ist = new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10), on = from <= ist && ist <= to;
    for (const el of document.querySelectorAll("[data-offer]")) el.hidden = (el.dataset.offer === "in") !== on;
  };
  run();
  setInterval(run, 30000);
})();
