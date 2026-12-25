// G1: dispatch race tests. These hammer the real worker + Postgres + Redis concurrently.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp, sleep, waitFor } from './helpers.ts';
import { jitter } from '../src/lib/geo.ts';

let h: Awaited<ReturnType<typeof startTestApp>>;
let db: typeof import('../src/lib/db.ts');
let dispatch: typeof import('../src/modules/dispatch/service.ts');
before(async () => {
  h = await startTestApp({ OFFER_TTL_MS: '1500' });
  db = await import('../src/lib/db.ts');
  dispatch = await import('../src/modules/dispatch/service.ts');
});
after(async () => { await h.close(); });

const offersOf = async (r: { id: string; token: string }) => (await h.api('GET', `/api/riders/${r.id}/offers`, { token: r.token })).body.offers as { offer_id: string; order_id: string }[];

test('the nearest online rider gets the offer; offline/unpinged riders are ignored', async () => {
  const a = await h.actors({ riders: 3, restaurants: 1, customers: 1 });
  const rest = a.restaurants[0].location;
  await h.ping(a.riders[0], rest.lat + 0.02, rest.lng);   // ~2.2 km
  await h.ping(a.riders[1], rest.lat + 0.002, rest.lng);  // ~220 m  <- nearest
  // riders[2] never pings: not available
  const o = await h.readyOrder(a.customers[0], a.restaurants[0]);
  const offer = await waitFor(async () => (await offersOf(a.riders[1]))[0]);
  assert.equal(offer.order_id, o.id);
  assert.equal((await offersOf(a.riders[0])).length, 0);
});

test('25 parallel dispatch attempts for one order create exactly one live offer', async () => {
  const a = await h.actors({ riders: 10, restaurants: 1, customers: 1 });
  const rest = a.restaurants[0].location;
  await Promise.all(a.riders.map((r) => { const p = jitter(rest, 1500); return h.ping(r, p.lat, p.lng); }));
  const o = await h.readyOrder(a.customers[0], a.restaurants[0]);
  await Promise.all(Array.from({ length: 25 }, () => dispatch.dispatchOrder(o.id)));
  // With a 1.5 s test TTL over a remote DB the offer may already have expired and been
  // re-offered, so check the invariant itself: once a live offer exists, every other
  // offer ever made for this order has expired -> the burst never produced two live offers.
  const rows = await waitFor(async () => {
    const r = await db.query<{ status: string }>(`SELECT status FROM offers WHERE order_id = $1`, [o.id]);
    return r.some((x) => x.status === 'PENDING') ? r : null;
  });
  assert.equal(rows.filter((x) => x.status !== 'EXPIRED').length, 1, JSON.stringify(rows));
});

test('database rejects a second live offer for the same order', async () => {
  const a = await h.actors({ riders: 2, restaurants: 1, customers: 1 });
  const rest = a.restaurants[0].location;
  await h.ping(a.riders[0], rest.lat, rest.lng);
  const o = await h.readyOrder(a.customers[0], a.restaurants[0]);
  await waitFor(async () => (await offersOf(a.riders[0]))[0]);
  await assert.rejects(
    db.query(`INSERT INTO offers (order_id, rider_id, expires_at) VALUES ($1, $2, now() + interval '30 seconds')`, [o.id, a.riders[1].id]),
    (e: any) => e.code === '23505');
});

test('concurrent accepts of one offer assign the order exactly once', async () => {
  const a = await h.actors({ riders: 1, restaurants: 1, customers: 1 });
  const rest = a.restaurants[0].location;
  await h.ping(a.riders[0], rest.lat, rest.lng);
  const o = await h.readyOrder(a.customers[0], a.restaurants[0]);
  const offer = await waitFor(async () => (await offersOf(a.riders[0]))[0]);
  const res = await Promise.all(Array.from({ length: 15 }, () =>
    h.api('POST', `/api/riders/${a.riders[0].id}/offers/${offer.offer_id}/accept`, { token: a.riders[0].token })));
  assert.ok(res.every((r) => r.status === 200));
  assert.equal(res.filter((r) => r.body.idempotent === false).length, 1);
  const [rider] = await db.query('SELECT active_orders FROM riders WHERE id = $1', [a.riders[0].id]);
  assert.equal(rider.active_orders, 1);
  const got = await h.api('GET', `/api/orders/${o.id}`, { token: a.customers[0].token });
  assert.equal(got.body.rider_id, a.riders[0].id);
});

test('a rider can never accept another rider\'s offer', async () => {
  const a = await h.actors({ riders: 2, restaurants: 1, customers: 1 });
  const rest = a.restaurants[0].location;
  await h.ping(a.riders[0], rest.lat, rest.lng);
  await h.readyOrder(a.customers[0], a.restaurants[0]);
  const offer = await waitFor(async () => (await offersOf(a.riders[0]))[0]);
  const steal = await h.api('POST', `/api/riders/${a.riders[1].id}/offers/${offer.offer_id}/accept`, { token: a.riders[1].token });
  assert.equal(steal.status, 404);
  const impersonate = await h.api('POST', `/api/riders/${a.riders[0].id}/offers/${offer.offer_id}/accept`, { token: a.riders[1].token });
  assert.equal(impersonate.status, 403);
});

