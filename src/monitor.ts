import { setTimeout as wait } from 'node:timers/promises'
import { statfs } from 'node:fs/promises'
import { isMain, required } from './config.js'

// Each key means "is this condition bad?" Missing inputs never clear an open incident.
export type Signals = Record<string, boolean>
export function evaluate(text: string): Signals {
  const values = new Map<string, number>()
  for (const line of text.split('\n')) {
    const match = /^tomato_([a-z_]+)\s+(\S+)$/.exec(line)
    if (match) values.set(match[1], Number(match[2]))
  }
  function gauge(name: string) {
    const n = values.get(name)
    if (n === undefined || !Number.isFinite(n) || n < 0) throw Error('Missing or invalid gauge ' + name)
    return n
  }
  return {
    no_worker: gauge('workers') < 1,
    parked_work: gauge('parked') > 0,
    open_incidents: gauge('incidents') > 0,
    delayed_dispatch: gauge('oldest_wait_seconds') > 60,
    overdue_holds: gauge('overdue_holds') > 0,
    delayed_jobs: gauge('due_lag_seconds') > 5,
    pool_pressure: gauge('pool_waiting') > 0,
    stream_pressure: gauge('streams') >= 0.9 * gauge('stream_limit'),
  }
}
export class Alerts {
  private pending = new Set<string>()
  private firing = new Set<string>()
  sample(signals: Signals) {
    const changes: { name: string; state: 'firing' | 'resolved' }[] = []
    const next = new Set<string>()
    for (const [name, bad] of Object.entries(signals)) {
      if (!bad) {
        if (this.firing.delete(name)) changes.push({ name, state: 'resolved' })
      } else if (!this.firing.has(name)) {
        if (this.pending.has(name)) {
          this.firing.add(name)
          changes.push({ name, state: 'firing' })
        } else next.add(name)
      }
    }
    this.pending = next
    return changes
  }
}
export async function sample(base: string, key: string, disk?: string): Promise<Signals> {
  const get = async (path: string, headers?: Record<string, string>) => {
    const response = await fetch(new URL(path, base), {
      headers,
      redirect: 'error',
      signal: AbortSignal.timeout(4000),
    })
    if (!response.ok) {
      await response.body?.cancel()
      throw Error('Probe failed')
    }
    return response.text()
  }
  const health = async (path: string) =>
    get(path)
      .then((t) => JSON.parse(t).ok !== true)
      .catch(() => true)
  const [api_down, not_ready, metrics, storage] = await Promise.all([
    health('/health/live'),
    health('/health/ready'),
    get('/metrics', { 'X-Metrics-Token': key })
      .then((text) => ({ metrics_unavailable: false, ...evaluate(text) }))
      .catch(() => ({ metrics_unavailable: true })),
    disk
      ? statfs(disk)
          .then(({ bavail, blocks }) => ({
            disk_unavailable: blocks <= 0,
            ...(blocks > 0 ? { disk_low: bavail / blocks < 0.15 } : {}),
          }))
          .catch(() => ({ disk_unavailable: true }))
      : Promise.resolve({}),
  ])
  return { api_down, not_ready, ...metrics, ...storage }
}
if (isMain(import.meta.url)) {
  const key = required('METRICS_TOKEN')
  const url = new URL(process.env.MONITOR_BASE_URL || 'http://127.0.0.1:3000')
  if (!/^[a-f0-9]{64}$/.test(key)) throw Error('Invalid monitoring token')
  if (
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash ||
    !(
      url.protocol === 'https:' ||
      (url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]', 'api'].includes(url.hostname))
    )
  )
    throw Error('Expected an HTTPS origin or the local API')
  const alerts = new Alerts()
  const once = process.argv.includes('--once')
  const stop = new AbortController()
  for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => stop.abort())
  let nextLog = 0
  do {
    const signals = await sample(url.origin, key, process.env.MONITOR_DISK_PATH)
    const at = new Date().toISOString()
    for (const change of alerts.sample(signals)) console.log(JSON.stringify({ at, ...change }))
    if (Date.now() >= nextLog || once) {
      const unhealthy = Object.keys(signals).filter((k) => signals[k])
      console.log(JSON.stringify({ at, unhealthy }))
      nextLog = Date.now() + 60000
      if (once) {
        if (unhealthy.length) process.exitCode = 1
        break
      }
    }
    await wait(5000, undefined, { signal: stop.signal }).catch(() => {})
  } while (!stop.signal.aborted)
}
