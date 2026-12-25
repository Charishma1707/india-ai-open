import { createHash } from 'node:crypto';
import { config } from '../../config.ts';
import { query, tx } from '../../lib/db.ts';
import { AppError, badRequest, conflict, forbidden, notFound } from '../../lib/errors.ts';
import { isLatLng, type LatLng } from '../../lib/geo.ts';
import { publish } from '../../lib/bus.ts';
import { keys } from '../../lib/redis.ts';
import type { Principal } from '../../lib/auth.ts';
import { TRANSITIONS, TIMESTAMP_COLUMN, isStatus, allowedNext, type Status } from './state.ts';
import { toOrderJson, type OrderRow } from './model.ts';
import { enqueueDispatch } from '../dispatch/queue.ts';
import { cacheOrderGeo, detachOrderFromRider } from '../riders/location.ts';

interface Item { name: string; item_id?: string; quantity: number; price: number }
interface OrderInput { customer_id: string; restaurant_id: string; items: Item[]; total: number; drop: LatLng | null; notes?: string }

const money = (n: number) => Math.round(n * 100) / 100;

function pickLocation(b: Record<string, any>): LatLng | null {
  for (const k of ['dropoff', 'delivery_location', 'delivery', 'drop', 'customer_location', 'location', 'address', 'destination']) {
    const v = b[k];
    if (v && typeof v === 'object') {
      const ll = { lat: Number(v.lat ?? v.latitude), lng: Number(v.lng ?? v.lon ?? v.longitude) };
      if (isLatLng(ll)) return ll;
      throw badRequest(`${k} must contain numeric lat (-90..90) and lng (-180..180)`);
    }
  }
  const lat = b.delivery_lat ?? b.drop_lat ?? b.lat;
  const lng = b.delivery_lng ?? b.drop_lng ?? b.lng;
  if (lat !== undefined || lng !== undefined) {
    const ll = { lat: Number(lat), lng: Number(lng) };
    if (!isLatLng(ll)) throw badRequest('lat/lng out of range');
    return ll;
  }
  return null;
}

/** Validates and normalises an order request. Totals are always computed server-side from items. */
export function parseOrderInput(body: unknown, p: Principal): OrderInput {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw badRequest('Body must be a JSON object');
  const b = body as Record<string, any>;
  const details: string[] = [];

  const restaurant_id = b.restaurant_id ?? b.restaurantId;
  if (typeof restaurant_id !== 'string' || !/^[0-9a-f-]{36}$/i.test(restaurant_id)) details.push('restaurant_id: required uuid');

  let customer_id = p.id;
  if (p.role === 'admin') {
    customer_id = b.customer_id;
    if (typeof customer_id !== 'string' || !/^[0-9a-f-]{36}$/i.test(customer_id)) details.push('customer_id: required uuid when an admin places an order');
  }

  const items: Item[] = [];
  if (b.items !== undefined) {
    if (!Array.isArray(b.items) || b.items.length === 0 || b.items.length > 100) details.push('items: must be a non-empty array (max 100)');
    else b.items.forEach((it: any, i: number) => {
      if (!it || typeof it !== 'object') { details.push(`items[${i}]: must be an object`); return; }
      const quantity = Number(it.quantity ?? it.qty ?? 1);
      const price = Number(it.price ?? it.unit_price ?? it.amount);
      const name = String(it.name ?? it.title ?? it.item_id ?? it.id ?? `item-${i + 1}`).slice(0, 200);
      if (!Number.isInteger(quantity) || quantity < 1 || quantity > 100) details.push(`items[${i}].quantity: integer 1..100`);
      if (!Number.isFinite(price) || price < 0 || price > 100000) details.push(`items[${i}].price: number 0..100000`);
      items.push({ name, ...(it.item_id || it.id ? { item_id: String(it.item_id ?? it.id) } : {}), quantity, price: money(price) });
    });
  }
  let total: number;
  if (items.length) total = money(items.reduce((s, it) => s + it.price * it.quantity, 0));
  else {
    total = Number(b.total ?? b.amount);
    if (!Number.isFinite(total) || total < 0) details.push('items (with price) or total is required');
    else items.push({ name: 'order', quantity: 1, price: money(total) });
  }

  let drop: LatLng | null = null;
  try { drop = pickLocation(b); } catch (e: any) { details.push(e.message); }
  const notes = typeof b.notes === 'string' ? b.notes.slice(0, 500) : undefined;
  if (details.length) throw badRequest('Invalid order request', details);
  return { customer_id, restaurant_id, items, total: money(total), drop, notes };
}

