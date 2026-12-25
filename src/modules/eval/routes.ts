import type { FastifyInstance } from 'fastify';
import { config } from '../../config.ts';
import { tx } from '../../lib/db.ts';
import { AppError } from '../../lib/errors.ts';
import { jitter } from '../../lib/geo.ts';
import { signToken, type Role } from '../../lib/auth.ts';
import { recordPing } from '../riders/location.ts';
import { errResponses } from '../../lib/schemas.ts';

const count = { type: 'integer', minimum: 0, maximum: 2000, default: 0 };

export async function evalRoutes(app: FastifyInstance) {
  app.post('/api/eval/actors', {
    schema: {
      tags: ['eval'], security: [],
      summary: 'Test hook: bulk-create actors with tokens (enabled only when EVAL_HOOKS_ENABLED=true)',
      description: 'Restaurants and customers get a location within ~2–3 km of `near`. Riders get no location until they ping (pass `seed_locations: true` to place them near `near` immediately).',
      body: {
        type: 'object',
        properties: {
          riders: count, restaurants: count, customers: count, admins: { ...count, maximum: 10 },
          near: { type: 'object', required: ['lat', 'lng'], properties: { lat: { type: 'number', minimum: -90, maximum: 90 }, lng: { type: 'number', minimum: -180, maximum: 180 } } },
          rider_capacity: { type: 'integer', minimum: 1, maximum: 10 },
          seed_locations: { type: 'boolean', default: false },
        },
      },
      response: errResponses(400, 404),
    },
  }, async (req, reply) => {
    if (!config.evalHooksEnabled) throw new AppError(404, 'NOT_FOUND', 'Route POST /api/eval/actors not found');
    const b = req.body as { riders: number; restaurants: number; customers: number; admins: number; near?: { lat: number; lng: number }; rider_capacity?: number; seed_locations: boolean };
    const near = b.near ?? { lat: 12.9716, lng: 77.5946 }; // Bengaluru by default
    const capacity = b.rider_capacity ?? config.defaultRiderCapacity;
    const tag = Date.now().toString(36);

    const make = (role: Role, n: number, radiusM: number | null) =>
      Array.from({ length: n }, (_, i) => {
        const ll = radiusM === null ? null : jitter(near, radiusM);
        return { role, name: `eval-${role}-${tag}-${i + 1}`, lat: ll?.lat ?? null, lng: ll?.lng ?? null };
      });
    const specs = [
      ...make('restaurant', b.restaurants, 2000),
      ...make('customer', b.customers, 3000),
      ...make('rider', b.riders, null),
      ...make('admin', b.admins ?? 0, null),
    ];

    const created = await tx(async (c) => {
      if (!specs.length) return [];
      const { rows } = await c.query<{ id: string; role: Role; lat: number | null; lng: number | null }>(
        `INSERT INTO users (role, name, lat, lng)
         SELECT * FROM unnest($1::text[], $2::text[], $3::float8[], $4::float8[]) RETURNING id, role, lat, lng`,
        [specs.map((s) => s.role), specs.map((s) => s.name), specs.map((s) => s.lat), specs.map((s) => s.lng)]);
      const riderIds = rows.filter((r) => r.role === 'rider').map((r) => r.id);
      if (riderIds.length) {
        await c.query(`INSERT INTO riders (id, capacity) SELECT unnest($1::uuid[]), $2`, [riderIds, capacity]);
      }
      return rows;
    });

    const out = { riders: [] as any[], restaurants: [] as any[], customers: [] as any[], admins: [] as any[] };
    for (const u of created) {
      const token = signToken({ id: u.id, role: u.role }, '24h');
      if (u.role === 'rider') {
        let location = null;
        if (b.seed_locations) {
          location = jitter(near, 2500);
          await recordPing(u.id, location);
        }
        out.riders.push({ id: u.id, token, capacity, ...(location ? { location } : {}) });
      } else if (u.role === 'restaurant') out.restaurants.push({ id: u.id, token, location: { lat: u.lat, lng: u.lng } });
      else if (u.role === 'customer') out.customers.push({ id: u.id, token, location: { lat: u.lat, lng: u.lng } });
      else out.admins.push({ id: u.id, token });
    }
    if (!out.admins.length) delete (out as any).admins;
    reply.status(200);
    return out;
  });
}
