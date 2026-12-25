import type { Role } from '../../lib/auth.ts';

export const STATUSES = ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'] as const;
export type Status = (typeof STATUSES)[number];
export const TERMINAL: Status[] = ['DELIVERED', 'CANCELLED'];
export const RANK: Record<Status, number> = { PLACED: 0, ACCEPTED: 1, READY: 2, PICKED_UP: 3, DELIVERED: 4, CANCELLED: -1 };

/**
 * The only legal transitions, and who may perform each one.
 *   PLACED -> ACCEPTED     restaurant (only once payment has succeeded)
 *   ACCEPTED -> READY      restaurant (triggers dispatch)
 *   READY -> PICKED_UP     the assigned rider
 *   PICKED_UP -> DELIVERED the assigned rider
 * Cancellation rules:
 *   PLACED    -> CANCELLED  customer, restaurant, admin
 *   ACCEPTED  -> CANCELLED  restaurant, admin   (customer can no longer cancel once the kitchen started)
 *   READY     -> CANCELLED  admin only           (food exists; releases rider + pending offers)
 *   PICKED_UP / DELIVERED -> nothing can cancel
 * Admin can perform every legal transition (ops override), never an illegal one.
 */
export const TRANSITIONS: Record<Status, Partial<Record<Status, Role[]>>> = {
  PLACED: { ACCEPTED: ['restaurant', 'admin'], CANCELLED: ['customer', 'restaurant', 'admin'] },
  ACCEPTED: { READY: ['restaurant', 'admin'], CANCELLED: ['restaurant', 'admin'] },
  READY: { PICKED_UP: ['rider', 'admin'], CANCELLED: ['admin'] },
  PICKED_UP: { DELIVERED: ['rider', 'admin'] },
  DELIVERED: {},
  CANCELLED: {},
};

export function isStatus(s: unknown): s is Status {
  return typeof s === 'string' && (STATUSES as readonly string[]).includes(s);
}

export function allowedNext(from: Status): Status[] {
  return Object.keys(TRANSITIONS[from]) as Status[];
}

export const TIMESTAMP_COLUMN: Partial<Record<Status, string>> = {
  ACCEPTED: 'accepted_at', READY: 'ready_at', PICKED_UP: 'picked_up_at', DELIVERED: 'delivered_at', CANCELLED: 'cancelled_at',
};