export async function createOrder(p: Principal, idemKey: string | undefined, body: unknown): Promise<{ order: OrderRow; replayed: boolean }> {
  if (p.role !== 'customer' && p.role !== 'admin') throw forbidden('Only customers can place orders');
  if (!idemKey || !idemKey.trim()) throw badRequest('Idempotency-Key header is required');
  if (idemKey.length > 255) throw badRequest('Idempotency-Key must be at most 255 characters');
  const input = parseOrderInput(body, p);
  const hash = createHash('sha256').update(JSON.stringify(input)).digest('hex');

  // Fast path: key already used (covers sequential retries without touching anything else).
  const existing = await findByKey(input.customer_id, idemKey);
  if (existing) return replay(existing, hash);

  const [rest] = await query<{ lat: number; lng: number }>(`SELECT lat, lng FROM users WHERE id = $1 AND role = 'restaurant'`, [input.restaurant_id]);
  if (!rest) throw notFound('Restaurant');
  if (rest.lat == null || rest.lng == null) throw badRequest('Restaurant has no location configured');
  let drop = input.drop;
  if (!drop) {
    const [cust] = await query<{ lat: number | null; lng: number | null }>(`SELECT lat, lng FROM users WHERE id = $1 AND role = 'customer'`, [input.customer_id]);
    if (!cust) throw notFound('Customer');
    if (cust.lat == null || cust.lng == null) throw badRequest('dropoff {lat,lng} is required (customer has no saved location)');
    drop = { lat: cust.lat, lng: cust.lng };
  }

  // Concurrent duplicates race on the UNIQUE (customer_id, idempotency_key) constraint: exactly one insert wins.
  const promised = new Date(Date.now() + config.promiseMinutes * 60_000);
  const inserted = await tx(async (c) => {
    const r = await c.query<OrderRow>(
      `INSERT INTO orders (customer_id, restaurant_id, items, total, pickup_lat, pickup_lng, drop_lat, drop_lng, notes, idempotency_key, request_hash, promised_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
       ON CONFLICT (customer_id, idempotency_key) DO NOTHING RETURNING *`,
      [input.customer_id, input.restaurant_id, JSON.stringify(input.items), input.total, rest.lat, rest.lng, drop.lat, drop.lng, input.notes ?? null, idemKey, hash, promised],
    );
    const o = r.rows[0];
    if (o) {
      await c.query(`INSERT INTO order_events (order_id, type, to_status, actor_id, actor_role, data) VALUES ($1,'created','PLACED',$2,$3,$4)`,
        [o.id, p.id, p.role, JSON.stringify({ total: o.total })]);
    }
    return o;
  });
  if (inserted) return { order: inserted, replayed: false };
  const winner = await findByKey(input.customer_id, idemKey);
  if (!winner) throw new AppError(500, 'INTERNAL', 'Idempotency race could not be resolved');
  return replay(winner, hash);
}

async function findByKey(customerId: string, key: string) {
  const [o] = await query<OrderRow>('SELECT * FROM orders WHERE customer_id = $1 AND idempotency_key = $2', [customerId, key]);
  return o;
}

function replay(o: OrderRow, hash: string) {
  if (o.request_hash !== hash) {
    throw new AppError(422, 'IDEMPOTENCY_KEY_REUSED', 'This Idempotency-Key was already used with a different request body', { order_id: o.id });
  }
  return { order: o, replayed: true };
}

/**
 * Applies one state transition under a row lock. The WHERE-clause re-check plus the lock
 * means two concurrent transitions can never both succeed from the same state.
 */
