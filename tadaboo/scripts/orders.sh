#!/usr/bin/env bash
# Owner access to the TadaBoo order inbox (Cloudflare Worker tadaboo-orders).
#
#   bash tadaboo/scripts/orders.sh list [new|won|rejected] > leads.json   orders as JSON ({data:[...]})
#   bash tadaboo/scripts/orders.sh status <TB-…id> won|rejected|new      mark one order
#   bash tadaboo/scripts/orders.sh views [days] > views.json              website visits per day (default 30)
#   bash tadaboo/scripts/orders.sh refund <TB-…id>                        try again to refund a buyer-cancelled order
#   bash tadaboo/scripts/orders.sh coupon use <SANTA-code> <TB-…id> <phone> <amount>  mark a Santa game code used on an order (WhatsApp orders); the Worker checks phone and amount
#   bash tadaboo/scripts/orders.sh coupon release <SANTA-code> [TB-…id]  give a code back; with an order id only if that order holds it (the hourly task always passes it)
#   bash tadaboo/scripts/orders.sh game stats                             Santa game codes: issued per level, reserved, used
#
# Needs ~/.tadaboo/orders.env (never committed), or the same two variables in the environment:
#   TADABOO_ORDERS_URL="https://tadaboo-orders.<account>.workers.dev"
#   TADABOO_ORDERS_TOKEN="<the ADMIN_TOKEN secret>"
set -euo pipefail
env="$HOME/.tadaboo/orders.env"
[ -n "${TADABOO_ORDERS_TOKEN:-}" ] || { [ -f "$env" ] && source "$env"; }
: "${TADABOO_ORDERS_URL:?set TADABOO_ORDERS_URL (in $env)}"; : "${TADABOO_ORDERS_TOKEN:?set TADABOO_ORDERS_TOKEN (in $env)}"
auth=(-H "Authorization: Bearer $TADABOO_ORDERS_TOKEN")
case "${1:-}" in
  list)   curl -fsS "${auth[@]}" "$TADABOO_ORDERS_URL/orders${2:+?status=$2}" ;;
  status) [[ "${2:-}" =~ ^TB-[0-9]{6}-[A-Z0-9]{4}$ ]] || { echo "bad order id"; exit 2; }
          curl -sS --fail-with-body "${auth[@]}" -H 'content-type: application/json' -d "{\"status\":\"${3:?status}\"}" "$TADABOO_ORDERS_URL/orders/$2/status"; echo ;;
  refund) [[ "${2:-}" =~ ^TB-[0-9]{6}-[A-Z0-9]{4}$ ]] || { echo "bad order id"; exit 2; }
          curl -sS --fail-with-body "${auth[@]}" -X POST "$TADABOO_ORDERS_URL/orders/$2/refund"; echo ;;
  coupon) code=$(printf '%s' "${3:-}" | tr -d ' \t-' | tr 'a-z' 'A-Z')
          [[ "$code" =~ ^SANTA[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{4}$ ]] || { echo "bad code"; exit 2; }
          code="SANTA-${code#SANTA}"
          case "${2:-}" in
            use)     [[ "${4:-}" =~ ^TB-[0-9]{6}-[A-Z0-9]{4}$ ]] || { echo "bad order id"; exit 2; }
                     phone=$(printf '%s' "${5:-}" | tr -cd '0-9')   # keep digits only: "+91 98765-43210" -> 919876543210 (the Worker drops 91/0)
                     [[ "$phone" =~ ^[0-9]{10,13}$ ]] || { echo "bad phone (pass it in double quotes, exactly as stored)"; exit 2; }
                     [[ "${6:-}" =~ ^[0-9]{1,5}$ ]] || { echo "bad amount"; exit 2; }
                     out=$(curl -sS -w '\nHTTP %{http_code}' "${auth[@]}" -H 'content-type: application/json' -d "{\"orderId\":\"$4\",\"phone\":\"$phone\",\"amount\":$6}" "$TADABOO_ORDERS_URL/game/coupons/$code/use") || exit 1
                     printf '%s\n' "$out"
                     case "${out##*HTTP }" in 2??) ;; *) exit 1 ;; esac
                     case "$out" in *'"already":true'*) echo "already used on this order: nothing changed" ;; esac ;;
            release) if [ -n "${4:-}" ]; then
                       [[ "$4" =~ ^TB-[0-9]{6}-[A-Z0-9]{4}$ ]] || { echo "bad order id"; exit 2; }
                       curl -sS --fail-with-body "${auth[@]}" -H 'content-type: application/json' -d "{\"orderId\":\"$4\"}" "$TADABOO_ORDERS_URL/game/coupons/$code/release"
                     else curl -sS --fail-with-body "${auth[@]}" -X POST "$TADABOO_ORDERS_URL/game/coupons/$code/release"; fi; echo ;;
            *) echo "coupon use|release"; exit 2 ;;
          esac ;;
  game)   [ "${2:-}" = stats ] || { echo "game stats"; exit 2; }
          curl -sS --fail-with-body "${auth[@]}" "$TADABOO_ORDERS_URL/game/stats"; echo ;;
  views)  [[ "${2:-30}" =~ ^[0-9]{1,3}$ ]] || { echo "bad days"; exit 2; }
          curl -fsS "${auth[@]}" "$TADABOO_ORDERS_URL/views?days=${2:-30}" ;;
  *) sed -n 2,14p "$0"; exit 2 ;;
esac
