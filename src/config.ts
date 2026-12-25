// Central configuration. Every tunable is an env var so tests and deployments can override it.
const num = (name: string, def: number): number => {
  const v = process.env[name];
  if (v === undefined || v === '') return def;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`Invalid number for ${name}: ${v}`);
  return n;
};
const bool = (name: string, def: boolean): boolean => {
  const v = process.env[name];
  if (v === undefined || v === '') return def;
  return ['1', 'true', 'yes', 'on'].includes(v.toLowerCase());
};

export const config = {
  port: num('PORT', 3000),
  host: process.env.HOST ?? '0.0.0.0',
  role: (process.argv.includes('--worker') ? 'worker' : process.env.ROLE ?? 'all') as 'all' | 'api' | 'worker',
  databaseUrl: process.env.DATABASE_URL ?? 'postgres://tomato:tomato@localhost:5432/tomato',
  redisUrl: process.env.REDIS_URL ?? 'redis://localhost:6379',
  jwtSecret: process.env.JWT_SECRET ?? 'dev-jwt-secret-change-me',
  jwtTtl: process.env.JWT_TTL ?? '7d',
  webhookSecret: process.env.WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test',
  webhookToleranceSec: num('WEBHOOK_TOLERANCE_SEC', 300),
  evalHooksEnabled: bool('EVAL_HOOKS_ENABLED', false),
  adminEmail: process.env.ADMIN_EMAIL,
  adminPassword: process.env.ADMIN_PASSWORD,
  // Public demo logins (one per role), documented in the README. Unset = no demo accounts.
  demoPassword: process.env.DEMO_PASSWORD,

  // Dispatch
  offerTtlMs: num('OFFER_TTL_MS', 30_000),
  dispatchRadiiKm: (process.env.DISPATCH_RADII_KM ?? '3,6,10,20').split(',').map(Number),
  dispatchRetryMs: num('DISPATCH_RETRY_MS', 3_000),
  dispatchConcurrency: num('DISPATCH_CONCURRENCY', 16),
  sweepIntervalMs: num('SWEEP_INTERVAL_MS', 5_000),

  // Riders / location
  riderOfflineAfterMs: num('RIDER_OFFLINE_AFTER_MS', 60_000),
  minPingIntervalMs: num('MIN_PING_INTERVAL_MS', 500),
  defaultRiderCapacity: num('DEFAULT_RIDER_CAPACITY', 2),

  // ETA model
  defaultSpeedKmh: num('DEFAULT_SPEED_KMH', 20),
  roadFactor: num('ROAD_FACTOR', 1.3),
  prepMinutes: num('PREP_MINUTES', 15),
  promiseMinutes: num('PROMISE_MINUTES', 40),

  // Batching / surge
  batchingEnabled: bool('BATCHING_ENABLED', true),
  batchPickupRadiusM: num('BATCH_PICKUP_RADIUS_M', 600),
  batchDropRadiusM: num('BATCH_DROP_RADIUS_M', 2_500),
  surgeThreshold: num('SURGE_THRESHOLD', 1.5),

  // Rate limiting
  rateLimitEnabled: bool('RATE_LIMIT_ENABLED', true),
  rateLimitPerMin: num('RATE_LIMIT_PER_MIN', 3_000),
  locationRateLimitPerMin: num('LOCATION_RATE_LIMIT_PER_MIN', 600),

  // AI support
  anthropicModel: process.env.ANTHROPIC_MODEL ?? 'claude-opus-5-5',
  llmEnabled: bool('SUPPORT_LLM_ENABLED', true) && !!(process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN),

  logLevel: process.env.LOG_LEVEL ?? 'info',
};
