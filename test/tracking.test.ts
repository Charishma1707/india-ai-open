import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp, sleep, sseConnect, waitFor } from './helpers.ts';

let h: Awaited<ReturnType<typeof startTestApp>>;
before(async () => { h = await startTestApp({ RIDER_OFFLINE_AFTER_MS: '2500', MIN_PING_INTERVAL_MS: '100' }); });
after(async () => { await h.close(); });

test('customer stream receives assignment, live rider location with a shrinking ETA, and status changes', async () => {
  const a = await h.actors({ riders: 1, restaurants: 1, customers: 1 });
  const [rider] = a.riders; const [c] = a.customers; const [r] = a.restaurants;
  const rest = r.location;
  await h.ping(rider, rest.lat + 0.01, rest.lng);
  const o = await h.readyOrder(c, r);

  const unauth = await h.api('GET', `/api/orders/${o.id}/track`);
  assert.equal(unauth.status, 401);
  const sse = await sseConnect(`${h.base}/api/orders/${o.id}/track?token=${c.token}`);
  assert.equal(sse.status, 200);
  assert.match(sse.headers.get('content-type') ?? '', /text\/event-stream/);
  await waitFor(async () => sse.events.find((e) => e.event === 'snapshot'));

  const offer = await waitFor(async () => (await h.api('GET', `/api/riders/${rider.id}/offers`, { token: rider.token })).body.offers[0]);
  assert.equal((await h.api('POST', `/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, { token: rider.token })).status, 200);
  await waitFor(async () => sse.events.find((e) => e.event === 'assigned'));

  // ride to the restaurant: ETA must go down as the rider approaches
  for (const f of [0.008, 0.005, 0.002, 0]) { await h.ping(rider, rest.lat + f, rest.lng, 20); await sleep(150); }
  const locs = await waitFor(async () => { const l = sse.events.filter((e) => e.event === 'location'); return l.length >= 4 && l; });
  assert.ok(locs[0].data.eta_seconds > locs.at(-1)!.data.eta_seconds, 'ETA should decrease as rider approaches');
  assert.equal(locs[0].data.phase, 'rider_to_restaurant');

  assert.equal((await h.api('POST', `/api/orders/${o.id}/status`, { token: rider.token, body: { status: 'PICKED_UP' } })).status, 200);
  await waitFor(async () => sse.events.find((e) => e.event === 'status' && e.data.status === 'PICKED_UP'));
  const drop = (await h.api('GET', `/api/orders/${o.id}`, { token: c.token })).body.dropoff;
  await h.ping(rider, (rest.lat + drop.lat) / 2, (rest.lng + drop.lng) / 2, 25);
  const toCustomer = await waitFor(async () => sse.events.find((e) => e.event === 'location' && e.data.phase === 'rider_to_customer'));
  assert.ok(toCustomer.data.eta_seconds > 0 && toCustomer.data.eta_seconds < 3600);

  assert.equal((await h.api('POST', `/api/orders/${o.id}/status`, { token: rider.token, body: { status: 'DELIVERED' } })).status, 200);
  await waitFor(async () => sse.events.find((e) => e.event === 'status' && e.data.status === 'DELIVERED'));
  await sse.finished; // server closes the stream after delivery
  const [row] = await (await import('../src/lib/db.ts')).query('SELECT active_orders FROM riders WHERE id = $1', [rider.id]);
  assert.equal(row.active_orders, 0);
});

test('riders silent past the threshold go offline and stop receiving offers', async () => {
  const a = await h.actors({ riders: 1, restaurants: 1, customers: 1 });
  const [rider] = a.riders;
  const rest = a.restaurants[0].location;
  await h.ping(rider, rest.lat, rest.lng);
  assert.equal((await h.api('GET', `/api/riders/${rider.id}`, { token: rider.token })).body.online, true);
  await sleep(3200);
  assert.equal((await h.api('GET', `/api/riders/${rider.id}`, { token: rider.token })).body.online, false);
  await h.readyOrder(a.customers[0], a.restaurants[0]);
  await sleep(1200);
  assert.equal((await h.api('GET', `/api/riders/${rider.id}/offers`, { token: rider.token })).body.offers.length, 0);
  await h.ping(rider, rest.lat, rest.lng); // back online -> gets it
  await waitFor(async () => (await h.api('GET', `/api/riders/${rider.id}/offers`, { token: rider.token })).body.offers[0], 8000);
});

test('location validation', async () => {
  const a = await h.actors({ riders: 1 });
  const bad = await h.api('POST', `/api/riders/${a.riders[0].id}/location`, { token: a.riders[0].token, body: { lat: 200, lng: 0 } });
  assert.equal(bad.status, 400);
  assert.equal(bad.body.error.code, 'VALIDATION_ERROR');
});
