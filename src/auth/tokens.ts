import { jwtVerify, SignJWT } from 'jose'
import type { FastifyRequest } from 'fastify'
import type { DB } from '../db/pool.js'
import { fail } from '../errors.js'
export type Role = 'CUSTOMER' | 'RESTAURANT' | 'RIDER' | 'ADMIN'
export type Actor = { id: string; role: Role; exp: number }
declare module 'fastify' {
  interface FastifyRequest {
    actor: Actor
  }
}
const issuer = 'tomato-live',
  audience = 'tomato-api'
export async function token(key: Uint8Array, id: string, role: Role, ttl = 86400) {
  return new SignJWT({ role })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setIssuer(issuer)
    .setAudience(audience)
    .setIssuedAt()
    .setSubject(id)
    .setExpirationTime(Math.floor(Date.now() / 1000) + ttl)
    .sign(key)
}
export function authorize(db: DB, key: Uint8Array, ...roles: Role[]) {
  return async (req: FastifyRequest) => {
    const header = req.headers.authorization
    if (typeof header !== 'string' || (req.raw.headersDistinct?.authorization?.length ?? 1) !== 1)
      fail(401, 'UNAUTHENTICATED')
    const value = header.match(/^Bearer ([A-Za-z0-9_.-]+)$/i)?.[1]
    if (!value) fail(401, 'UNAUTHENTICATED')
    const claims = await jwtVerify(value, key, {
      issuer,
      audience,
      algorithms: ['HS256'],
      typ: 'JWT',
      requiredClaims: ['sub', 'exp', 'role'],
    }).catch(() => fail(401, 'UNAUTHENTICATED'))
    const { sub, role, exp } = claims.payload
    if (
      typeof sub !== 'string' ||
      !exp ||
      typeof role !== 'string' ||
      !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(sub)
    )
      fail(401, 'UNAUTHENTICATED')
    const { rows } = await db.query('select id,role from actors where id=$1 and enabled', [sub])
    if (rows[0]?.role !== role) fail(401, 'UNAUTHENTICATED')
    if (!roles.includes(rows[0].role)) fail(403, 'FORBIDDEN')
    req.actor = { ...rows[0], exp }
  }
}
