# Architecture

Tomato Live is one deployable Node.js service with clear modules. The same image runs the HTTP API, the SSE gateway and the dispatch worker (`ROLE=all`), or only one of them (`ROLE=api`, `ROLE=worker`). That lets the API and dispatch scale apart. PostgreSQL is the source of truth for orders, offers and assignment. Redis holds everything that's fast and short-lived: rider positions, the job queue, pub/sub for live events, and rate-limit counters.

## Diagram

```mermaid
flowchart LR
  subgraph Clients
    C[Customer app]
    R[Restaurant app]
    D[Rider app<br/>ping every 5 s]
    P[Payment provider]
  end

  subgraph API["HTTP API (Fastify, stateless)"]
    O[Orders + state machine]
    W[Payments webhook<br/>HMAC verify]
    L[Location ingest]
    F[Offers / accept]
    T[SSE gateway<br/>/api/orders/:id/track]
    S[AI support<br/>tool calls]
  end

  subgraph Worker["Dispatch worker"]
    Q1[dispatchOrder]
    Q2[expireOffer]
    SW[Sweeper, leader-locked<br/>offline riders, overdue offers]
  end

  PG[(PostgreSQL<br/>orders, offers,<br/>order_events, payment_events)]
  RG[(Redis<br/>GEO set, rider hashes,<br/>BullMQ queue, pub/sub)]

  C --> O
  C --> T
  C --> S
  R --> O
  D --> L
  D --> F
  P --> W

  O --> PG
  W --> PG
  F --> PG
  S --> PG
  L -->|one Lua call per ping| RG
  O -->|READY: enqueue| RG
  RG -->|jobs| Q1
  RG -->|delayed jobs| Q2
  Q1 -->|GEOSEARCH nearest| RG
  Q1 -->|offer under row locks| PG
  Q2 --> PG
  SW --> RG
  SW --> PG
  Q1 -->|publish| RG
  L -->|publish| RG
  RG -->|subscribe| T
```

### An order's path

