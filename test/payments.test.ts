import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp } from './helpers.ts';

let h: Awaited<ReturnType<typeof startTestApp>>;
before(async () => { h = await startTestApp(); });
after(async () => { await h.close(); });

async function newOrder() {
  const { customers: [c], restaurants: [r] } = await h.actors({ customers: 1, restaurants: 1 });
  const o = (await h.api('POST', '/api/orders', { token: c.token, headers: { 'idempotency-key': crypto.randomUUID() }, body: { restaurant_id: r.id, items: [{ name: 'Thali', quantity: 1, price: 199.5 }] } })).body;
  return { c, r, o };
}
const hook = (raw: string, sig: string) => h.api('POST', '/api/payments/webhook', { raw, headers: { 'x-signature': sig } });

test('valid webhook marks the order paid; replaying it is rejected and changes nothing', async () => {
  const { r, o } = await newOrder();
  const evt = { id: `evt_${crypto.randomUUID()}`, type: 'payment.succeeded', data: { order_id: o.id, amount: o.total } };
  const { raw, header } = h.signed(evt);
  const first = await hook(raw, header);
  assert.equal(first.status, 200);
  assert.equal(first.body.outcome, 'paid');
  const replay = await hook(raw, header);
  assert.equal(replay.status, 409);
  assert.equal(replay.body.error.code, 'DUPLICATE_EVENT');
  // concurrent duplicates: exactly one wins
  const evt2 = { id: `evt_${crypto.randomUUID()}`, type: 'payment.succeeded', data: { order_id: o.id, amount: o.total } };
  const s2 = h.signed(evt2);
  const burst = await Promise.all(Array.from({ length: 10 }, () => hook(s2.raw, s2.header)));
  assert.equal(burst.filter((b) => b.status === 200).length, 1);
  assert.equal(burst.filter((b) => b.status === 409).length, 9);
  assert.equal((await h.api('POST', `/api/orders/${o.id}/status`, { token: r.token, body: { status: 'ACCEPTED' } })).status, 200);
});

test('forged, tampered, stale and malformed signatures are rejected', async () => {
  const { o } = await newOrder();
  const evt = { id: `evt_${crypto.randomUUID()}`, type: 'payment.succeeded', data: { order_id: o.id, amount: o.total } };
  const wrongSecret = h.signed(evt, undefined, 'whsec_attacker');
  assert.equal((await hook(wrongSecret.raw, wrongSecret.header)).status, 401);
  const good = h.signed(evt);
  const tampered = good.raw.replace(String(o.total), '1');
  assert.equal((await hook(tampered, good.header)).status, 401);
  const stale = h.signed(evt, Math.floor(Date.now() / 1000) - 3600);
  const s = await hook(stale.raw, stale.header);
  assert.equal(s.status, 401);
  assert.equal(s.body.error.code, 'SIGNATURE_EXPIRED');
  assert.equal((await hook(good.raw, 'garbage')).status, 401);
  assert.equal((await h.api('POST', '/api/payments/webhook', { raw: good.raw })).status, 401);
  const got = await h.api('GET', `/api/orders/${o.id}`, { token: (await h.actors({ admins: 1 })).admins![0].token });
  assert.equal(got.body.payment_status, 'PENDING');
  // the rejected attempts did not burn the event id: the genuine event still lands
  assert.equal((await hook(good.raw, good.header)).status, 200);
});

test('amount mismatch is refused and the order stays unpaid', async () => {
  const { r, o } = await newOrder();
  const evt = { id: `evt_${crypto.randomUUID()}`, type: 'payment.succeeded', data: { order_id: o.id, amount: o.total - 50 } };
  const { raw, header } = h.signed(evt);
  const res = await hook(raw, header);
  assert.equal(res.status, 422);
  assert.equal(res.body.error.code, 'AMOUNT_MISMATCH');
  const acc = await h.api('POST', `/api/orders/${o.id}/status`, { token: r.token, body: { status: 'ACCEPTED' } });
  assert.equal(acc.status, 409);
  assert.equal(acc.body.error.code, 'PAYMENT_REQUIRED');
});

test('mock provider checkout delivers a signed webhook', async () => {
  const { c, o } = await newOrder();
  const r = await h.api('POST', '/api/payments/mock/checkout', { token: c.token, body: { order_id: o.id } });
  assert.equal(r.status, 202);
  let paid = false;
  for (let i = 0; i < 30 && !paid; i++) {
    await new Promise((res) => setTimeout(res, 100));
    paid = (await h.api('GET', `/api/orders/${o.id}`, { token: c.token })).body.payment_status === 'PAID';
  }
  assert.ok(paid);
});
