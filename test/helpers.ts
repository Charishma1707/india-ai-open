// Shared test harness: boots the real app (HTTP + dispatch worker) against real Postgres + Redis.
// Each test file runs in its own process, so env overrides here apply to that file only.
import type { FastifyInstance } from 'fastify';
import { createHmac } from 'node:crypto';

export async function startTestApp(env: Record<string, string> = {}) {
  Object.assign(process.env, {
    EVAL_HOOKS_ENABLED: 'true',
    RATE_LIMIT_ENABLED: 'false',
    SUPPORT_LLM_ENABLED: 'false',
    OFFER_TTL_MS: '2000',
    DISPATCH_RETRY_MS: '400',
    SWEEP_INTERVAL_MS: '1000',
    LOG_LEVEL: 'warn',
    WEBHOOK_SECRET: 'whsec_aiopen_r2_test',
    ...env,
  });
  const { migrate, pool } = await import('../src/lib/db.ts');
  const { buildApp } = await import('../src/app.ts');
  const { startDispatchWorker } = await import('../src/modules/dispatch/worker.ts');
  const { redis, subscriber } = await import('../src/lib/redis.ts');
  await migrate();
  const app: FastifyInstance = await buildApp({ logger: false });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const worker = startDispatchWorker({ info() {}, error: console.error, warn() {} } as any);
  const base = `http://127.0.0.1:${(app.server.address() as any).port}`;

  async function api(method: string, path: string, opts: { token?: string; body?: unknown; headers?: Record<string, string>; raw?: string } = {}) {
    const headers: Record<string, string> = { ...(opts.headers ?? {}) };
    if (opts.token) headers.authorization = `Bearer ${opts.token}`;
    let body: string | undefined;
    if (opts.raw !== undefined) { body = opts.raw; headers['content-type'] = 'application/json'; }
    else if (opts.body !== undefined) { body = JSON.stringify(opts.body); headers['content-type'] = 'application/json'; }
    const res = await fetch(base + path, { method, headers, body });
    const text = await res.text();
    let json: any = null;
    try { json = text ? JSON.parse(text) : null; } catch { json = text; }
    return { status: res.status, body: json, headers: res.headers };
  }

  /** Random isolated neighbourhood per call so tests never see each other's riders. */
  function randomNear() {
    return { lat: 8 + Math.random() * 25, lng: 70 + Math.random() * 15 };
  }

  async function actors(spec: { riders?: number; restaurants?: number; customers?: number; admins?: number; rider_capacity?: number; near?: { lat: number; lng: number } }) {
    const near = spec.near ?? randomNear();
    const r = await api('POST', '/api/eval/actors', { body: { riders: 0, restaurants: 0, customers: 0, ...spec, near } });
    if (r.status !== 200) throw new Error(`actors failed ${r.status} ${JSON.stringify(r.body)}`);
    return { ...r.body, near } as { riders: { id: string; token: string; capacity: number }[]; restaurants: { id: string; token: string; location: any }[]; customers: { id: string; token: string; location: any }[]; admins?: { id: string; token: string }[]; near: { lat: number; lng: number } };
  }

  function signed(evt: unknown, t = Math.floor(Date.now() / 1000), secret = 'whsec_aiopen_r2_test') {
    const raw = JSON.stringify(evt);
    const v1 = createHmac('sha256', secret).update(`${t}.${raw}`).digest('hex');
    return { raw, header: `t=${t},v1=${v1}` };
  }

  async function pay(orderId: string, amount: number) {
    const { raw, header } = signed({ id: `evt_${crypto.randomUUID()}`, type: 'payment.succeeded', data: { order_id: orderId, amount } });
    return api('POST', '/api/payments/webhook', { raw, headers: { 'x-signature': header } });
  }

  /** Place + pay + accept + ready: returns an order that is READY and being dispatched. */
  async function readyOrder(customer: { token: string }, restaurant: { id: string; token: string }, extra: Record<string, unknown> = {}) {
    const o = await api('POST', '/api/orders', {
      token: customer.token, headers: { 'idempotency-key': crypto.randomUUID() },
      body: { restaurant_id: restaurant.id, items: [{ name: 'Dosa', quantity: 2, price: 120 }], ...extra },
    });
    if (o.status !== 201) throw new Error(`create failed ${o.status} ${JSON.stringify(o.body)}`);
    const p = await pay(o.body.id, o.body.total);
    if (p.status !== 200) throw new Error(`pay failed ${p.status} ${JSON.stringify(p.body)}`);
    for (const s of ['ACCEPTED', 'READY']) {
      const r = await api('POST', `/api/orders/${o.body.id}/status`, { token: restaurant.token, body: { status: s } });
      if (r.status !== 200) throw new Error(`${s} failed ${r.status} ${JSON.stringify(r.body)}`);
    }
    return o.body as { id: string; total: number };
  }

  async function ping(rider: { id: string; token: string }, lat: number, lng: number, speed_kmh?: number) {
    return api('POST', `/api/riders/${rider.id}/location`, { token: rider.token, body: { lat, lng, ...(speed_kmh !== undefined ? { speed_kmh } : {}) } });
  }

  async function close() {
    await worker.close();
    await app.close();
    await pool.end();
    redis.disconnect();
    subscriber.disconnect();
    const { dispatchQueue } = await import('../src/modules/dispatch/queue.ts');
    await dispatchQueue().close().catch(() => {});
  }

  return { app, base, api, actors, signed, pay, readyOrder, ping, close, randomNear };
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function waitFor<T>(fn: () => Promise<T | null | undefined | false>, timeoutMs = 10_000, everyMs = 100): Promise<T> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('waitFor timed out');
    await sleep(everyMs);
  }
}

/** Minimal SSE client over fetch. */
export async function sseConnect(url: string) {
  const ctrl = new AbortController();
  const res = await fetch(url, { signal: ctrl.signal, headers: { accept: 'text/event-stream' } });
  const events: { event: string; data: any }[] = [];
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let buf = '';
  const done = (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let i: number;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const chunk = buf.slice(0, i); buf = buf.slice(i + 2);
          let event = 'message'; let data = '';
          for (const line of chunk.split('\n')) {
            if (line.startsWith('event: ')) event = line.slice(7);
            else if (line.startsWith('data: ')) data += line.slice(6);
          }
          if (data) events.push({ event, data: JSON.parse(data) });
        }
      }
    } catch { /* aborted */ }
  })();
  return { status: res.status, headers: res.headers, events, close: () => { ctrl.abort(); return done; }, finished: done };
}
