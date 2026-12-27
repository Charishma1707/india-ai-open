# Tomato — dispatch & live-tracking backend

Food is ready → the nearest free rider gets an offer within seconds → the customer watches the rider move with a live ETA.
Node.js (TypeScript, run natively by Node ≥ 22.18) · Fastify · PostgreSQL · Redis (GEO, pub/sub, BullMQ queue).

- **Live demo console (Vercel):** https://tomato-live-amber.vercel.app: runs one order end to end against the live API (map, live ETA ticket, support). Same app on Netlify: https://tomato-live-dispatch-483f.netlify.app
- **Live deployment (AWS, ap-south-1):** https://43-204-170-29.sslip.io (plain HTTP: http://43.204.170.29)
- OpenAPI docs: **`/docs`** (JSON at `/docs/json`): https://43-204-170-29.sslip.io/docs
- Health: `/health`
- Design, data model and trade-offs: **[ARCHITECTURE.md](ARCHITECTURE.md)**

## Test logins

On the live deployment, every demo account uses the password **`tomato-demo-2026`** (`POST /api/auth/login` with `{"email", "password"}` returns a JWT):

| Role | Email |
|---|---|
| customer | `customer@tomato.test` |
| restaurant | `restaurant@tomato.test` |
| rider | `rider@tomato.test` |
| admin | `admin@tomato.test` (sees `/api/admin/stats` and `/api/admin/delays`) |

The accounts are created at boot when `DEMO_PASSWORD` is set. You can also skip logging in: `POST /api/eval/actors` returns ready-made tokens for any number of riders, restaurants and customers. In the Swagger UI at `/docs`, paste a token into **Authorize**.

## Try it in one command

```bash
bash scripts/walkthrough.sh            # against the live deployment; pass a base URL to use another
```
This runs one order through the real API with curl (needs `curl`, `openssl` and `node`). The steps are:
1. Create actors through the eval hook.
2. Place an order, then repeat it with the same `Idempotency-Key`. The repeat returns the same order (200).
3. Get refused (`PAYMENT_REQUIRED`) when accepting before payment.
4. Send a signed webhook (200), replay it (409) and send a forged one (401).
5. Accept the order and mark it ready.
6. Dispatch to the nearest rider, who accepts the offer.
7. A rider ping arrives on the customer's SSE stream.
8. The AI support answer comes from the order's real data.


| Requirement | Status | Where |
|---|---|---|
| M1 Auth and roles, validation, one error format | Done | `src/lib/auth.ts`, `src/lib/errors.ts`, JSON Schema on every route |
| M2 Order state machine, idempotent creation | Done | `src/modules/orders/` |
| M3 Rider locations in Redis GEO, offline after 60 s | Done | `src/modules/riders/location.ts`, sweeper |
| M4 Dispatch: nearest rider, 30 s accept window, no double assignment, capacity | Done | `src/modules/dispatch/` |
| M5 Live tracking over SSE with updating ETA | Done | `src/modules/tracking/` |
| M6 Signed payment webhook, idempotent, accept only after payment | Done | `src/modules/payments/` |
| M7 AI support from real order data via tool calls, delay classification | Done | `src/modules/support/` (rule-based agent live; Claude path needs `ANTHROPIC_API_KEY`) |
| G1 Integration tests for dispatch races | Done | `test/dispatch.test.ts` (+ 4 more test files) |
| G2 Simulator: 200 orders, 100 moving riders | Done | `scripts/simulate.ts` |
| Bonus: batching 2 orders on one route | Done | `src/modules/dispatch/service.ts` |
| Bonus: surge-aware assignment | Done | `GET /api/surge`, dispatch ranking |
| Bonus: rate limiting | Done | `src/app.ts` (Redis-backed) |
| OpenAPI at `/docs` | Done | `@fastify/swagger` |
| Live deployment | Done | AWS EC2 (API) + Netlify (demo console) |
| Not done | | trip history storage, real road routing for ETA, multi-host deployment (see ARCHITECTURE.md trade-offs) |

