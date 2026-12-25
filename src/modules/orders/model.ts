import { query } from '../../lib/db.ts';
import { forbidden, notFound } from '../../lib/errors.ts';
import type { Principal } from '../../lib/auth.ts';

export interface OrderRow {
  id: string; customer_id: string; restaurant_id: string; rider_id: string | null;
  status: string; payment_status: string; items: unknown[]; total: number; currency: string;
  pickup_lat: number; pickup_lng: number; drop_lat: number; drop_lng: number; notes: string | null;
  idempotency_key: string; request_hash: string; cancel_reason: string | null;
  dispatch_attempts: number; last_dispatch_at: Date | null; promised_at: Date;
  created_at: Date; updated_at: Date; paid_at: Date | null; accepted_at: Date | null; ready_at: Date | null;
  assigned_at: Date | null; picked_up_at: Date | null; delivered_at: Date | null; cancelled_at: Date | null;
}

const iso = (d: Date | null | undefined) => (d ? new Date(d).toISOString() : null);

export function toOrderJson(o: OrderRow) {
  return {
    id: o.id,
    status: o.status,
    total: o.total,
    currency: o.currency,
    payment_status: o.payment_status,
    customer_id: o.customer_id,
    restaurant_id: o.restaurant_id,
    rider_id: o.rider_id,
    items: o.items,
    pickup: { lat: o.pickup_lat, lng: o.pickup_lng },
    dropoff: { lat: o.drop_lat, lng: o.drop_lng },
    notes: o.notes,
    cancel_reason: o.cancel_reason,
    promised_at: iso(o.promised_at),
    created_at: iso(o.created_at),
    updated_at: iso(o.updated_at),
    timestamps: {
      paid_at: iso(o.paid_at), accepted_at: iso(o.accepted_at), ready_at: iso(o.ready_at),
      assigned_at: iso(o.assigned_at), picked_up_at: iso(o.picked_up_at),
      delivered_at: iso(o.delivered_at), cancelled_at: iso(o.cancelled_at),
    },
  };
}

export async function loadOrder(id: string): Promise<OrderRow> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw notFound('Order');
  const [o] = await query<OrderRow>('SELECT * FROM orders WHERE id = $1', [id]);
  if (!o) throw notFound('Order');
  return o;
}

/** Who may see an order: its customer, its restaurant, the assigned rider, a rider holding an offer, admins. */
export async function assertCanView(o: OrderRow, p: Principal): Promise<void> {
  if (p.role === 'admin') return;
  if (p.role === 'customer' && o.customer_id === p.id) return;
  if (p.role === 'restaurant' && o.restaurant_id === p.id) return;
  if (p.role === 'rider') {
    if (o.rider_id === p.id) return;
    const [r] = await query('SELECT 1 FROM offers WHERE order_id = $1 AND rider_id = $2 LIMIT 1', [o.id, p.id]);
    if (r) return;
  }
  // Do not leak existence of other people's orders.
  if (p.role === 'customer') throw notFound('Order');
  throw forbidden('You are not a party to this order');
}

export async function orderEvents(orderId: string) {
  return query(
    `SELECT type, from_status, to_status, actor_role, data, created_at FROM order_events WHERE order_id = $1 ORDER BY id`,
    [orderId],
  );
}
