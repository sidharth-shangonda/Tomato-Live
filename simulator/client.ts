import { createHmac, randomUUID } from 'node:crypto'
export type Identity = { token: string; id: string }
export type SeedResult = {
  customers: Identity[]
  restaurants: Identity[]
  riders: (Identity & { capacity: number })[]
}
export type Offer = { offer_id: string; order_id: string }
export const near = { lat: 18.5204, lng: 73.8567 }
export function signature(raw: string, secret: string, t = Math.floor(Date.now() / 1000)) {
  return (
    't=' +
    t +
    ',v1=' +
    createHmac('sha256', secret)
      .update(String(t) + '.')
      .update(raw)
      .digest('hex')
  )
}
export class Api {
  constructor(
    public base: string,
    public secret: string,
    public observe?: (method: string, status: number, ms: number) => void,
  ) {}
  async request(
    path: string,
    actor?: Identity,
    body?: unknown,
    headers: Record<string, string> = {},
    method = body === undefined ? 'GET' : 'POST',
  ) {
    const start = performance.now()
    const response = await fetch(this.base + path, {
      method,
      signal: AbortSignal.timeout(15000),
      headers: {
        ...(actor ? { authorization: 'Bearer ' + actor.token } : {}),
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...headers,
      },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    })
    const data = await response.json()
    this.observe?.(
      method + ' ' + path.replace(/[a-f0-9-]{36}/gi, ':id'),
      response.status,
      performance.now() - start,
    )
    return { status: response.status, body: data, headers: response.headers }
  }
  async ok(...args: Parameters<Api['request']>) {
    const result = await this.request(...args)
    if (result.status >= 400) throw Error(args[0] + ' ' + result.status + ' ' + result.body?.error?.code)
    return result.body
  }
  seed(riders = 2, capacity = 1, customers = 2, restaurants = 1): Promise<SeedResult> {
    return this.ok('/api/eval/actors', undefined, {
      riders,
      restaurants,
      customers,
      near,
      rider_capacity: capacity,
    })
  }
  create(owner: Identity, store: Identity, key: string = randomUUID(), drop = near) {
    return this.ok(
      '/api/orders',
      owner,
      { restaurant_id: store.id, total: 500, delivery_location: drop },
      { 'Idempotency-Key': key },
    )
  }
  pay(id: string, event: string = randomUUID()) {
    const raw = JSON.stringify({
      id: event,
      type: 'payment.succeeded',
      data: { order_id: id, amount: 500 },
    })
    return this.ok('/api/payments/webhook', undefined, raw, {
      'X-Signature': signature(raw, this.secret),
    })
  }
  status(id: string, actor: Identity, status: string) {
    return this.ok('/api/orders/' + id + '/status', actor, { status })
  }
  ping(r: Identity, pos = near) {
    return this.ok('/api/riders/' + r.id + '/location', r, pos)
  }
  async offers(r: Identity): Promise<Offer[]> {
    return (await this.ok('/api/riders/' + r.id + '/offers', r)).offers
  }
  decide(r: Identity, o: Offer, action = 'accept') {
    return this.request(
      '/api/riders/' + r.id + '/offers/' + o.offer_id + '/' + action,
      r,
      undefined,
      {},
      'POST',
    )
  }
  async ready(owner: Identity, store: Identity, drop = near) {
    const { id } = await this.create(owner, store, randomUUID(), drop)
    await this.pay(id)
    await this.status(id, store, 'ACCEPTED')
    await this.status(id, store, 'READY')
    return id as string
  }
}
