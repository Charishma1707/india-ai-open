import type { FastifyInstance } from 'fastify';
import { authenticate } from '../../lib/auth.ts';
import { subscribe } from '../../lib/bus.ts';
import { keys } from '../../lib/redis.ts';
import { assertCanView, loadOrder } from '../orders/model.ts';
import { buildOrderView } from '../orders/routes.ts';
import { openSse } from './sse.ts';

export async function trackingRoutes(app: FastifyInstance) {
  app.get('/api/orders/:id/track', {
    schema: {
      tags: ['tracking'],
      summary: 'Live tracking stream (Server-Sent Events)',
      description: [
        'Auth: `Authorization: Bearer <token>` or `?token=<token>` (browsers\' EventSource cannot set headers).',
        'Events:',
        '- `snapshot` — full order view on connect (status, rider, ETA)',
        '- `status` — `{order_id, from, status, at}` on every state change',
        '- `assigned` — `{rider_id, rider_location, eta_seconds, eta_at, phase}` when a rider accepts',
        '- `location` — `{rider_id, lat, lng, speed_kmh, eta_seconds, eta_at, phase, remaining_distance_m}` on every rider ping (~5s)',
        '- `eta` — recomputed ETA every 15s and after status changes',
        '- `payment`, `dispatch`, `rider_offline` — informational',
        'The stream closes after DELIVERED or CANCELLED. Comment heartbeats every 15s.',
      ].join('\n'),
      params: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
      querystring: { type: 'object', properties: { token: { type: 'string' } } },
    },
  }, async (req, reply) => {
    const p = authenticate(req);
    const id = (req.params as { id: string }).id;
    const o = await loadOrder(id);
    await assertCanView(o, p);

    const sse = openSse(req, reply);
    const sendEta = async () => {
      if (sse.closed()) return;
      try {
        const v = await buildOrderView(await loadOrder(id), false);
        sse.send('eta', { order_id: id, status: v.status, ...v.tracking });
        return v.status;
      } catch { return undefined; }
    };
    const unsub = await subscribe(keys.orderChannel(id), (event, data) => {
      sse.send(event, data);
      if (event === 'status' || event === 'assigned') {
        void sendEta().then((status) => {
          if (status === 'DELIVERED' || status === 'CANCELLED') setTimeout(() => sse.close(), 500);
        });
      }
    });
    sse.onClose(unsub);
    sse.send('snapshot', await buildOrderView(o));
    if (o.status === 'DELIVERED' || o.status === 'CANCELLED') { setTimeout(() => sse.close(), 200); return; }
    const t = setInterval(() => void sendEta(), 15_000);
    sse.onClose(() => clearInterval(t));
  });
}
