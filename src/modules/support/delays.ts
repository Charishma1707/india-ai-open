import { config } from '../../config.ts';
import { query } from '../../lib/db.ts';
import { haversineM } from '../../lib/geo.ts';
import type { OrderRow } from '../orders/model.ts';
import { getRiderLocation, nearbyOnlineRiders } from '../riders/location.ts';
import { computeEta } from '../tracking/eta.ts';
import { surgeAt } from '../dispatch/service.ts';

export const DELAY_REASONS = {
  PAYMENT_PENDING: 'Payment has not been confirmed by the provider yet',
  PAYMENT_FAILED: 'The payment failed',
  RESTAURANT_SLOW_TO_ACCEPT: 'The restaurant has not accepted the paid order yet',
  KITCHEN_PREP_DELAY: 'Food preparation is taking longer than usual',
  NO_RIDER_AVAILABLE: 'No free rider is currently near the restaurant',
  RIDER_OFFER_TIMEOUTS: 'Nearby riders did not accept the delivery in time; it is being re-offered',
  HIGH_DEMAND: 'Demand in the area is much higher than rider supply right now',
  RIDER_FAR_FROM_PICKUP: 'The assigned rider is still travelling to the restaurant',
  RIDER_OFFLINE: 'The rider\'s app stopped sending location updates',
  RIDER_STATIONARY: 'The rider has not been moving recently',
  LONG_DISTANCE: 'The delivery distance is long',
  ON_TIME: 'No delay detected',
} as const;
export type DelayCode = keyof typeof DELAY_REASONS;

export interface DelayAnalysis {
  order_id: string;
  status: string;
  is_late: boolean;
  minutes_late: number;
  promised_at: string;
  eta_at: string | null;
  primary_reason: DelayCode;
  reasons: { code: DelayCode; detail: string }[];
  evidence: Record<string, unknown>;
}

const minsSince = (d: Date | null | undefined, now: number) => (d ? (now - new Date(d).getTime()) / 60_000 : 0);

/**
 * Deterministic, rule-based classifier over real order data. Used by ops (/api/admin/delays)
 * and as a tool by the support agent, so the "why" is never invented.
 */
export async function analyzeDelay(o: OrderRow, now = Date.now()): Promise<DelayAnalysis> {
  const reasons: { code: DelayCode; detail: string }[] = [];
  const evidence: Record<string, unknown> = {};
  const add = (code: DelayCode, detail?: string) => reasons.push({ code, detail: detail ?? DELAY_REASONS[code] });
  const pickup = { lat: o.pickup_lat, lng: o.pickup_lng };
  const drop = { lat: o.drop_lat, lng: o.drop_lng };
  const loc = o.rider_id ? await getRiderLocation(o.rider_id, now) : null;
  const eta = computeEta({ status: o.status, has_rider: !!o.rider_id, accepted_at: o.accepted_at, rider: loc, pickup, drop }, now);

  const age = minsSince(o.created_at, now);
  if (o.status === 'PLACED') {
    if (o.payment_status === 'FAILED') add('PAYMENT_FAILED');
    else if (o.payment_status === 'PENDING' && age > 3) add('PAYMENT_PENDING', `Payment pending for ${Math.round(age)} min`);
    else if (o.payment_status === 'PAID' && minsSince(o.paid_at, now) > 5) add('RESTAURANT_SLOW_TO_ACCEPT', `Paid ${Math.round(minsSince(o.paid_at, now))} min ago, not yet accepted`);
  }
  if (o.status === 'ACCEPTED') {
    const prep = minsSince(o.accepted_at, now);
    evidence.prep_minutes = Math.round(prep);
    if (prep > config.prepMinutes + 5) add('KITCHEN_PREP_DELAY', `Preparing for ${Math.round(prep)} min (typical ${config.prepMinutes})`);
  }
  if (o.status === 'READY' && !o.rider_id) {
    const [stats] = await query<{ expired: number; rejected: number; total: number }>(
      `SELECT count(*) FILTER (WHERE status = 'EXPIRED')::int AS expired, count(*) FILTER (WHERE status = 'REJECTED')::int AS rejected, count(*)::int AS total
         FROM offers WHERE order_id = $1`, [o.id]);
    const online = await nearbyOnlineRiders(pickup, config.dispatchRadiiKm.at(-1) ?? 10, 200, now);
    const s = await surgeAt(pickup);
    Object.assign(evidence, { offers_sent: stats.total, offers_expired: stats.expired, offers_rejected: stats.rejected, online_riders_nearby: online.length, surge: s.surge, waiting_for_rider_minutes: Math.round(minsSince(o.ready_at, now)) });
    if (stats.expired + stats.rejected >= 2) add('RIDER_OFFER_TIMEOUTS', `${stats.expired} offers expired and ${stats.rejected} were declined`);
    if (online.length === 0) add('NO_RIDER_AVAILABLE', 'No online riders within the dispatch radius');
    else if (s.surge >= config.surgeThreshold) add('HIGH_DEMAND', `${s.demand} orders waiting vs ${s.supply} free riders nearby`);
    else if (stats.total === 0 && minsSince(o.ready_at, now) > 1) add('NO_RIDER_AVAILABLE', 'All nearby riders are at capacity');
  }
  if (o.rider_id && (o.status === 'READY' || o.status === 'PICKED_UP')) {
    evidence.rider_online = loc?.online ?? false;
    evidence.rider_last_seen = loc?.last_seen ?? null;
    if (!loc || !loc.online) add('RIDER_OFFLINE', loc ? `Last location ${Math.round((now - loc.ts) / 1000)}s ago` : 'No location received from rider');
    else {
      evidence.rider_speed_kmh = loc.speed_kmh;
      if (o.status === 'READY') {
        const d = haversineM(loc, pickup);
        evidence.rider_distance_to_restaurant_m = Math.round(d);
        if (d > 3000) add('RIDER_FAR_FROM_PICKUP', `Rider is ${(d / 1000).toFixed(1)} km from the restaurant`);
      }
      if (loc.speed_kmh !== null && loc.speed_kmh < 2 && minsSince(o.assigned_at, now) > 3) {
        const atPickup = haversineM(loc, pickup) < 150;
        if (!(o.status === 'READY' && atPickup)) add('RIDER_STATIONARY');
      }
    }
  }
  const tripKm = haversineM(pickup, drop) / 1000;
  evidence.trip_km = Math.round(tripKm * 10) / 10;
  if (tripKm > 7) add('LONG_DISTANCE', `Delivery distance is ${tripKm.toFixed(1)} km`);

  const promised = new Date(o.promised_at).getTime();
  const projected = o.status === 'DELIVERED' ? new Date(o.delivered_at!).getTime() : eta.eta_at ? new Date(eta.eta_at).getTime() : now;
  const minutesLate = Math.max(0, Math.round((projected - promised) / 60_000));
  const isLate = o.status !== 'CANCELLED' && (projected > promised || (o.status !== 'DELIVERED' && now > promised));
  if (!reasons.length) add('ON_TIME', isLate ? 'Running late against the promised time, no single cause detected (overall slowness)' : undefined);

  return {
    order_id: o.id, status: o.status, is_late: isLate, minutes_late: minutesLate,
    promised_at: new Date(o.promised_at).toISOString(), eta_at: eta.eta_at,
    primary_reason: reasons[0].code, reasons, evidence,
  };
}
