import { it, expect, describe } from 'vitest'
import fc from 'fast-check'
import { near, signature } from '../simulator/client.js'
import { parseBody, verify } from '../src/orders/payments.js'
import { distance, interleave, legs, plan, itinerary, type Trip } from '../src/dispatch/route.js'
import { Buckets } from '../src/auth/limit.js'
import { localIntent, selector } from '../src/support/intent.js'
import { config } from '../src/config.js'

describe('Mock payment boundary', () => {
  const raw = '{"id":"क","amount":500}\n',
    secret = 'test key',
    now = 100000
  const bytes = Buffer.from(raw)
  it.each([-301, -300, 0, 300, 301])('checks server skew of %i seconds', (d) => {
    expect(verify(bytes, signature(raw, secret, now + d), secret, now)).toBe(Math.abs(d) <= 300)
  })
  it('requires one full signature and the exact byte sequence', () => {
    const signed = signature(raw, secret, now)
    for (const bad of [
      signed + '\n',
      signed + ',' + signed,
      signed.slice(0, -1),
      signed + '0',
      signed.replace('t=', 't=0'),
      [signed],
      undefined,
    ]) {
      expect(verify(bytes, bad, secret, now)).toBe(false)
    }
    expect(verify(bytes, signed, 'other key', now)).toBe(false)
    expect(verify(Buffer.from(raw.trim()), signed, secret, now)).toBe(false)
  })
  it('rejects ambiguous JSON, malformed UTF-8 and oversized nesting', () => {
    for (const data of [
      '{"id":0,"\\u0069d":1}',
      '{"__proto__":{}}',
      '{"a":"\\u0000"}',
      '{"n":1,}',
      '['.repeat(17) + ']'.repeat(17),
      Buffer.from([0x22, 0xff, 0x22]),
    ]) {
      expect(() => parseBody(Buffer.from(data))).toThrow()
    }
  })
})

describe('Route feasibility', () => {
  const at = new Date('2026-12-01T00:00:00Z')
  const trip = (id: string, d: number, picked: boolean): Trip => ({
    id,
    pickup: near,
    dropoff: { ...near, lng: near.lng + d },
    status: picked ? 'PICKED_UP' : 'READY',
    ready_at: at,
  })
  it('considers exactly six precedence-respecting permutations for two pickups', () => {
    const a = legs(trip('a', 0.001, false)),
      b = legs(trip('b', 0.002, false))
    const paths = interleave(a, b)
    expect(new Set(paths.map((p) => JSON.stringify(p))).size).toBe(6)
    for (const path of paths) {
      expect(path.filter((x) => x.order_id === 'a')).toEqual(a)
      expect(path.filter((x) => x.order_id === 'b')).toEqual(b)
    }
  })
  it('only returns routes satisfying both the detour and food-age limits across generated trips', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: -500, max: 500 }),
        fc.integer({ min: -500, max: 500 }),
        fc.boolean(),
        fc.boolean(),
        (x, y, p, q) => {
          const a = trip('a', x / 10000, p),
            b = trip('b', y / 10000, q)
          const route = plan(near, a, b, at)
          const feasible = interleave(legs(a), legs(b)).filter((stops) => {
            const times = itinerary(near, stops)
            return (
              times.a <= 30 &&
              times.b <= 30 &&
              times.a - itinerary(near, legs(a)).a <= 4 &&
              times.b - itinerary(near, legs(b)).b <= 5
            )
          })
          if (!feasible.length) expect(route).toBeNull()
          else {
            expect(feasible).toContainEqual(route?.stops)
            for (const t of [a, b])
              expect(route?.stops.filter((x) => x.order_id === t.id)).toEqual(legs(t))
          }
        },
      ),
      { seed: 42, numRuns: 300 },
    )
  })
  it('rejects distant pickups, old food and incompatible directions', () => {
    const a = trip('a', 0.01, false),
      b = trip('b', 0.011, false)
    expect(plan(near, a, b, at)).not.toBeNull()
    expect(plan(near, a, { ...b, pickup: { ...near, lat: near.lat + 0.01 } }, at)).toBeNull()
    expect(plan(near, a, b, new Date(at.getTime() + 29 * 60000))).toBeNull()
    expect(plan(near, a, trip('b', -0.01, false), at)).toBeNull()
  })
  it('handles longitude wrap, poles and antipodes', () => {
    expect(distance({ lat: 0, lng: 179.999 }, { lat: 0, lng: -179.999 })).toBeCloseTo(0.2224, 3)
    expect(distance({ lat: 90, lng: 0 }, { lat: 90, lng: 180 })).toBeCloseTo(0, 6)
    expect(distance({ lat: 0, lng: 0 }, { lat: 0, lng: 180 })).toBeCloseTo(20015, 0)
  })
})
it('refills only the relevant rate bucket after a burst', () => {
  const b = new Buckets()
  expect([0, 0, 0, 1000, 2000].map((t) => b.take('a', 0.5, 2, t))).toEqual([0, 0, 2, 1, 0])
  expect(b.take('b', 0.5, 2, 0)).toBe(0)
})
describe('Support tool choice', () => {
  it.each([
    ['where is my order', 'locate_order'],
    ['what is the ETA', 'locate_order'],
    ['why is this late', 'explain_delay'],
    ['why is the rider stuck', 'explain_delay'],
  ])('classifies "%s"', (q, intent) => expect(localIntent(q)).toBe(intent))
  it('falls back on quotas, ambiguous calls, arbitrary names, missing arguments and invalid responses', async () => {
    const cfg = { ...config(), aiKey: 'test' }
    const call = { type: 'function_call', name: 'explain_delay', arguments: '{}' }
    for (const response of [
      new Response('', { status: 429 }),
      new Response('malformed'),
      ...[[call, call], [{ ...call, name: 'delete_order' }], [{ ...call, arguments: 'null' }], []].map(
        (output) => Response.json({ output }),
      ),
    ]) {
      expect(await selector(cfg, async () => response)('where is my order')).toEqual({
        name: 'locate_order',
        mode: 'FALLBACK',
      })
    }
  })
  it('limits concurrent provider calls and recovers after timeouts', async () => {
    let calls = 0
    const choose = selector({ ...config(), aiKey: 'test', aiTimeout: 25 }, async (_, opts) => {
      calls++
      return new Promise<Response>((_, reject) =>
        opts!.signal!.addEventListener('abort', () => reject(Error('timeout'))),
      )
    })
    const result = await Promise.all(Array.from({ length: 7 }, () => choose('why is it late')))
    expect(calls).toBe(4)
    expect(result.every((x) => x.mode === 'FALLBACK' && x.name === 'explain_delay')).toBe(true)
    await choose('where is it')
    expect(calls).toBe(5)
  })
})
