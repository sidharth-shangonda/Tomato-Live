import { readFileSync } from 'node:fs'
import { it, expect } from 'vitest'
import { required } from '../src/config.js'
import { pool } from '../src/db/pool.js'

// Run the production interval query on a temporary fixture. No dispatch writes or HTTP
// traffic are measured by this test. Keep the same 5-second statement limit as the API.
it('audits 50,000 synthetic intervals and detects nested order and slot overlaps', async () => {
  const url = new URL(required('TEST_DATABASE_URL'))
  if (!url.pathname.endsWith('_test')) throw Error('Expected a test database')
  const db = pool(url.href, 1)
  const c = await db.connect()
  try {
    await c.query('begin')
    await c.query(`create temporary table offers as select gen_random_uuid() id,gen_random_uuid() order_id,
    md5((i%100)::text)::uuid rider_id,(1+(i/100)%2)::int original_slot,
    now()+i*interval '1 second' issued_at,now()+i*interval '1 second'+interval '2 minutes' ended_at
    from generate_series(1,50000) i;
    create unique index keys on offers(id);
    create unique index assignment on offers(order_id);
    create index slots on offers(rider_id,original_slot,issued_at);
    analyze offers`)
    const sql = readFileSync('src/db/audit.sql', 'utf8').match(
      /-- Detect historical overlaps[^\n]*\n([^;]+);/,
    )?.[1]
    if (!sql) throw Error('Missing interval audit')
    expect((await c.query(sql)).rowCount).toBe(0)
    await c.query(`truncate pg_temp.offers; drop index pg_temp.assignment;
    insert into pg_temp.offers select gen_random_uuid(),md5(o)::uuid,md5(r)::uuid,slot,
    now()+a*interval '1 second',now()+b*interval '1 second' from (values
      ('a','r',1,0,20),('b','r',1,1,3),('c','r',1,4,5),
      ('a','s',1,7,8),('f','r',1,10,10),('g','r',1,20,21),
      ('h','r',2,0,22),('i','r',2,22,null),('j','r',2,23,24)
    ) fixture(o,r,slot,a,b)`)
    // b and c are nested in the first slot reservation. a overlaps a on another rider.
    // j overlaps open reservation i. Zero duration f and touching endpoints are valid.
    expect((await c.query(sql)).rowCount).toBe(4)
  } finally {
    await c.query('rollback')
    c.release()
    await db.end()
  }
})
