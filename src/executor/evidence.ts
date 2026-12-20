import { z } from 'zod'
import type { Model } from '../config/index.ts'

export const modelId = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9./:_-]{0,199}$/)
export const evidence = z.strictObject({
  session: z.uuid(),
  native: z.uuid(),
  source: z.enum(['message.model', 'turn_context.model', 'model/rerouted']),
  actual: modelId,
  changed: z.boolean(),
  observations: z.int().positive(),
})
export type Evidence = z.infer<typeof evidence>

// The CLI log is the pilot's source of record. A request alone is insufficient.
export function modelIssue(actor: Model, value: unknown) {
  const check = evidence.safeParse(value)
  if (!check.success) return 'model_missing'
  const e = check.data
  const claude = e.source === 'message.model'
  if (actor.agent !== (claude ? 'claude' : 'codex') || actor.family !== (claude ? 'claude' : 'openai'))
    return 'model_mismatch'
  if (e.changed || e.source === 'model/rerouted') return 'model_switched'
  if (e.actual !== actor.model) return 'model_mismatch'
  return null
}
