import { config } from '../../config.ts';
import { query, tx } from '../../lib/db.ts';
import { AppError, conflict, notFound } from '../../lib/errors.ts';
import { haversineM, type LatLng } from '../../lib/geo.ts';
import { publish } from '../../lib/bus.ts';
import { keys } from '../../lib/redis.ts';
import type { OrderRow } from '../orders/model.ts';
import { toOrderJson } from '../orders/model.ts';
import { nearbyOnlineRiders, attachOrderToRider, cacheOrderGeo, getRiderLocation } from '../riders/location.ts';
import { computeEta } from '../tracking/eta.ts';
import { enqueueDispatch, scheduleOfferExpiry } from './queue.ts';

interface Candidate {
  id: string; distance_m: number; capacity: number; active_orders: number; pending: number;
  batch_with: string | null; score: number;
}

export type DispatchResult =
  | { result: 'offered'; offer_id: string; rider_id: string; distance_m: number; batched_with: string | null; surge: number }
  | { result: 'skipped'; why: string }
  | { result: 'no_candidates'; radius_km: number; retry_in_ms: number };

/** Demand/supply ratio around a point: unassigned READY orders vs riders with spare capacity. */
export async function surgeAt(center: LatLng, radiusKm = 3): Promise<{ surge: number; demand: number; supply: number }> {
  const dLat = radiusKm / 111.32;
  const dLng = radiusKm / (111.32 * Math.cos((center.lat * Math.PI) / 180));
  const [d] = await query<{ n: number }>(
    `SELECT count(*)::int AS n FROM orders WHERE status = 'READY' AND rider_id IS NULL
       AND pickup_lat BETWEEN $1 AND $2 AND pickup_lng BETWEEN $3 AND $4`,
    [center.lat - dLat, center.lat + dLat, center.lng - dLng, center.lng + dLng],
  );
  const near = await nearbyOnlineRiders(center, radiusKm, 500);
  let supply = 0;
  if (near.length) {
    const [s] = await query<{ n: number }>(
      `SELECT count(*)::int AS n FROM riders r WHERE r.id = ANY($1::uuid[]) AND r.active_orders +
         (SELECT count(*) FROM offers o WHERE o.rider_id = r.id AND o.status = 'PENDING' AND o.expires_at > now()) < r.capacity`,
      [near.map((r) => r.id)],
    );
    supply = s.n;
  }
  const surge = Math.min(3, Math.max(1, d.n / Math.max(1, supply)));
  return { surge: Math.round(surge * 100) / 100, demand: d.n, supply };
}

/**
 * Offer an order to the best available rider. Safe to run concurrently for the same order
 * (any number of workers / duplicate jobs): the order row lock, the rider row lock and the
 * partial unique index offers_one_pending_per_order guarantee at most one live offer.
 */
