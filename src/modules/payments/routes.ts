import type { FastifyInstance } from 'fastify';
import { config } from '../../config.ts';
import { tx } from '../../lib/db.ts';
import { AppError, badRequest } from '../../lib/errors.ts';
import { publish } from '../../lib/bus.ts';
import { keys } from '../../lib/redis.ts';
import { authenticate } from '../../lib/auth.ts';
import { errResponses } from '../../lib/schemas.ts';
import { sign, verifySignature } from './signature.ts';
import { assertCanView, loadOrder, type OrderRow } from '../orders/model.ts';

type Outcome = 'paid' | 'already_paid' | 'failed' | 'ignored' | 'order_cancelled';

/**
 * Processing order matters:
 *  1. verify HMAC over the raw bytes + timestamp tolerance  (forged / stale → 401)
 *  2. insert the event id into payment_events in the same transaction as the order update
 *     (duplicate id → 409 DUPLICATE_EVENT, nothing re-applied: replay-safe and idempotent)
 *  3. amount must equal the order total (→ 422, transaction rolled back so a corrected event can still land)
 */
export async function processPaymentEvent(evt: any): Promise<{ outcome: Outcome; order_id: string | null }> {
  if (!evt || typeof evt !== 'object' || typeof evt.id !== 'string' || !evt.id || typeof evt.type !== 'string') {
    throw badRequest('Webhook body must include string id and type');
  }
  const orderId: string | null = typeof evt.data?.order_id === 'string' ? evt.data.order_id : null;
  const amount = evt.data?.amount;
  const relevant = evt.type === 'payment.succeeded' || evt.type === 'payment.failed';
  if (relevant && (!orderId || !/^[0-9a-f-]{36}$/i.test(orderId))) throw badRequest('data.order_id must be an order uuid');
  if (evt.type === 'payment.succeeded' && (typeof amount !== 'number' || !Number.isFinite(amount))) throw badRequest('data.amount must be a number');

  return tx(async (c) => {
    const ins = await c.query(
      `INSERT INTO payment_events (id, order_id, type, amount, outcome) VALUES ($1, $2, $3, $4, 'processing') ON CONFLICT (id) DO NOTHING`,
      [evt.id, orderId, evt.type, typeof amount === 'number' ? amount : null]);
    if (ins.rowCount === 0) throw new AppError(409, 'DUPLICATE_EVENT', `Event ${evt.id} was already processed`, { event_id: evt.id });

    let outcome: Outcome = 'ignored';
    if (relevant) {
      const { rows: [o] } = await c.query<OrderRow>('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [orderId]);
      if (!o) throw new AppError(404, 'NOT_FOUND', 'Order not found');
      if (evt.type === 'payment.succeeded') {
        if (Math.round(amount * 100) !== Math.round(o.total * 100)) {
          throw new AppError(422, 'AMOUNT_MISMATCH', `Paid amount ${amount} does not match order total ${o.total}`, { expected: o.total, received: amount });
        }
        if (o.payment_status === 'PAID') outcome = 'already_paid';
        else if (o.status === 'CANCELLED') outcome = 'order_cancelled'; // money in for a cancelled order → refund flow
        else {
          await c.query(`UPDATE orders SET payment_status = 'PAID', paid_at = now(), updated_at = now() WHERE id = $1`, [o.id]);
          outcome = 'paid';
        }
      } else if (o.payment_status !== 'PAID') {
        await c.query(`UPDATE orders SET payment_status = 'FAILED', updated_at = now() WHERE id = $1`, [o.id]);
        outcome = 'failed';
      }
      await c.query(`INSERT INTO order_events (order_id, type, data) VALUES ($1, 'payment', $2)`,
        [o.id, JSON.stringify({ event_id: evt.id, type: evt.type, amount, outcome })]);
    }
    await c.query(`UPDATE payment_events SET outcome = $2 WHERE id = $1`, [evt.id, outcome]);
    return { outcome, order_id: orderId };
  });
}

export async function paymentRoutes(app: FastifyInstance) {
  app.post('/api/payments/webhook', {
    schema: {
      tags: ['payments'], security: [],
      summary: 'Payment provider webhook (HMAC-signed)',
      description: 'Header `X-Signature: t=<unix>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`. Forged or stale (>300s) signatures → 401. A repeated event id → 409 DUPLICATE_EVENT with no side effects. Only after payment.succeeded can the restaurant accept the order.',
      body: {
        type: 'object', properties: {
          id: { type: 'string' }, type: { type: 'string', example: 'payment.succeeded' },
          data: { type: 'object', properties: { order_id: { type: 'string' }, amount: { type: 'number' } } },
        },
      },
      response: errResponses(400, 401, 404, 409, 422),
    },
  }, async (req) => {
    verifySignature(req.headers['x-signature'] as string | undefined, req.rawBody ?? '', config.webhookSecret, config.webhookToleranceSec);
    const r = await processPaymentEvent(req.body);
    if (r.order_id && r.outcome !== 'ignored') {
      await publish(keys.orderChannel(r.order_id), 'payment', { order_id: r.order_id, outcome: r.outcome, at: new Date().toISOString() });
    }
    return { received: true, ...r };
  });

  // Mock payment provider: "checkout" then the provider calls our webhook, signed, like a real PSP would.
  app.post('/api/payments/mock/checkout', {
    schema: {
      tags: ['payments'], summary: 'Mock provider: pay for an order; the provider then sends a signed payment.succeeded webhook',
      body: { type: 'object', required: ['order_id'], properties: { order_id: { type: 'string' }, fail: { type: 'boolean' } } },
      response: errResponses(400, 401, 404),
    },
  }, async (req, reply) => {
    const p = authenticate(req);
    const b = req.body as { order_id: string; fail?: boolean };
    const o = await loadOrder(b.order_id);
    await assertCanView(o, p);
    const evt = { id: `evt_${crypto.randomUUID()}`, type: b.fail ? 'payment.failed' : 'payment.succeeded', data: { order_id: o.id, amount: o.total } };
    const raw = JSON.stringify(evt);
    const port = (app.server.address() as { port: number } | null)?.port ?? config.port;
    setTimeout(() => {
      fetch(`http://127.0.0.1:${port}/api/payments/webhook`, {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-signature': sign(config.webhookSecret, raw) }, body: raw,
      }).catch((err) => app.log.error({ err: err.message }, 'mock provider webhook delivery failed'));
    }, 300);
    reply.status(202);
    return { checkout: 'pending', event_id: evt.id, order_id: o.id, amount: o.total };
  });
}
