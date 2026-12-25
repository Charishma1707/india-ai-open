import { config } from './config.ts';
import { buildApp } from './app.ts';
import { migrate, pool } from './lib/db.ts';
import { redis, subscriber } from './lib/redis.ts';
import { ensureAdmin, ensureDemoAccounts } from './modules/auth/routes.ts';
import { startDispatchWorker, type WorkerHandle } from './modules/dispatch/worker.ts';

// One deployable, two roles: ROLE=api (HTTP + SSE), ROLE=worker (queue consumer + sweeper), ROLE=all (both).
async function main() {
  await migrate();
  await ensureAdmin();
  await ensureDemoAccounts();
  const app = await buildApp();
  let worker: WorkerHandle | null = null;
  if (config.role === 'all' || config.role === 'worker') {
    worker = startDispatchWorker(app.log);
    app.log.info('dispatch worker started');
  }
  if (config.role === 'all' || config.role === 'api') {
    await app.listen({ port: config.port, host: config.host });
  }
  const shutdown = async (sig: string) => {
    app.log.info({ sig }, 'shutting down');
    await worker?.close().catch(() => {});
    await app.close().catch(() => {});
    await pool.end().catch(() => {});
    redis.disconnect(); subscriber.disconnect();
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
