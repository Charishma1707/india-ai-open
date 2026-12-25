import type { FastifyInstance } from 'fastify';
import { query } from '../../lib/db.ts';
import { authenticate, checkPassword, hashPassword, signToken, type Role } from '../../lib/auth.ts';
import { AppError, badRequest, unauthorized } from '../../lib/errors.ts';
import { config } from '../../config.ts';
import { errResponses } from '../../lib/schemas.ts';

export async function authRoutes(app: FastifyInstance) {
  app.post('/api/auth/register', {
    schema: {
      tags: ['auth'], security: [],
      summary: 'Register a customer, restaurant or rider (admins are provisioned via ADMIN_EMAIL/ADMIN_PASSWORD)',
      body: {
        type: 'object', required: ['role', 'name', 'email', 'password'], additionalProperties: false,
        properties: {
          role: { type: 'string', enum: ['customer', 'restaurant', 'rider'] },
          name: { type: 'string', minLength: 1, maxLength: 120 },
          email: { type: 'string', format: 'email', maxLength: 200 },
          password: { type: 'string', minLength: 8, maxLength: 200 },
          lat: { type: 'number', minimum: -90, maximum: 90 },
          lng: { type: 'number', minimum: -180, maximum: 180 },
          capacity: { type: 'integer', minimum: 1, maximum: 10 },
        },
      },
      response: errResponses(400, 409),
    },
  }, async (req, reply) => {
    const b = req.body as { role: Role; name: string; email: string; password: string; lat?: number; lng?: number; capacity?: number };
    if (b.role === 'restaurant' && (b.lat === undefined || b.lng === undefined)) throw badRequest('Restaurants must provide lat and lng');
    const rows = await query<{ id: string }>(
      `INSERT INTO users (role, name, email, password_hash, lat, lng) VALUES ($1,$2,lower($3),$4,$5,$6)
       ON CONFLICT (email) DO NOTHING RETURNING id`,
      [b.role, b.name, b.email, hashPassword(b.password), b.lat ?? null, b.lng ?? null]);
    if (!rows.length) throw new AppError(409, 'EMAIL_TAKEN', 'An account with this email already exists');
    const id = rows[0].id;
    if (b.role === 'rider') await query('INSERT INTO riders (id, capacity) VALUES ($1, $2)', [id, b.capacity ?? config.defaultRiderCapacity]);
    reply.status(201);
    return { id, role: b.role, token: signToken({ id, role: b.role }) };
  });

  app.post('/api/auth/login', {
    schema: {
      tags: ['auth'], security: [], summary: 'Exchange email + password for a JWT',
      body: { type: 'object', required: ['email', 'password'], properties: { email: { type: 'string' }, password: { type: 'string' } } },
      response: errResponses(400, 401),
    },
  }, async (req) => {
    const b = req.body as { email: string; password: string };
    const [u] = await query<{ id: string; role: Role; password_hash: string }>('SELECT id, role, password_hash FROM users WHERE email = lower($1)', [b.email]);
    if (!u || !checkPassword(b.password, u.password_hash)) throw unauthorized('Invalid email or password');
    return { id: u.id, role: u.role, token: signToken({ id: u.id, role: u.role }) };
  });

  app.get('/api/me', { schema: { tags: ['auth'], summary: 'Who am I', response: errResponses(401) } }, async (req) => {
    const p = authenticate(req);
    const [u] = await query('SELECT id, role, name, email, lat, lng, created_at FROM users WHERE id = $1', [p.id]);
    return u ?? { id: p.id, role: p.role };
  });
}

export async function ensureAdmin() {
  if (!config.adminEmail || !config.adminPassword) return;
  await query(
    `INSERT INTO users (role, name, email, password_hash) VALUES ('admin','Admin',lower($1),$2) ON CONFLICT (email) DO NOTHING`,
    [config.adminEmail, hashPassword(config.adminPassword)]);
}

// Demo logins for reviewers: customer@tomato.test, restaurant@tomato.test, rider@tomato.test, admin@tomato.test.
// Created only when DEMO_PASSWORD is set; they give no more access than the eval hook already does.
export const DEMO_ACCOUNTS: { role: Role; email: string; name: string; lat?: number; lng?: number }[] = [
  { role: 'customer', email: 'customer@tomato.test', name: 'Demo Customer', lat: 12.9352, lng: 77.6245 },
  { role: 'restaurant', email: 'restaurant@tomato.test', name: 'Demo Restaurant', lat: 12.9716, lng: 77.5946 },
  { role: 'rider', email: 'rider@tomato.test', name: 'Demo Rider' },
  { role: 'admin', email: 'admin@tomato.test', name: 'Demo Admin' },
];

export async function ensureDemoAccounts() {
  if (!config.demoPassword) return;
  const hash = hashPassword(config.demoPassword);
  for (const a of DEMO_ACCOUNTS) {
    const rows = await query<{ id: string }>(
      `INSERT INTO users (role, name, email, password_hash, lat, lng) VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (email) DO NOTHING RETURNING id`,
      [a.role, a.name, a.email, hash, a.lat ?? null, a.lng ?? null]);
    if (rows.length && a.role === 'rider') {
      await query('INSERT INTO riders (id, capacity) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING', [rows[0].id, config.defaultRiderCapacity]);
    }
  }
}