export async function dispatchOrder(orderId: string): Promise<DispatchResult> {
  const [o] = await query<OrderRow & { has_pending: boolean }>(
    `SELECT o.*, EXISTS (SELECT 1 FROM offers f WHERE f.order_id = o.id AND f.status = 'PENDING' AND f.expires_at > now()) AS has_pending
       FROM orders o WHERE o.id = $1`, [orderId]);
  if (!o) return { result: 'skipped', why: 'not_found' };
  if (o.status !== 'READY') return { result: 'skipped', why: `status_${o.status}` };
  if (o.rider_id) return { result: 'skipped', why: 'already_assigned' };
  if (o.has_pending) return { result: 'skipped', why: 'offer_outstanding' };

  const pickup = { lat: o.pickup_lat, lng: o.pickup_lng };
  const drop = { lat: o.drop_lat, lng: o.drop_lng };
  const { surge } = await surgeAt(pickup);
  const surging = surge >= config.surgeThreshold;
  const radii = config.dispatchRadiiKm;
  // Surge-aware: under high demand skip straight to a wider ring.
  const level = Math.min(radii.length - 1, Math.floor(o.dispatch_attempts / 2) + (surging ? 1 : 0));
  const radiusKm = radii[level];

  const near = await nearbyOnlineRiders(pickup, radiusKm, 50);
  // Riders who already let this order expire / rejected it recently are skipped,
  // unless that leaves nobody (then everyone gets another chance).
  const declined = new Set((await query<{ rider_id: string }>(
    `SELECT DISTINCT rider_id FROM offers WHERE order_id = $1 AND status IN ('EXPIRED','REJECTED')
       AND created_at > now() - interval '5 minutes'`, [orderId])).map((r) => r.rider_id));
  let pool = near.filter((r) => !declined.has(r.id));
  if (!pool.length && near.length && o.dispatch_attempts >= 3) pool = near;

  const candidates = pool.length ? await rankCandidates(pool, pickup, drop, surging) : [];
  if (!candidates.length) {
    const retry = Math.min(10_000, config.dispatchRetryMs * (1 + Math.floor(o.dispatch_attempts / 3)));
    await query(`UPDATE orders SET dispatch_attempts = dispatch_attempts + 1, last_dispatch_at = now() WHERE id = $1`, [orderId]);
    await enqueueDispatch(orderId, 'retry_no_riders', retry);
    await publish(keys.orderChannel(orderId), 'dispatch', { order_id: orderId, state: 'searching', radius_km: radiusKm, surge });
    return { result: 'no_candidates', radius_km: radiusKm, retry_in_ms: retry };
  }

  const offered = await tx(async (c) => {
    const { rows: [lo] } = await c.query<OrderRow>('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [orderId]);
    if (!lo || lo.status !== 'READY' || lo.rider_id) return null;
    const { rows: [pend] } = await c.query(`SELECT id, (expires_at <= now()) AS expired FROM offers WHERE order_id = $1 AND status = 'PENDING'`, [orderId]);
    if (pend && !pend.expired) return null;
    if (pend) await c.query(`UPDATE offers SET status = 'EXPIRED', responded_at = now() WHERE id = $1`, [pend.id]);

    for (const cand of candidates.slice(0, 8)) {
      const { rows: [r] } = await c.query<{ capacity: number; active_orders: number }>(
        // SKIP LOCKED: never wait on (or deadlock with) a rider another transaction is touching; try the next one.
        'SELECT capacity, active_orders FROM riders WHERE id = $1 FOR UPDATE SKIP LOCKED', [cand.id]);
      if (!r) continue;
      const { rows: [{ n }] } = await c.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM offers WHERE rider_id = $1 AND status = 'PENDING' AND expires_at > now()`, [cand.id]);
      // Capacity is reserved at offer time: a rider is never offered more than they can carry.
      if (r.active_orders + n >= r.capacity) continue;
      const { rows: [offer] } = await c.query<{ id: string; expires_at: Date }>(
        `INSERT INTO offers (order_id, rider_id, distance_m, batched_with, surge, expires_at)
         VALUES ($1, $2, $3, $4, $5, now() + ($6::int * interval '1 millisecond')) RETURNING id, expires_at`,
        [orderId, cand.id, cand.distance_m, cand.batch_with, surge, config.offerTtlMs]);
      await c.query(`UPDATE orders SET dispatch_attempts = dispatch_attempts + 1, last_dispatch_at = now() WHERE id = $1`, [orderId]);
      await c.query(`INSERT INTO order_events (order_id, type, data) VALUES ($1, 'offered', $2)`,
        [orderId, JSON.stringify({ offer_id: offer.id, rider_id: cand.id, distance_m: cand.distance_m, batched_with: cand.batch_with, surge })]);
      return { offer, cand };
    }
    return 'none' as const;
  }).catch((err: any) => {
    if (err?.code === '23505') return null; // another worker created the pending offer first
    throw err;
  });

  if (offered === null) return { result: 'skipped', why: 'lost_race_or_state_changed' };
  if (offered === 'none') {
    await query(`UPDATE orders SET dispatch_attempts = dispatch_attempts + 1, last_dispatch_at = now() WHERE id = $1`, [orderId]);
    await enqueueDispatch(orderId, 'retry_all_busy', config.dispatchRetryMs);
    return { result: 'no_candidates', radius_km: radiusKm, retry_in_ms: config.dispatchRetryMs };
  }

  const { offer, cand } = offered;
  await scheduleOfferExpiry(offer.id);
  const payload = {
    offer_id: offer.id, order_id: orderId, expires_at: new Date(offer.expires_at).toISOString(),
    pickup, dropoff: drop, distance_m: cand.distance_m, total: o.total, batched_with: cand.batch_with, surge,
  };
  await publish(keys.riderChannel(cand.id), 'offer', payload);
  await publish(keys.orderChannel(orderId), 'dispatch', { order_id: orderId, state: 'offered', surge });
  return { result: 'offered', offer_id: offer.id, rider_id: cand.id, distance_m: cand.distance_m, batched_with: cand.batch_with, surge };
}

/**
 * Nearest-first, with two adjustments:
 *  - Batching: a rider already heading to the same pickup whose current drop is near this
 *    drop gets a strong bonus (2 orders, one route).
 *  - Load: otherwise an idle rider is preferred over a partially loaded one.
 */
async function rankCandidates(pool: { id: string; distance_m: number }[], pickup: LatLng, drop: LatLng, surging: boolean): Promise<Candidate[]> {
  const ids = pool.map((r) => r.id);
  const caps = await query<{ id: string; capacity: number; active_orders: number; pending: number }>(
    `SELECT r.id, r.capacity, r.active_orders,
       (SELECT count(*)::int FROM offers f WHERE f.rider_id = r.id AND f.status = 'PENDING' AND f.expires_at > now()) AS pending
     FROM riders r WHERE r.id = ANY($1::uuid[])`, [ids]);
  const capMap = new Map(caps.map((c) => [c.id, c]));
  const loaded = caps.filter((c) => c.active_orders > 0).map((c) => c.id);
  const current = loaded.length && config.batchingEnabled
    ? await query<{ id: string; rider_id: string; pickup_lat: number; pickup_lng: number; drop_lat: number; drop_lng: number }>(
        `SELECT id, rider_id, pickup_lat, pickup_lng, drop_lat, drop_lng FROM orders WHERE rider_id = ANY($1::uuid[]) AND status = 'READY'`, [loaded])
    : [];
  const dropRadius = config.batchDropRadiusM * (surging ? 1.5 : 1);

  const out: Candidate[] = [];
  for (const r of pool) {
    const c = capMap.get(r.id);
    if (!c || c.active_orders + c.pending >= c.capacity) continue;
    const mine = current.filter((x) => x.rider_id === r.id);
    const batch = mine.find((x) =>
      haversineM({ lat: x.pickup_lat, lng: x.pickup_lng }, pickup) <= config.batchPickupRadiusM &&
      haversineM({ lat: x.drop_lat, lng: x.drop_lng }, drop) <= dropRadius);
    let score = r.distance_m;
    if (batch) score = score * 0.25 - 500;
    else if (c.active_orders > 0) score += 1500;
    out.push({ id: r.id, distance_m: r.distance_m, capacity: c.capacity, active_orders: c.active_orders, pending: c.pending, batch_with: batch?.id ?? null, score });
  }
  return out.sort((a, b) => a.score - b.score);
}

export interface AcceptOutcome { offer_id: string; order_id: string; status: 'ACCEPTED'; order: ReturnType<typeof toOrderJson>; idempotent: boolean }

/**
 * Rider accepts an offer. One transaction, locks taken in the global order (order row, then
 * rider row, then offer row) so it cannot deadlock with dispatch or status changes.
 * Every guard is re-checked under the locks; the UPDATEs are additionally conditional, and
 * the DB constraints (one accepted offer per order, active_orders <= capacity) back them up.
 * Expiry is decided by the database clock: an accept that arrives after expires_at fails
 * with OFFER_EXPIRED even if the expiry job has not run yet.
 */
export async function acceptOffer(riderId: string, offerId: string): Promise<AcceptOutcome> {
  if (!/^[0-9a-f-]{36}$/i.test(offerId)) throw notFound('Offer');
  const [pre] = await query<{ order_id: string; rider_id: string }>('SELECT order_id, rider_id FROM offers WHERE id = $1', [offerId]);
  if (!pre || pre.rider_id !== riderId) throw notFound('Offer');

  type R = { ok: true; order: OrderRow; idempotent: boolean } | { ok: false; err: AppError; redispatch: boolean };
  const r: R = await tx(async (c): Promise<R> => {
    const { rows: [o] } = await c.query<OrderRow>('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [pre.order_id]);
    const { rows: [rider] } = await c.query<{ capacity: number; active_orders: number }>('SELECT capacity, active_orders FROM riders WHERE id = $1 FOR UPDATE', [riderId]);
    const { rows: [f] } = await c.query<{ status: string; expired: boolean }>(
      'SELECT status, (expires_at <= now()) AS expired FROM offers WHERE id = $1 FOR UPDATE', [offerId]);
    if (!o || !rider || !f) return { ok: false, err: notFound('Offer'), redispatch: false };

    if (f.status === 'ACCEPTED') return { ok: true, order: o, idempotent: true };
    if (f.status === 'EXPIRED' || (f.status === 'PENDING' && f.expired)) {
      if (f.status === 'PENDING') {
        await c.query(`UPDATE offers SET status = 'EXPIRED', responded_at = now() WHERE id = $1`, [offerId]);
        await c.query(`INSERT INTO order_events (order_id, type, data) VALUES ($1, 'offer_expired', $2)`, [o.id, JSON.stringify({ offer_id: offerId, rider_id: riderId, late_accept: true })]);
      }
      return { ok: false, err: conflict('OFFER_EXPIRED', 'The 30 second acceptance window has passed; the order has moved to another rider'), redispatch: f.status === 'PENDING' };
    }
    if (f.status !== 'PENDING') return { ok: false, err: conflict('OFFER_NOT_PENDING', `Offer is ${f.status}`), redispatch: false };
    if (o.status !== 'READY' || o.rider_id) {
      await c.query(`UPDATE offers SET status = 'CANCELLED', responded_at = now() WHERE id = $1`, [offerId]);
      return { ok: false, err: conflict('ORDER_NOT_AVAILABLE', 'Order is no longer available for assignment', { status: o.status }), redispatch: false };
    }
    if (rider.active_orders >= rider.capacity) {
      await c.query(`UPDATE offers SET status = 'REJECTED', responded_at = now() WHERE id = $1`, [offerId]);
      return { ok: false, err: conflict('RIDER_AT_CAPACITY', `Rider already carries ${rider.active_orders}/${rider.capacity} orders`), redispatch: true };
    }

    await c.query(`UPDATE offers SET status = 'ACCEPTED', responded_at = now() WHERE id = $1 AND status = 'PENDING'`, [offerId]);
    const { rows: [assigned] } = await c.query<OrderRow>(
      `UPDATE orders SET rider_id = $2, assigned_at = now(), updated_at = now()
        WHERE id = $1 AND rider_id IS NULL AND status = 'READY' RETURNING *`, [o.id, riderId]);
    const cap = await c.query(`UPDATE riders SET active_orders = active_orders + 1 WHERE id = $1 AND active_orders < capacity`, [riderId]);
    if (!assigned || cap.rowCount !== 1) throw new AppError(409, 'ASSIGNMENT_CONFLICT', 'Concurrent assignment detected; nothing was changed');
    await c.query(`INSERT INTO order_events (order_id, type, actor_id, actor_role, data) VALUES ($1, 'assigned', $2, 'rider', $3)`,
      [o.id, riderId, JSON.stringify({ offer_id: offerId })]);
    return { ok: true, order: assigned, idempotent: false };
  });

  if (!r.ok) {
    if (r.redispatch) await enqueueDispatch(pre.order_id, 'offer_failed');
    throw r.err;
  }
  const o = r.order;
  if (!r.idempotent) {
    await attachOrderToRider(riderId, o.id);
    await cacheOrderGeo(o.id, { status: 'READY', pickup: { lat: o.pickup_lat, lng: o.pickup_lng }, drop: { lat: o.drop_lat, lng: o.drop_lng } });
    const loc = await getRiderLocation(riderId);
    const eta = computeEta({ status: 'READY', has_rider: true, rider: loc, pickup: { lat: o.pickup_lat, lng: o.pickup_lng }, drop: { lat: o.drop_lat, lng: o.drop_lng } });
    await publish(keys.orderChannel(o.id), 'assigned', {
      order_id: o.id, rider_id: riderId, at: new Date().toISOString(),
      rider_location: loc ? { lat: loc.lat, lng: loc.lng } : null, ...eta,
    });
  }
  return { offer_id: offerId, order_id: o.id, status: 'ACCEPTED', order: toOrderJson(o), idempotent: r.idempotent };
}

export async function rejectOffer(riderId: string, offerId: string) {
  if (!/^[0-9a-f-]{36}$/i.test(offerId)) throw notFound('Offer');
  const rows = await query<{ order_id: string }>(
    `UPDATE offers SET status = 'REJECTED', responded_at = now() WHERE id = $1 AND rider_id = $2 AND status = 'PENDING' RETURNING order_id`,
    [offerId, riderId]);
  if (!rows.length) {
    const [f] = await query('SELECT status FROM offers WHERE id = $1 AND rider_id = $2', [offerId, riderId]);
    if (!f) throw notFound('Offer');
    throw conflict('OFFER_NOT_PENDING', `Offer is ${f.status}`);
  }
  await query(`INSERT INTO order_events (order_id, type, data) VALUES ($1, 'offer_rejected', $2)`, [rows[0].order_id, JSON.stringify({ offer_id: offerId, rider_id: riderId })]);
  await enqueueDispatch(rows[0].order_id, 'offer_rejected');
  return { offer_id: offerId, order_id: rows[0].order_id, status: 'REJECTED' };
}

/** Expiry job: only flips PENDING -> EXPIRED once the DB clock says so, then re-dispatches. */
export async function expireOffer(offerId: string): Promise<'expired' | 'not_due' | 'noop'> {
  const [f] = await query<{ order_id: string; rider_id: string; status: string; due: boolean }>(
    `SELECT order_id, rider_id, status, (expires_at <= now()) AS due FROM offers WHERE id = $1`, [offerId]);
  if (!f || f.status !== 'PENDING') return 'noop';
  if (!f.due) return 'not_due';
  const done = await tx(async (c) => {
    await c.query('SELECT 1 FROM orders WHERE id = $1 FOR UPDATE', [f.order_id]);
    const r = await c.query(`UPDATE offers SET status = 'EXPIRED', responded_at = now() WHERE id = $1 AND status = 'PENDING' AND expires_at <= now()`, [offerId]);
    if (r.rowCount) await c.query(`INSERT INTO order_events (order_id, type, data) VALUES ($1, 'offer_expired', $2)`, [f.order_id, JSON.stringify({ offer_id: offerId, rider_id: f.rider_id })]);
    return r.rowCount === 1;
  });
  if (!done) return 'noop';
  await publish(keys.riderChannel(f.rider_id), 'offer_expired', { offer_id: offerId, order_id: f.order_id });
  await enqueueDispatch(f.order_id, 'offer_expired');
  return 'expired';
}

/** Safety net that does not depend on delayed jobs: expires overdue offers, revives stuck orders. */
export async function sweepDispatch(offlineRiders: string[]): Promise<{ expired: number; revived: number }> {
  const orderIds = new Set<string>();
  if (offlineRiders.length) {
    const rows = await query<{ order_id: string }>(
      `UPDATE offers SET status = 'EXPIRED', responded_at = now() WHERE rider_id = ANY($1::uuid[]) AND status = 'PENDING' RETURNING order_id`, [offlineRiders]);
    rows.forEach((r) => orderIds.add(r.order_id));
  }
  const overdue = await query<{ order_id: string }>(
    `UPDATE offers SET status = 'EXPIRED', responded_at = now() WHERE status = 'PENDING' AND expires_at < now() - interval '2 seconds' RETURNING order_id`);
  overdue.forEach((r) => orderIds.add(r.order_id));
  const stuck = await query<{ id: string }>(
    `SELECT o.id FROM orders o WHERE o.status = 'READY' AND o.rider_id IS NULL
       AND (o.last_dispatch_at IS NULL OR o.last_dispatch_at < now() - interval '15 seconds')
       AND NOT EXISTS (SELECT 1 FROM offers f WHERE f.order_id = o.id AND f.status = 'PENDING')
     LIMIT 200`);
  for (const id of orderIds) await enqueueDispatch(id, 'sweeper_expired');
  for (const s of stuck) if (!orderIds.has(s.id)) await enqueueDispatch(s.id, 'sweeper_stuck');
  return { expired: orderIds.size, revived: stuck.length };
}

export async function pendingOffersForRider(riderId: string) {
  const rows = await query(
    `SELECT f.id AS offer_id, f.order_id, f.expires_at, f.distance_m, f.batched_with, f.surge, f.created_at,
            o.pickup_lat, o.pickup_lng, o.drop_lat, o.drop_lng, o.total, o.restaurant_id
       FROM offers f JOIN orders o ON o.id = f.order_id
      WHERE f.rider_id = $1 AND f.status = 'PENDING' AND f.expires_at > now()
      ORDER BY f.created_at`, [riderId]);
  return rows.map((r: any) => ({
    offer_id: r.offer_id, order_id: r.order_id, expires_at: new Date(r.expires_at).toISOString(),
    expires_in_ms: Math.max(0, new Date(r.expires_at).getTime() - Date.now()),
    pickup: { lat: r.pickup_lat, lng: r.pickup_lng }, dropoff: { lat: r.drop_lat, lng: r.drop_lng },
    distance_m: r.distance_m, total: r.total, restaurant_id: r.restaurant_id,
    batched_with: r.batched_with, surge_multiplier: Number(r.surge),
  }));
}
