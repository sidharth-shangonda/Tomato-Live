import { strict as assert } from 'node:assert'
import type { snapshot } from '../src/tracking/snapshot.js'
import type { Identity } from './client.js'
type Frame = ReturnType<typeof snapshot>

export async function track(
  url: string,
  owner: Identity,
  signal: AbortSignal,
  onFrame: (event: string, value: Frame, id: string) => void,
  lastId?: string,
) {
  const res = await fetch(url, {
    headers: { Authorization: 'Bearer ' + owner.token, ...(lastId ? { 'Last-Event-ID': lastId } : {}) },
    signal,
  })
  assert.equal(res.status, 200)
  assert.match(res.headers.get('content-type') ?? '', /^text\/event-stream/)
  const reader = res.body!.getReader(),
    decoder = new TextDecoder()
  let buffer = ''
  for (;;) {
    const { value, done } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
    const frames = buffer.split('\n\n')
    buffer = frames.pop()!
    for (const frame of frames) {
      if (frame.startsWith(':')) continue
      const event = /^event: (.+)$/m.exec(frame)?.[1],
        data = /^data: (.+)$/m.exec(frame)?.[1]
      assert.ok(event && data)
      const id = /^id: (.+)$/m.exec(frame)?.[1]
      assert.ok(id)
      onFrame(event, JSON.parse(data), id)
    }
  }
}