test('accept after the 30s window (1.5s in tests) fails and the order moves to the next rider', async () => {
  const a = await h.actors({ riders: 2, restaurants: 1, customers: 1 });
  const rest = a.restaurants[0].location;
  await h.ping(a.riders[0], rest.lat + 0.001, rest.lng);
  await h.ping(a.riders[1], rest.lat + 0.01, rest.lng);
  const o = await h.readyOrder(a.customers[0], a.restaurants[0]);
  const first = await waitFor(async () => (await offersOf(a.riders[0]))[0]);
  await sleep(1700);
  const late = await h.api('POST', `/api/riders/${a.riders[0].id}/offers/${first.offer_id}/accept`, { token: a.riders[0].token });
  assert.equal(late.status, 409);
  assert.equal(late.body.error.code, 'OFFER_EXPIRED');
  const second = await waitFor(async () => (await offersOf(a.riders[1]))[0], 8000);
  assert.equal(second.order_id, o.id);
  const ok = await h.api('POST', `/api/riders/${a.riders[1].id}/offers/${second.offer_id}/accept`, { token: a.riders[1].token });
  assert.equal(ok.status, 200);
});

test('capacity: a rider with capacity 2 is never offered or given a 3rd order', async () => {
  const a = await h.actors({ riders: 1, restaurants: 1, customers: 4, rider_capacity: 2 });
  const rider = a.riders[0];
  const rest = a.restaurants[0].location;
  await h.ping(rider, rest.lat, rest.lng);
  const orders = await Promise.all(a.customers.map((c) => h.readyOrder(c, a.restaurants[0])));
  const accepted = new Set<string>();
  const end = Date.now() + 6000;
  while (Date.now() < end) {
    const offers = await offersOf(rider);
    assert.ok(offers.length <= 2, `rider saw ${offers.length} live offers`);
    await Promise.all(offers.map(async (f) => {
      const r = await h.api('POST', `/api/riders/${rider.id}/offers/${f.offer_id}/accept`, { token: rider.token });
      if (r.status === 200) accepted.add(f.order_id);
    }));
    await h.ping(rider, rest.lat, rest.lng);
    await sleep(150);
  }
  assert.equal(accepted.size, 2);
  const [r] = await db.query('SELECT active_orders, capacity FROM riders WHERE id = $1', [rider.id]);
  assert.equal(r.active_orders, 2);
  const [{ n }] = await db.query(`SELECT count(*)::int AS n FROM orders WHERE rider_id = $1`, [rider.id]);
  assert.equal(n, 2);
  // the other two are still waiting, unassigned
  const waiting = await db.query(`SELECT id FROM orders WHERE id = ANY($1::uuid[]) AND rider_id IS NULL`, [orders.map((o) => o.id)]);
  assert.equal(waiting.length, 2);
});

test('storm: 30 riders x cap 2, 60 orders, everyone accepting concurrently -> zero double assignment, zero over-capacity', async () => {
  const a = await h.actors({ riders: 30, restaurants: 5, customers: 60, rider_capacity: 2 });
  const center = a.near;
  await Promise.all(a.riders.map((r) => { const p = jitter(center, 2500); return h.ping(r, p.lat, p.lng); }));
  const orders = await Promise.all(a.customers.map((c, i) => h.readyOrder(c, a.restaurants[i % 5])));
  const wins = new Map<string, string[]>();
  let stop = false;
  const loops = a.riders.map(async (r) => {
    while (!stop) {
      const offers = await offersOf(r);
      // accept every offer twice, in parallel, to provoke races
      await Promise.all(offers.flatMap((f) => [0, 1].map(async () => {
        const res = await h.api('POST', `/api/riders/${r.id}/offers/${f.offer_id}/accept`, { token: r.token });
        if (res.status === 200 && res.body.idempotent === false) wins.set(f.order_id, [...(wins.get(f.order_id) ?? []), r.id]);
      })));
      const p = jitter(center, 2500);
      await h.ping(r, p.lat, p.lng);
      await sleep(100);
    }
  });
  await waitFor(async () => {
    const [{ n }] = await db.query(`SELECT count(*)::int AS n FROM orders WHERE id = ANY($1::uuid[]) AND rider_id IS NOT NULL`, [orders.map((o) => o.id)]);
    return n === 60;
  }, 45_000, 250);
  stop = true;
  await Promise.all(loops);

  for (const [orderId, riders] of wins) assert.equal(riders.length, 1, `order ${orderId} won by ${riders.length} riders`);
  assert.equal(wins.size, 60);
  const [inv] = await db.query(`SELECT
      (SELECT count(*)::int FROM (SELECT order_id FROM offers WHERE status = 'ACCEPTED' GROUP BY order_id HAVING count(*) > 1) x) AS dup,
      (SELECT count(*)::int FROM riders WHERE id = ANY($1::uuid[]) AND active_orders > capacity) AS over,
      (SELECT max(c)::int FROM (SELECT count(*) AS c FROM orders WHERE rider_id = ANY($1::uuid[]) GROUP BY rider_id) z) AS max_load`, [a.riders.map((r) => r.id)]);
  assert.equal(inv.dup, 0);
  assert.equal(inv.over, 0);
  assert.ok(inv.max_load <= 2);
});
