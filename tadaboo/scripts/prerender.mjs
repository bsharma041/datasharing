#!/usr/bin/env node
// Write the shop's names, prices and photos into index.html as plain HTML, so crawlers that do not
// run JavaScript (search and AI bots, link previews) can read them. Shoppers see no change: the page
// script replaces the gift bag and shop grid regions the moment it loads.
//
//   node tadaboo/scripts/prerender.mjs            rewrite the PRERENDER regions of website/index.html
//   node tadaboo/scripts/prerender.mjs --check    exit 1 if the committed HTML is stale (changes nothing)
//   node tadaboo/scripts/prerender.mjs --print google-feed.xml   print one generated file (changes nothing)
// For tests, with --print only: TADABOO_STOCK=<path> reads that stock.json instead, TADABOO_TODAY=YYYY-MM-DD sets the India date.
//
// Run it after sync_stock.py (stock.json), after editing catalog.js, and after changing the card
// markup in index.html. Regions look like  <!-- PRERENDER:bags --> ... <!-- /PRERENDER:bags -->.
//   bags     the gift bag cards (same markup the page script builds on first load)
//   grid     the first page of the shop grid (12 of 50), same markup
//   catalog  all products as a plain list inside <noscript> (never shown to shoppers with JavaScript)
//   jsonld   schema.org ItemList of the gift bags (price, INR, availability from stock.json)
// It also writes p/<id>.html and bag/<id>.html (one page per product and gift bag), google-feed.xml
// (Google Merchant Center product feed) and sitemap-products.xml; --check checks those too.
// Prices come from stock.json when present, else catalog.js: the same rule as applyStock() in index.html
// (set-priced products, fixedPrice, keep the catalogue price). Sale and offer data is never written here.
// No dependencies; Node 18+.
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { buildGuides } from "./guides.mjs";
import { buildCollections } from "./collections.mjs";

const site = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "website");
const SITE_URL = "https://www.tadaboo.com/";
const PER = 12; // products per shop page; keep equal to PER in index.html

const read = (f) => fs.readFileSync(path.join(site, f), "utf8");
const ctx = { window: {} };
vm.runInNewContext(read("catalog.js"), ctx);
const T = ctx.window.TADABOO;
if ((process.env.TADABOO_STOCK || process.env.TADABOO_TODAY) && !process.argv.includes("--print")) {
  console.error("TADABOO_STOCK / TADABOO_TODAY are for tests and work only with --print"); process.exit(2);
}
let STOCK = null;
try {
  const s = JSON.parse(process.env.TADABOO_STOCK ? fs.readFileSync(process.env.TADABOO_STOCK, "utf8") : read("stock.json"));
  if (s && typeof s === "object" && s.items && s.bags) STOCK = s;
} catch {}

// ---- Prices: stock.json first, else catalog.js (applyStock in index.html) ----
const isNum = (v) => typeof v === "number" && Number.isFinite(v);
const pr = (STOCK && STOCK.prices) || {}, bp = (STOCK && STOCK.bagPrices) || {};
for (const p of T.products) { const v = pr[p.sid]; if (!p.fixedPrice && (p.units || 1) === 1 && isNum(v) && v > 0) p.price = v; }
for (const b of T.bags) { const v = bp["cat-" + b.id]; if (isNum(v) && v > 0) b.price = v; }
const P = Object.fromEntries(T.products.map((p) => [p.id, p]));

// ---- Same helpers as the page script ----
const inr = (n) => "₹" + Math.round(n).toLocaleString("en-IN");
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const img = (id) => `img/${id}.webp`;
const thumb = (id) => `img/sm/${id}.webp`;
const pic = (src, alt = "") => `<img src="${src}" alt="${esc(alt)}" loading="lazy" decoding="async" width="416" height="520" class="fade">`;
const cover = (b) => img(b.cover || b.items[0]);
const heart = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20s-7.5-4.6-9.3-9.2C1.5 7.6 3.6 4.5 7 4.5c2 0 3.5 1.1 5 3 1.5-1.9 3-3 5-3 3.4 0 5.5 3.1 4.3 6.3C19.5 15.4 12 20 12 20z"/></svg>`;
const plusIcon = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>`;
const favBtn = (k, name) => `<button class="fav " data-fav="${k}" aria-pressed="false" aria-label="Save ${esc(name)} to favourites">${heart}</button>`;
const priceTag = (x) => `<span class="price">${inr(x.price)}</span>`;

function bagCard(b) {
  const chips = b.items.filter((id) => id !== (b.cover || b.items[0])).map((id) => pic(thumb(id))).join("");
  const act = `<button class="plus" data-bagplus="${b.id}" aria-label="Add ${esc(b.name)} to bag">${plusIcon}</button>`;
  return `<div class="bagcard" style="--pc:var(--${["sky", "mint", "butter", "blush"].includes(b.tint) ? b.tint : "sky"})">${favBtn("b:" + b.id, b.name)}<a class="bagopen" href="bag/${b.id}" data-openbag="${b.id}" aria-haspopup="dialog">
      <span class="ph"><span class="cv">${pic(cover(b), b.name)}</span><span class="chips" aria-hidden="true">${chips}</span></span>
      <span class="row"><span class="nm">${esc(b.name)}</span>${priceTag(b)}</span>
    </a>
      <div class="bfoot"><span class="ct">${b.items.length} items</span><div class="act">${act}</div></div>
    </div>`;
}
function productCard(p, i) {
  return `<article class="card" style="--i:${i}">
      <div class="ph"><a class="phbtn" href="p/${p.id}" data-prod="${p.id}" aria-haspopup="dialog" aria-label="View ${esc(p.name)}">${pic(img(p.id), p.name)}</a>
        ${favBtn("p:" + p.id, p.name)}<div class="act"><button class="plus" data-add="${p.id}" aria-label="Add ${esc(p.name)} to bag">${plusIcon}</button></div></div>
      <span class="nm">${esc(p.name)}</span>${priceTag(p)}
    </article>`;
}
// Sold-out products go to the end of the shop list, as in renderGrid() in index.html.
const prodLeft = (p) => STOCK && isNum(STOCK.items[p.sid]) ? Math.floor(Math.max(0, STOCK.items[p.sid]) / (p.units || 1)) : Infinity;
function gridFirstPage() {
  // New arrivals (`added` in catalog.js) lead, as in renderGrid(); the page script drops them back after 45 days.
  const byNew = [...T.products.filter((p) => p.added), ...T.products.filter((p) => !p.added)];
  const list = [...byNew.filter((p) => prodLeft(p) > 0), ...byNew.filter((p) => prodLeft(p) <= 0)], pages = Math.max(1, Math.ceil(list.length / PER)), shown = list.slice(0, PER);
  const nums = Array.from({ length: pages }, (_, n) => `<button class="pill pg" data-page="${n}" aria-label="Page ${n + 1}"${n === 0 ? ' aria-current="page"' : ""}>${n + 1}</button>`).join("");
  const pager = pages > 1 ? `<nav class="pager" aria-label="Shop pages"><button class="pill pg" data-page="-1" aria-label="Previous page" disabled>‹</button>${nums}<button class="pill pg" data-page="1" aria-label="Next page">›</button><span class="of">1–${shown.length} of ${list.length}</span></nav>` : "";
  return shown.map(productCard).join("") + pager;
}

// All products as a plain list. Inside <noscript>, so a shopper with JavaScript never sees it;
// bots that read the raw HTML, and shoppers without JavaScript, get every name, price and photo.
function catalogList() {
  const groups = T.categories.map((c) => `<h3>${esc(c.name)}</h3>
