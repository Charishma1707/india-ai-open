import type { FastifyReply, FastifyRequest } from 'fastify';

export interface Sse { send: (event: string, data: unknown) => void; close: () => void; onClose: (fn: () => unknown) => void; closed: () => boolean }

/** Minimal SSE writer on the raw socket, with heartbeats so proxies keep the stream open. */
export function openSse(req: FastifyRequest, reply: FastifyReply): Sse {
  reply.hijack();
  const res = reply.raw;
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
    'Access-Control-Allow-Origin': (req.headers.origin as string) ?? '*',
  });
  res.write('retry: 3000\n\n');
  let isClosed = false;
  let seq = 0;
  const closers: (() => unknown)[] = [];
  const heartbeat = setInterval(() => { if (!isClosed) res.write(`: ping ${Date.now()}\n\n`); }, 15_000);
  const cleanup = () => {
    if (isClosed) return;
    isClosed = true;
    clearInterval(heartbeat);
    for (const c of closers) Promise.resolve().then(c).catch(() => {});
  };
  req.raw.on('close', cleanup);
  res.on('close', cleanup);
  return {
    send(event, data) {
      if (isClosed) return;
      res.write(`id: ${++seq}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    },
    close() { if (!isClosed) { res.end(); cleanup(); } },
    onClose(fn) { closers.push(fn); },
    closed: () => isClosed,
  };
}
