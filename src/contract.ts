import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import type { FastifyInstance } from 'fastify'
import { parse } from 'yaml'
import { projectRoot } from './config.js'
export const document = parse(readFileSync(new URL('docs/openapi.yaml', projectRoot), 'utf8'))
// Reuse the documented request schemas. The closed input graph contains no recursive refs.
export function schema(name: string): Record<string, unknown> {
  const value = document.components.schemas[name]
  if (!value) throw Error('Unknown schema ' + name)
  return JSON.parse(JSON.stringify(value), (_key, v) => (v?.$ref ? schema(v.$ref.split('/').pop()) : v))
}
export const pathIds = (...names: string[]) => ({
  type: 'object',
  required: names,
  additionalProperties: false,
  properties: Object.fromEntries(
    names.map((n) => [n, { type: 'string', format: 'uuid', maxLength: 36 }]),
  ),
})
export function docs(app: FastifyInstance) {
  const resolve = createRequire(import.meta.url).resolve
  const css = readFileSync(resolve('swagger-ui-dist/swagger-ui.css'))
  const js = readFileSync(resolve('swagger-ui-dist/swagger-ui-bundle.js'))
  app.get('/docs/openapi.json', async () => document)
  app.get('/docs/swagger.css', async (_req, reply) => reply.type('text/css').send(css))
  app.get('/docs/swagger.js', async (_req, reply) => reply.type('application/javascript').send(js))
  app.get('/docs', async (_req, reply) =>
    reply.type('text/html; charset=utf-8').send(`<!doctype html>
 <html lang="en"><head><title>Tomato Live API</title><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
 <link rel="stylesheet" href="/docs/swagger.css"></head><body><div id="api"></div><script src="/docs/swagger.js"></script>
 <script>SwaggerUIBundle({url:'/docs/openapi.json',dom_id:'#api',validatorUrl:null,deepLinking:true,persistAuthorization:false})</script></body></html>`),
  )
}