1. The customer creates the order with an `Idempotency-Key` (`PLACED`). A repeat with the same key and body returns the same order.
2. The payment provider calls the signed webhook. The signature is checked over the raw body, the event id is recorded in the same transaction as `payment_status = PAID`, and a replay gets `409`.
3. The restaurant moves the order to `ACCEPTED` (refused until it's paid), then to `READY`. `READY` puts a `dispatch` job on the BullMQ queue. Dispatch never runs inside the HTTP request.
4. The worker asks Redis for the nearest online riders (`GEOSEARCH`, growing radius 3 → 6 → 10 → 20 km). In one Postgres transaction it then locks the order and the best free rider and inserts one `PENDING` offer that lasts 30 s. A delayed `expire` job is scheduled.
5. The rider accepts within 30 s and is assigned, or the offer expires and the order goes to the next rider. Riders who already let this order expire are skipped.
6. Each rider ping goes to Redis and is published on the order's channel. Whichever API instance holds the customer's SSE connection forwards it with a fresh ETA.
7. `PICKED_UP` → `DELIVERED` frees the rider's capacity and closes the stream.

## Modules

| Module | Path | Owns |
|---|---|---|
| Auth | `src/lib/auth.ts`, `src/modules/auth/` | JWT (HS256), roles, password hashing (scrypt), demo accounts |
| Errors / validation | `src/lib/errors.ts`, `src/lib/schemas.ts`, `src/app.ts` | one error format, JSON Schema validation on every route |
| Orders | `src/modules/orders/` | state machine (`state.ts`), idempotent create, transitions |
| Payments | `src/modules/payments/` | signature verify, idempotent event processing, mock provider |
| Riders / location | `src/modules/riders/` | Lua ping script, GEO set, offline detection |
| Dispatch | `src/modules/dispatch/` | queue, worker, offer/accept/expire, batching, surge |
| Tracking | `src/modules/tracking/` | SSE gateway, ETA model |
| Support | `src/modules/support/` | AI agent and its tools, delay classifier |
| Admin | `src/modules/admin/` | stats, live invariants, delay report |
| Eval hooks | `src/modules/eval/` | `POST /api/eval/actors` (only when `EVAL_HOOKS_ENABLED=true`) |

## Data model

### PostgreSQL

The schema is in `src/lib/schema.sql`. It's idempotent and applied at boot under an advisory lock.

```mermaid
erDiagram
  users ||--o| riders : "is a (role = rider)"
  users ||--o{ orders : "places (customer_id)"
  users ||--o{ orders : "cooks (restaurant_id)"
  users ||--o{ orders : "delivers (rider_id)"
  orders ||--o{ offers : "is offered as"
  users ||--o{ offers : "receives (rider_id)"
  orders ||--o{ order_events : "has history"
  orders ||--o{ payment_events : "is paid by"

  users {
    uuid id PK
    text role "customer | restaurant | rider | admin"
    text name
    text email UK
    text password_hash
    float lat "restaurants / customers"
    float lng
  }
  riders {
    uuid id PK, FK
    int capacity "1-10, default 2"
    int active_orders "CHECK 0 <= active_orders <= capacity"
  }
  orders {
    uuid id PK
    uuid customer_id FK
    uuid restaurant_id FK
    uuid rider_id FK "only when READY or later (CHECK)"
    text status "PLACED ACCEPTED READY PICKED_UP DELIVERED CANCELLED"
    text payment_status "PENDING PAID FAILED"
    jsonb items
    numeric total
    float pickup_lat
    float drop_lat
    text idempotency_key "UNIQUE (customer_id, idempotency_key)"
    text request_hash "detects key reuse with a different body"
    timestamptz promised_at
    timestamptz ready_at
    timestamptz assigned_at
  }
  offers {
    uuid id PK
    uuid order_id FK
    uuid rider_id FK
    text status "PENDING ACCEPTED EXPIRED REJECTED CANCELLED"
    int distance_m
    uuid batched_with
    numeric surge
    timestamptz expires_at
  }
  order_events {
    bigint id PK
    uuid order_id FK
    text type
    text from_status
    text to_status
    jsonb data
  }
  payment_events {
    text id PK "provider event id = replay guard"
    uuid order_id
    text type
    numeric amount
    text outcome
  }
```

Constraints that carry the guarantees:

| Guarantee | Enforced by |
|---|---|
| One order per idempotency key | `UNIQUE (customer_id, idempotency_key)` plus `request_hash` |
| At most one live offer per order | partial unique index `offers (order_id) WHERE status = 'PENDING'` |
| At most one accepted offer per order | partial unique index `offers (order_id) WHERE status = 'ACCEPTED'` |
| A rider never exceeds capacity | `CHECK (active_orders <= capacity)` plus conditional `UPDATE … WHERE active_orders < capacity` |
| A rider is attached only after READY | `CHECK (rider_id IS NULL OR status IN ('READY', …))` |
| A webhook event applies once | `payment_events.id` primary key, written in the same transaction as the order |

### Redis

| Key | Type | Purpose |
|---|---|---|
| `riders:geo` | GEO (sorted set) | rider positions for nearest-rider search |
| `riders:lastseen` | sorted set (score = ms) | offline detection (silent > 60 s) |
| `rider:{id}:loc` | hash | last position, smoothed speed, heading |
| `rider:{id}:orders` | set | orders to fan a ping out to |
| `order:{id}:geo` | hash | pickup and drop points for the ETA (no SQL per ping) |
| `ch:order:{id}` | pub/sub channel | `status`, `assigned`, `location`, `eta` events for SSE |
| `ch:rider:{id}` | pub/sub channel | offers pushed to the rider's SSE stream |
| `bull:dispatch:*` | BullMQ | `dispatch` and delayed `expire` jobs |
| sweeper lock | string with TTL | only one sweeper runs across instances |

## Trade-offs

**Postgres decides assignment, Redis only suggests candidates.** Redis GEO is fast for "who is near", but it isn't transactional with the order row. So the nearest-rider list is only a candidate list. The real decision is made under Postgres row locks (order → rider → offer, always in that order, so there are no deadlocks), backed by unique indexes and CHECK constraints. The cost is one short transaction per offer and per accept, which Postgres handles easily at this volume (50k orders/day is under 1 order per second on average). Doing it all in Redis with Lua would be faster, but there'd be no single source of truth to reconcile with orders and payments.

**Capacity is reserved when an offer is made, not only when it's accepted.** A rider with capacity 2, one active order and one live offer is not offered a third. That can briefly leave capacity unused while an offer waits, but it means an accept never fails because two offers raced for the same last slot.

**`SKIP LOCKED` on rider rows.** Parallel dispatches never wait on each other. One that finds its first-choice rider locked takes the next-nearest one. The cost is a slightly less optimal match during bursts; the gain is that dispatch throughput doesn't collapse under contention.

**Offer expiry uses the database clock.** An accept is refused if `expires_at <= now()`, even if the expiry job hasn't run yet. Delayed jobs can be late, so they only drive re-dispatch; they never decide whether an accept is valid. A sweeper every 5 s is the backstop if a job is lost.

**No SQL on location pings.** A ping is one Redis Lua call (throttle, `GEOADD`, last-seen, hash, order lookup). Positions aren't stored historically. That keeps writes cheap (about 2k/s for 10k riders), but there's no trip replay. Next step: sample pings into a time-series store asynchronously.

**SSE rather than WebSocket.** Tracking is one-way (server → customer), so SSE is enough. It goes through proxies and Caddy unchanged and reconnects on its own. The browser `EventSource` can't set headers, so the token can also be passed as `?token=`.

**ETA is a simple model, not a routing engine.** Straight-line distance × 1.3 road factor ÷ the rider's smoothed speed (clamped to 5–60 km/h, else 20 km/h), plus handover and prep allowances per phase. It's sensible and updates every ping, but it doesn't know real roads or traffic. A routing API (OSRM, Google) would be the upgrade.

**AI support can't invent a status.** The endpoint loads the order facts itself before asking the model. Any answer that names a status the data doesn't show is thrown away and replaced by a template built from the facts. Without an API key a deterministic agent calls the same tools. Delay classification for ops is rule-based on purpose, so it's explainable and testable.

**One deployable, one host.** API, worker, Postgres and Redis run as containers on one EC2 instance behind Caddy. It's cheap and simple, and the code already supports splitting (`ROLE=api` / `ROLE=worker`, shared queue, leader-locked sweeper). It is a single point of failure, though. For production: managed Postgres (RDS) and Redis (ElastiCache), several API and worker instances behind a load balancer, and the GEO set sharded per city zone.

**Eval hooks on in the live deployment.** `POST /api/eval/actors` mints tokens for any role, including admin. It's needed for automated grading and is behind an env flag; a real deployment would turn it off.
