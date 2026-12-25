export interface LatLng { lat: number; lng: number }

const R = 6_371_000; // earth radius, metres
const rad = (d: number) => (d * Math.PI) / 180;

/** Great-circle distance in metres. */
export function haversineM(a: LatLng, b: LatLng): number {
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Random point within `radiusM` metres of `c` (uniform over the disc). */
export function jitter(c: LatLng, radiusM: number): LatLng {
  const r = radiusM * Math.sqrt(Math.random());
  const t = Math.random() * 2 * Math.PI;
  const dLat = (r * Math.cos(t)) / 111_320;
  const dLng = (r * Math.sin(t)) / (111_320 * Math.cos(rad(c.lat)));
  return { lat: c.lat + dLat, lng: c.lng + dLng };
}

/** Move from `a` toward `b` by `stepM` metres (or arrive). */
export function stepToward(a: LatLng, b: LatLng, stepM: number): LatLng {
  const d = haversineM(a, b);
  if (d <= stepM || d === 0) return { ...b };
  const f = stepM / d;
  return { lat: a.lat + (b.lat - a.lat) * f, lng: a.lng + (b.lng - a.lng) * f };
}

export function isLatLng(v: unknown): v is LatLng {
  if (!v || typeof v !== 'object') return false;
  const o = v as Record<string, unknown>;
  return typeof o.lat === 'number' && typeof o.lng === 'number' &&
    o.lat >= -90 && o.lat <= 90 && o.lng >= -180 && o.lng <= 180;
}
