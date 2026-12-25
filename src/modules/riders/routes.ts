import type { FastifyInstance } from 'fastify';
import { config } from '../../config.ts';
import { query } from '../../lib/db.ts';
import { requireSelfRider } from '../../lib/auth.ts';
import { notFound } from '../../lib/errors.ts';
import { errResponses } from '../../lib/schemas.ts';
import { subscribe } from '../../lib/bus.ts';
import { keys } from '../../lib/redis.ts';
import { getRiderLocation, recordPing } from './location.ts';
import { acceptOffer, pendingOffersForRider, rejectOffer } from '../dispatch/service.ts';
import { toOrderJson, type OrderRow } from '../orders/model.ts';
import { openSse } from '../tracking/sse.ts';

const idParams = { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] };
const offerParams = { type: 'object', properties: { id: { type: 'string' }, offerId: { type: 'string' } }, required: ['id', 'offerId'] };

async function assertRiderExists(id: string) {
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw notFound('Rider');
  const [r] = await query('SELECT 1 FROM riders WHERE id = $1', [id]);
  if (!r) throw notFound('Rider');
}

export async function riderRoutes(app: FastifyInstance) {
  app.post('/api/riders/:id/location', {
    config: { rateLimit: { max: config.locationRateLimitPerMin, timeWindow: '1 minute' } },
    schema: {
      tags: ['riders'],
      summary: 'Rider location ping (expected every ~5s). Stored only in Redis (GEO + hash); no SQL write per ping.',
      params: idParams,
      body: {
        type: 'object', required: ['lat', 'lng'],
        properties: {
          lat: { type: 'number', minimum: -90, maximum: 90 },
          lng: { type: 'number', minimum: -180, maximum: 180 },
          speed_kmh: { type: 'number', minimum: 0, maximum: 200 },
          heading: { type: 'number', minimum: 0, maximum: 360 },
          accuracy_m: { type: 'number', minimum: 0 },
        },
      },
      response: errResponses(400, 401, 403, 404, 429),
    },
  }, async (req, reply) => {
    const { id } = req.params as { id: string };
    requireSelfRider(req, id);
    const b = req.body as { lat: number; lng: number; speed_kmh?: number; heading?: number };
    const r = await recordPing(id, b);
    reply.status(202);
    return { ok: true, stored: r.stored, ...(r.stored ? {} : { throttled: true }), online: true, active_orders: r.active_orders.length };
  });

  app.get('/api/riders/:id', {
    schema: { tags: ['riders'], summary: 'Rider status: online/offline, capacity, load, last location', params: idParams, response: errResponses(401, 403, 404) },
  }, async (req) => {
    const { id } = req.params as { id: string };
    requireSelfRider(req, id);
    const [r] = await query<{ capacity: number; active_orders: number; name: string }>(
      'SELECT r.capacity, r.active_orders, u.name FROM riders r JOIN users u ON u.id = r.id WHERE r.id = $1', [id]);
    if (!r) throw notFound('Rider');
    const loc = await getRiderLocation(id);
    return { id, name: r.name, capacity: r.capacity, active_orders: r.active_orders, online: loc?.online ?? false, last_seen: loc?.last_seen ?? null, location: loc ? { lat: loc.lat, lng: loc.lng } : null };
  });

  app.get('/api/riders/:id/orders', {
    schema: { tags: ['riders'], summary: 'Orders currently assigned to the rider', params: idParams, response: errResponses(401, 403) },
  }, async (req) => {
    const { id } = req.params as { id: string };
    requireSelfRider(req, id);
    const rows = await query<OrderRow>(`SELECT * FROM orders WHERE rider_id = $1 AND status IN ('READY','PICKED_UP') ORDER BY assigned_at`, [id]);
    return { orders: rows.map(toOrderJson) };
  });

  app.get('/api/riders/:id/offers', {
    schema: {
      tags: ['riders'], summary: 'Live (pending, unexpired) offers for this rider',
      params: idParams,
      response: {
        200: { type: 'object', properties: { offers: { type: 'array', items: { type: 'object', additionalProperties: true, properties: { offer_id: { type: 'string' }, order_id: { type: 'string' } } } } } },
        ...errResponses(401, 403, 404),
      },
    },
  }, async (req) => {
    const { id } = req.params as { id: string };
    requireSelfRider(req, id);
    await assertRiderExists(id);
    return { offers: await pendingOffersForRider(id) };
  });

  app.post('/api/riders/:id/offers/:offerId/accept', {
    schema: {
      tags: ['riders'],
      summary: 'Accept an offer within its 30s window',
      description: '200 on success (repeat accepts of the same offer are idempotent). 409 OFFER_EXPIRED after the window (order already re-offered), ORDER_NOT_AVAILABLE if someone else has it, RIDER_AT_CAPACITY, OFFER_NOT_PENDING.',
      params: offerParams,
      response: errResponses(401, 403, 404, 409),
    },
  }, async (req) => {
    const { id, offerId } = req.params as { id: string; offerId: string };
    requireSelfRider(req, id);
    return acceptOffer(id, offerId);
  });

  app.post('/api/riders/:id/offers/:offerId/reject', {
    schema: { tags: ['riders'], summary: 'Decline an offer; the order moves to the next rider immediately', params: offerParams, response: errResponses(401, 403, 404, 409) },
  }, async (req) => {
    const { id, offerId } = req.params as { id: string; offerId: string };
    requireSelfRider(req, id);
    return rejectOffer(id, offerId);
  });

  app.get('/api/riders/:id/offers/stream', {
    schema: { tags: ['riders'], summary: 'SSE stream of offers for this rider (events: offer, offer_expired). Token via header or ?token=', params: idParams },
  }, async (req, reply) => {
    const { id } = req.params as { id: string };
    requireSelfRider(req, id);
    const sse = openSse(req, reply);
    sse.send('offers', { offers: await pendingOffersForRider(id) });
    const unsub = await subscribe(keys.riderChannel(id), (event, data) => sse.send(event, data));
    sse.onClose(unsub);
  });
}
