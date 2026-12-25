import type { FastifyInstance } from 'fastify';
import { authenticate, requireRole } from '../../lib/auth.ts';
import { query } from '../../lib/db.ts';
import { errResponses, orderSchema } from '../../lib/schemas.ts';
import { createOrder, transitionOrder } from './service.ts';
import { assertCanView, loadOrder, orderEvents, toOrderJson, type OrderRow } from './model.ts';
import { getRiderLocation } from '../riders/location.ts';
import { computeEta } from '../tracking/eta.ts';

export async function buildOrderView(o: OrderRow, withTimeline = true) {
  const loc = o.rider_id ? await getRiderLocation(o.rider_id) : null;
  const eta = computeEta({
    status: o.status, has_rider: !!o.rider_id, accepted_at: o.accepted_at,
    rider: loc, pickup: { lat: o.pickup_lat, lng: o.pickup_lng }, drop: { lat: o.drop_lat, lng: o.drop_lng },
  });
  return {
    ...toOrderJson(o),
    tracking: {
      ...eta,
      rider: o.rider_id ? { id: o.rider_id, location: loc ? { lat: loc.lat, lng: loc.lng } : null, online: loc?.online ?? false, last_seen: loc?.last_seen ?? null } : null,
    },
    ...(withTimeline ? { timeline: await orderEvents(o.id) } : {}),
  };
}

export async function orderRoutes(app: FastifyInstance) {
  app.post('/api/orders', {
    schema: {
      tags: ['orders'],
      summary: 'Place an order (customer). Requires Idempotency-Key; retries with the same key return the same order.',
      description: 'Total is computed server-side from items (price x quantity). Dropoff defaults to the customer\'s saved location. Replays return 200 with header Idempotent-Replayed: true; reusing a key with a different body returns 422.',
      headers: { type: 'object', properties: { 'idempotency-key': { type: 'string', description: 'Required. Unique per logical order, max 255 chars' } } },
      body: {
        type: 'object', additionalProperties: true,
        properties: {
          restaurant_id: { type: 'string', format: 'uuid' },
          items: { type: 'array', items: { type: 'object', properties: { name: { type: 'string' }, quantity: { type: 'integer', minimum: 1 }, price: { type: 'number', minimum: 0 } } } },
          dropoff: { type: 'object', properties: { lat: { type: 'number' }, lng: { type: 'number' } } },
          notes: { type: 'string' },
        },
      },
      response: { 201: { description: 'Created', ...orderSchema }, 200: { description: 'Idempotent replay', ...orderSchema }, ...errResponses(400, 401, 403, 404, 422) },
    },
  }, async (req, reply) => {
    const p = authenticate(req);
    const { order, replayed } = await createOrder(p, req.headers['idempotency-key'] as string | undefined, req.body);
    reply.status(replayed ? 200 : 201);
    if (replayed) reply.header('Idempotent-Replayed', 'true');
    return toOrderJson(order);
  });

  app.get('/api/orders', {
    schema: {
      tags: ['orders'], summary: 'List my orders (customer/restaurant/rider) or all orders (admin)',
      querystring: { type: 'object', properties: { status: { type: 'string' }, limit: { type: 'integer', minimum: 1, maximum: 200, default: 50 } } },
      response: errResponses(401),
    },
  }, async (req) => {
    const p = authenticate(req);
    const q = req.query as { status?: string; limit: number };
    const col = { customer: 'customer_id', restaurant: 'restaurant_id', rider: 'rider_id', admin: null }[p.role];
    const where: string[] = []; const params: unknown[] = [];
    if (col) { params.push(p.id); where.push(`${col} = $${params.length}`); }
    if (q.status) { params.push(q.status.toUpperCase()); where.push(`status = $${params.length}`); }
    params.push(q.limit ?? 50);
    const rows = await query<OrderRow>(`SELECT * FROM orders ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY created_at DESC LIMIT $${params.length}`, params);
    return { orders: rows.map(toOrderJson) };
  });

  app.get('/api/orders/:id', {
    schema: {
      tags: ['orders'], summary: 'Get an order with live tracking info (rider position, ETA) and its event timeline',
      params: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
      response: { 200: orderSchema, ...errResponses(401, 403, 404) },
    },
  }, async (req) => {
    const p = authenticate(req);
    const o = await loadOrder((req.params as { id: string }).id);
    await assertCanView(o, p);
    return buildOrderView(o);
  });

  app.post('/api/orders/:id/status', {
    schema: {
      tags: ['orders'],
      summary: 'Move an order through its state machine',
      description: 'Legal: PLACED→ACCEPTED (restaurant, only after payment), ACCEPTED→READY (restaurant; triggers dispatch), READY→PICKED_UP and PICKED_UP→DELIVERED (assigned rider). Cancel: PLACED (customer/restaurant/admin), ACCEPTED (restaurant/admin), READY (admin). Anything else → 409 INVALID_TRANSITION.',
      params: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
      body: {
        type: 'object', required: ['status'],
        properties: { status: { type: 'string', description: 'Target status' }, reason: { type: 'string', maxLength: 500 } },
      },
      response: { 200: orderSchema, ...errResponses(400, 401, 403, 404, 409) },
    },
  }, async (req) => {
    const p = requireRole(req, 'customer', 'restaurant', 'rider', 'admin');
    const b = req.body as { status: string; reason?: string };
    const o = await transitionOrder((req.params as { id: string }).id, b.status, p, b.reason);
    return buildOrderView(o, false);
  });
}
