// G2 simulator: N moving riders + M orders end-to-end against a running deployment.
//   node scripts/simulate.ts --base http://localhost:3000 --riders 100 --orders 200
// Riders ping every --ping-ms (default 5000), poll offers every second, ignore ~10% of offers
// (exercising the 30s timeout path), ride to the restaurant, pick up and deliver.
import { createHmac } from 'node:crypto';
import { haversineM, jitter, stepToward, type LatLng } from '../src/lib/geo.ts';

const arg = (name: string, def: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : process.env[`SIM_${name.toUpperCase().replace(/-/g, '_')}`] ?? def;
};
const BASE = arg('base', 'http://localhost:3000').replace(/\/$/, '');
const RIDERS = Number(arg('riders', '100'));
const ORDERS = Number(arg('orders', '200'));
const RESTAURANTS = Number(arg('restaurants', '20'));
const SPAWN_S = Number(arg('spawn-seconds', '60'));
const PING_MS = Number(arg('ping-ms', '5000'));
const SPEED_KMH = Number(arg('speed-kmh', '150')); // time-compressed so the run finishes in minutes
const IGNORE = Number(arg('ignore-rate', '0.1'));
const TIMEOUT_S = Number(arg('timeout-seconds', '600'));
const SECRET = arg('webhook-secret', 'whsec_aiopen_r2_test');
const NEAR = { lat: 12.9352, lng: 77.6245 }; // Koramangala, Bengaluru

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function api(method: string, path: string, token?: string, body?: unknown, headers: Record<string, string> = {}) {
  const h: Record<string, string> = { ...headers };
  if (token) h.authorization = `Bearer ${token}`;
  if (body !== undefined && !h['content-type']) h['content-type'] = 'application/json';
  // Retry transport failures (connection resets, DNS blips) instead of crashing the run.
  // Callers treat the replay-style answers a retried write can get (idempotent replay, 409) as success.
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(BASE + path, { method, headers: h, body: typeof body === 'string' ? body : body === undefined ? undefined : JSON.stringify(body) });
      const text = await res.text();
      let json: any = null; try { json = text ? JSON.parse(text) : null; } catch { json = text; }
      return { status: res.status, body: json };
    } catch (e) {
      stats.netRetries++;
      if (attempt >= 5) { stats.netErrors++; return { status: 0, body: null as any }; }
      await sleep(400 * attempt);
    }
  }
}

// Move an order to `status`; a retried request whose first attempt already landed counts as done.
async function advance(orderId: string, token: string, status: string) {
  const r = await api('POST', `/api/orders/${orderId}/status`, token, { status });
  if (r.status === 200) return true;
  if (r.status === 409 || r.status === 0) {
    const o = await api('GET', `/api/orders/${orderId}`, token);
    return o.body?.status === status;
  }
  return false;
}

const stats = {
  created: 0, paid: 0, ready: 0, assigned: 0, picked: 0, delivered: 0, offersSeen: 0, offersIgnored: 0,
  acceptOk: 0, acceptExpired: 0, acceptOther: 0, doubleAssign: 0, overCapacity: 0, errors: 0,
  // orders left READY by an earlier (interrupted) run that this run's riders picked up and delivered
  leftoverAssigned: 0, leftoverDelivered: 0, netRetries: 0, netErrors: 0,
};
const ownOrders = new Set<string>();
const readyAt = new Map<string, number>();
const assignLatency: number[] = [];
const winner = new Map<string, string>();

