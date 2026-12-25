import { config } from '../../config.ts';
import { redis, keys } from '../../lib/redis.ts';
import { publish } from '../../lib/bus.ts';
import { computeEta } from '../tracking/eta.ts';
import type { LatLng } from '../../lib/geo.ts';

/**
 * Location store (Redis only — no Postgres write per ping).
 *  - riders:geo        GEO set (geohash-encoded sorted set) for nearest-rider queries
 *  - riders:lastseen   ZSET rider -> last ping ms, used for the 60s offline rule
 *  - rider:{id}:loc    HASH with the latest fix + smoothed speed (for ETA)
 * One ping = one Lua script = one round trip, atomic.
 */
const PING_LUA = `
local now = tonumber(ARGV[4])
local prev = redis.call('ZSCORE', KEYS[2], ARGV[1])
if prev and (now - tonumber(prev)) < tonumber(ARGV[7]) then
  return {0, 0, {}}
end
local speed = tonumber(ARGV[5])
if speed < 0 then
  local p = redis.call('HMGET', KEYS[3], 'lat', 'lng', 'ts', 'speed')
  if p[1] and p[3] then
    local dt = (now - tonumber(p[3])) / 1000
    if dt > 0 and dt < 120 then
      local lat1, lng1 = math.rad(tonumber(p[1])), math.rad(tonumber(p[2]))
      local lat2, lng2 = math.rad(tonumber(ARGV[2])), math.rad(tonumber(ARGV[3]))
      local x = (lng2 - lng1) * math.cos((lat1 + lat2) / 2)
      local y = lat2 - lat1
      local d = math.sqrt(x * x + y * y) * 6371000
      local inst = d / dt * 3.6
      local old = tonumber(p[4] or '-1') or -1
      if old >= 0 then speed = 0.6 * inst + 0.4 * old else speed = inst end
    end
  end
end
redis.call('GEOADD', KEYS[1], ARGV[3], ARGV[2], ARGV[1])
redis.call('ZADD', KEYS[2], now, ARGV[1])
redis.call('HSET', KEYS[3], 'lat', ARGV[2], 'lng', ARGV[3], 'ts', now, 'speed', tostring(speed), 'heading', ARGV[6])
local wasOffline = 0
if not prev or (now - tonumber(prev)) > tonumber(ARGV[8]) then wasOffline = 1 end
return {1, wasOffline, redis.call('SMEMBERS', KEYS[4])}
`;

redis.defineCommand('riderPing', { numberOfKeys: 4, lua: PING_LUA });
type PingFn = (...args: (string | number)[]) => Promise<[number, number, string[]]>;
const riderPing: PingFn = (...args) => (redis as unknown as { riderPing: PingFn }).riderPing(...args);

export interface Ping { lat: number; lng: number; speed_kmh?: number; heading?: number }

export async function recordPing(riderId: string, p: Ping, now = Date.now()) {
  const [stored, wasOffline, orderIds] = await riderPing(
    keys.geo, keys.lastSeen, keys.loc(riderId), keys.riderOrders(riderId),
    riderId, p.lat, p.lng, now, p.speed_kmh ?? -1, p.heading ?? -1, config.minPingIntervalMs, config.riderOfflineAfterMs,
  );
  if (stored && orderIds.length) await fanOutLocation(riderId, orderIds, now);
  return { stored: stored === 1, came_online: wasOffline === 1, active_orders: orderIds };
}

/** Push the new position + recomputed ETA to every order this rider is carrying. */
async function fanOutLocation(riderId: string, orderIds: string[], now: number) {
  const pipe = redis.pipeline();
  pipe.hgetall(keys.loc(riderId));
  for (const id of orderIds) pipe.hgetall(keys.orderGeo(id));
  const res = await pipe.exec();
  if (!res) return;
  const loc = res[0][1] as Record<string, string>;
  const rider = { lat: Number(loc.lat), lng: Number(loc.lng), speed_kmh: Number(loc.speed) };
  await Promise.all(orderIds.map(async (id, i) => {
    const g = res[i + 1][1] as Record<string, string>;
    if (!g || !g.status) return;
    const eta = computeEta({
      status: g.status, has_rider: true, rider,
      pickup: { lat: Number(g.plat), lng: Number(g.plng) }, drop: { lat: Number(g.dlat), lng: Number(g.dlng) },
    }, now);
    await publish(keys.orderChannel(id), 'location', {
      order_id: id, rider_id: riderId, lat: rider.lat, lng: rider.lng,
      speed_kmh: Number.isFinite(rider.speed_kmh) && rider.speed_kmh >= 0 ? Math.round(rider.speed_kmh * 10) / 10 : null,
      at: new Date(now).toISOString(), ...eta,
    });
  }));
}

