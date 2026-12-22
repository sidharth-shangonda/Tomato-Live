import 'dotenv/config'
import { pathToFileURL } from 'node:url'

export function isMain(url: string) {
  return Boolean(process.argv[1]) && pathToFileURL(process.argv[1]).href === url
}
export function required(key: string) {
  const value = process.env[key]?.trim()
  if (!value || value === 'REPLACE') throw Error('Missing ' + key)
  return value
}
function numberSetting(key: string, def: number, max: number) {
  const n = Number(process.env[key] ?? def)
  if (!Number.isInteger(n) || n < 1 || n > max) throw Error('Invalid ' + key)
  return n
}
export function config() {
  const jwt = required('JWT_SECRET'),
    payment = required('PAYMENT_WEBHOOK_SECRET')
  if (Buffer.byteLength(jwt) < 32 || jwt === payment)
    throw Error('Use an independent JWT secret of at least 32 bytes')
  const metricsToken = process.env.METRICS_TOKEN?.trim() || ''
  if (metricsToken && (!/^[a-f0-9]{64}$/.test(metricsToken) || [jwt, payment].includes(metricsToken)))
    throw Error('Use a separate 32-byte lowercase hex METRICS_TOKEN')
  return {
    metricsToken,
    streamLimit: numberSetting('SSE_MAX_STREAMS', 1000, 50000),
    url: required('DATABASE_URL'),
    host: process.env.HOST ?? '127.0.0.1',
    port: numberSetting('PORT', 3000, 65535),
    jwt: new TextEncoder().encode(jwt),
    payment,
    eval: process.env.EVAL_ENABLED === 'true',
    model: process.env.SUPPORT_MODEL || 'gpt-5.4-nano-2026-03-17',
    aiKey: process.env.OPENAI_API_KEY || '',
    aiTimeout: numberSetting('SUPPORT_TIMEOUT_MS', 2500, 15000),
    poll: numberSetting('DISPATCH_POLL_MS', 200, 5000),
    radius: numberSetting('DISPATCH_RADIUS_METERS', 5000, 100000),
    surge: process.env.SURGE_ENABLED !== 'false',
    batch: process.env.BATCH_ENABLED !== 'false',
  }
}
export type Config = ReturnType<typeof config>
