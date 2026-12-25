import { createHmac, timingSafeEqual } from 'node:crypto';
import { AppError } from '../../lib/errors.ts';

/** X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")> */
export function sign(secret: string, rawBody: string, t = Math.floor(Date.now() / 1000)): string {
  const v1 = createHmac('sha256', secret).update(`${t}.${rawBody}`).digest('hex');
  return `t=${t},v1=${v1}`;
}

export function verifySignature(header: string | undefined, rawBody: string, secret: string, toleranceSec: number, nowSec = Math.floor(Date.now() / 1000)): number {
  if (!header) throw new AppError(401, 'INVALID_SIGNATURE', 'Missing X-Signature header');
  let t: number | undefined;
  const v1s: string[] = [];
  for (const part of header.split(',')) {
    const [k, v] = part.trim().split('=', 2);
    if (k === 't' && /^\d{1,12}$/.test(v ?? '')) t = Number(v);
    else if (k === 'v1' && v) v1s.push(v);
  }
  if (t === undefined || !v1s.length) throw new AppError(401, 'INVALID_SIGNATURE', 'Malformed X-Signature header');
  // Replay window: a captured request cannot be re-sent later than the tolerance.
  if (Math.abs(nowSec - t) > toleranceSec) throw new AppError(401, 'SIGNATURE_EXPIRED', `Signature timestamp outside the ${toleranceSec}s tolerance`);
  const expected = createHmac('sha256', secret).update(`${t}.${rawBody}`).digest();
  const ok = v1s.some((v) => {
    if (!/^[0-9a-f]+$/i.test(v) || v.length !== expected.length * 2) return false;
    return timingSafeEqual(Buffer.from(v, 'hex'), expected);
  });
  if (!ok) throw new AppError(401, 'INVALID_SIGNATURE', 'Signature verification failed');
  return t;
}
