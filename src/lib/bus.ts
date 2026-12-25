import { redis, subscriber } from './redis.ts';

// Cross-instance event bus on Redis pub/sub. Each process holds one subscriber
// connection and fans messages out to in-memory listeners (SSE connections).
type Listener = (event: string, data: unknown) => void;
const listeners = new Map<string, Set<Listener>>();
let started = false;

function start() {
  if (started) return;
  started = true;
  subscriber.on('message', (channel: string, raw: string) => {
    const set = listeners.get(channel);
    if (!set) return;
    let msg: { event: string; data: unknown };
    try { msg = JSON.parse(raw); } catch { return; }
    for (const l of set) {
      try { l(msg.event, msg.data); } catch { /* listener errors never break the bus */ }
    }
  });
}

export async function publish(channel: string, event: string, data: unknown): Promise<void> {
  await redis.publish(channel, JSON.stringify({ event, data }));
}

export async function subscribe(channel: string, l: Listener): Promise<() => Promise<void>> {
  start();
  let set = listeners.get(channel);
  if (!set) {
    set = new Set();
    listeners.set(channel, set);
    await subscriber.subscribe(channel);
  }
  set.add(l);
  return async () => {
    const s = listeners.get(channel);
    if (!s) return;
    s.delete(l);
    if (s.size === 0) {
      listeners.delete(channel);
      await subscriber.unsubscribe(channel).catch(() => {});
    }
  };
}
