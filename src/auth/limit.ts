import { fail } from '../errors.js'
import type { FastifyRequest, FastifyReply } from 'fastify'
// Per-process buckets. Independent identities avoid punishing riders behind one NAT.
export class Buckets {
  private items = new Map<string, { tokens: number; at: number }>()
  take(id: string, rate: number, burst: number, now = performance.now()) {
    const prev = this.items.get(id)
    const available = prev
      ? Math.min(burst, prev.tokens + (Math.max(0, now - prev.at) * rate) / 1000)
      : burst
    if (!prev && this.items.size >= 50000) {
      const oldest = this.items.keys().next().value
      if (oldest) this.items.delete(oldest)
    }
    this.items.delete(id)
    this.items.set(id, { tokens: Math.max(0, available >= 1 ? available - 1 : available), at: now })
    return available >= 1 ? 0 : Math.ceil((1 - available) / rate)
  }
  limit(rate: number, burst: number, ip = false) {
    return async (req: FastifyRequest, reply: FastifyReply) => {
      const retry = this.take(
        (req.routeOptions.url ?? 'unknown') + ':' + (ip ? req.ip : req.actor.id),
        rate,
        burst,
      )
      if (retry) {
        reply.header('Retry-After', retry)
        fail(429, 'RATE_LIMITED')
      }
    }
  }
}
