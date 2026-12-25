import { config } from '../../config.ts';
import { haversineM, type LatLng } from '../../lib/geo.ts';

export interface EtaInput {
  status: string;
  pickup: LatLng;
  drop: LatLng;
  accepted_at?: Date | string | null;
  has_rider: boolean;
  rider?: { lat: number; lng: number; speed_kmh?: number | null } | null;
}

export interface Eta {
  eta_seconds: number | null;
  eta_at: string | null;
  phase: 'awaiting_payment_or_restaurant' | 'preparing' | 'finding_rider' | 'rider_to_restaurant' | 'rider_to_customer' | 'delivered' | 'cancelled';
  remaining_distance_m: number | null;
}

const DISPATCH_S = 120;     // typical time to find + accept a rider
const HANDOVER_S = 60;      // pickup / drop handover
const UNKNOWN_RIDER_S = 300;

/**
 * Simple, explainable ETA: great-circle distance x road factor / speed, plus fixed
 * stage overheads. Speed comes from the rider's own reported speed when it is
 * plausible (5–60 km/h), so the ETA adapts to real movement on every ping.
 */
export function computeEta(o: EtaInput, now = Date.now()): Eta {
  const speed = o.rider?.speed_kmh && o.rider.speed_kmh >= 5 && o.rider.speed_kmh <= 60 ? o.rider.speed_kmh : config.defaultSpeedKmh;
  const mps = speed / 3.6;
  const travel = (a: LatLng, b: LatLng) => (haversineM(a, b) * config.roadFactor) / mps;
  const leg = haversineM(o.pickup, o.drop) * config.roadFactor;
  const prep = config.prepMinutes * 60;

  let secs: number;
  let phase: Eta['phase'];
  let remaining: number;
  switch (o.status) {
    case 'PLACED':
      phase = 'awaiting_payment_or_restaurant';
      secs = prep + DISPATCH_S + travel(o.pickup, o.drop) + HANDOVER_S;
      remaining = leg;
      break;
    case 'ACCEPTED': {
      const since = o.accepted_at ? (now - new Date(o.accepted_at).getTime()) / 1000 : 0;
      phase = 'preparing';
      secs = Math.max(60, prep - since) + DISPATCH_S + travel(o.pickup, o.drop) + HANDOVER_S;
      remaining = leg;
      break;
    }
    case 'READY':
      if (o.has_rider && o.rider) {
        phase = 'rider_to_restaurant';
        secs = travel(o.rider, o.pickup) + HANDOVER_S + travel(o.pickup, o.drop) + HANDOVER_S;
        remaining = haversineM(o.rider, o.pickup) * config.roadFactor + leg;
      } else {
        phase = o.has_rider ? 'rider_to_restaurant' : 'finding_rider';
        secs = (o.has_rider ? 0 : DISPATCH_S) + UNKNOWN_RIDER_S + travel(o.pickup, o.drop) + HANDOVER_S;
        remaining = leg;
      }
      break;
    case 'PICKED_UP': {
      phase = 'rider_to_customer';
      const from = o.rider ?? o.pickup;
      secs = travel(from, o.drop) + HANDOVER_S;
      remaining = haversineM(from, o.drop) * config.roadFactor;
      break;
    }
    case 'DELIVERED':
      return { eta_seconds: 0, eta_at: null, phase: 'delivered', remaining_distance_m: 0 };
    default:
      return { eta_seconds: null, eta_at: null, phase: 'cancelled', remaining_distance_m: null };
  }
  const s = Math.round(secs);
  return { eta_seconds: s, eta_at: new Date(now + s * 1000).toISOString(), phase, remaining_distance_m: Math.round(remaining) };
}
