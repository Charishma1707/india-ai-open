import type { FastifyInstance } from 'fastify';
import { authenticate, requireRole } from '../../lib/auth.ts';
import { query } from '../../lib/db.ts';
import { errResponses } from '../../lib/schemas.ts';
import { redis, keys } from '../../lib/redis.ts';
import { config } from '../../config.ts';
import type { OrderRow } from '../orders/model.ts';
import { analyzeDelay } from '../support/delays.ts';
import { surgeAt } from '../dispatch/service.ts';

export async function adminRoutes(app: FastifyInstance) {
  app.get('/api/admin/delays', {
    schema: {
      tags: ['admin'], summary: 'Ops view: delay classification for active orders, aggregated by reason',
      querystring: { type: 'object', properties: { only_late: { type: 'boolean', default: false }, limit: { type: 'integer', minimum: 1, maximum: 1000, default: 200 } } },
      response: errResponses(401, 403),
    },
  }, async (req) => {
    requireRole(req, 'admin');
    const q = req.query as { only_late: boolean; limit: number };
    const rows = await query<OrderRow>(`SELECT * FROM orders WHERE status NOT IN ('DELIVERED','CANCELLED') ORDER BY created_at LIMIT $1`, [q.limit ?? 200]);
    const analyses = [];
    for (const o of rows) analyses.push(await analyzeDelay(o));
    const list = q.only_late ? analyses.filter((a) => a.is_late) : analyses;
    const byReason: Record<string, number> = {};
    for (const a of analyses) for (const r of a.reasons) byReason[r.code] = (byReason[r.code] ?? 0) + 1;
    return { summary: { active: analyses.length, late: analyses.filter((a) => a.is_late).length, by_reason: byReason }, orders: list };
  });

  app.get('/api/admin/stats', {
    schema: { tags: ['admin'], summary: 'Live counters plus dispatch invariants (double assignment / over-capacity must be 0)', response: errResponses(401, 403) },
  }, async (req) => {
    requireRole(req, 'admin');
    const [byStatus, [inv], [offers], online] = await Promise.all([
      query(`SELECT status, count(*)::int AS n FROM orders GROUP BY status`),
      query(`SELECT
          (SELECT count(*)::int FROM (SELECT order_id FROM offers WHERE status = 'ACCEPTED' GROUP BY order_id HAVING count(*) > 1) x) AS orders_with_multiple_accepted_offers,
          (SELECT count(*)::int FROM orders o WHERE o.rider_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM offers f WHERE f.order_id = o.id AND f.rider_id = o.rider_id AND f.status = 'ACCEPTED')) AS orders_rider_mismatch,
          (SELECT count(*)::int FROM riders WHERE active_orders > capacity) AS riders_over_capacity,
          (SELECT count(*)::int FROM (SELECT r.id FROM riders r JOIN orders o ON o.rider_id = r.id AND o.status IN ('READY','PICKED_UP') GROUP BY r.id, r.capacity HAVING count(*) > r.capacity) y) AS riders_carrying_over_capacity`),
      query(`SELECT count(*) FILTER (WHERE status = 'PENDING')::int AS pending, count(*) FILTER (WHERE status = 'ACCEPTED')::int AS accepted,
                    count(*) FILTER (WHERE status = 'EXPIRED')::int AS expired, count(*) FILTER (WHERE status = 'REJECTED')::int AS rejected FROM offers`),
      redis.zcount(keys.lastSeen, Date.now() - config.riderOfflineAfterMs, '+inf'),
    ]);
    return { orders_by_status: Object.fromEntries(byStatus.map((r: any) => [r.status, r.n])), offers, riders_online: online, invariants: inv };
  });

  app.get('/api/surge', {
    schema: {
      tags: ['admin'], summary: 'Surge factor (unassigned READY orders / free riders) around a point',
      querystring: { type: 'object', required: ['lat', 'lng'], properties: { lat: { type: 'number', minimum: -90, maximum: 90 }, lng: { type: 'number', minimum: -180, maximum: 180 }, radius_km: { type: 'number', minimum: 0.5, maximum: 20, default: 3 } } },
      response: errResponses(400, 401),
    },
  }, async (req) => {
    authenticate(req);
    const q = req.query as { lat: number; lng: number; radius_km: number };
    const s = await surgeAt({ lat: q.lat, lng: q.lng }, q.radius_km ?? 3);
    return { ...s, surging: s.surge >= config.surgeThreshold, rider_bonus_multiplier: Math.round((1 + 0.25 * (s.surge - 1)) * 100) / 100 };
  });
}
