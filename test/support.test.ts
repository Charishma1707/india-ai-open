import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp, waitFor } from './helpers.ts';

let h: Awaited<ReturnType<typeof startTestApp>>;
let agent: typeof import('../src/modules/support/agent.ts');
before(async () => { h = await startTestApp(); agent = await import('../src/modules/support/agent.ts'); });
after(async () => { await h.close(); });

test('"where is my order?" is answered from real data via tool calls', async () => {
  const a = await h.actors({ restaurants: 1, customers: 1, riders: 1 });
  const [c] = a.customers;
  const placed = (await h.api('POST', '/api/orders', { token: c.token, headers: { 'idempotency-key': crypto.randomUUID() }, body: { restaurant_id: a.restaurants[0].id, items: [{ name: 'Idli', quantity: 3, price: 40 }] } })).body;
  let r = await h.api('POST', '/api/support/ask', { token: c.token, body: { question: 'Where is my order?' } });
  assert.equal(r.status, 200);
  assert.equal(r.body.order_id, placed.id);
  assert.equal(r.body.facts.status, 'PLACED');
  assert.match(r.body.answer, /payment/i);
  assert.ok(r.body.tool_calls.some((t: any) => t.name === 'get_order_status'));

  await h.pay(placed.id, placed.total);
  await h.api('POST', `/api/orders/${placed.id}/status`, { token: a.restaurants[0].token, body: { status: 'ACCEPTED' } });
  r = await h.api('POST', '/api/support/ask', { token: c.token, body: { question: 'when will it arrive', order_id: placed.id } });
  assert.equal(r.body.facts.status, 'ACCEPTED');
  assert.match(r.body.answer, /preparing/i);
  assert.doesNotMatch(r.body.answer, /delivered|picked up/i);
});

test('"why is it late?" uses the delay classifier (rider offers timing out)', async () => {
  const a = await h.actors({ restaurants: 1, customers: 1, riders: 1 });
  const rest = a.restaurants[0].location;
  await h.ping(a.riders[0], rest.lat, rest.lng);
  const o = await h.readyOrder(a.customers[0], a.restaurants[0]);
  const db = await import('../src/lib/db.ts');
  // two offers that the rider let expire, and the promise time already passed
  await waitFor(async () => (await db.query(`SELECT 1 FROM offers WHERE order_id = $1`, [o.id]))[0]);
  await db.query(`UPDATE offers SET status = 'EXPIRED' WHERE order_id = $1`, [o.id]);
  await db.query(`INSERT INTO offers (order_id, rider_id, status, expires_at) VALUES ($1, $2, 'EXPIRED', now())`, [o.id, a.riders[0].id]);
  await db.query(`UPDATE orders SET promised_at = now() - interval '10 minutes' WHERE id = $1`, [o.id]);
  const r = await h.api('POST', '/api/support/ask', { token: a.customers[0].token, body: { question: 'Why is my order so late??', order_id: o.id } });
  assert.equal(r.body.intent, 'why_is_it_late');
  assert.equal(r.body.delay.is_late, true);
  assert.ok(r.body.delay.reasons.some((x: any) => x.code === 'RIDER_OFFER_TIMEOUTS'));
  assert.match(r.body.answer, /late/i);

  const admin = (await h.actors({ admins: 1 })).admins![0];
  const ops = await h.api('GET', '/api/admin/delays?only_late=true', { token: admin.token });
  assert.equal(ops.status, 200);
  assert.ok(ops.body.orders.some((x: any) => x.order_id === o.id));
  assert.ok(ops.body.summary.by_reason.RIDER_OFFER_TIMEOUTS >= 1);
  const forbidden = await h.api('GET', '/api/admin/delays', { token: a.customers[0].token });
  assert.equal(forbidden.status, 403);
});

test('cannot ask about someone else\'s order', async () => {
  const a = await h.actors({ restaurants: 1, customers: 2 });
  const o = (await h.api('POST', '/api/orders', { token: a.customers[0].token, headers: { 'idempotency-key': crypto.randomUUID() }, body: { restaurant_id: a.restaurants[0].id, items: [{ name: 'x', quantity: 1, price: 10 }] } })).body;
  const r = await h.api('POST', '/api/support/ask', { token: a.customers[1].token, body: { question: 'where is it', order_id: o.id } });
  assert.equal(r.status, 404);
});

test('grounding guard rejects answers that claim progress the data does not show', () => {
  assert.equal(agent.contradictsFacts('Good news, your order has been delivered!', 'PICKED_UP'), 'DELIVERED');
  assert.equal(agent.contradictsFacts('Your rider has picked up your order and is on the way to you.', 'ACCEPTED'), 'PICKED_UP');
  assert.equal(agent.contradictsFacts('Your order was cancelled.', 'READY'), 'CANCELLED');
  assert.equal(agent.contradictsFacts('Your order has not been delivered yet; the rider is on the way to you.', 'PICKED_UP'), null);
  assert.equal(agent.contradictsFacts('The restaurant is preparing your food.', 'ACCEPTED'), null);
  assert.equal(agent.classifyIntent('why is it taking so long'), 'why_is_it_late');
  assert.equal(agent.classifyIntent('where is my order'), 'where_is_my_order');
});