export async function transitionOrder(orderId: string, rawTo: unknown, p: Principal, reason?: string): Promise<OrderRow> {
  const to = typeof rawTo === 'string' ? rawTo.trim().toUpperCase().replace(/[\s-]+/g, '_') : rawTo;
  if (!isStatus(to)) throw badRequest(`status must be one of PLACED, ACCEPTED, READY, PICKED_UP, DELIVERED, CANCELLED`);
  if (!/^[0-9a-f-]{36}$/i.test(orderId)) throw notFound('Order');

  const { order, from } = await tx(async (c) => {
    const { rows: [o] } = await c.query<OrderRow>('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [orderId]);
    if (!o) throw notFound('Order');
    // Party check
    const party = p.role === 'admin'
      || (p.role === 'customer' && o.customer_id === p.id)
      || (p.role === 'restaurant' && o.restaurant_id === p.id)
      || (p.role === 'rider' && o.rider_id === p.id);
    if (!party) {
      if (p.role === 'customer') throw notFound('Order');
      throw forbidden(p.role === 'rider' ? 'This order is not assigned to you' : 'You are not a party to this order');
    }
    const from = o.status as Status;
    const roles = TRANSITIONS[from][to];
    if (!roles) {
      throw conflict('INVALID_TRANSITION', `Cannot move order from ${from} to ${to}`, { from, to, allowed: allowedNext(from) });
    }
    if (!roles.includes(p.role)) throw forbidden(`Role ${p.role} cannot move an order from ${from} to ${to}`);

    if (to === 'ACCEPTED' && o.payment_status !== 'PAID') {
      throw conflict('PAYMENT_REQUIRED', 'Order cannot be accepted until payment has succeeded', { payment_status: o.payment_status });
    }
    if ((to === 'PICKED_UP' || to === 'DELIVERED') && !o.rider_id) {
      throw conflict('NO_RIDER_ASSIGNED', 'No rider has accepted this order yet');
    }

    const col = TIMESTAMP_COLUMN[to]!;
    const { rows: [updated] } = await c.query<OrderRow>(
      `UPDATE orders SET status = $2, ${col} = now(), updated_at = now(),
         cancel_reason = CASE WHEN $2 = 'CANCELLED' THEN $4 ELSE cancel_reason END
       WHERE id = $1 AND status = $3 RETURNING *`,
      [orderId, to, from, reason ?? null],
    );
    await c.query(
      `INSERT INTO order_events (order_id, type, from_status, to_status, actor_id, actor_role, data) VALUES ($1,'status',$2,$3,$4,$5,$6)`,
      [orderId, from, to, p.id, p.role, JSON.stringify(reason ? { reason } : {})],
    );
    // Release rider capacity when the order leaves the rider's hands.
    if ((to === 'DELIVERED' || to === 'CANCELLED') && o.rider_id) {
      await c.query('UPDATE riders SET active_orders = active_orders - 1 WHERE id = $1 AND active_orders > 0', [o.rider_id]);
    }
    if (to === 'CANCELLED') {
      await c.query(`UPDATE offers SET status = 'CANCELLED', responded_at = now() WHERE order_id = $1 AND status = 'PENDING'`, [orderId]);
    }
    return { order: updated, from };
  });

  await afterTransition(order, from, p);
  return order;
}

async function afterTransition(o: OrderRow, from: Status, p: Principal) {
  const to = o.status as Status;
  await publish(keys.orderChannel(o.id), 'status', {
    order_id: o.id, from, status: to, at: new Date().toISOString(), actor_role: p.role, rider_id: o.rider_id,
  });
  if (to === 'READY') await enqueueDispatch(o.id, 'order_ready');
  if (to === 'PICKED_UP') {
    await cacheOrderGeo(o.id, { status: to, pickup: { lat: o.pickup_lat, lng: o.pickup_lng }, drop: { lat: o.drop_lat, lng: o.drop_lng } });
  }
  if ((to === 'DELIVERED' || to === 'CANCELLED') && o.rider_id) await detachOrderFromRider(o.rider_id, o.id);
}

export { toOrderJson };
