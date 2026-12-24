import type { FastifyInstance, FastifyReply } from 'fastify'
import { sqlCode, transient } from './db/pool.js'
export class HttpError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string,
    message?: string,
  ) {
    super(message ?? code.toLowerCase().replaceAll('_', ' '))
  }
}
export function fail(status: number, code: string, message?: string): never {
  throw new HttpError(status, code, message)
}
export function errors(app: FastifyInstance) {
  const codes = new WeakMap<FastifyReply, string>()
  app.setNotFoundHandler(() => fail(404, 'NOT_FOUND'))
  app.setErrorHandler((err: Error & { statusCode?: number }, req, reply) => {
    const code = sqlCode(err)
    let e: HttpError
    if (err instanceof HttpError) e = err
    else if (code === 'P0001' && err.message === 'KEY_CONFLICT') e = new HttpError(409, 'KEY_CONFLICT')
    else if (code === 'P0002') e = new HttpError(404, 'UNKNOWN_STORE')
    else if (err.statusCode && err.statusCode >= 400 && err.statusCode < 500)
      e = new HttpError(
        err.statusCode,
        err.statusCode === 413
          ? 'BODY_TOO_LARGE'
          : err.statusCode === 415
            ? 'UNSUPPORTED_MEDIA_TYPE'
            : 'INVALID_INPUT',
      )
    else if (['23505', '23514', '23503'].includes(code ?? '')) e = new HttpError(409, 'CONFLICT')
    else {
      e = transient(err) ? new HttpError(503, 'UNAVAILABLE') : new HttpError(500, 'INTERNAL')
    }
    if (reply.raw.headersSent) {
      reply.raw.end()
      return
    }
    codes.set(reply, e.code)
    reply.code(e.statusCode).send({ error: { code: e.code, message: e.message, request_id: req.id } })
  })
  return codes
}
