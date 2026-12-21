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
      application_name: 'tomato-listener',
    })
    current = c
    const lost = () => {
      if (current !== c) return
      current = undefined
      void c.end().catch(() => {})
      if (!closed) retry = setTimeout(connect, 1500)
    }
    c.on('error', lost)
      .on('end', lost)
      .on('notification', (n) => {
        if (n.payload) receive(n.channel, n.payload)
      })
    try {
      await c.connect()
      await c.query('LISTEN position; LISTEN order_change; LISTEN supply')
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
