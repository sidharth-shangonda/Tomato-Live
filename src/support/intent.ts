import type { Config } from '../config.js'
type Intent = 'locate_order' | 'explain_delay'
const examples: Record<Intent, string[]> = {
  locate_order: [
    'where is my order',
    'show me the current location',
    'track the rider please',
    'what is the delivery status',
    'when will it arrive',
    'where is my food',
    'what time is the ETA',
    'has it been picked up',
    'track my parcel',
    'mera order kahan hai',
  ],
  explain_delay: [
    'why is it late',
    'why is my food delayed',
    'what is the delay',
    'what went wrong',
    'why is the rider stuck',
    'taking too long',
    'the delivery is taking forever',
    'my delivery is delayed again',
    'what caused my delivery delay',
    'my order is overdue',
    'still waiting for pickup',
    'no updates for ages',
    'why is nobody assigned',
    'where is the delay',
    'order late kyun hai',
  ],
}
// A small offline multinomial Naive Bayes classifier selects a read tool when no hosted model is configured.
function words(text: string) {
  return text.toLowerCase().match(/[a-z]+/g) ?? []
}
const vocab = new Set(words(Object.values(examples).flat().join(' ')))
const models = Object.entries(examples).map(([name, phrases]) => {
  const counts = new Map<string, number>(),
    tokens = words(phrases.join(' '))
  for (const word of tokens) counts.set(word, (counts.get(word) ?? 0) + 1)
  return {
    name: name as Intent,
    score: (terms: string[]) =>
      terms.reduce((n, t) => n + Math.log(((counts.get(t) ?? 0) + 1) / (tokens.length + vocab.size)), 0),
  }
})
export function localIntent(text: string): Intent {
  const terms = words(text).filter((w) => vocab.has(w))
  return models[1].score(terms) > models[0].score(terms) ? 'explain_delay' : 'locate_order'
}
const tools = Object.keys(examples).map((name) => ({
  type: 'function',
  name,
  description:
    name === 'locate_order'
      ? 'Read verified order status, tracking and ETA.'
      : 'Determine the documented reason for waiting or a delay.',
  strict: true,
  parameters: { type: 'object', properties: {}, required: [], additionalProperties: false },
}))
export type Selection = { name: Intent; mode: 'MODEL_TOOLS' | 'LOCAL_TOOLS' | 'FALLBACK' }
export function selector(cfg: Config, provider: typeof fetch = fetch) {
  let active = 0
  return async (text: string): Promise<Selection> => {
    const fallback = { name: localIntent(text), mode: 'FALLBACK' } as const
    if (!cfg.aiKey) return { ...fallback, mode: 'LOCAL_TOOLS' }
    if (active >= 4) return fallback
    active++
    try {
      // Send only vocabulary from the synthetic intent corpus. No account, order, GPS or arbitrary prompt text.
      const input =
        words(text)
          .filter((t) => vocab.has(t))
          .slice(0, 64)
          .join(' ') || 'order status'
      const response = await provider('https://api.openai.com/v1/responses', {
        method: 'POST',
        signal: AbortSignal.timeout(cfg.aiTimeout),
        headers: { authorization: 'Bearer ' + cfg.aiKey, 'content-type': 'application/json' },
        body: JSON.stringify({
          model: cfg.model,
          input,
          store: false,
          tools,
          tool_choice: 'required',
          parallel_tool_calls: false,
          instructions:
            'Choose exactly one read function for this order question. Do not answer in text.',
          max_output_tokens: 256,
        }),
      })
      if (!response.ok) return fallback
      const { output } = await response.json()
      const calls = output.filter((x: { type: string }) => x.type === 'function_call')
      if (
        calls.length !== 1 ||
        typeof calls[0].name !== 'string' ||
        !Object.hasOwn(examples, calls[0].name)
      )
        return fallback
      const args = JSON.parse(calls[0].arguments)
      if (!args || Array.isArray(args) || typeof args !== 'object' || Object.keys(args).length)
        return fallback
      return { name: calls[0].name, mode: 'MODEL_TOOLS' }
    } catch {
      return fallback
    } finally {
      active--
    }
  }
}
