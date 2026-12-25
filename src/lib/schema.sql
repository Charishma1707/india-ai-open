-- Idempotent schema; applied on every boot under an advisory lock.
CREATE TABLE IF NOT EXISTS users (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  role          text NOT NULL CHECK (role IN ('customer','restaurant','rider','admin')),
  name          text NOT NULL,
  email         text UNIQUE,
  password_hash text,
  lat           double precision,
  lng           double precision,
  created_at    timestamptz NOT NULL DEFAULT now()
);

-- Rider capacity bookkeeping. active_orders counts assigned-but-undelivered orders.
-- The CHECK constraint is the last line of defence against over-assignment.
CREATE TABLE IF NOT EXISTS riders (
  id            uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  capacity      int  NOT NULL DEFAULT 2 CHECK (capacity BETWEEN 1 AND 10),
  active_orders int  NOT NULL DEFAULT 0,
  CONSTRAINT rider_load_within_capacity CHECK (active_orders >= 0 AND active_orders <= capacity)
);

CREATE TABLE IF NOT EXISTS orders (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id      uuid NOT NULL REFERENCES users(id),
  restaurant_id    uuid NOT NULL REFERENCES users(id),
  rider_id         uuid REFERENCES users(id),
  status           text NOT NULL DEFAULT 'PLACED'
                   CHECK (status IN ('PLACED','ACCEPTED','READY','PICKED_UP','DELIVERED','CANCELLED')),
  payment_status   text NOT NULL DEFAULT 'PENDING' CHECK (payment_status IN ('PENDING','PAID','FAILED')),
  items            jsonb NOT NULL,
  total            numeric(12,2) NOT NULL CHECK (total >= 0),
  currency         text NOT NULL DEFAULT 'INR',
  pickup_lat       double precision NOT NULL,
  pickup_lng       double precision NOT NULL,
  drop_lat         double precision NOT NULL,
  drop_lng         double precision NOT NULL,
  notes            text,
  idempotency_key  text NOT NULL,
  request_hash     text NOT NULL,
  cancel_reason    text,
  dispatch_attempts int NOT NULL DEFAULT 0,
  last_dispatch_at timestamptz,
  promised_at      timestamptz NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  paid_at          timestamptz,
  accepted_at      timestamptz,
  ready_at         timestamptz,
  assigned_at      timestamptz,
  picked_up_at     timestamptz,
  delivered_at     timestamptz,
  cancelled_at     timestamptz,
  -- Idempotent creation: one order per (customer, Idempotency-Key)
  CONSTRAINT orders_idempotency UNIQUE (customer_id, idempotency_key),
  -- A rider is only ever attached to an order that has reached READY or later
  CONSTRAINT rider_only_after_ready CHECK (rider_id IS NULL OR status IN ('READY','PICKED_UP','DELIVERED','CANCELLED'))
);
CREATE INDEX IF NOT EXISTS orders_status_idx ON orders (status) WHERE status NOT IN ('DELIVERED','CANCELLED');
CREATE INDEX IF NOT EXISTS orders_customer_idx ON orders (customer_id, created_at DESC);
CREATE INDEX IF NOT EXISTS orders_rider_idx ON orders (rider_id) WHERE rider_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS order_events (
  id          bigserial PRIMARY KEY,
  order_id    uuid NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  type        text NOT NULL,
  from_status text,
  to_status   text,
  actor_id    uuid,
  actor_role  text,
  data        jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS order_events_order_idx ON order_events (order_id, id);

CREATE TABLE IF NOT EXISTS offers (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id     uuid NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  rider_id     uuid NOT NULL REFERENCES users(id),
  status       text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','ACCEPTED','EXPIRED','REJECTED','CANCELLED')),
  distance_m   int,
  batched_with uuid,
  surge        numeric(4,2) NOT NULL DEFAULT 1.0,
  created_at   timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL,
  responded_at timestamptz
);
-- Never more than one live offer and never more than one accepted offer per order.
CREATE UNIQUE INDEX IF NOT EXISTS offers_one_pending_per_order  ON offers (order_id) WHERE status = 'PENDING';
CREATE UNIQUE INDEX IF NOT EXISTS offers_one_accepted_per_order ON offers (order_id) WHERE status = 'ACCEPTED';
CREATE INDEX IF NOT EXISTS offers_rider_pending_idx ON offers (rider_id) WHERE status = 'PENDING';
CREATE INDEX IF NOT EXISTS offers_order_idx ON offers (order_id, created_at);

CREATE TABLE IF NOT EXISTS payment_events (
  id          text PRIMARY KEY,           -- provider event id: replay/duplicate guard
  order_id    uuid,
  type        text NOT NULL,
  amount      numeric(12,2),
  outcome     text NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now()
);