<ul>
${T.products.filter((p) => p.cat === c.id).map((p) => `<li><img src="${img(p.id)}" alt="${esc(p.name)}" loading="lazy" width="104" height="130"> <a href="p/${p.id}"><b>${esc(p.name)}</b></a> ${inr(p.price)}. ${esc(p.desc)}</li>`).join("\n")}
</ul>`).join("\n");
  return `<noscript><section id="all-products" aria-labelledby="allProductsTitle" style="padding:32px 0"><div class="wrap">
<h2 id="allProductsTitle">All products</h2>
${groups}
</div></section></noscript>`;
}

// ---- JSON-LD: the gift bags as an ItemList of Products with an Offer ----
// Availability mirrors avail() in index.html for an empty bag: the bag's own stock count and the stock of
// every item it holds. Without stock.json (or without a number for the bag) no availability is stated.
function capacity(b) {
  if (!STOCK) return null;
  let a = Infinity;
  if (isNum(STOCK.bags["cat-" + b.id])) a = STOCK.bags["cat-" + b.id];
  const per = {};
  for (const id of b.items) per[P[id].sid] = (per[P[id].sid] || 0) + (P[id].units || 1);
  for (const [sid, n] of Object.entries(per)) if (isNum(STOCK.items[sid])) a = Math.min(a, Math.floor(Math.max(0, STOCK.items[sid]) / n));
  return Number.isFinite(a) ? a : null;
}
function jsonld() {
  const data = {
    "@context": "https://schema.org",
    "@type": "ItemList",
    name: "TadaBoo gift bags",
    itemListElement: T.bags.map((b, i) => {
      const cap = capacity(b);
      const offer = { "@type": "Offer", url: SITE_URL + "#bags", price: b.price, priceCurrency: "INR" };
      if (cap !== null) offer.availability = "https://schema.org/" + (cap > 0 ? "InStock" : "OutOfStock");
      return {
        "@type": "ListItem",
        position: i + 1,
        item: {
          "@type": "Product",
          name: b.name,
          image: SITE_URL + cover(b),
          description: "Gift bag with " + b.items.map((id) => P[id].name).join(", ") + ".",
          brand: { "@type": "Brand", name: "TadaBoo" },
          offers: offer,
        },
      };
    }),
  };
  const json = JSON.stringify(data, null, 1).replace(/</g, "\\u003c");
  return `<script type="application/ld+json">\n${json}\n</script>`;
}

// Sold-out bags last, the same order renderBags() in index.html gives once stock.json has loaded.
const soldOut = (b) => { const c = capacity(b); return c !== null && c <= 0; };
const bagsInOrder = () => [...T.bags.filter((b) => !soldOut(b)), ...T.bags.filter(soldOut)];
const regions = { bags: () => bagsInOrder().map(bagCard).join(""), grid: gridFirstPage, catalog: catalogList, jsonld };

let html = read("index.html");
const before = html;
for (const [name, make] of Object.entries(regions)) {
  const re = new RegExp(`(<!-- PRERENDER:${name} -->)[\\s\\S]*?(<!-- /PRERENDER:${name} -->)`);
  if (!re.test(html)) { console.error(`index.html has no <!-- PRERENDER:${name} --> region`); process.exit(2); }
  html = html.replace(re, (_, a, z) => `${a}${make()}${z}`);
}

// ---- Product pages (/p/<id>, /bag/<id>), Google Merchant feed and product sitemap ----
// One plain page per product and gift bag, so Google Shopping (and search) has a page that shows
// that item's photo, price and stock, with a button that opens it in the shop (/?open=p:<id>).
// Prices follow the page script: stock.json price, then the lower of a Stockroom sale price and an
// occasion offer running today (India date). Built from the date, never the clock, so an unchanged
// stock.json gives byte-identical files and the hourly task has nothing to commit.
const FEED_SKIP = /kuromi|labubu|snoopy|sanrio|hello kitty|disney|marvel|avengers|pokemon|barbie|peppa|doraemon|minion|spider|batman|harry potter/i;
// Character names in a title, description or photo can get a new Merchant Center account suspended
// (unlicensed brand use). Those products keep their pages but stay out of google-feed.xml.
// Products whose photo shows a cartoon character or another brand's packaging, though the name does not
// (checked by eye on 2026-11-04). Add an id here when a new photo shows one.
const FEED_PHOTO_SKIP = new Set(["korean-gel-pen", "light-up-pen", "icecream-pen", "toffee-eraser", "sharpener-eraser",
  "activity-set", "magnetic-bookmark", "chocolate-squishy"]);
const feedSkipItem = (p) => FEED_PHOTO_SKIP.has(p.id) || FEED_SKIP.test(p.name + " " + p.desc);
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
if (process.env.TADABOO_TODAY && !DAY_RE.test(process.env.TADABOO_TODAY)) { console.error("TADABOO_TODAY must be YYYY-MM-DD"); process.exit(2); }
const istDay = process.env.TADABOO_TODAY || new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10);
const addDays = (day, n) => new Date(Date.parse(day + "T00:00:00Z") + n * 864e5).toISOString().slice(0, 10);
const SALE = (STOCK && STOCK.sale) || {};
const ALL_OFFERS = ((STOCK && Array.isArray(STOCK.offers)) ? STOCK.offers : []).filter((o) => o && o.pct > 0 && o.pct < 90);
const offersOn = (day) => ALL_OFFERS.filter((o) => String(o.from) <= day && day <= String(o.to));
const OFFERS = offersOn(istDay);
// Offers starting in the next 7 days (India date), soonest first: the feed announces them ahead (feedDeal below).
const SOON = ALL_OFFERS.filter((o) => DAY_RE.test(String(o.from)) && DAY_RE.test(String(o.to)) && o.from <= o.to && o.from > istDay && o.from <= addDays(istDay, 7))
  .sort((a, b) => (a.from < b.from ? -1 : a.from > b.from ? 1 : 0));
// The price the page shows (applyDiscounts in index.html): the lower of a Stockroom sale price and the offers
// running that day, each offer counted from the list price and rounded. `sale` is the valid sale price or null.
function deal(x, saleV, isBag, offers = OFFERS) {
  let price = x.price, why = "", offer = null, sale = null;
  if (isNum(saleV) && saleV > 0 && saleV < price) { price = saleV; why = "Sale"; sale = saleV; }
  for (const o of offers) if (o.scope === "all" || o.scope === (isBag ? "bags" : "items")) {
    const v = Math.round(x.price * (1 - o.pct / 100)); if (v < price) { price = v; why = String(o.name || "Offer"); offer = o; }
  }
  return { list: x.price, price, why, offer, sale };
}
// What the feed tells Google. Pages use today's price (e.d); the feed also announces an offer that starts within
// 7 days, so Google has its sale price and dates before the page changes. An offer is announced for an item only
// when it is the offer the page will apply on every day of its run, at one price; otherwise the feed keeps
// today's price and the hourly run picks the offer up on the day it starts.
const warnings = [];
function feedDeal(e) { return e.fd || (e.fd = feedDealOf(e)); }
function feedDealOf(e) {
  if (e.d.offer) return e.d;
  for (const o of SOON) {
    const days = []; for (let day = o.from; day <= o.to && days.length < 400; day = addDays(day, 1)) days.push(day);
    const ds = days.map((day) => e.dealOn(offersOn(day)));
    if (ds.every((v) => v.offer === o && v.price === ds[0].price)) return ds[0];
    if (ds.some((v) => v.offer === o)) warnings.push(`${e.id}: "${o.name}" changes price part-way through (another offer overlaps), not announced ahead`);
  }
  return e.d;
}
const B = Object.fromEntries(T.bags.map((b) => [b.id, b]));
const itemLeft = (p) => (STOCK && isNum(STOCK.items[p.sid]) ? Math.floor(Math.max(0, STOCK.items[p.sid]) / (p.units || 1)) : null);
const D = T.delivery || { rates: { india: 99, remote: 149 }, freeAbove: 999 };
const xml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" }[c]));
const catName = Object.fromEntries((T.categories || []).map((c) => [c.id, c.name]));
const entries = [
  ...T.products.map((p) => ({ kind: "p", id: p.id, url: `p/${p.id}`, name: p.name, desc: p.desc, image: img(p.id), extra: [], left: itemLeft(p),
    d: deal(p, p.fixedPrice || (p.units || 1) !== 1 ? NaN : SALE[p.sid], false), dealOn: (offers) => deal(p, p.fixedPrice || (p.units || 1) !== 1 ? NaN : SALE[p.sid], false, offers), type: "Kids stationery > " + (catName[p.cat] || "Stationery"),
    skip: feedSkipItem(p), contents: null })),
  ...T.bags.map((b) => { const names = b.items.map((id) => P[id].name);
    return { kind: "b", id: b.id, url: `bag/${b.id}`, name: b.name, image: cover(b), extra: b.items.filter((id) => id !== (b.cover || b.items[0])).map(img),
      desc: `Ready-packed TadaBoo gift bag with ${b.items.length} items: ${names.join(", ")}.${b.note ? " " + b.note : ""}`, left: capacity(b),
      d: deal(b, SALE["cat-" + b.id], true), dealOn: (offers) => deal(b, SALE["cat-" + b.id], true, offers), type: "Kids gift bags > Return gifts", brand: "TadaBoo",
      skip: b.items.some((id) => feedSkipItem(P[id])) || FEED_SKIP.test(b.name + " " + (b.note || "") + " " + (b.cover || "")), contents: b.items }; }),
];
const stockLine = (e) => e.left === null ? "" : e.left <= 0 ? "Sold out for now" : e.left <= 5 ? `Only ${e.left} left` : "In stock";
const PAGE_CSS = `:root{--bg:#FFF8F0;--card:#fff;--ink:#23264A;--muted:#5C5F78;--price:#B83A0A;--line:#F0E2D4;--ok:#17795E;color-scheme:light}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:400 17px/1.6 "Figtree",system-ui,sans-serif}
.wrap{max-width:900px;margin:0 auto;padding:0 16px}header{border-bottom:2px solid #FFD2BC}header .wrap{display:flex;align-items:center;justify-content:space-between;gap:8px;min-height:68px}
header nav{display:flex;gap:2px}header nav a{color:var(--ink);font-weight:600;font-size:.95rem;text-decoration:none;min-height:44px;padding:0 12px;display:inline-flex;align-items:center;border-radius:999px;white-space:nowrap}header nav a:hover{background:#FFF0E2}
@media(max-width:420px){header nav a{padding:0 8px;font-size:.9rem}.wm{font-size:1.3rem!important}}
.wm{font:700 1.5rem/1 "Fredoka",system-ui;text-decoration:none;color:var(--ink);min-height:44px;display:inline-flex;align-items:center}.wm .t{color:#E2541A;font-style:italic}.wm .s{color:#FFC63A;font-size:.55em;vertical-align:.7em}
a{color:var(--price);font-weight:600}.back{min-height:44px;display:inline-flex;align-items:center}
main{padding:24px 0 56px;display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:28px;align-items:start}
@media(max-width:700px){main{grid-template-columns:1fr}}
.photo{width:100%;height:auto;aspect-ratio:4/5;object-fit:cover;border-radius:20px;background:#fff;display:block}
h1{font:600 clamp(1.6rem,1.2rem + 1.6vw,2.2rem)/1.15 "Bricolage Grotesque",sans-serif;margin:0 0 8px;text-wrap:balance}
.price{font:700 1.6rem/1.2 "Figtree",sans-serif;color:var(--price);margin:0}.was{color:var(--muted);text-decoration:line-through;font-size:1rem;margin-left:8px;font-weight:600}
.why{display:inline-block;background:#FFEFE0;color:var(--price);border-radius:999px;padding:2px 10px;font-size:.85rem;font-weight:600;margin-top:6px}
.stock{color:var(--ok);font-weight:600;margin:10px 0 0}.stock.out{color:var(--muted)}
p{margin:0 0 12px}.info{display:flex;flex-direction:column;gap:6px}
.cta{display:inline-flex;align-items:center;justify-content:center;min-height:50px;padding:0 24px;border-radius:999px;background:var(--ink);color:#fff;text-decoration:none;font-weight:600;border:2px solid var(--ink);margin:14px 10px 0 0}
.cta.line{background:transparent;color:var(--ink)}
.buy{display:flex;flex-wrap:wrap;gap:10px;margin-top:14px}.buy .cta{margin:0;flex:1 1 auto}
@media(max-width:700px){.buy{position:sticky;bottom:0;z-index:5;margin-inline:-16px;padding:10px 16px calc(10px + env(safe-area-inset-bottom,0px));background:var(--bg);border-top:1px solid var(--line)}}
.ship{display:flex;align-items:center;gap:8px;background:#E5F6EC;border-radius:14px;padding:10px 12px;font-size:.92rem;margin:12px 0 0}
.more{grid-column:1/-1;margin-top:8px}.more h2{font:600 1.35rem/1.2 "Bricolage Grotesque",sans-serif;margin:0 0 14px}
.more ul{list-style:none;margin:0;padding:0;display:grid;grid-template-columns:repeat(auto-fill,minmax(140px,1fr));gap:14px}
.more li a{display:flex;flex-direction:column;gap:6px;background:var(--card);border-radius:18px;padding:8px 8px 12px;text-decoration:none;color:var(--ink);font-weight:600;font-size:.92rem;line-height:1.3;height:100%}
.more li img{width:100%;height:auto;aspect-ratio:4/5;object-fit:cover;border-radius:12px}.more li b{color:var(--price);font-size:1rem}
ul.items{list-style:none;padding:0;margin:8px 0 0;display:grid;gap:8px}ul.items li{display:flex;align-items:center;gap:10px}ul.items img{width:48px;height:60px;object-fit:cover;border-radius:8px}
.share{display:inline-flex;align-items:center;min-height:44px;color:#17795E}
.bulkcta{display:flex;align-items:center;justify-content:center;gap:8px;width:100%;min-height:48px;margin:14px 0 0;border:1.5px solid #A08670;font-size:.88rem;padding-inline:14px;text-align:center}.bulkcta svg{width:18px;height:18px;color:#0F7A3F;flex:none}.bulkcta span{flex:0 1 auto}
.crumbs{grid-column:1/-1;margin:0;font-size:.92rem;color:var(--muted)}
.small{font-size:.92rem;color:var(--muted)}footer{padding:24px 0 40px;color:var(--muted);font-size:.9rem}footer a{display:inline-block;padding:12px 0}`;
// "You may also like": up to four other things that can be bought now. For a gift bag, other gift bags;
// for a product, the gift bags that hold it, then its category neighbours (catalogue order, starting after it).
const inStock = (x) => x.left === null || x.left > 0;
const moreCard = (x) => `<li><a href="/${x.url}"><img src="/${x.image}" alt="" loading="lazy" width="416" height="520">${esc(x.name)}<b>${inr(x.d.price)}</b></a></li>`;
// WhatsApp mark for the bag page "need more" link (same icon as the shop's Gift bags header).
const WA_ICON = `<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 2a10 10 0 0 0-8.6 15.1L2 22l5-1.3A10 10 0 1 0 12 2zm4.5 12.1c-.2-.1-1.5-.7-1.7-.8s-.4-.1-.6.1-.7.8-.8 1-.3.2-.5.1a6.7 6.7 0 0 1-3.3-2.9c-.3-.4.3-.4.7-1.4.1-.2 0-.3 0-.4l-.8-1.8c-.2-.5-.4-.4-.6-.4h-.5a1 1 0 0 0-.7.3 3 3 0 0 0-.9 2.2 5.2 5.2 0 0 0 1.1 2.7 11.8 11.8 0 0 0 4.5 4c1.7.7 2.3.8 3.2.6a2.7 2.7 0 0 0 1.8-1.3 2.2 2.2 0 0 0 .2-1.3c-.1-.1-.3-.2-.5-.3z"/></svg>`;
function related(e) {
  const bags = entries.filter((x) => x.kind === "b" && x.id !== e.id && inStock(x));
  let picks;
  if (e.kind === "b") picks = bags;
  else {
    const same = entries.filter((x) => x.kind === "p" && P[x.id].cat === P[e.id].cat), at = same.findIndex((x) => x.id === e.id);
    picks = [...bags.filter((x) => x.contents.includes(e.id)).slice(0, 2), ...[...same.slice(at + 1), ...same.slice(0, at)].filter(inStock)];
  }
  // Character and brand items (left out of the feed) only when nothing else fits.
  const plain = picks.filter((x) => !x.skip);
  picks = (plain.length ? plain : picks).slice(0, 4);
  return picks.length ? `<section class="more" aria-labelledby="moreTitle"><h2 id="moreTitle">You may also like</h2><ul>${picks.map(moreCard).join("")}</ul></section>` : "";
}
// Visit count on every generated page (website/visit.js), sent to the order inbox.
const VISIT = T.orders && T.orders.url ? `<script src="/visit.js" data-hit="${esc(T.orders.url.replace(/\/order$/, "/hit"))}" defer></script>` : "";
// An offer that is running or starts within 7 days (feedDeal) is in the feed with its dates, so the page must switch at
// India midnight too, before the next hourly rebuild. Such a page carries both prices: the parts that show a price
// come twice, data-offer="in" (during the offer) and "out" (before and after it, the same price the feed's `price`
// gives), the one for today visible. /price-date.js shows the right one for the India date, by the page's whole-day
// rule (from <= today <= to). The meta tags and JSON-LD keep today's price; a run just after midnight refreshes them.
// Pages with no such offer are unchanged.
function productPage(e) {
  const abs = SITE_URL + e.url, d = e.d, out = e.left !== null && e.left <= 0;
  const fd = feedDeal(e), dOut = fd.offer ? e.dealOn([]) : null, isIn = !!(fd.offer && fd === d);
  // sw(fn): fn(deal, attrs) once with today's deal, or both variants when the page switches.
  const sw = (fn) => !fd.offer ? fn(d, "") : fn(fd, ` data-offer="in"${isIn ? "" : " hidden"}`) + fn(dOut, ` data-offer="out"${isIn ? " hidden" : ""}`);
  const offerAttrs = fd.offer ? ` data-offer-from="${esc(fd.offer.from)}" data-offer-to="${esc(fd.offer.to)}"` : "";
  const ld = { "@context": "https://schema.org", "@type": "Product", name: e.name, image: [SITE_URL + e.image, ...e.extra.map((s) => SITE_URL + s)], description: e.desc, sku: (e.kind === "b" ? "bag-" : "") + e.id,
    ...(e.brand ? { brand: { "@type": "Brand", name: e.brand } } : {}),
    offers: { "@type": "Offer", url: abs, price: d.price, priceCurrency: "INR", itemCondition: "https://schema.org/NewCondition",
      ...(e.left === null ? {} : { availability: "https://schema.org/" + (out ? "OutOfStock" : "InStock") }) } };
  // Breadcrumb: Shop > Stationery > category for a product, Shop > Gift bags for a gift bag (shown on the page and as schema.org data).
  const cat = e.kind === "p" ? COL.catOf[P[e.id].cat] : null;
  const trail = e.kind === "b" ? [["Gift bags", "gift-bags/"]] : cat ? [["Stationery", "stationery/"], [cat.name, cat.url]] : [];
  const crumbLd = { "@context": "https://schema.org", "@type": "BreadcrumbList", itemListElement: [["Shop", ""], ...trail, [e.name, e.url]].map(([n, u], i) => ({ "@type": "ListItem", position: i + 1, name: n, item: SITE_URL + u })) };
  const title = e.kind === "b" ? `${e.name} · Gift Bag for Kids` : `${e.name} · Buy Online in India`;
  const items = e.contents ? `<p class="small" style="margin-top:14px">What's inside</p><ul class="items">${e.contents.map((id) => `<li><img src="/${thumb(id)}" alt="" loading="lazy" width="48" height="60"><a href="/p/${id}">${esc(P[id].name)}</a></li>`).join("")}</ul>` : "";
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)} · TadaBoo</title>
<meta name="description" content="${esc((e.desc + " " + inr(d.price) + ", delivered anywhere in India.").slice(0, 300))}">
<link rel="canonical" href="${abs}">
<link rel="icon" type="image/png" sizes="48x48" href="/favicon.png">
<meta property="og:type" content="product"><meta property="og:site_name" content="TadaBoo"><meta property="og:title" content="${esc(e.name)} · ${inr(d.price)}"><meta property="og:description" content="${esc((e.desc + " Delivered anywhere in India.").slice(0, 200))}"><meta property="og:image" content="${SITE_URL + e.image}"><meta property="og:url" content="${abs}">
<meta property="product:price:amount" content="${d.price}"><meta property="product:price:currency" content="INR"><meta name="twitter:card" content="summary_large_image">
<link rel="stylesheet" href="/fonts/fonts.css">
<style>${PAGE_CSS}${fd.offer ? "[data-offer][hidden]{display:none!important}" : ""}</style>
<script type="application/ld+json">${JSON.stringify(ld).replace(/</g, "\\u003c")}</script>
<script type="application/ld+json">${JSON.stringify(crumbLd).replace(/</g, "\\u003c")}</script>
${VISIT}${fd.offer ? `\n<script src="/price-date.js" defer></script>` : ""}
</head>
<body>
<header><div class="wrap"><a class="wm" href="/"><span class="t">TADA</span><span class="s">✦</span>BOO</a><nav aria-label="Shop"><a href="/#bags">Gift bags</a><a href="/#shop">Shop</a><a href="/#order">How to order</a></nav></div></header>
<main class="wrap"${offerAttrs}>
  <nav class="crumbs" aria-label="Breadcrumb"><a href="/">Shop</a>${trail.map(([n, u]) => ` › <a href="/${u}">${esc(n)}</a>`).join("")}</nav>
  <img class="photo" src="/${e.image}" alt="${esc(e.name)}" width="520" height="650">
  <div class="info">
    <h1>${esc(e.name)}</h1>
    ${sw((x, a) => `<p class="price"${a}>${inr(x.price)}${x.price < x.list ? `<span class="was">${inr(x.list)}</span>` : ""}</p>`)}
    ${sw((x, a) => x.why ? `<span class="why"${a}>${esc(x.why)}</span>` : "")}
    ${stockLine(e) ? `<p class="stock${out ? " out" : ""}">${stockLine(e)}</p>` : ""}
    <p style="margin-top:10px">${esc(e.desc)}</p>
    ${items}
    ${sw((x, a) => `<p class="ship"${a}>${x.price >= D.freeAbove ? "Free delivery" : `Delivery ${inr(D.rates.india)}, free from ${inr(D.freeAbove)}`} · arrives in ${T.deliveryDays || "7–10 days"}</p>`)}
    <div class="buy">${out
      ? `<a class="cta" href="https://wa.me/${T.whatsapp}?text=${encodeURIComponent(`Hi TadaBoo! Please tell me when ${e.name} is back in stock.`)}" target="_blank" rel="noopener">Tell me when it's back</a><a class="cta line" href="/?open=${e.kind}:${e.id}">See it in the shop</a>`
      : `<a class="cta" href="/?add=${e.kind}:${e.id}">${sw((x, a) => a ? `<span${a}>Add to bag · ${inr(x.price)}</span>` : `Add to bag · ${inr(x.price)}`)}</a><a class="cta line" href="https://wa.me/${T.whatsapp}?text=${encodeURIComponent(`Hi TadaBoo! A question about ${e.name}:`)}" target="_blank" rel="noopener">Ask on WhatsApp</a>`}</div>
    ${out || e.kind !== "b" ? "" : `<a class="cta line bulkcta" href="https://wa.me/${T.whatsapp}?text=${encodeURIComponent(`Hi TadaBoo! I'd like __ × ${e.name}, needed by __.`)}" target="_blank" rel="noopener">${WA_ICON}<span>${e.left !== null && e.left < 20 ? `${e.left} ready now · Special order on WhatsApp` : "Need 20 or more? Bulk order on WhatsApp"}</span></a>`}
    <p style="margin:12px 0 0">${sw((x, a) => `<a class="share"${a} href="https://wa.me/?text=${encodeURIComponent(`Look at this from TadaBoo: ${e.name}, ${inr(x.price)} ${abs}?s=share`)}" target="_blank" rel="noopener">Share on WhatsApp</a>`)}</p>
    <p class="small" style="margin-top:14px">Delivered anywhere in India in ${T.deliveryDays || "7–10 days"}. Delivery ${inr(D.rates.india)} (${inr(D.rates.remote)} to the North East), free when items total ${inr(D.freeAbove)} or more. Every order comes with a thank-you card and a bookmark.</p>
    <p class="small">Colours, characters or designs may vary from the photo with availability. The product type and value stay the same. <a href="/policies#returns">Replacements and refunds</a> · Pay by UPI, card, netbanking or wallet · <a href="/about">About TadaBoo</a></p>
  </div>
  ${related(e)}
</main>
<footer><div class="wrap">© TadaBoo · <a href="/">Shop</a> · <a href="/stationery/">Stationery</a> · <a href="/gift-bags/">Gift bags</a> · <a href="/guides/">Gift guides</a> · <a href="/about">About us</a> · <a href="/policies">Policies &amp; privacy</a></div></footer>
</body>
</html>
`;
}
const g = (k, v) => `<g:${k}>${xml(v)}</g:${k}>`;
// Whole India days, as on the site (from <= today <= to): the offer ends at 00:00 IST on the day after `to`.
const ist = (day) => `${day}T00:00+05:30`;
// An offer price goes in sale_price with the offer's dates; Google shows `price` outside them. So `price` is what the
// page shows outside the offer: the list price, or the Stockroom sale price when the item has one (the offer beat it).
// A Stockroom sale on its own has no dates: sale_price without an effective date.
function feedItem(e) {
  const d = feedDeal(e), out = e.left !== null && e.left <= 0, base = d.offer && d.sale !== null ? d.sale : d.list;
  const parts = [g("id", (e.kind === "b" ? "bag-" : "") + e.id), g("title", e.name.replace(/ · /g, " - ").slice(0, 150)), g("description", e.desc.slice(0, 5000)),
    g("link", SITE_URL + e.url), g("image_link", SITE_URL + e.image), ...e.extra.slice(0, 10).map((s) => g("additional_image_link", SITE_URL + s)),
    g("availability", out ? "out_of_stock" : "in_stock"), g("price", base.toFixed(2) + " INR")];
  if (d.price < base) {
    parts.push(g("sale_price", d.price.toFixed(2) + " INR"));
    if (d.offer) parts.push(g("sale_price_effective_date", `${ist(d.offer.from)}/${ist(addDays(d.offer.to, 1))}`));
  }
  parts.push(g("condition", "new"), g("identifier_exists", "no"), g("product_type", e.type));
  if (e.brand) parts.push(g("brand", e.brand));
  return `<item>\n  ${parts.join("\n  ")}\n</item>`;
}
const feedEntries = entries.filter((e) => !e.skip);
// Category pages (collections.mjs): /stationery/, one page per shop category, /gift-bags/.
const COL = buildCollections({ entries, T, D, P, SITE_URL, inr, esc, VISIT });
const gen = {
  "google-feed.xml": `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:g="http://base.google.com/ns/1.0">
<channel>
<title>TadaBoo</title>
<link>${SITE_URL}</link>
<description>Kids' stationery and ready-packed gift bags, delivered anywhere in India.</description>
${feedEntries.map(feedItem).join("\n")}
</channel>
</rss>
`,
  "sitemap-products.xml": `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${entries.map((e) => `  <url><loc>${SITE_URL + e.url}</loc></url>`).join("\n")}
</urlset>
`,
};
for (const e of entries) gen[e.url + ".html"] = productPage(e);
// Gift guides, their index and sitemap.xml (guides.mjs): same live prices and stock as the pages above.
const GUIDES = buildGuides({ entries, T, D, P, SITE_URL, inr, esc, VISIT, pages: COL.pages, stockDay: String((STOCK && STOCK.asOf) || "2026-11-11").slice(0, 10) });
Object.assign(gen, COL.files, GUIDES);
// xmas-gifts.json: the products Santa catches in the Christmas game (christmas.js). Only products that may go in
// the Google feed (no character names or photos, feedSkipItem) and are in stock, so the game shows no characters.
gen["xmas-gifts.json"] = JSON.stringify({
  note: "Game-safe gift photos for christmas.js. Generated by tadaboo/scripts/prerender.mjs (feedSkipItem, in stock): do not edit.",
  gifts: entries.filter((e) => e.kind === "p" && !e.skip && inStock(e)).map((e) => ({ id: e.id, name: e.name, img: e.image })),
}, null, 1) + "\n";
// prices.json: catalogue prices for the order worker's price check (orders-worker/worker.js, priceCheck).
// Catalogue only (never stock.json), so the daily Stockroom publish never changes it. `fixed` = the price
// can't be replaced by the Stockroom's (fixedPrice, or sold in packs of `units`): same rule as applyStock().
gen["prices.json"] = JSON.stringify({
  note: "Catalogue prices for the order worker. Generated by tadaboo/scripts/prerender.mjs from catalog.js: do not edit.",
  items: Object.fromEntries(T.products.map((p) => [p.sid, { price: p.price, fixed: !!p.fixedPrice || (p.units || 1) !== 1 }])),
  bags: Object.fromEntries(T.bags.map((b) => ["cat-" + b.id, b.price])),
}) + "\n";
// llms.txt: the shop in plain words for AI assistants. Counts, prices and the page list come from the
// catalogue, so it can no longer fall behind the shop. Facts only; nothing here addresses the reader.
{
  const bagPrices = entries.filter((e) => e.kind === "b").map((e) => e.d.price), nP = entries.filter((e) => e.kind === "p").length;
  const guideTitle = (f) => ((/<title>(.*?) · TadaBoo<\/title>/.exec(GUIDES[f]) || [])[1] || "").replace(/&amp;/g, "&");
  gen["llms.txt"] = `# TadaBoo

> Cute stationery, craft kits, squishies and curated gift bags. Thoughtfully packed, lovingly gifted. "Little things that make you go TADA!"

TadaBoo sells stationery and ready-to-gift bags in India. Shoppers pick a ready-made gift bag, or build their own from the shop. Orders can be placed on the website or on WhatsApp.

## What we sell

- Gift bags: ${bagPrices.length} ready-made gift bags, priced from ${inr(Math.min(...bagPrices))} to ${inr(Math.max(...bagPrices))} (Indian rupees, INR). They cover Back to School, return gifts, themed bags for boys and girls, craft and colouring, and birthday hampers.
- Shop: ${nP} products (${(T.categories || []).map((c) => c.name).join("; ")}).
- Minimum order: every order needs items (gift bags included) worth at least ${inr(T.minOrder)}, before delivery.
- Bulk orders: 20 or more bags, from the range or custom bags filled with items the buyer chooses. Special orders: more of a bag than the shop shows in stock, or custom bags filled with items the buyer chooses, with the whole order under 20 bags. For either, WhatsApp ${T.phone}. The shop confirms quantity, bag price, any similar swaps (same type and value) and the delivery date before payment. The website takes up to 19 bags per order. For bulk orders, the shop gives a rough packaging and delivery estimate before the bags are paid for, then confirms the exact amount once the package is ready and sends a second Razorpay link; if the final charge is more than the estimate, the buyer can cancel and the bags are refunded in full. The 2-hour cancellation window starts when the bags are paid for; the packaging and delivery payment can't be cancelled. If that second link isn't paid within 24 hours, the package is held for 7 days; after that, the order is cancelled and the bag payment isn't refunded. See https://www.tadaboo.com/policies#bulk
- Colours, characters or designs may vary with availability. The product type and value always stay the same.
- Every order comes with a thank-you card and a TadaBoo bookmark.

## Delivery and payment

- We deliver anywhere in India, in ${T.deliveryDays || "7–10 days"} from your order.
- Orders with items worth ${inr(D.freeAbove)} or more ship free. Smaller orders pay ${inr(D.rates.india)}, or ${inr(D.rates.remote)} to the North East (Assam, Arunachal Pradesh, Manipur, Meghalaya, Mizoram, Nagaland, Sikkim and Tripura). Bulk orders (20 or more bags) pay packaging and delivery separately.
- Payment is online through Razorpay: UPI, debit or credit card, netbanking or a wallet, for the order total including delivery. Orders placed on WhatsApp get a Razorpay payment link.
- Cancelling: any order can be cancelled for a full refund within 2 hours (a website order in “My orders” within 2 hours of ordering; a WhatsApp order, including special and bulk orders, by messaging the shop within 2 hours of paying). The full amount, including delivery, is refunded through Razorpay to the original payment method, in 5–7 working days. After 2 hours, orders can't be cancelled for a change of mind. Damaged, wrong or missing items are still covered by the returns policy (https://www.tadaboo.com/policies#returns).
- Damaged, wrong or missing items: WhatsApp the shop within 24 hours of delivery with the order ID and an unedited unboxing video. The shop replaces the affected items or refunds them through Razorpay to the original payment method, whichever the buyer chooses; store credit (valid 6 months) is available instead on request.

## Contact

- WhatsApp and phone: ${T.phone}
- Email: hello@tadaboo.com
- Instagram: https://www.instagram.com/ta_da_boo

## Pages

- [Shop and gift bags](${SITE_URL}): the gift bags, all products, and how to order
${COL.pages.map((p) => `- [${p.name}](${SITE_URL}${p.url})`).join("\n")}
- [Gift guides](${SITE_URL}guides/): return gifts by budget, gifts for a whole class, birthday gifts and hampers
${Object.keys(GUIDES).filter((f) => /^guides\/[a-z0-9-]+\.html$/.test(f) && f !== "guides/index.html").map((f) => `- [${guideTitle(f)}](${SITE_URL}${f.replace(/\.html$/, "")})`).join("\n")}
- [About TadaBoo](${SITE_URL}about): who runs the shop, how ordering and payment work, contact
- [Policies and privacy](${SITE_URL}policies): delivery, returns and replacements, cancellation and refunds, terms, contact
- Every product and gift bag has its own page; the full list is in ${SITE_URL}sitemap.xml
`;
}
// Pages for products that left the catalogue are removed.
const stale = [];
for (const dir of ["p", "bag", "stationery", "gift-bags"]) {
  const abs = path.join(site, dir);
  if (fs.existsSync(abs)) for (const f of fs.readdirSync(abs)) if (!gen[`${dir}/${f}`]) stale.push(`${dir}/${f}`);
}
const changed = Object.entries(gen).filter(([f, s]) => { try { return read(f) !== s; } catch { return true; } }).map(([f]) => f);
const skipped = entries.filter((e) => e.skip).map((e) => (e.kind === "b" ? "bag " : "") + e.id);
const summary = `${entries.length} product pages, feed of ${feedEntries.length} (left out for character names or photos: ${skipped.join(", ") || "none"})`;

for (const w of warnings) console.error("Note: " + w);
const printAt = process.argv.indexOf("--print");
if (printAt > 0) {
  const f = process.argv[printAt + 1];
  if (f === "index.html") process.stdout.write(html);
  else if (f in gen) process.stdout.write(gen[f]);
  else { console.error(`--print: no generated file ${f}`); process.exit(2); }
  process.exit(0);
}
if (process.argv.includes("--check")) {
  let bad = false;
  if (html !== before) { console.error("index.html is STALE: run  node tadaboo/scripts/prerender.mjs  and commit the result."); bad = true; }
  if (changed.length || stale.length) { console.error(`Product pages/feed are STALE (${[...changed, ...stale].slice(0, 5).join(", ")}…): run  node tadaboo/scripts/prerender.mjs  and commit.`); bad = true; }
  if (bad) process.exit(1);
  console.log(`Prerender OK (${T.bags.length} gift bags, ${T.products.length} products, prices from ${STOCK ? "stock.json" : "catalog.js"}; ${summary}).`);
} else {
  if (html !== before) fs.writeFileSync(path.join(site, "index.html"), html);
  for (const f of changed) { fs.mkdirSync(path.dirname(path.join(site, f)), { recursive: true }); fs.writeFileSync(path.join(site, f), gen[f]); }
  for (const f of stale) fs.unlinkSync(path.join(site, f));
  console.log(`${html !== before ? "Updated" : "Already up to date:"} index.html (${T.bags.length} gift bags, ${T.products.length} products, prices from ${STOCK ? "stock.json" : "catalog.js"}). ${changed.length + stale.length} product files changed; ${summary}.`);
}

// Reminder only (does not change any output): "New" tags are meant to last 45 days.
{
  const old = T.products.filter((p) => p.added && Date.now() - Date.parse(p.added) > 45 * 864e5).map((p) => p.id);
  if (old.length) console.log(`Note: remove \`added\` from these catalog.js rows, they are no longer new: ${old.join(", ")}.`);
}
