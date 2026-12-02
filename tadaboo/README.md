# TadaBoo

Workspace for the TadaBoo business: the **Tadaboo agent**, its knowledge base, and the customer website.

```
.claude/agents/tadaboo.md      The Tadaboo agent (Claude Code subagent)
tadaboo/
  knowledge/business.md        Business, brand, catalogue rules, unit economics, suppliers, open issues
  knowledge/snapshot.json      Stockroom snapshot: items, landed costs, stock, bag economics (13 Oct 2026)
  scripts/build_snapshot.py    Rebuild snapshot.json from a Stockroom database dump
  scripts/extract_images.py    Pull product photos out of the catalogue PDF
  website/index.html           Storefront: gift collections, gift finder, shop, custom-bag builder, checkout on the site or WhatsApp
  website/catalog.js           Products, prices and gift collections (from the catalogue)
  website/img/                 Product photos, gift bag, thank-you card, bookmark
  website/stock.json           Stock the website may sell (from the Stockroom; refresh after orders/purchases)
  stockroom/                   Source copy of the Stockroom artifact + local test harness; README explains the order flow
  scripts/sync_stock.py        Rebuild website/stock.json + reviews.json (stock, prices, offers, best sellers, reviews) from a Stockroom dump
  scripts/import_orders.mjs    Turn new order-inbox leads into Stockroom "New" orders (uses the Stockroom's own order reader)
  scripts/prerender.mjs        Write the 12 gift bags and 50 products (names, prices, photos with alt text) into index.html as plain HTML for crawlers, plus the gift-bag JSON-LD; `--check` fails if stale
  scripts/publish_live.sh      Commit + push stock.json/reviews.json (and index.html, if prerender changed it) to the live branch (www.tadaboo.com redeploys)
  scripts/orders.sh            Owner access to the order inbox: list orders, mark won/rejected (token in ~/.tadaboo/orders.env)
  orders-worker/               The order inbox: Cloudflare Worker + KV that "Place order" posts to; copies each order to WebsitePublisher leads so the open Stockroom picks it up within a minute (deploy: npx wrangler@4 deploy; secrets ADMIN_TOKEN, WP_KEY)
  scripts/scheduled_task.md    Instructions for the hourly "TadaBoo: update website from Stockroom" task
```

## Using the agent

In Claude Code, from this repository, ask for it by name, for example:

- "Use the tadaboo agent to give me this week's business pulse."
- "Tadaboo: plan a restock so we can pack 15 Return Gift · Classic bags."
- "Tadaboo: add the ChibiCharm sticky notes to the website at ₹79."

## Running the website

Static files, no build step. Open `tadaboo/website/index.html` in a browser, or serve the folder:

```
cd tadaboo/website && python3 -m http.server 8000
```

**Live shop: www.tadaboo.com** runs on Cloudflare Pages (project `tadaboo-shop`), built automatically from GitHub branch
`claude/peaceful-keller-9qmlbg`, folder `tadaboo/website`. Any push to that branch goes live in about a minute.

**Stockroom ↔ website sync** (scheduled task "TadaBoo: update website from Stockroom", hourly 8:00–22:00, plus Run now;
instructions in `scripts/scheduled_task.md`):
1. New website orders in the order inbox (Cloudflare Worker `tadaboo/orders-worker`, https://tadaboo-orders.bsharma-04.workers.dev)
   are copied into Stockroom → Orders as **New** (`import_orders.mjs`). Nothing changes stock yet.
2. The owner checks the UPI credit and presses **Confirm order and update stock** (or Cancel). The task then marks the
   inbox lead won / rejected. Buyers can cancel a website order for 2 hours after placing it, even after you confirm it,
   so don't dispatch a website order until 2 hours after it was placed and the task has run since then.
3. The task dumps the Stockroom, rebuilds `stock.json` / `reviews.json` (`sync_stock.py`), then runs
   `node tadaboo/scripts/prerender.mjs` (see below) and pushes those files plus `index.html` (`publish_live.sh`), so
   sold-out items, bag capacity, prices, offers, best sellers and reviews follow the Stockroom.
   **The scheduled task should run `prerender.mjs` right after `sync_stock.py`** (`publish_live.sh` also runs it, so the push is
   never stale), and its "push only these two files" permission now needs `index.html` added. The task itself has not been changed.

**Readable HTML for crawlers (`scripts/prerender.mjs`).** Search and AI crawlers that don't run JavaScript used to see an empty
shop. The script writes the shop into marked regions of `index.html` (`<!-- PRERENDER:name --> ... <!-- /PRERENDER:name -->`):
`bags` (12 gift bag cards), `grid` (first shop page; the page script builds the identical markup, so shoppers see no change),
`catalog` (all 50 products as a plain list inside `<noscript>`, never shown with JavaScript) and `jsonld` (schema.org ItemList of
the gift bags: INR price, availability from `stock.json`; no sale prices, ratings, shipping or returns). Prices come from
`stock.json` when present, else `catalog.js`, with the same `fixedPrice` rule as the page. Run it after `sync_stock.py`, after
editing `catalog.js`, and after changing a card template in `index.html` (keep `pic`/`bagCard`/`productCard` in the script in step with
the page script); `node tadaboo/scripts/prerender.mjs --check` fails if the committed HTML is stale. After editing the inline script,
run `csp_hash.py` as before. Also in `website/`: `404.html` (Cloudflare Pages serves it for unknown URLs), `llms.txt`, `sitemap.xml`
(home + policies; update `lastmod` when the page copy changes).
It stops and asks if a price would jump by more than 50%.
Buyers order either on the site or on WhatsApp **97306 24700** (both set in `catalog.js`):

- **Place order** sends the order to the WebsitePublisher order inbox (`orders` in `catalog.js`), then offers
  **Pay with UPI** for the exact amount with the order ID. Set `upi` in `catalog.js` to the business UPI ID;
  while it is empty the site says payment details follow on confirmation.
- **Order on WhatsApp instead** opens a prefilled WhatsApp message.
- If the order inbox can't be reached, the bag is kept and the buyer is pointed to WhatsApp.
- The `_headers` CSP allows `cdn.websitepublisher.ai` (form script) and `*.websitepublisher.ai` (API).
