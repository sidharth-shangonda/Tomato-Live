import type { Config } from '../config.js'

type Intent = 'locate_order' | 'explain_delay'

// Each feature is a constant, emitted at most once in this order. Never forward a
// regex match, an unknown word, a number or any other substring of the question.
const signals = {
  location: /\b(where|location|track(?:ing)?|locate|kahan|kahaan|kaha|kidhar|kidr)\b/,
  arrival:
    /\b(when|eta|arriv\w*|reach\w*|how soon|what time|how long|kab|kitni der|a+yega|pahunchega)\b/,
  status: /\b(status|update|progress|delivered|cancel\w*|confirmed|accepted|ready)\b/,
  pickup: /\b(pick(?:ed)? ?up|collect\w*|utha\w*)\b/,
  rider: /\b(rider|driver|courier|partner|delivery boy)\b/,
  payment: /\b(payment|paid|charged|refund\w*|upi|paisa|paise)\b/,
  cause: /\b(why|cause[ds]?|reason|went wrong|kyu|kyun|kyon|traffic|rain)\b/,
  late: /\b(late|delay\w*|overdue|slow|behind schedule|running behind|past (?:the )?eta|deri|der ho\w*|itni der)\b/,
  waiting:
    /\b(wait\w*|forever|too long|so long|ages|taking (?:this |unusually )?long|intezaar|ab tak|abhi tak)\b/,
  stuck: /\b(stuck|stalled|held up|not moving|not moved|no (?:status )?updates?|atka|atki|ruka)\b/,
  missing:
    /\b(nobody|no one|no (?:delivery )?(?:rider|driver|partner|courier)|unassigned|not assigned|koi nahi)\b/,
  overdue:
    /\b((?:not|never|no) (?:here|come|arrived|received|delivered|picked|pickup|collected|yet)|still not have|nahi|nhi)\b/,
  elapsed: /\b(duration (?:ago|back|already|se|past)|(?:after|for|over|been) duration)\b/,
  cold: /\b(cold|thanda|thandi)\b/,
}
function features(text: string) {
  const normalized = text
    .toLowerCase()
    .replace(/['’]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\b(?:hasnt|havent|isnt|wasnt|dont|didnt)\b/g, 'not')
    .replace(/\bnot been\b/g, 'not')
    .replace(/\b(?:\d+|an?|one|two|forty)\s*(?:min(?:ute)?s?|hours?|hrs?|ghante?)\b/g, 'duration')
  return Object.entries(signals)
    .filter(([, pattern]) => pattern.test(normalized))
    .map(([term]) => term)
}

// Multinomial Naive Bayes over the same semantic features for training and inference.
// A new synonym only needs a pattern above, independent of the example sentences.
const examples: Record<Intent, string[]> = {
  locate_order: [
    'where is my order',
    'track the rider',
    'delivery status',
    'when will it arrive',
    'what time is the ETA',
    'has it been picked up',
    'mera order kahan hai',
    'is it cancelled',
    'payment status',
    'rider location',
    'has the driver collected it',
    'how long until pickup',
    'kitni der lagegi',
    'has payment gone through',
    'when will the rider reach',
    'order kab aayega',
    'any update',
    'is it delivered',
  ],
  explain_delay: [
    'why is it late',
    'what went wrong',
    'why is the rider stuck',
    'taking too long',
    'my delivery is delayed again',
    'what caused my delivery delay',
    'my order is overdue',
    'still waiting for pickup',
    'no updates for ages',
    'why is nobody assigned',
    'where is the delay',
    'order late kyun hai',
    'food is cold and not here',
    'nobody picked it up',
    'stuck at restaurant',
    'no driver',
    'payment stuck',
    'not delivered after 40 minutes',
    'rider abhi tak nahi aaya',
    'cold dinner',
    'still not collected',
    'ordered 30 mins ago',
    'stuck since pickup',
    'where is my rider stuck',
    'no rider assigned',
    'where is my late food',
    'has not arrived',
    'never arrived',
    'no status update',
    'not delivered yet',
    'where is my food it is cold',
    'past the eta',
  ],
}
function train(phrases: string[]) {
  const counts = new Map<string, number>()
  const terms = phrases.flatMap(features)
  for (const t of terms) counts.set(t, (counts.get(t) ?? 0) + 1)
  const total = terms.length + Object.keys(signals).length
  return (input: string[]) =>
    input.reduce((score, t) => score + Math.log(((counts.get(t) ?? 0) + 1) / total), 0)
}
const locate = train(examples.locate_order)
const explain = train(examples.explain_delay)
function classify(terms: string[]): Intent {
  return explain(terms) > locate(terms) ? 'explain_delay' : 'locate_order'
}
export function localIntent(text: string): Intent {
  return classify(features(text))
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

async function modelIntent(
  cfg: Config,
  provider: typeof fetch,
  terms: string[],
  signal: AbortSignal,
): Promise<Intent | undefined> {
  const response = await provider('https://api.openai.com/v1/responses', {
    method: 'POST',
    redirect: 'error',
    signal,
    headers: { authorization: 'Bearer ' + cfg.aiKey, 'content-type': 'application/json' },
    body: JSON.stringify({
      model: cfg.model,
      input: terms.join(' ') || 'status',
      store: false,
      tools,
      tool_choice: 'required',
      parallel_tool_calls: false,
      instructions:
        'Choose one read function from these intent labels. For waiting, missing pickup, stuck payment or late food choose explain_delay. For status, cancellation, location or ETA choose locate_order. Never answer in text.',
      max_output_tokens: 256,
    }),
  })
  if (!response.ok) {
    await response.body?.cancel()
    return
  }
  const { output, status } = await response.json()
  if ((status !== undefined && status !== 'completed') || !Array.isArray(output)) return
  // Ignore prose and reasoning. Reject a second action of any type.
  const calls = output.filter((item) => item.type !== 'message' && item.type !== 'reasoning')
  const call = calls[0]
  if (
    calls.length !== 1 ||
    call.type !== 'function_call' ||
    (call.status !== undefined && call.status !== 'completed') ||
    typeof call.arguments !== 'string' ||
    typeof call.name !== 'string' ||
    !Object.hasOwn(examples, call.name)
  )
    return
  const args = JSON.parse(call.arguments)
  if (!args || Array.isArray(args) || typeof args !== 'object' || Object.keys(args).length) return
  return call.name
}

export function selector(cfg: Config, provider: typeof fetch = fetch) {
  let active = 0
  return async (text: string): Promise<Selection> => {
    const terms = features(text)
    const fallback = { name: classify(terms), mode: 'FALLBACK' } as const
    if (!cfg.aiKey.trim()) return { ...fallback, mode: 'LOCAL_TOOLS' }
    if (active >= 4) return fallback
    active++
    // Abort the HTTP request and bound the wait even if a body reader ignores cancellation.
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), cfg.aiTimeout)
    try {
      const deadline = new Promise<undefined>((resolve) =>
        controller.signal.addEventListener('abort', () => resolve(undefined), { once: true }),
      )
      const name = await Promise.race([modelIntent(cfg, provider, terms, controller.signal), deadline])
      return name ? { name, mode: 'MODEL_TOOLS' } : fallback
    } catch {
      return fallback
    } finally {
      clearTimeout(timer)
      active--
    }
  }
}
