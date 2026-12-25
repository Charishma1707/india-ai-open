import jwt from 'jsonwebtoken';
import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import { config } from '../config.ts';
import { forbidden, unauthorized } from './errors.ts';

export type Role = 'customer' | 'restaurant' | 'rider' | 'admin';
export const ROLES: Role[] = ['customer', 'restaurant', 'rider', 'admin'];
export interface Principal { id: string; role: Role }

declare module 'fastify' {
  interface FastifyRequest { principal?: Principal; rawBody?: string }
}

export function signToken(p: Principal, expiresIn: string = config.jwtTtl): string {
  return jwt.sign({ role: p.role }, config.jwtSecret, { subject: p.id, expiresIn: expiresIn as any, algorithm: 'HS256' });
}

export function verifyToken(token: string): Principal {
  try {
    const d = jwt.verify(token, config.jwtSecret, { algorithms: ['HS256'] }) as jwt.JwtPayload;
    if (!d.sub || !ROLES.includes(d.role)) throw new Error('bad claims');
    return { id: d.sub, role: d.role };
  } catch {
    throw unauthorized('Invalid or expired token');
  }
}

/** Reads the bearer token (or ?token= for EventSource clients that cannot set headers). */
export function authenticate(req: FastifyRequest): Principal {
  if (req.principal) return req.principal;
  const h = req.headers.authorization;
  let token: string | undefined;
  if (h?.startsWith('Bearer ')) token = h.slice(7).trim();
  else token = (req.query as Record<string, string> | undefined)?.token;
  if (!token) throw unauthorized();
  req.principal = verifyToken(token);
  return req.principal;
}

export function requireRole(req: FastifyRequest, ...roles: Role[]): Principal {
  const p = authenticate(req);
  if (roles.length && !roles.includes(p.role)) throw forbidden(`Requires role: ${roles.join(' or ')}`);
  return p;
}

/** Rider endpoints are scoped to the rider themself (admins may act for anyone). */
export function requireSelfRider(req: FastifyRequest, riderId: string): Principal {
  const p = requireRole(req, 'rider', 'admin');
  if (p.role === 'rider' && p.id !== riderId) throw forbidden('Riders can only act on their own resources');
  return p;
}

export function hashPassword(pw: string): string {
  const salt = randomBytes(16);
  const key = scryptSync(pw, salt, 32);
  return `scrypt$${salt.toString('hex')}$${key.toString('hex')}`;
}

export function checkPassword(pw: string, stored: string | null): boolean {
  if (!stored) return false;
  const [, saltHex, keyHex] = stored.split('$');
  if (!saltHex || !keyHex) return false;
  const key = scryptSync(pw, Buffer.from(saltHex, 'hex'), 32);
  return timingSafeEqual(key, Buffer.from(keyHex, 'hex'));
}