export interface RiderLocation { lat: number; lng: number; ts: number; speed_kmh: number | null; online: boolean; last_seen: string }

export async function getRiderLocation(riderId: string, now = Date.now()): Promise<RiderLocation | null> {
  const h = await redis.hgetall(keys.loc(riderId));
  if (!h || !h.lat) return null;
  const ts = Number(h.ts);
  const speed = Number(h.speed);
  return {
    lat: Number(h.lat), lng: Number(h.lng), ts,
    speed_kmh: Number.isFinite(speed) && speed >= 0 ? Math.round(speed * 10) / 10 : null,
    online: now - ts <= config.riderOfflineAfterMs,
    last_seen: new Date(ts).toISOString(),
  };
}

export interface NearbyRider { id: string; distance_m: number }

/** Nearest online riders, closest first. GEOSEARCH is O(N+log M) over the geohash cells touched. */
export async function nearbyOnlineRiders(center: LatLng, radiusKm: number, count = 50, now = Date.now()): Promise<NearbyRider[]> {
  const raw = (await redis.call('GEOSEARCH', keys.geo, 'FROMLONLAT', center.lng, center.lat,
    'BYRADIUS', radiusKm, 'km', 'ASC', 'COUNT', count, 'WITHDIST')) as [string, string][];
  if (!raw.length) return [];
  const scores = (await redis.call('ZMSCORE', keys.lastSeen, ...raw.map((r) => r[0]))) as (string | null)[];
  const cutoff = now - config.riderOfflineAfterMs;
  return raw
    .map(([id, km], i) => ({ id, distance_m: Math.round(Number(km) * 1000), seen: scores[i] ? Number(scores[i]) : 0 }))
    .filter((r) => r.seen >= cutoff)
    .map(({ id, distance_m }) => ({ id, distance_m }));
}

export async function countOnlineNear(center: LatLng, radiusKm: number): Promise<number> {
  return (await nearbyOnlineRiders(center, radiusKm, 500)).length;
}

/** Riders silent for longer than the offline threshold are removed from the GEO index. */
export async function sweepOffline(now = Date.now()): Promise<string[]> {
  const stale = await redis.zrangebyscore(keys.lastSeen, '-inf', now - config.riderOfflineAfterMs);
  if (!stale.length) return [];
  const pipe = redis.pipeline();
  pipe.zrem(keys.geo, ...stale);
  pipe.zrem(keys.lastSeen, ...stale);
  await pipe.exec();
  await Promise.all(stale.map(async (id) => {
    const orders = await redis.smembers(keys.riderOrders(id));
    await Promise.all(orders.map((o) => publish(keys.orderChannel(o), 'rider_offline', { order_id: o, rider_id: id, at: new Date(now).toISOString() })));
  }));
  return stale;
}

export async function isOnline(riderId: string, now = Date.now()): Promise<boolean> {
  const s = await redis.zscore(keys.lastSeen, riderId);
  return !!s && now - Number(s) <= config.riderOfflineAfterMs;
}

/** Cache what location fan-out needs so pings never touch Postgres. */
export async function cacheOrderGeo(orderId: string, o: { status: string; pickup: LatLng; drop: LatLng }) {
  await redis.hset(keys.orderGeo(orderId), {
    status: o.status, plat: o.pickup.lat, plng: o.pickup.lng, dlat: o.drop.lat, dlng: o.drop.lng,
  });
  await redis.expire(keys.orderGeo(orderId), 6 * 3600);
}

export async function attachOrderToRider(riderId: string, orderId: string) {
  await redis.sadd(keys.riderOrders(riderId), orderId);
}

export async function detachOrderFromRider(riderId: string, orderId: string) {
  await redis.multi().srem(keys.riderOrders(riderId), orderId).del(keys.orderGeo(orderId)).exec();
}