## Architecture

One deployable, clear modules. The same image runs as `ROLE=all` (default), `ROLE=api` or `ROLE=worker` (`npm run worker`), so API and dispatch scale independently.

```
             ┌──────────── HTTP API (Fastify) ────────────┐
 customer ──►│ orders · payments webhook · support (AI)   │──► Postgres  (orders, offers, events, payment_events)
 restaurant ►│ status transitions                         │
 rider ─────►│ location pings ──► Redis GEO + hash (no SQL)│──► Redis
             │ offers / accept                             │
             │ SSE gateway /api/orders/:id/track ◄─ pub/sub│
             └───────────────┬─────────────────────────────┘
                             │ enqueue (never dispatch inside the request)
                     BullMQ "dispatch" queue (Redis)
                             │
             ┌───────────────▼──────────── worker ─────────┐
             │ dispatchOrder → offer nearest rider (30 s)  │
             │ expireOffer   → re-dispatch to next rider   │
             │ sweeper (leader-locked, every 5 s):         │
             │   riders silent 60 s → offline              │
             │   overdue offers / stuck READY orders       │
             └─────────────────────────────────────────────┘
```

| Module | Path |
|---|---|
| Auth (JWT, roles), error format | `src/lib/auth.ts`, `src/lib/errors.ts`, `src/app.ts` |
| Order state machine + idempotency | `src/modules/orders/state.ts`, `service.ts` |
| Payments webhook (HMAC) + mock provider | `src/modules/payments/` |
| Location store (Redis GEO, Lua) | `src/modules/riders/location.ts` |
| Dispatch (offers, accept, expiry, batching, surge) | `src/modules/dispatch/` |
| Realtime tracking (SSE) + ETA | `src/modules/tracking/` |
| AI support + delay classifier | `src/modules/support/` |
| Test hooks | `src/modules/eval/routes.ts` |

## API

All errors: `{"error": {"code": "INVALID_TRANSITION", "message": "...", "details": ...}, "request_id": "..."}`.
Auth: `Authorization: Bearer <jwt>`; roles `customer`, `restaurant`, `rider`, `admin`.

| Method | Path | Who | Notes |
|---|---|---|---|
| POST | `/api/auth/register`, `/api/auth/login` | public | JWT issuance |
| POST | `/api/orders` | customer | **`Idempotency-Key` required.** Body `{restaurant_id, items:[{name, quantity, price}], dropoff?:{lat,lng}}`. 201 new, 200 replay (`Idempotent-Replayed: true`), 422 key reused with a different body |
| GET | `/api/orders/:id` | parties | order + `tracking` (rider position, `eta_seconds`, `eta_at`, phase) + `timeline` |
| POST | `/api/orders/:id/status` | see below | `{status, reason?}` |
| GET | `/api/orders/:id/track` | parties | **SSE** live tracking (below) |
| POST | `/api/payments/webhook` | provider | signed webhook |
| POST | `/api/payments/mock/checkout` | customer | mock provider: sends itself a signed webhook |
| POST | `/api/riders/:id/location` | that rider | `{lat, lng, speed_kmh?, heading?}` → 202 |
| GET | `/api/riders/:id/offers` | that rider | `{"offers":[{"offer_id","order_id","expires_at",...}]}` |
| POST | `/api/riders/:id/offers/:offerId/accept` | that rider | 200 / 409 `OFFER_EXPIRED` / `ORDER_NOT_AVAILABLE` / `RIDER_AT_CAPACITY` |
| POST | `/api/riders/:id/offers/:offerId/reject` | that rider | immediately re-dispatches |
| GET | `/api/riders/:id/offers/stream` | that rider | SSE push of offers |
| GET | `/api/riders/:id` | that rider | online/offline, load, capacity |
| POST | `/api/support/ask` | customer/admin | `{question, order_id?}` |
| GET | `/api/admin/delays` | admin | delay reasons for active orders (ops) |
| GET | `/api/admin/stats` | admin | counters + invariants (double assignment, over-capacity) |
| GET | `/api/surge?lat&lng` | any | surge factor |
| POST | `/api/eval/actors` | test hook | only when `EVAL_HOOKS_ENABLED=true` |

