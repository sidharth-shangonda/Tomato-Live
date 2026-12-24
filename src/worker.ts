import { randomUUID } from 'node:crypto'
import { setTimeout as wait } from 'node:timers/promises'
import { config, isMain, type Config } from './config.js'
import { pool, sqlCode } from './db/pool.js'
import { listen } from './db/listen.js'
import { processOne, sweep, wakeWaiting } from './dispatch/queue.js'
export async function runWorker(cfg: Config, signal: AbortSignal) {
  const db = pool(cfg.url, cfg.workerPoolMax),
    id = randomUUID(),
    supply = new Set<string>()
  const close = listen(cfg.url, (channel, r) => {
    if (channel === 'supply' && supply.size < 5000) supply.add(r)
  })
  let maintenance = 0,
    wake = 0
  try {
    while (!signal.aborted) {
      try {
        if (Date.now() >= maintenance) {
          await sweep(db)
          await db.query(
            'insert into worker_heartbeats values($1,now()) on conflict(worker_id) do update set seen_at=now()',
            [id],
          )
          await db.query("delete from worker_heartbeats where seen_at<now()-interval '1 hour'")
          maintenance = Date.now() + 1000
        }
        if (supply.size && Date.now() >= wake) {
          const ids = [...supply]
          supply.clear()
          await wakeWaiting(db, cfg, ids)
          wake = Date.now() + 250
        }
        if (!(await processOne(db, cfg))) await wait(cfg.poll + Math.random() * 25)
      } catch (err) {
        console.error(
          JSON.stringify({
            worker: id,
            code: sqlCode(err),
            error: err instanceof Error ? err.message : 'worker error',
          }),
        )
        await wait(500)
      }
    }
  } finally {
    await close()
    await db.query('delete from worker_heartbeats where worker_id=$1', [id]).catch(() => {})
    await db.end()
  }
}
if (isMain(import.meta.url)) {
  const controller = new AbortController()
  for (const s of ['SIGTERM', 'SIGINT']) process.once(s, () => controller.abort())
  await runWorker(config(), controller.signal)
}
