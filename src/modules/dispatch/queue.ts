import { Queue } from 'bullmq';
import { bullConnection } from '../../lib/redis.ts';
import { config } from '../../config.ts';

// Dispatch is always asynchronous: HTTP handlers only enqueue, the worker decides.
export const DISPATCH_QUEUE = 'dispatch';

let queue: Queue | null = null;
export function dispatchQueue(): Queue {
  queue ??= new Queue(DISPATCH_QUEUE, {
    connection: bullConnection(),
    defaultJobOptions: { removeOnComplete: 2000, removeOnFail: 2000, attempts: 5, backoff: { type: 'exponential', delay: 300 } },
  });
  return queue;
}

export type DispatchJob =
  | { kind: 'dispatch'; orderId: string; reason: string }
  | { kind: 'expire'; offerId: string };

export async function enqueueDispatch(orderId: string, reason: string, delayMs = 0) {
  await dispatchQueue().add('dispatch', { kind: 'dispatch', orderId, reason } satisfies DispatchJob, { delay: delayMs });
}

export async function scheduleOfferExpiry(offerId: string) {
  // Small grace so the DB clock (which decides expiry) has definitely passed expires_at.
  await dispatchQueue().add('expire', { kind: 'expire', offerId } satisfies DispatchJob, { delay: config.offerTtlMs + 250 });
}
