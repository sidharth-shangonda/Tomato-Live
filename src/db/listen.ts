import pg from 'pg'
// Dedicated session for hints. Database polling remains authoritative during reconnects.
export function listen(url: string, receive: (channel: string, id: string) => void) {
  let closed = false,
    current: pg.Client | undefined,
    retry: NodeJS.Timeout | undefined
  async function connect() {
    if (closed) return
    const c = new pg.Client({
      connectionString: url,
      connectionTimeoutMillis: 3000,
      query_timeout: 3000,
      application_name: 'tomato-listener',
    })
    current = c
    let ping: NodeJS.Timeout | undefined
    const lost = () => {
      if (current !== c) return
      clearTimeout(ping)
      current = undefined
      void c.end().catch(() => {})
      if (!closed) retry = setTimeout(connect, 1500)
    }
    async function probe() {
      if (closed || current !== c) return
      try {
        await c.query('SELECT 1')
        if (!closed && current === c) ping = setTimeout(probe, 5000)
      } catch {
        lost()
      }
    }
    c.on('error', lost)
      .on('end', lost)
      .on('notification', (n) => {
        if (!closed && current === c && n.payload) receive(n.channel, n.payload)
      })
    try {
      await c.connect()
      await c.query('LISTEN position; LISTEN order_change; LISTEN supply')
      if (!closed && current === c) ping = setTimeout(probe, 5000)
    } catch {
      lost()
    }
  }
  void connect()
  return async () => {
    closed = true
    clearTimeout(retry)
    await current?.end().catch(() => {})
  }
}
