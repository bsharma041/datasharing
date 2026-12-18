# Final fix report
- I1: game.js ownerUse now requires {orderId, phone, amount}; 404 unknown, 422 {error:mismatch, reason:phone|amount} without marking used; single-use/orderId behaviour kept. orders.sh `coupon use <code> <orderId> <phone> <amount>` validates args, prints body plus `HTTP <status>`, exits non-zero on non-2xx. scheduled_task.md step 3b passes phone+amount and reports 404/422 as a STOP item. Tests: worker-game.test.mjs (wrong phone/amount/missing → 422, unknown → 404, correct → 200, code left unused), orders-sh.test.mjs.
- M1: index.html SANTA_FINAL no longer has "phone"; test in checkout-santa.spec.mjs (phone refusal keeps tb-santa, "used" drops it). CSP hash regenerated and checked.
- M2: policies.html: removed "count plays and levels cleared"; states prize code + level progress kept in browser localStorage on this device, only the page visit counted; Last updated 18 December 2026.
- Verify: node --test: 118 tests, 117 pass, 0 fail, 1 skipped (opt-in screenshots); csp_hash --check OK; prerender --check OK.

## N1 (re-review)
- orders.sh `coupon use`: phone arg reduced to digits (tr -cd 0-9) before validating 10–13 digits; the digits are sent (Worker normPhone drops 91/0). Error text tells to quote.
- scheduled_task.md step 3b: pass phone in double quotes as stored; any non-zero exit of `coupon use` (incl. exit 2) is a STOP item with code, order id, message.
- Tests: orders-sh.test.mjs covers 98765-43210, +91-98765-43210, +91 98765 43210, (+91) …, 0-prefixed, and a too-short phone → exit 2.
- Suite: 119 tests, 118 pass, 0 fail, 1 skipped (after follow-up commit); csp_hash --check OK.