### Order state machine

```
PLACED ──(restaurant, only after payment.succeeded)──► ACCEPTED ──(restaurant)──► READY ──(assigned rider)──► PICKED_UP ──(assigned rider)──► DELIVERED
  │ customer / restaurant / admin                         │ restaurant / admin        │ admin only
  └──────────────► CANCELLED ◄────────────────────────────┴───────────────────────────┘
```
Anything else → `409 INVALID_TRANSITION` (with `allowed` next states); wrong role → 403; accept before payment → `409 PAYMENT_REQUIRED`. Transitions run under `SELECT … FOR UPDATE` plus `UPDATE … WHERE status = <expected>`, so two concurrent transitions from the same state can't both succeed. `READY` enqueues dispatch; `DELIVERED`/`CANCELLED` release the rider's capacity.

### Live tracking (SSE)

`GET /api/orders/:id/track` with `Authorization: Bearer …` or `?token=…` (EventSource can't set headers).

| event | data |
|---|---|
| `snapshot` | full order view on connect |
| `status` | `{order_id, from, status, at}` |
| `assigned` | `{rider_id, rider_location, eta_seconds, eta_at, phase}` |
| `location` | `{rider_id, lat, lng, speed_kmh, eta_seconds, eta_at, phase, remaining_distance_m}` on every ping (~5 s) |
| `eta` | recomputed every 15 s and after status changes |
| `payment`, `dispatch`, `rider_offline` | informational |

The stream closes after `DELIVERED`/`CANCELLED`. ETA = great-circle distance × road factor (1.3) ÷ speed, where speed is the rider's own smoothed speed when it's plausible (5–60 km/h; else 20 km/h), plus fixed handover and prep allowances per phase (`src/modules/tracking/eta.ts`). Before pickup the ETA covers rider→restaurant→customer; after pickup it covers rider→customer.

## How double assignment is prevented

Defence in depth, all in Postgres, which is the single source of truth for assignment:

1. **One live offer per order.** Partial unique index `offers_one_pending_per_order (order_id) WHERE status='PENDING'`. Dispatch also holds the order row lock (`FOR UPDATE`) while it checks and inserts, so any number of parallel workers or duplicate jobs produce one offer. (Test: 25 parallel `dispatchOrder` calls → 1 offer.)
2. **Capacity is reserved at offer time.** Under the rider row lock, a rider is offered only if `active_orders + live_offers < capacity`. Rider rows are locked with `SKIP LOCKED`, so dispatch never waits on or deadlocks with another transaction; it just tries the next-nearest rider.
3. **Accept is one transaction** with locks in a fixed global order (order row → rider row → offer row; every other writer uses the same order, so no deadlocks). Under the locks it re-checks: offer `PENDING` and `expires_at > now()` (database clock), order `READY` with no rider, rider below capacity. The writes are conditional anyway: `UPDATE orders SET rider_id … WHERE rider_id IS NULL AND status='READY'` and `UPDATE riders SET active_orders = active_orders + 1 WHERE active_orders < capacity`. If either affects 0 rows, the whole transaction rolls back.
4. **Constraints as the last line of defence:** unique `offers_one_accepted_per_order`, and `CHECK (active_orders <= capacity)` on riders.
5. Repeat accepts of the same offer by the same rider are idempotent (200, `idempotent: true`). Another rider's offer → 404; acting as another rider → 403.

## What happens when a rider accepts after the timeout

Expiry is decided by the **database clock**, not by whether a job has run. An accept with `expires_at <= now()` is refused with `409 OFFER_EXPIRED` even if the expiry job hasn't fired yet. In that case the accept itself marks the offer `EXPIRED` and re-dispatches. Normally the delayed BullMQ `expire` job (TTL + 250 ms) has already flipped the offer `PENDING → EXPIRED` under the order lock and enqueued a new dispatch, which skips riders who already let this order expire (unless nobody else is left). The sweeper is a backstop that doesn't depend on delayed jobs: every 5 s it expires overdue offers and revives `READY` orders with no live offer. Expiry and accept both take the order lock, and both re-check `status = 'PENDING'`, so whichever commits first wins. A late accept can never resurrect an offer that was already given to someone else.

## How location writes scale

- **No SQL per ping.** One ping = **one Redis round trip**: a Lua script (`riderPing`) does throttle check → `GEOADD riders:geo` → `ZADD riders:lastseen` → `HSET rider:{id}:loc` (with smoothed speed) → `SMEMBERS rider:{id}:orders`, atomically.
- 50k orders/day with riders pinging every 5 s is about 2k writes/s for 10k online riders. A single Redis node does well over 100k ops/s, and the API tier is stateless, so it scales horizontally.
- Nearest-rider query: `GEOSEARCH … BYRADIUS … ASC COUNT 50` (geohash sorted set, O(N + log M) over the cells touched), then `ZMSCORE` on `lastseen` to drop riders silent for more than 60 s.
- Offline detection: a leader-locked sweeper removes riders with `lastseen < now − 60 s` from the GEO set, expires their live offers and notifies trackers (`rider_offline`).
- Location fan-out to customers uses a per-order Redis hash (pickup/drop), so pings never touch Postgres. Redis pub/sub carries it to whichever API instance holds the SSE connection.
- Next steps at larger scale: shard the GEO set per city/zone (`riders:geo:{city}`, cluster hash tags), sample positions to a time-series store asynchronously for history, and put ingestion behind a dedicated endpoint pool.

## Payments

`X-Signature: t=<unix>,v1=<hex HMAC-SHA256(WEBHOOK_SECRET, "<t>.<raw body>")>` is verified over the **raw bytes** with a constant-time compare.
- Forged, tampered or malformed signatures → `401 INVALID_SIGNATURE`; timestamp more than 300 s off → `401 SIGNATURE_EXPIRED` (stops captured requests being replayed later).
- The event id goes into `payment_events` (primary key) **in the same transaction** as the order update. A replayed event id → `409 DUPLICATE_EVENT`, nothing re-applied. Rejected attempts roll back and don't burn the id.
- `amount` must equal the order total → otherwise `422 AMOUNT_MISMATCH`.
- `payment.succeeded` sets `payment_status = PAID`. Only then can the restaurant move the order to `ACCEPTED`. `payment.failed` is supported too.

## AI support

`POST /api/support/ask {"question": "where is my order?", "order_id"?}`
- With `ANTHROPIC_API_KEY` set, Claude (`claude-opus-5-5`, low effort, server-side refusal fallback) runs a tool-use loop over `list_my_orders`, `get_order_status`, `get_order_timeline` and `get_delay_analysis`. Every tool is scoped to the caller's own orders.
- **No invented status:** the endpoint always fetches the facts itself first. Any LLM answer that claims a status the data doesn't show (for example "delivered" while the order is `PICKED_UP`) is discarded and replaced by a grounded template (`mode: "rules_fallback"`). Without an API key a deterministic agent calls the same tools (`mode: "rules"`). The response always includes the `facts`, the `delay` analysis and the `tool_calls` it used.
- **Delay classification for ops** (`GET /api/admin/delays`) is rule-based over real data: `PAYMENT_PENDING`, `PAYMENT_FAILED`, `RESTAURANT_SLOW_TO_ACCEPT`, `KITCHEN_PREP_DELAY`, `NO_RIDER_AVAILABLE`, `RIDER_OFFER_TIMEOUTS`, `HIGH_DEMAND`, `RIDER_FAR_FROM_PICKUP`, `RIDER_OFFLINE`, `RIDER_STATIONARY`, `LONG_DISTANCE`, `ON_TIME`. Each reason comes with evidence, plus `is_late` / `minutes_late` against `promised_at`.

## Bonus features

- **Batching:** a rider already assigned (not yet picked up) at a pickup within 600 m, whose drop is within 2.5 km of the new drop, gets a strong ranking bonus, so two orders ride one route (capacity 2). The offer carries `batched_with`.
- **Surge-aware assignment:** surge = unassigned READY orders ÷ free riders within 3 km. Above 1.5 the search starts one radius ring wider, the batching drop radius widens ×1.5, and offers carry `surge_multiplier` (rider incentive). Exposed at `GET /api/surge`.
- **Rate limiting:** Redis-backed, keyed per authenticated user (falls back to IP): 3000/min overall, 600/min for location pings, 60/min for AI support. The webhook and eval hooks are exempt.

## Run locally

```bash
npm ci
docker compose up -d postgres redis          # or point DATABASE_URL / REDIS_URL at any Postgres 13+ / Redis 6.2+
cp .env.example .env
npm start                                    # http://localhost:3000/docs
```

Environment variables (see `.env.example`, `src/config.ts`): `DATABASE_URL`, `REDIS_URL`, `PGSSL`, `JWT_SECRET`, `WEBHOOK_SECRET` (`whsec_aiopen_r2_test` for the graders), `EVAL_HOOKS_ENABLED`, `ROLE`, `ANTHROPIC_API_KEY` (optional), `OFFER_TTL_MS` (30000), `RIDER_OFFLINE_AFTER_MS` (60000), `DISPATCH_RADII_KM` (`3,6,10,20`).

## Tests

```bash
npm test
```
These are integration tests against real Postgres and Redis. Each file boots the app and the dispatch worker in-process.
- `dispatch.test.ts` (G1 races): nearest rider wins; 25 parallel dispatches → 1 offer; DB rejects a 2nd live offer; 15 concurrent accepts → assigned once; offer theft/impersonation; late accept → `OFFER_EXPIRED` and the order moves to the next rider; capacity 2 never exceeded; **storm**: 30 riders × capacity 2 race for 60 orders with double-accepts → zero double assignment, zero over-capacity.
- `orders.test.ts`: auth, validation, idempotency (sequential and 20 concurrent), every illegal transition and role check, cancellation rules, docs.
- `payments.test.ts`: valid, replayed (sequential and 10 concurrent), forged, tampered, stale, malformed, amount mismatch, mock provider.
- `tracking.test.ts`: SSE snapshot → assigned → location events with a falling ETA → status → stream closes on delivery; offline after silence; validation.
- `support.test.ts`: grounded answers, the delay reason path, cross-customer isolation, the grounding guard.

## Simulator (G2)

```bash
npm run simulate -- --base http://localhost:3000 --riders 100 --orders 200
```
Creates 100 riders, 20 restaurants and 200 customers through the eval hook. Riders move and ping every 5 s, poll offers, ignore about 10% of them (exercising the timeout path), ride to the restaurant, pick up (batched orders together) and deliver. Orders are placed, paid by signed webhook, accepted and readied over 60 s. At the end it prints throughput, assignment latency p50/p95, accept outcomes, and the server-side invariants from `/api/admin/stats`. It exits non-zero on any double assignment or over-capacity.

**Latest run against the live deployment** (`--riders 100 --orders 300 --spawn-seconds 120`, the graders' scale): 300/300 orders created, paid, assigned, picked up and delivered; 0 double assignments, 0 riders over capacity, 0 errors; server-side invariants all 0. Assignment latency p50 0.8 s. The p95 (37 s) comes from the 33 offers the simulator deliberately ignored, which wait out the 30 s timeout and then move to the next rider.

## Deploy

### Frontend (Netlify)

`frontend/` is a static demo console (HTML/CSS/JS, Leaflet + OpenStreetMap, no build step). It creates demo actors through the eval hook at a random spot in Bengaluru, then walks one order through every step with the real API: signed-webhook payment, dispatch to the nearest rider, offer acceptance, simulated riding with location pings, and the SSE stream driving the map and ETA. Point it at another backend with `?api=https://host`. Deploy: Vercel project `tomato-live` with Root Directory `frontend` and no build step (live at https://tomato-live-amber.vercel.app), or Netlify: `cd frontend && npx netlify-cli deploy --prod --dir .`

### AWS (live)

`deploy/aws-deploy.sh` runs a single EC2 host (Ubuntu 24.04, `t3.small`, Mumbai) with `deploy/compose.prod.yml`: Postgres 16, Redis 7 (`noeviction`, AOF), the app (API + SSE + dispatch worker) and Caddy. Caddy serves HTTPS with a Let's Encrypt certificate for `<elastic-ip>.sslip.io` and also plain HTTP. The script:

1. generates the secrets once and keeps them in the git-ignored `deploy/.aws-state.env`;
2. uploads the source tarball to a private S3 bucket and hands the instance a presigned URL;
3. creates a security group (80/443 open; Postgres and the test Redis reachable only from the operator IP), an Elastic IP and the instance.

The instance polls that URL every 30 s and rebuilds when the tarball changes, so re-running `bash deploy/aws-deploy.sh` is the redeploy. Grader settings are baked in: `WEBHOOK_SECRET=whsec_aiopen_r2_test`, `EVAL_HOOKS_ENABLED=true`. Set `ANTHROPIC_API_KEY` in the host's secrets to switch `/api/support/ask` from the rule-based agent to Claude.

### Render (alternative)

`render.yaml` is a Render Blueprint: one Docker web service (API + SSE + worker), Postgres and Key Value (Redis, `noeviction`). It sets `WEBHOOK_SECRET=whsec_aiopen_r2_test` and `EVAL_HOOKS_ENABLED=true` for the graders. Add instances to scale out: the queue is shared and the sweeper is leader-elected through a Redis lock.

## AI usage log

Built with **Claude Code** (Anthropic's coding agent, model Claude Opus 5.5) as a pair programmer.

| Phase | What the AI was asked for | What was checked or changed |
|---|---|---|
| Design | Module layout, Postgres vs Redis split, how to make assignment race-safe (row locks + partial unique indexes + CHECK constraints) | Chose Postgres as the single source of truth for assignment; Redis only for candidates, queue and pub/sub |
| Backend | Fastify routes, state machine, dispatch worker (BullMQ), Lua ping script, SSE gateway, webhook verification | Read through each module; `npm run typecheck` |
| Tests | Integration tests for dispatch races, idempotency, webhook forgery and replay, SSE, support grounding | Ran them against real Postgres and Redis; rewrote the "25 parallel dispatches" test when it was timing-sensitive |
| AI support | Tool-calling agent over the caller's own orders, plus a guard that discards answers naming a status the data doesn't show | Tested that a wrong status is never returned; rule-based fallback works without an API key |
| Simulator | 100 riders / 200–300 orders load script with invariant checks | Ran it against the live deployment; added retries for network drops |
| Deployment | Dockerfile, docker compose, Caddy (HTTPS), AWS EC2 bootstrap script | Fixed a startup crash (`unknown keyword: example` in the JSON schema validator) found on first deploy |
| Frontend | Static demo console (Leaflet map, live ETA) on Netlify | Ran full orders through it against the live API; fixed map framing and tile provider |

Prompts were in plain English, task by task ("build what's left", "deploy on AWS with Docker", "run the simulator"). Nothing in the repo was generated without being run.
