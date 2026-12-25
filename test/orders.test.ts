import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp } from './helpers.ts';

let h: Awaited<ReturnType<typeof startTestApp>>;
before(async () => { h = await startTestApp(); });
after(async () => { await h.close(); });

const body = (restaurant_id: string) => ({ restaurant_id, items: [{ name: 'Biryani', quantity: 1, price: 250 }, { name: 'Raita', quantity: 2, price: 30 }] });

test('auth: missing / bad tokens get the standard error shape', async () => {
  const a = await h.api('GET', '/api/orders');
  assert.equal(a.status, 401);
  assert.equal(a.body.error.code, 'UNAUTHORIZED');
  assert.ok(a.body.request_id);
  const b = await h.api('GET', '/api/orders', { token: 'not-a-jwt' });
  assert.equal(b.status, 401);
});

test('idempotent creation: same key returns the same order, never a duplicate', async () => {
  const { customers: [c], restaurants: [r] } = await h.actors({ customers: 1, restaurants: 1 });
  const key = crypto.randomUUID();
  const first = await h.api('POST', '/api/orders', { token: c.token, headers: { 'idempotency-key': key }, body: body(r.id) });
  assert.equal(first.status, 201);
  assert.equal(first.body.status, 'PLACED');
  assert.equal(first.body.total, 310);
  const again = await h.api('POST', '/api/orders', { token: c.token, headers: { 'idempotency-key': key }, body: body(r.id) });
  assert.equal(again.status, 200);
  assert.equal(again.body.id, first.body.id);
  assert.equal(again.headers.get('idempotent-replayed'), 'true');

  // 20 concurrent requests with one key -> exactly one order
  const key2 = crypto.randomUUID();
  const burst = await Promise.all(Array.from({ length: 20 }, () =>
    h.api('POST', '/api/orders', { token: c.token, headers: { 'idempotency-key': key2 }, body: body(r.id) })));
  const ids = new Set(burst.map((x) => x.body.id));
  assert.equal(ids.size, 1);
  assert.equal(burst.filter((x) => x.status === 201).length, 1);
  const list = await h.api('GET', '/api/orders', { token: c.token });
  assert.equal(list.body.orders.length, 2);

  const reused = await h.api('POST', '/api/orders', { token: c.token, headers: { 'idempotency-key': key }, body: { ...body(r.id), items: [{ name: 'Other', quantity: 1, price: 1 }] } });
  assert.equal(reused.status, 422);
  assert.equal(reused.body.error.code, 'IDEMPOTENCY_KEY_REUSED');
});

test('validation: missing Idempotency-Key, bad body, unknown restaurant', async () => {
  const { customers: [c], restaurants: [r] } = await h.actors({ customers: 1, restaurants: 1 });
  const noKey = await h.api('POST', '/api/orders', { token: c.token, body: body(r.id) });
  assert.equal(noKey.status, 400);
  assert.equal(noKey.body.error.code, 'VALIDATION_ERROR');
  const bad = await h.api('POST', '/api/orders', { token: c.token, headers: { 'idempotency-key': 'k1' }, body: { restaurant_id: 'nope', items: [{ quantity: -1, price: 'x' }] } });
  assert.equal(bad.status, 400);
  assert.ok(Array.isArray(bad.body.error.details));
  const unknown = await h.api('POST', '/api/orders', { token: c.token, headers: { 'idempotency-key': 'k2' }, body: body(crypto.randomUUID()) });
  assert.equal(unknown.status, 404);
  const asRider = await h.actors({ riders: 1 });
  const forbidden = await h.api('POST', '/api/orders', { token: asRider.riders[0].token, headers: { 'idempotency-key': 'k3' }, body: body(r.id) });
  assert.equal(forbidden.status, 403);
  const badJson = await h.api('POST', '/api/orders', { token: c.token, headers: { 'idempotency-key': 'k4' }, raw: '{not json' });
  assert.equal(badJson.status, 400);
  assert.equal(badJson.body.error.code, 'INVALID_JSON');
});

test('state machine: illegal transitions and wrong roles are rejected', async () => {
  const { customers: [c], restaurants: [r, other], riders: [rider] } = await h.actors({ customers: 1, restaurants: 2, riders: 1 });
  const o = (await h.api('POST', '/api/orders', { token: c.token, headers: { 'idempotency-key': crypto.randomUUID() }, body: body(r.id) })).body;
  const st = (token: string, status: string) => h.api('POST', `/api/orders/${o.id}/status`, { token, body: { status } });

  let x = await st(r.token, 'READY');            // skip ACCEPTED
  assert.equal(x.status, 409); assert.equal(x.body.error.code, 'INVALID_TRANSITION');
  x = await st(r.token, 'DELIVERED');
  assert.equal(x.status, 409);
  x = await st(c.token, 'ACCEPTED');             // customers cannot accept
  assert.equal(x.status, 403);
  x = await st(other.token, 'ACCEPTED');         // not this restaurant's order
  assert.equal(x.status, 403);
  x = await st(rider.token, 'ACCEPTED');
  assert.equal(x.status, 403);
  x = await st(r.token, 'ACCEPTED');             // not paid yet
  assert.equal(x.status, 409); assert.equal(x.body.error.code, 'PAYMENT_REQUIRED');
  x = await st(r.token, 'BOGUS');
  assert.equal(x.status, 400);

  assert.equal((await h.pay(o.id, o.total)).status, 200);
  assert.equal((await st(r.token, 'ACCEPTED')).status, 200);
  x = await st(c.token, 'CANCELLED');            // customer can no longer cancel once accepted
  assert.equal(x.status, 403);
  x = await st(r.token, 'ACCEPTED');             // same-state is not a transition
  assert.equal(x.status, 409);
  x = await st(r.token, 'PICKED_UP');
  assert.equal(x.status, 403);                   // restaurants never pick up
  assert.equal((await st(r.token, 'READY')).status, 200);
  x = await st(r.token, 'CANCELLED');            // only admin may cancel READY
  assert.equal(x.status, 403);

  const got = await h.api('GET', `/api/orders/${o.id}`, { token: c.token });
  assert.equal(got.body.status, 'READY');
  assert.ok(got.body.timeline.some((e: any) => e.type === 'payment'));
  assert.ok(got.body.tracking.eta_seconds > 0);
});

test('cancellation rules: customer can cancel a PLACED order; terminal states are final', async () => {
  const { customers: [c, stranger], restaurants: [r] } = await h.actors({ customers: 2, restaurants: 1 });
  const o = (await h.api('POST', '/api/orders', { token: c.token, headers: { 'idempotency-key': crypto.randomUUID() }, body: body(r.id) })).body;
  const peek = await h.api('GET', `/api/orders/${o.id}`, { token: stranger.token });
  assert.equal(peek.status, 404);                // other customers cannot see it
  const x = await h.api('POST', `/api/orders/${o.id}/status`, { token: c.token, body: { status: 'cancelled', reason: 'changed my mind' } });
  assert.equal(x.status, 200);
  assert.equal(x.body.status, 'CANCELLED');
  const y = await h.api('POST', `/api/orders/${o.id}/status`, { token: r.token, body: { status: 'ACCEPTED' } });
  assert.equal(y.status, 409);
});

test('docs are served', async () => {
  const r = await fetch(`${h.base}/docs/json`);
  assert.equal(r.status, 200);
  const spec = await r.json();
  assert.ok(spec.paths['/api/orders']);
  assert.ok(spec.paths['/api/riders/{id}/offers/{offerId}/accept']);
});
