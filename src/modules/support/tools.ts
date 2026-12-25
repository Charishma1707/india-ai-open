import type Anthropic from '@anthropic-ai/sdk';
import { query } from '../../lib/db.ts';
import type { Principal } from '../../lib/auth.ts';
import { AppError } from '../../lib/errors.ts';
import { assertCanView, loadOrder, orderEvents, type OrderRow } from '../orders/model.ts';
import { buildOrderView } from '../orders/routes.ts';
import { analyzeDelay } from './delays.ts';

/** Tools the support agent may call. Every tool is scoped to the caller's own orders. */
export const TOOL_DEFS: Anthropic.Beta.BetaTool[] = [
  {
    name: 'list_my_orders',
    description: 'List the caller\'s most recent orders (id, status, created_at, total). Use when the user did not say which order they mean.',
    input_schema: { type: 'object', properties: {}, required: [], additionalProperties: false },
    strict: true,
  },
  {
    name: 'get_order_status',
    description: 'Authoritative current state of one order: status, payment status, rider assignment and live location, ETA and promised delivery time.',
    input_schema: { type: 'object', properties: { order_id: { type: 'string' } }, required: ['order_id'], additionalProperties: false },
    strict: true,
  },
  {
    name: 'get_order_timeline',
    description: 'Chronological events for one order (created, payment, status changes, rider offers/assignment).',
    input_schema: { type: 'object', properties: { order_id: { type: 'string' } }, required: ['order_id'], additionalProperties: false },
    strict: true,
  },
  {
    name: 'get_delay_analysis',
    description: 'Rule-based delay classification for one order: is_late, minutes_late, reason codes with evidence. Use for any "why is it late" question.',
    input_schema: { type: 'object', properties: { order_id: { type: 'string' } }, required: ['order_id'], additionalProperties: false },
    strict: true,
  },
];

async function scopedOrder(p: Principal, orderId: unknown): Promise<OrderRow> {
  if (typeof orderId !== 'string') throw new AppError(400, 'VALIDATION_ERROR', 'order_id must be a string');
  const o = await loadOrder(orderId);
  await assertCanView(o, p);
  return o;
}

export async function runTool(name: string, input: any, p: Principal): Promise<unknown> {
  switch (name) {
    case 'list_my_orders': {
      const limit = 5;
      const col = p.role === 'customer' ? 'customer_id' : p.role === 'restaurant' ? 'restaurant_id' : p.role === 'rider' ? 'rider_id' : null;
      const rows = await query(
        `SELECT id, status, payment_status, total, created_at FROM orders ${col ? `WHERE ${col} = $1` : ''} ORDER BY created_at DESC LIMIT ${limit}`,
        col ? [p.id] : []);
      return { orders: rows };
    }
    case 'get_order_status': {
      const v = await buildOrderView(await scopedOrder(p, input?.order_id), false);
      return {
        order_id: v.id, status: v.status, payment_status: v.payment_status, total: v.total,
        rider_assigned: !!v.rider_id, rider: v.tracking.rider, eta_seconds: v.tracking.eta_seconds, eta_at: v.tracking.eta_at,
        phase: v.tracking.phase, promised_at: v.promised_at, timestamps: v.timestamps, created_at: v.created_at,
      };
    }
    case 'get_order_timeline': {
      const o = await scopedOrder(p, input?.order_id);
      return { order_id: o.id, events: await orderEvents(o.id) };
    }
    case 'get_delay_analysis':
      return analyzeDelay(await scopedOrder(p, input?.order_id));
    default:
      throw new AppError(400, 'UNKNOWN_TOOL', `Unknown tool ${name}`);
  }
}
