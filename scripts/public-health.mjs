// Credential-free, read-only checks for the evaluation window.
import assert from 'node:assert/strict'
import { setTimeout as wait } from 'node:timers/promises'

if (process.env.GITHUB_EVENT_NAME === 'schedule' && Date.now() >= Date.parse('2027-02-01T00:00:00Z')) {
  console.log('The evaluation window has closed.')
  process.exit(0)
}
const origin = new URL(process.env.TOMATO_PUBLIC_URL)
assert.ok(
  origin.protocol === 'https:' &&
    origin.hostname.includes('.') &&
    !origin.username &&
    !origin.password &&
    !origin.port &&
    origin.pathname === '/' &&
    !origin.search &&
    !origin.hash,
  'Set TOMATO_PUBLIC_URL to the HTTPS origin only',
)
async function read(path, expected = 200) {
  const res = await fetch(new URL(path, origin), {
    redirect: 'error',
    signal: AbortSignal.timeout(12000),
    headers: { accept: 'application/json', 'cache-control': 'no-cache' },
  })
  assert.equal(res.status, expected, path + ' returned ' + res.status)
  assert.match(res.headers.get('content-type') || '', /^application\/json/)
  return res.json()
}
async function probe() {
  for (const path of ['/health/live', '/health/ready']) assert.equal((await read(path)).ok, true)
  const { paths } = await read('/docs/openapi.json')
  assert.ok(paths['/api/eval/actors']?.post)
  assert.ok(paths['/api/payments/webhook']?.post)
  assert.ok(paths['/api/riders/{id}/offers']?.get)
  const denied = await read('/api/riders/00000000-0000-4000-8000-000000000000/offers', 401)
  assert.equal(denied.error.code, 'UNAUTHENTICATED')
}
for (let i = 1; ; i++) {
  try {
    await probe()
    console.log(JSON.stringify({ at: new Date().toISOString(), ok: true, attempt: i }))
    break
  } catch (error) {
    if (i >= 2) throw error
    console.warn('First probe failed. Retrying in ten seconds.')
    await wait(10000)
  }
}
