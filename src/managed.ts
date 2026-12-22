// Single-container evaluation host. The Compose topology keeps its separate processes.
import { createApi } from './api.js'
import { config, isMain, type Config } from './config.js'
import { migrate } from './db/migrate.js'
import { pool } from './db/pool.js'
import { runWorker } from './worker.js'

export async function managed(cfg: Config, migrationUrl = cfg.url, logging = false) {
  if (!cfg.eval) throw Error('The managed evaluation entry point requires EVAL_ENABLED=true')
  if (cfg.aiKey) throw Error('Leave OPENAI_API_KEY unset on the free evaluation host')
  const db = pool(migrationUrl, 1, 65000)
  try {
    await migrate(db)
  } finally {
    await db.end()
  }
  const app = createApi(cfg, logging)
  const controller = new AbortController()
  const worker = runWorker(cfg, controller.signal)
  app.addHook('onClose', async () => {
    controller.abort()
    await worker
  })
  try {
    const base = await app.listen({ host: cfg.host, port: cfg.port })
    return { app, base }
  } catch (error) {
    await app.close()
    throw error
  }
}

if (isMain(import.meta.url)) {
  const cfg = config()
  const { app } = await managed(cfg, process.env.MIGRATION_DATABASE_URL || cfg.url, true)
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => void app.close())
}