async function main() {
  console.log(`Simulating ${RIDERS} riders, ${ORDERS} orders against ${BASE}`);
  const a = await api('POST', '/api/eval/actors', undefined, { riders: RIDERS, restaurants: RESTAURANTS, customers: ORDERS, admins: 1, near: NEAR, rider_capacity: 2 });
  if (a.status !== 200) throw new Error(`eval/actors failed: ${a.status} ${JSON.stringify(a.body)}`);
  const { riders, restaurants, customers, admins } = a.body;
  const restById = new Map<string, any>(restaurants.map((r: any) => [r.id, r]));
  let stopping = false;

  // ---- riders
  const riderLoops = riders.map(async (r: any) => {
    let pos: LatLng = jitter(NEAR, 3000);
    let wander: LatLng = jitter(NEAR, 3000);
    const carrying = new Map<string, { pickup: LatLng; drop: LatLng; picked: boolean }>();
    let lastPing = 0;
    const ignored = new Set<string>();
    while (!stopping) {
      const now = Date.now();
      if (now - lastPing >= PING_MS) {
        // move
        const step = (SPEED_KMH / 3.6) * ((now - (lastPing || now)) / 1000);
        const job = [...carrying.entries()].find(([, j]) => !j.picked) ?? [...carrying.entries()][0];
        const target = job ? (job[1].picked ? job[1].drop : job[1].pickup) : wander;
        pos = stepToward(pos, target, step || 1);
        if (!job && haversineM(pos, wander) < 50) wander = jitter(NEAR, 3000);
        lastPing = now;
        const p = await api('POST', `/api/riders/${r.id}/location`, r.token, { lat: pos.lat, lng: pos.lng });
        if (p.status >= 400) stats.errors++;
        const own = (id: string) => ownOrders.has(id);
        // arrivals
        for (const [orderId, j] of carrying) {
          if (!j.picked && haversineM(pos, j.pickup) < 60) {
            // pick up every order waiting at this restaurant (batching)
            for (const [oid, jj] of carrying) {
              if (!jj.picked && haversineM(pos, jj.pickup) < 60) {
                if (await advance(oid, r.token, 'PICKED_UP')) { jj.picked = true; if (own(oid)) stats.picked++; }
              }
            }
          } else if (j.picked && haversineM(pos, j.drop) < 60) {
            if (await advance(orderId, r.token, 'DELIVERED')) { carrying.delete(orderId); if (own(orderId)) stats.delivered++; else stats.leftoverDelivered++; }
            else stats.errors++;
          }
        }
      }
      // offers
      const offers = await api('GET', `/api/riders/${r.id}/offers`, r.token);
      for (const f of offers.body?.offers ?? []) {
        if (ignored.has(f.offer_id)) continue;
        stats.offersSeen++;
        if (Math.random() < IGNORE) { ignored.add(f.offer_id); stats.offersIgnored++; continue; }
        const res = await api('POST', `/api/riders/${r.id}/offers/${f.offer_id}/accept`, r.token);
        if (res.status === 200 && !res.body.idempotent) {
          stats.acceptOk++;
          if (ownOrders.has(f.order_id)) stats.assigned++; else stats.leftoverAssigned++;
          if (winner.has(f.order_id) && winner.get(f.order_id) !== r.id) stats.doubleAssign++;
          winner.set(f.order_id, r.id);
          const t0 = readyAt.get(f.order_id); if (t0) assignLatency.push(Date.now() - t0);
          carrying.set(f.order_id, { pickup: res.body.order.pickup, drop: res.body.order.dropoff, picked: false });
          if (carrying.size > r.capacity) stats.overCapacity++;
        } else if (res.body?.error?.code === 'OFFER_EXPIRED') stats.acceptExpired++;
        else if (res.status !== 200) stats.acceptOther++;
      }
      await sleep(1000 + Math.random() * 200);
    }
  });

  // ---- orders
  const orderFlows: Promise<void>[] = [];
  for (let i = 0; i < ORDERS; i++) {
    const c = customers[i];
    const rest = restaurants[i % restaurants.length];
    orderFlows.push((async () => {
      await sleep((SPAWN_S * 1000 * i) / ORDERS);
      const o = await api('POST', '/api/orders', c.token, { restaurant_id: rest.id, items: [{ name: 'Masala Dosa', quantity: 1 + (i % 3), price: 90 }, { name: 'Filter Coffee', quantity: 1, price: 40 }] }, { 'idempotency-key': `sim-${i}-${c.id}` });
      if (o.status !== 201 && o.status !== 200) { stats.errors++; return; }   // 200 = idempotent replay of a retried create
      ownOrders.add(o.body.id);
      stats.created++;
      const evt = JSON.stringify({ id: `evt_sim_${o.body.id}`, type: 'payment.succeeded', data: { order_id: o.body.id, amount: o.body.total } });
      const t = Math.floor(Date.now() / 1000);
      const sig = `t=${t},v1=${createHmac('sha256', SECRET).update(`${t}.${evt}`).digest('hex')}`;
      const p = await api('POST', '/api/payments/webhook', undefined, evt, { 'content-type': 'application/json', 'x-signature': sig });
      if (p.status !== 200 && !(p.status === 409 && p.body?.error?.code === 'DUPLICATE_EVENT')) { stats.errors++; return; }   // 409 = retried delivery
      stats.paid++;
      const restTok = restById.get(rest.id).token;
      await sleep(300 + Math.random() * 700);
      if (!(await advance(o.body.id, restTok, 'ACCEPTED'))) { stats.errors++; return; }
      await sleep(1000 + Math.random() * 3000);
      if (!(await advance(o.body.id, restTok, 'READY'))) { stats.errors++; return; }
      readyAt.set(o.body.id, Date.now());
      stats.ready++;
    })());
  }

  const report = setInterval(() => console.log(JSON.stringify(stats)), 5000);
  const deadline = Date.now() + TIMEOUT_S * 1000;
  await Promise.all(orderFlows);
  while (stats.delivered < stats.ready && Date.now() < deadline) await sleep(1000);
  stopping = true;
  clearInterval(report);
  await Promise.all(riderLoops);

  const server = await api('GET', '/api/admin/stats', admins[0].token);
  assignLatency.sort((x, y) => x - y);
  const pct = (q: number) => assignLatency.length ? Math.round(assignLatency[Math.min(assignLatency.length - 1, Math.floor(q * assignLatency.length))]) : null;
  const summary = {
    ...stats,
    assign_latency_ms: { p50: pct(0.5), p95: pct(0.95), max: pct(1) },
    server_invariants: server.body?.invariants,
    verdict: stats.doubleAssign === 0 && stats.overCapacity === 0 &&
      server.body?.invariants?.orders_with_multiple_accepted_offers === 0 && server.body?.invariants?.riders_over_capacity === 0 ? 'PASS' : 'FAIL',
  };
  console.log('\nSUMMARY\n' + JSON.stringify(summary, null, 2));
  process.exit(summary.verdict === 'PASS' ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(1); });
