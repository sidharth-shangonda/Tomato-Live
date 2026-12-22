import type pg from 'pg'
import type { Config } from '../config.js'
import { tx, sqlCode, transient } from '../db/pool.js'

type Job = { id: string; generation: string; kind: 'DISPATCH' | 'EXPIRE' }
export async function processOne(db: pg.Pool, cfg: Config) {
  let claimed: Job | undefined
  try {
    return await tx(db, async (c) => {
      claimed = undefined
      // Competing consumers skip busy orders, never a nearby rider.
      const {
        rows: [next],
      } = await c.query(`select o.id from work w join orders o on o.id=w.order_id
   where not w.parked and w.run_at<=statement_timestamp()
   order by w.run_at, o.ready_at, o.id limit 1 for update of o skip locked`)
      if (!next) return false
      const {
        rows: [job],
      } = await c.query<Job>(
        `select order_id id, generation, kind from work where order_id=$1
    and not parked and run_at<=clock_timestamp()`,
        [next.id],
      )
      if (!job) return false
      claimed = job
      let result: string
      if (job.kind === 'EXPIRE') {
        const response = await c.query(
          "select decide(id,null,'EXPIRE') outcome from offers where order_id=$1 and generation=$2",
          [job.id, job.generation],
        )
        result = response.rows[0]?.outcome ?? 'STALE'
      } else {
        const response = await c.query('select issue($1,$2,$3,$4) outcome', [
          job.id,
          job.generation,
          cfg.radius,
          cfg.surge,
        ])
        result = response.rows[0].outcome
      }
      if (['RETRY', 'EARLY'].includes(result))
        await c.query(
          "update work set run_at=clock_timestamp()+(0.05+random()*0.15)*interval '1 second' where order_id=$1",
          [job.id],
        )
      if (['BUSY', 'STALE'].includes(result)) {
        await c.query('delete from work where order_id=$1', [job.id])
        await repair(c, job.id)
      }
      return true
    })
  } catch (err) {
    // Contention or a lost database connection is not evidence of a corrupt job.
    if (claimed && (!transient(err) || sqlCode(err) === '57014')) {
      const job: Job = claimed
      await tx(db, async (c) => {
        await c.query('select id from orders where id=$1 for update', [job.id])
        await c.query(
          `update work set faults=faults+1,parked=(faults>=5),last_reason=$4,
     run_at=clock_timestamp()+make_interval(secs=>power(2,least(faults,5))+random())
     where order_id=$1 and generation=$2 and kind=$3 and run_at<=clock_timestamp()`,
          [job.id, job.generation, job.kind, sqlCode(err) ?? 'WORKER_FAILURE'],
        )
      })
    }
    throw err
  }
}
async function repair(c: pg.PoolClient, id: string) {
  const {
    rows: [o],
  } = await c.query(
    `select o.status,o.generation,f.state,f.expires_at,f.generation fg from orders o
  left join offers f on f.order_id=o.id and f.slot_no is not null where o.id=$1`,
    [id],
  )
  if (!o || o.status !== 'READY' || (o.state && o.state !== 'HELD')) {
    await c.query('delete from work where order_id=$1', [id])
    return
  }
  if (o.state && o.fg !== o.generation) {
    await c.query(
      "insert into incidents(order_id,kind) values($1,'GENERATION_CONFLICT') on conflict do nothing",
      [id],
    )
    return
  }
  // Pick the precise deadline from Postgres, avoiding Date millisecond truncation.
  await c.query(
    `insert into work(order_id,generation,kind,run_at)
 select o.id,o.generation,case when f.id is null then 'DISPATCH' else 'EXPIRE' end,
 coalesce(f.expires_at,clock_timestamp()) from orders o left join offers f
 on f.order_id=o.id and f.state='HELD' where o.id=$1
 on conflict(order_id) do update set generation=excluded.generation,kind=excluded.kind,
 run_at=excluded.run_at,faults=0,misses=0,last_reason=null where not work.parked`,
    [id],
  )
}
export async function sweep(db: pg.Pool) {
  return tx(db, async (c) => {
    // Only derived queue state is repaired. Never infer food custody from GPS silence.
    const { rows } = await c.query(`select o.id from orders o
    left join offers f on f.order_id=o.id and f.slot_no is not null
    left join work w on w.order_id=o.id
    where not coalesce(w.parked,false) and (
    (o.status='READY' and f.id is null and w.kind is distinct from 'DISPATCH') or
    (f.state='HELD' and (w.kind is distinct from 'EXPIRE' or (w.run_at<>f.expires_at and w.faults=0))) or
    (w.order_id is not null and (o.status<>'READY' or w.generation<>o.generation or f.state='ASSIGNED')))
    order by o.id limit 32 for update of o skip locked`)
    for (const row of rows) await repair(c, row.id)
    await c.query(`insert into incidents(order_id,kind)
    select f.order_id,'CUSTODY_OFFLINE' from offers f left join fixes x on x.rider_id=f.rider_id
    where f.state='IN_TRANSIT' and coalesce(x.seen_at,f.accepted_at)<=now()-interval '3 minutes'
    on conflict do nothing`)
    return rows.length
  })
}
export async function wakeWaiting(db: pg.Pool, cfg: Config, ids: string[]) {
  if (!ids.length) return
  await db.query(
    `with available as materialized (
 select x.rider_id,x.pos from fixes x join riders r on r.id=x.rider_id
 where x.rider_id=any($1::uuid[]) and r.accepting and x.seen_at>now()-interval '60 seconds'
 and exists (select from slots s where s.rider_id=r.id and not exists (
   select from offers f where f.rider_id=s.rider_id and f.slot_no=s.slot_no))
 ), wake as (
 select o.id from orders o join work w on o.id=w.order_id
 where o.status='READY' and w.kind='DISPATCH' and w.misses>0 and not w.parked and w.faults=0 and w.run_at>now()
 and exists(select from available x where ST_DWithin(x.pos,o.pickup,$2) and not exists (
  select from offers f where f.order_id=o.id and f.rider_id=x.rider_id
  and f.state in ('DECLINED','EXPIRED','REVOKED') and f.ended_at>now()-interval '60 seconds'))
 order by o.ready_at,o.id limit 64 for update of o skip locked)
 update work w set run_at=now() from wake where w.order_id=wake.id`,
    [ids, cfg.radius],
  )
}
