import { Redis } from 'ioredis';
import { config } from '../config.ts';

const opts = { maxRetriesPerRequest: null as null, enableReadyCheck: true };

/** Commands (GEO, hashes, locks, rate limits). */
export const redis = new Redis(config.redisUrl, opts);
/** Dedicated pub/sub subscriber connection. */
export const subscriber = new Redis(config.redisUrl, opts);
/** BullMQ wants its own connections; it duplicates from this one. */
export const bullConnection = () => new Redis(config.redisUrl, opts);

export const keys = {
  geo: 'riders:geo',                         // GEO set of online riders' positions
  lastSeen: 'riders:lastseen',               // ZSET rider -> last ping ms
  loc: (riderId: string) => `rider:${riderId}:loc`,          // HASH lat,lng,ts,speed,heading
  riderOrders: (riderId: string) => `rider:${riderId}:orders`, // SET of active order ids
  orderGeo: (orderId: string) => `order:${orderId}:geo`,     // HASH pickup/drop for ETA w/o DB
  orderChannel: (orderId: string) => `ch:order:${orderId}`,
  riderChannel: (riderId: string) => `ch:rider:${riderId}`,
};

/** Best-effort distributed lock for singleton periodic jobs. */
export async function withLock(name: string, ttlMs: number, fn: () => Promise<void>): Promise<boolean> {
  const token = Math.random().toString(36).slice(2);
  const ok = await redis.set(`lock:${name}`, token, 'PX', ttlMs, 'NX');
  if (!ok) return false;
  try {
    await fn();
  } finally {
    await redis.eval(
      "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end",
      1, `lock:${name}`, token,
    );
  }
  return true;
}
