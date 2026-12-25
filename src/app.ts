import Fastify, { type FastifyError, type FastifyInstance } from 'fastify';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import rateLimit from '@fastify/rate-limit';
import cors from '@fastify/cors';
import { config } from './config.ts';
import { AppError } from './lib/errors.ts';
import { redis } from './lib/redis.ts';
import { verifyToken } from './lib/auth.ts';
import { authRoutes } from './modules/auth/routes.ts';
import { orderRoutes } from './modules/orders/routes.ts';
import { paymentRoutes } from './modules/payments/routes.ts';
import { riderRoutes } from './modules/riders/routes.ts';
import { trackingRoutes } from './modules/tracking/routes.ts';
import { supportRoutes } from './modules/support/routes.ts';
import { evalRoutes } from './modules/eval/routes.ts';
import { adminRoutes } from './modules/admin/routes.ts';
import { pool } from './lib/db.ts';

export async function buildApp(opts: { logger?: boolean } = {}): Promise<FastifyInstance> {
  const app = Fastify({
    logger: opts.logger === false ? false : { level: config.logLevel },
    trustProxy: true,
    bodyLimit: 256 * 1024,
    genReqId: () => crypto.randomUUID(),
    ajv: { customOptions: { allErrors: true, coerceTypes: true, removeAdditional: false, keywords: ['example'] } },
  });

  // Keep the raw body: the payment webhook signature is computed over the exact bytes.
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => {
    const raw = body as string;
    req.rawBody = raw;
    if (raw === '' || raw.trim() === '') return done(null, {});
    try { done(null, JSON.parse(raw)); } catch {
      done(new AppError(400, 'INVALID_JSON', 'Request body is not valid JSON') as any, undefined);
    }
  });

  // One error format for everything, including framework/validation errors.
  app.setErrorHandler((err: FastifyError | AppError, req, reply) => {
    if (err instanceof AppError) {
      return reply.status(err.status).send({ error: { code: err.code, message: err.message, ...(err.details !== undefined ? { details: err.details } : {}) }, request_id: req.id });
    }
    const fe = err as FastifyError;
    if (fe.validation) {
      return reply.status(400).send({
        error: { code: 'VALIDATION_ERROR', message: 'Request validation failed', details: fe.validation.map((v) => ({ path: v.instancePath || v.params?.missingProperty || '', message: v.message })) },
        request_id: req.id,
      });
    }
    if (fe.statusCode === 429) {
      return reply.status(429).send({ error: { code: 'RATE_LIMITED', message: fe.message }, request_id: req.id });
    }
    if (fe.statusCode && fe.statusCode < 500) {
      return reply.status(fe.statusCode).send({ error: { code: fe.code ?? 'BAD_REQUEST', message: fe.message }, request_id: req.id });
    }
    req.log.error({ err }, 'unhandled error');
    return reply.status(500).send({ error: { code: 'INTERNAL', message: 'Internal server error' }, request_id: req.id });
  });
  app.setNotFoundHandler((req, reply) => {
    reply.status(404).send({ error: { code: 'NOT_FOUND', message: `Route ${req.method} ${req.url.split('?')[0]} not found` }, request_id: req.id });
  });

  await app.register(cors, { origin: true });

  if (config.rateLimitEnabled) {
    await app.register(rateLimit, {
      global: true,
      max: config.rateLimitPerMin,
      timeWindow: '1 minute',
      redis,
      nameSpace: 'rl:',
      // Per authenticated user (so one office NAT / test runner is not throttled as a whole), else per IP.
      keyGenerator: (req) => {
        const h = req.headers.authorization;
        if (h?.startsWith('Bearer ')) { try { return `u:${verifyToken(h.slice(7)).id}`; } catch { /* fall through */ } }
        return `ip:${req.ip}`;
      },
      allowList: (req) => req.url.startsWith('/api/eval/') || req.url.startsWith('/api/payments/webhook') || req.url.startsWith('/docs') || req.url === '/health',
      errorResponseBuilder: (_req, ctx) => {
        const e = new Error(`Rate limit exceeded, retry in ${ctx.after}`) as FastifyError;
        e.statusCode = 429;
        return e;
      },
    });
  }

  await app.register(swagger, {
    openapi: {
      openapi: '3.0.3',
      info: {
        title: 'Tomato delivery backend',
        version: '1.0.0',
        description: [
          'Orders, payments, async rider dispatch and live tracking.',
          '',
          'Auth: `Authorization: Bearer <JWT>` (roles: customer, restaurant, rider, admin). Get tokens from `/api/auth/*` or the `/api/eval/actors` test hook.',
          'Errors always look like `{"error": {"code", "message", "details?"}, "request_id"}`.',
          'Live tracking: `GET /api/orders/{id}/track` is Server-Sent Events (token may be passed as `?token=` for EventSource).',
        ].join('\n'),
      },
      components: { securitySchemes: { bearer: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } } },
      security: [{ bearer: [] }],
      tags: [
        { name: 'auth' }, { name: 'orders' }, { name: 'payments' }, { name: 'riders' },
        { name: 'tracking' }, { name: 'support' }, { name: 'admin' }, { name: 'eval' },
      ],
    },
  });
  await app.register(swaggerUi, { routePrefix: '/docs' });

  app.get('/health', { schema: { hide: true } }, async () => {
    await pool.query('SELECT 1');
    await redis.ping();
    return { ok: true };
  });
  app.get('/', { schema: { hide: true } }, async () => ({ name: 'tomato-dispatch', docs: '/docs', health: '/health' }));

  await app.register(authRoutes);
  await app.register(orderRoutes);
  await app.register(paymentRoutes);
  await app.register(riderRoutes);
  await app.register(trackingRoutes);
  await app.register(supportRoutes);
  await app.register(adminRoutes);
  await app.register(evalRoutes);
  return app;
}
