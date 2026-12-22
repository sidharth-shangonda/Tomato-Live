import { randomBytes } from 'node:crypto'
import { writeFileSync, existsSync } from 'node:fs'

const target = '.env.compose'
if (existsSync(target)) {
  console.log('Using existing .env.compose')
} else {
  const secret = () => randomBytes(32).toString('hex')
  const settings = [
    'POSTGRES_PASSWORD=' + secret(),
    'APP_PASSWORD=' + secret(),
    'JWT_SECRET=' + secret(),
    'METRICS_TOKEN=' + secret(),
    'PAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test',
    'EVAL_ENABLED=true',
    'PUBLIC_PORT=3000',
    '',
  ]
  writeFileSync(target, settings.join('\n'), { flag: 'wx', mode: 0o600 })
  console.log('Created private .env.compose for local evaluation')
}
