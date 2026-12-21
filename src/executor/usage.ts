import { z } from 'zod'
// Keep banners and diagnostic text out of the report.
export const cliVersion = z
  .string()
  .max(80)
  .regex(/^(?:unknown|v?\d+(?:\.\d+)+(?:[-+][A-Za-z0-9.+-]+)?)$/)
  .catch('unknown')
const tokens = z.int().nonnegative()
const usd = z.number().nonnegative()
export const usage = z.strictObject({
  input: tokens.nullable(),
  output: tokens.nullable(),
  cached: tokens.nullable(),
  cacheWrite: tokens.nullable(),
  reasoning: tokens.nullable(),
  usd: usd.nullable(),
})
export type Usage = z.infer<typeof usage>
// Provider counters overlap (e.g. cached input and reasoning tokens).
// Preserve exactly what each CLI reports without summing overlapping fields.
export function counters(agent: string, event: Record<string, unknown>): Usage {
  const u = z.record(z.string(), z.unknown()).safeParse(event.usage).data
  const count = (key: string) => tokens.safeParse(u?.[key]).data ?? null
  const claude = agent === 'claude'
  return {
    input: count('input_tokens'),
    output: count('output_tokens'),
    cached: count(claude ? 'cache_read_input_tokens' : 'cached_input_tokens'),
    cacheWrite: count(claude ? 'cache_creation_input_tokens' : 'cache_write_input_tokens'),
    reasoning: count('reasoning_output_tokens'),
    usd: usd.safeParse(event.total_cost_usd).data ?? null,
  }
}
// stderr can contain the task, repository content or an auth challenge.
// Only recognized diagnostic fragments ever cross the worker boundary.
const phrases =
  'invalid api key|unexpected argument|unknown option|unknown model|invalid model|model not found|not logged in|login required|authentication failed|unauthorized|forbidden|permission denied|connection refused|connection reset|network error|timed out|certificate verify failed|rate limit|quota exceeded|billing error|sandbox error|401|403|429|502|503|504'
export function redact(text: string) {
  const tail = text.slice(-16384).toLowerCase().replace(/[_-]/g, ' ')
  if (!tail.trim()) return ''
  return [
    ...(tail.match(new RegExp('\\b(?:' + phrases + ')\\b', 'g')) ?? []).slice(0, 16),
    '[redacted]',
  ].join(' ')
}
export const stderr = z
  .string()
  .max(512)
  .regex(new RegExp('^(?:\\[redacted\\]|' + phrases + '|stdout limit| )*$'))
export const exitInfo = z.strictObject({ code: z.int(), stderr })
