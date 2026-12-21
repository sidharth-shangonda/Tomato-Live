import type pg from 'pg'
import { randomUUID } from 'node:crypto'
import { tx } from '../db/pool.js'
import { token, type Role } from './tokens.js'
import { fail } from '../errors.js'
export type Point = { lat: number; lng: number }
export type Seed = {
  riders: number
  restaurants: number
  customers: number
  near: Point
  rider_capacity: number
}
export async function seed(db: pg.Pool, key: Uint8Array, body: Seed) {
  const { riders, restaurants, customers, rider_capacity: capacity, near } = body
  if (riders + restaurants + customers > 5000 || riders * capacity > 25000)
    fail(422, 'SEED_BUDGET_EXCEEDED')
  const group = (n: number, role: Role) => Array.from({ length: n }, () => ({ id: randomUUID(), role }))
  const r = group(riders, 'RIDER'),
    s = group(restaurants, 'RESTAURANT'),
    c = group(customers, 'CUSTOMER')
  await tx(db, async (client) => {
    await client.query(
      'insert into actors(id,role) select * from jsonb_to_recordset($1) as x(id uuid,role text)',
      [JSON.stringify([...r, ...s, ...c])],
    )
    if (riders) {
      const ids = r.map((x) => x.id)
      await client.query('insert into riders(id) select unnest($1::uuid[])', [ids])
      await client.query(
        'insert into slots select actor,n from unnest($1::uuid[]) actor cross join generate_series(1,$2::int) n',
        [ids, capacity],
      )
    }
    // Keep the first pickup exactly on the supplied pin for deterministic distance tests.
    if (restaurants)
      await client.query(
        `insert into restaurants(id,pickup)
   select id, ST_Project(ST_SetSRID(ST_MakePoint($2,$3),4326)::geography,
   ((i-1)%11)*20::float8,i*2.39996::float8) from unnest($1::uuid[]) with ordinality as stores(id,i)`,
        [s.map((x) => x.id), near.lng, near.lat],
      )
  })
  const sign = async ({ id, role }: { id: string; role: Role }) => ({
    id,
    token: await token(key, id, role),
  })
  return {
    riders: await Promise.all(r.map(async (x) => ({ ...(await sign(x)), capacity }))),
    restaurants: await Promise.all(s.map(sign)),
    customers: await Promise.all(c.map(sign)),
  }
}
