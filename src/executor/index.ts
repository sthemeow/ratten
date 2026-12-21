import type { Model } from '../config/index.ts'
export type Launch = {
  cliVersion?: string
  kind: 'structured' | 'terminal'
  session: string
  model: string
  family: string
}
export type Receipt = { session: string; request: string }
export type Wait = Receipt & {
  status: 'done' | 'timed_out' | 'fenced' | 'refused' | 'unproven'
  blockedOn?: string
  noQuota?: boolean
  usage?: import('./usage.ts').Usage
  exit?: { code: number; stderr: string }
  turn?: 'own' | 'shared'
  outcome?: 'success' | 'failure' | 'cancellation'
}
export type Grant = {
  run: string
  step: string
  epoch: number
  plan: import('../plan/index.ts').Plan
  hash: string
}
export type Job = {
  grant?: Grant
  actor: Model
  role: 'write' | 'review'
  cwd: string
  signal: AbortSignal
}
export interface Executor {
  readonly profile?: string
  readonly stopMs?: number
  accepts?(model: Model): boolean
  launch(job: Job): Promise<Launch>
  send(handle: Launch, prompt: string, signal: AbortSignal): Promise<Receipt>
  wait(receipt: Receipt, signal: AbortSignal): Promise<Wait>
  read(
    receipt: Receipt,
    signal: AbortSignal,
  ): Promise<Receipt & { text: string; complete: boolean; truncated?: boolean; entries?: number }>
  stop(handle: Launch): Promise<void | import('./evidence.ts').Evidence>
}
export class Failure extends Error {
  unknown: boolean
  constructor(code: string, unknown = false) {
    super(code)
    this.unknown = unknown
  }
}
// Never constructed on a lost reply: the executor positively established
// that no worker remains, even though the operation failed.
export class ConfirmedFailure extends Failure {}
export function validateWait(r: Receipt, w: Wait) {
  if (!r.request || !r.session || w.request !== r.request || w.session !== r.session)
    throw new Failure('unbound', true)
  if (w.noQuota) throw new Failure('no_quota')
  if (w.blockedOn) throw new Failure('blocked')
  if (w.status === 'timed_out') return false
  if (w.status !== 'done' || w.turn !== 'own') throw new Failure('unproven', true)
  if (w.outcome !== 'success')
    throw new Failure(w.outcome === 'cancellation' ? 'cancelled' : 'model_failure')
  return true
}
