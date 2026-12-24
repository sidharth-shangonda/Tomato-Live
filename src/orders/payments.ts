import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import { visit } from 'jsonc-parser'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { fail, HttpError } from '../errors.js'
export const fingerprint = (...parts: unknown[]) =>
  createHash('sha256').update(JSON.stringify(parts)).digest()
export function verify(
  body: Buffer,
  header: unknown,
  secret: string,
  now = Math.floor(Date.now() / 1000),
) {
  if (typeof header !== 'string' || !secret || header.length > 128) return false
  const m = /^t=(0|[1-9]\d{0,11}),v1=([a-fA-F0-9]{64})$/.exec(header)
  if (!m || m[0] !== header || Math.abs(now - Number(m[1])) > 300) return false
  const expected = createHmac('sha256', secret)
    .update(m[1] + '.', 'ascii')
    .update(body)
    .digest()
  return timingSafeEqual(expected, Buffer.from(m[2], 'hex'))
}
export function header(req: FastifyRequest, name: string) {
  const physical = req.raw.headersDistinct?.[name] ?? [req.headers[name]]
  return physical.length === 1 && typeof physical[0] === 'string' ? physical[0] : undefined
}
const integerFields = new Set([
  'total',
  'amount',
  'riders',
  'customers',
  'restaurants',
  'rider_capacity',
])
// JSON numbers arrive as doubles. Inspect the original decimal before accepting an integer
// so that a fractional amount cannot round to the order total. Exact exponents are valid.
function integral(raw: string) {
  const [coefficient, exponent = '0'] = raw.split(/[eE]/)
  const [whole, fraction = ''] = coefficient.split('.')
  const places = fraction.length - Number(exponent)
  return places <= 0 || !/[1-9]/.test((whole + fraction).slice(-places))
}
export function parseBody(bytes: Buffer) {
  let input: string
  try {
    input = new TextDecoder('utf8', { fatal: true }).decode(bytes)
  } catch {
    fail(400, 'INVALID_JSON')
  }
  // Reject duplicate keys (including escaped spellings) before JSON.parse can discard one.
  const objects: Set<string>[] = []
  let depth = 0
  function enter() {
    if (++depth > 16) fail(400, 'TOO_DEEP')
  }
  visit(
    input,
    {
      onObjectBegin() {
        enter()
        objects.push(new Set())
      },
      onObjectEnd() {
        objects.pop()
        depth--
      },
      onArrayBegin: enter,
      onArrayEnd() {
        depth--
      },
      onObjectProperty(name) {
        const keys = objects.at(-1)!
        if (keys.has(name) || ['__proto__', 'constructor', 'prototype'].includes(name))
          fail(400, 'INVALID_PROPERTY')
        keys.add(name)
      },
      onLiteralValue(value, offset, length, _line, _column, path) {
        if (typeof value === 'string' && /[\u0000\uD800-\uDFFF]/u.test(value)) fail(400, 'INVALID_INPUT')
        if (
          typeof value === 'number' &&
          integerFields.has(String(path().at(-1))) &&
          (!Number.isSafeInteger(value) || !integral(input.slice(offset, offset + length)))
        )
          fail(400, 'INVALID_INPUT')
      },
      onError() {
        fail(400, 'INVALID_JSON')
      },
    },
    { disallowComments: true, allowTrailingComma: false },
  )
  try {
    return JSON.parse(input)
  } catch {
    fail(400, 'INVALID_JSON')
  }
}
export function jsonParser(app: FastifyInstance, secret: string) {
  app.removeContentTypeParser('application/json')
  app.removeContentTypeParser('text/plain')
  // Clients may label zero-byte decisions as text or form data, even with chunked framing.
  app.addContentTypeParser('*', { parseAs: 'buffer' }, (req, bytes, done) => {
    const type = req.headers['content-type']?.split(';', 1)[0].trim().toLowerCase()
    if (
      req.routeOptions.config.emptyRiderDecision &&
      bytes.length === 0 &&
      (req.headers['content-encoding'] ?? 'identity') === 'identity' &&
      (type === undefined || type === 'text/plain' || type === 'application/x-www-form-urlencoded')
    ) {
      done(null, {})
      return
    }
    done(new HttpError(415, 'UNSUPPORTED_MEDIA_TYPE'), undefined)
  })
  app.addContentTypeParser('application/json', { parseAs: 'buffer' }, (req, bytes, done) => {
    try {
      if (!Buffer.isBuffer(bytes)) fail(400, 'INVALID_BODY')
      if (req.headers['content-encoding'] && req.headers['content-encoding'] !== 'identity')
        fail(415, 'UNSUPPORTED_ENCODING')
      if (
        req.routeOptions.url === '/api/payments/webhook' &&
        !verify(bytes, header(req, 'x-signature'), secret)
      )
        fail(401, 'BAD_SIGNATURE_OR_STALE')
      const emptyDecision = bytes.length === 0 && req.routeOptions.config.emptyRiderDecision
      done(null, emptyDecision ? {} : parseBody(bytes))
    } catch (err) {
      done(err as Error, undefined)
    }
  })
}
