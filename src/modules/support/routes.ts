import type { FastifyInstance } from 'fastify';
import { authenticate } from '../../lib/auth.ts';
import { errResponses } from '../../lib/schemas.ts';
import { answerSupport } from './agent.ts';

export async function supportRoutes(app: FastifyInstance) {
  app.post('/api/support/ask', {
    config: { rateLimit: { max: 60, timeWindow: '1 minute' } },
    schema: {
      tags: ['support'],
      summary: 'AI support: "where is my order?", "why is it late?" — answered only from real order data via tool calls',
      description: 'Uses Claude with tools (get_order_status, get_order_timeline, get_delay_analysis, list_my_orders) when ANTHROPIC_API_KEY is set; otherwise a deterministic agent calls the same tools. Any LLM answer that claims a status the data does not show is discarded for the grounded template. The response always carries the facts it was based on.',
      body: {
        type: 'object', required: ['question'],
        properties: { question: { type: 'string', minLength: 1, maxLength: 2000 }, order_id: { type: 'string' } },
      },
      response: errResponses(400, 401, 404),
    },
  }, async (req) => {
    const p = authenticate(req);
    const b = req.body as { question: string; order_id?: string };
    return answerSupport(p, b.question, b.order_id);
  });
}
