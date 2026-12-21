import { config } from '../config.js'
import { pool } from '../db/pool.js'
import { token } from './tokens.js'
// Operator-only command. Never offered by the public seed hook.
const cfg = config(),
  db = pool(cfg.url)
try {
  const {
    rows: [admin],
  } = await db.query("insert into actors(role) values('ADMIN') returning id")
  console.log(await token(cfg.jwt, admin.id, 'ADMIN', 3600))
} finally {
  await db.end()
}
