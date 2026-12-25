import { Worker } from 'bullmq';
import type { FastifyBaseLogger } from 'fastify';
import { config } from '../../config.ts';
import { bullConnection, withLock } from '../../lib/redis.ts';
import { DISPATCH_QUEUE, type DispatchJob, scheduleOfferExpiry } from './queue.ts';
import { dispatchOrder, expireOffer, sweepDispatch } from './service.ts';
import { sweepOffline } from '../riders/location.ts';

export interface WorkerHandle { close: () => Promise<void> }

/** Queue consumer + periodic sweeper. Runs in-process (ROLE=all) or standalone (ROLE=worker). */
export function startDispatchWorker(log: FastifyBaseLogger | Console = console): WorkerHandle {
  const worker = new Worker<DispatchJob>(DISPATCH_QUEUE, async (job) => {
    const d = job.data;
    if (d.kind === 'dispatch') {
      const r = await dispatchOrder(d.orderId);
      if (r.result !== 'skipped') log.info({ orderId: d.orderId, reason: d.reason, ...r }, 'dispatch');
      return r;
    }
    if (d.kind === 'expire') {
      const r = await expireOffer(d.offerId);
      if (r === 'not_due') await scheduleOfferExpiry(d.offerId); // clock skew safety: check again later
      return r;
    }
  }, { connection: bullConnection(), concurrency: config.dispatchConcurrency });
  worker.on('failed', (job, err) => log.error({ jobId: job?.id, err: err?.message }, 'dispatch job failed'));

  let running = false;
  const timer = setInterval(async () => {
    if (running) return;
    running = true;
    try {
      // Singleton across instances: whoever holds the lock sweeps this tick.
      await withLock('sweeper', config.sweepIntervalMs, async () => {
        const offline = await sweepOffline();
        const r = await sweepDispatch(offline);
        if (offline.length || r.expired || r.revived) log.info({ offline: offline.length, ...r }, 'sweep');
      });
    } catch (err: any) {
      log.error({ err: err?.message }, 'sweep failed');
    } finally {
      running = false;
    }
  }, Math.min(config.sweepIntervalMs, 5000));

  return {
    close: async () => { clearInterval(timer); await worker.close(); },
  };
}
