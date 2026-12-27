#!/usr/bin/env bash
# One order end to end against a running deployment, with curl.
# Usage: bash scripts/walkthrough.sh [base-url]   (default: the live AWS deployment)
# Needs: curl, openssl, node (only to read JSON).
set -euo pipefail
B="${1:-https://43-204-170-29.sslip.io}"
SECRET="${WEBHOOK_SECRET:-whsec_aiopen_r2_test}"
j() { node -e "const o=JSON.parse(require('fs').readFileSync(0,'utf8'));console.log($1)"; }
step() { printf '\n== %s\n' "$*"; }

step "1. Create one customer, restaurant and rider through the eval hook"
# A random spot around Bengaluru, so riders left online by other runs aren't nearer than ours.
NEAR=$(node -e 'console.log(JSON.stringify({lat:12.97+(Math.random()-0.5)*0.4,lng:77.59+(Math.random()-0.5)*0.4}))')
A=$(curl -s -X POST "$B/api/eval/actors" -H 'content-type: application/json' \
  -d "{\"riders\":1,\"restaurants\":1,\"customers\":1,\"near\":$NEAR,\"rider_capacity\":2,\"seed_locations\":true}")
CT=$(echo "$A" | j 'o.customers[0].token')
RT=$(echo "$A" | j 'o.restaurants[0].token'); RID=$(echo "$A" | j 'o.restaurants[0].id')
DT=$(echo "$A" | j 'o.riders[0].token');      DID=$(echo "$A" | j 'o.riders[0].id')
echo "rider $DID, restaurant $RID"

step "2. Place an order (Idempotency-Key), then repeat it: same order, 200"
KEY="walkthrough-$(date +%s)"
ORDER_BODY="{\"restaurant_id\":\"$RID\",\"items\":[{\"name\":\"Dosa\",\"quantity\":2,\"price\":120}]}"
place() { curl -s -w '\n%{http_code}' -X POST "$B/api/orders" -H "authorization: Bearer $CT" \
  -H "Idempotency-Key: $KEY" -H 'content-type: application/json' -d "$ORDER_BODY"; }
R=$(place); O=$(echo "$R" | head -n1); echo "first: HTTP $(echo "$R" | tail -n1)"
echo "repeat: HTTP $(place | tail -n1)"
OID=$(echo "$O" | j 'o.id'); TOT=$(echo "$O" | j 'o.total'); echo "order $OID, total $TOT"

step "3. Restaurant tries to accept before payment: 409 PAYMENT_REQUIRED"
curl -s -X POST "$B/api/orders/$OID/status" -H "authorization: Bearer $RT" \
  -H 'content-type: application/json' -d '{"status":"ACCEPTED"}' | j 'o.error.code'

step "4. Signed payment webhook: valid 200, replay 409, forged 401"
BODY="{\"id\":\"evt_$OID\",\"type\":\"payment.succeeded\",\"data\":{\"order_id\":\"$OID\",\"amount\":$TOT}}"
T=$(date +%s); SIG=$(printf '%s' "$T.$BODY" | openssl dgst -sha256 -hmac "$SECRET" | sed 's/.* //')
hook() { curl -s -o /dev/null -w '%{http_code}' -X POST "$B/api/payments/webhook" \
  -H "X-Signature: t=$T,v1=$1" -H 'content-type: application/json' --data-binary "$BODY"; }
echo "valid: $(hook "$SIG")  replay: $(hook "$SIG")  forged: $(hook deadbeef)"

step "5. Restaurant: ACCEPTED, then READY (READY queues dispatch)"
for s in ACCEPTED READY; do
  echo "$s: HTTP $(curl -s -o /dev/null -w '%{http_code}' -X POST "$B/api/orders/$OID/status" \
    -H "authorization: Bearer $RT" -H 'content-type: application/json' -d "{\"status\":\"$s\"}")"
done

step "6. The nearest rider gets an offer and accepts it"
OFID=""
for _ in $(seq 1 20); do
  OFID=$(curl -s "$B/api/riders/$DID/offers" -H "authorization: Bearer $DT" | j 'o.offers[0]?.offer_id ?? ""')
  [ -n "$OFID" ] && break; sleep 1
done
if [ -z "$OFID" ]; then
  echo "no offer for our rider after 20 s; order is now: $(curl -s "$B/api/orders/$OID" -H "authorization: Bearer $CT" | j '`${o.status}, rider ${o.rider_id}`')"
  exit 1
fi
echo "offer $OFID"
echo "accept: HTTP $(curl -s -o /dev/null -w '%{http_code}' -X POST "$B/api/riders/$DID/offers/$OFID/accept" -H "authorization: Bearer $DT")"

step "7. Customer opens the SSE stream; the rider pings and a location event arrives"
# about 30 m from where the rider was seeded, so the computed speed stays realistic
LAT=$(echo "$A" | j 'o.riders[0].location.lat + 0.0002'); LNG=$(echo "$A" | j 'o.riders[0].location.lng + 0.0002')
SSE=$(mktemp)
timeout 6 curl -sN "$B/api/orders/$OID/track?token=$CT" > "$SSE" &
sleep 2
curl -s -o /dev/null -w 'ping: HTTP %{http_code}\n' -X POST "$B/api/riders/$DID/location" \
  -H "authorization: Bearer $DT" -H 'content-type: application/json' -d "{\"lat\":$LAT,\"lng\":$LNG}"
wait || true
grep -E '^event:' "$SSE" | sort | uniq -c
grep -A1 '^event: location' "$SSE" | grep '^data:' | head -1 | cut -c1-200
rm -f "$SSE"

step "8. AI support answers from the order's real data"
curl -s -X POST "$B/api/support/ask" -H "authorization: Bearer $CT" -H 'content-type: application/json' \
  -d "{\"question\":\"where is my order?\",\"order_id\":\"$OID\"}" | j 'o.answer'
