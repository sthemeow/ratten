import { randomUUID } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Failure, type Executor, type Job, type Launch, type Receipt, type Wait } from './index.ts'

export type Fault =
  | 'timeout'
  | 'cancel'
  | 'lost'
  | 'failure'
  | 'shared'
  | 'wrong_session'
  | 'wrong_model'
  | 'terminal'
  | 'bad_test'
  | 'malformed'
  | 'repair'
  | 'blocking'
  | 'wait_once'
  | 'no_change'
type Session = { job: Job; fault?: Fault; turn: number; waits: number }
export class FakeExecutor implements Executor {
  private faults: Record<string, Fault>
  private sessions = new Map<string, Session>()
  readonly calls: { role: string; model: string; op: string }[] = []
  constructor(faults: Record<string, Fault> = {}) {
    this.faults = faults
  }
  async launch(job: Job): Promise<Launch> {
    const session = randomUUID()
    const fault = this.faults[job.role + ':' + job.actor.model]
    this.sessions.set(session, { job, fault, turn: 0, waits: 0 })
    this.calls.push({ role: job.role, model: job.actor.model, op: 'launch' })
    return {
      kind: fault === 'terminal' ? 'terminal' : 'structured',
      session,
      model: fault === 'wrong_model' ? 'other' : job.actor.model,
      family: job.actor.family,
    }
  }
  async send(handle: Launch, _prompt: string, signal: AbortSignal) {
    signal.throwIfAborted()
    const s = this.sessions.get(handle.session)!
    s.turn++
    this.calls.push({ role: s.job.role, model: s.job.actor.model, op: 'send' })
    if (s.job.role === 'write' && s.fault !== 'no_change') {
      writeFileSync(join(s.job.cwd, 'answer.txt'), s.fault === 'bad_test' ? '41\n' : '42\n')
    }
    if (s.fault === 'lost') throw new Failure('receipt_lost', true)
    return { session: handle.session, request: randomUUID() }
  }
  async wait(r: Receipt, signal: AbortSignal): Promise<Wait> {
    signal.throwIfAborted()
    const s = this.sessions.get(r.session)!
    s.waits++
    if (s.fault === 'timeout') throw new Failure('timeout')
    if (s.fault === 'wait_once' && s.waits === 1) return { ...r, status: 'timed_out' }
    return {
      ...r,
      status: 'done',
      session: s.fault === 'wrong_session' ? 'other' : r.session,
      outcome: s.fault === 'failure' ? 'failure' : s.fault === 'cancel' ? 'cancellation' : 'success',
      turn: s.fault === 'shared' ? 'shared' : 'own',
    }
  }
  async read(r: Receipt) {
    const s = this.sessions.get(r.session)!
    const malformed = s.fault === 'malformed' || (s.fault === 'repair' && s.turn === 1)
    const text = malformed
      ? '@example #private untrusted output'
      : s.fault === 'blocking'
        ? JSON.stringify({
            verdict: 'reject',
            findings: [
              {
                severity: 'critical',
                path: 'answer.txt',
                line: 1,
                reason: '@example #private',
                reproduce: 'demo',
              },
            ],
          })
        : JSON.stringify({ verdict: 'pass', findings: [] })
    return { ...r, complete: true, text }
  }
  async stop(handle: Launch) {
    this.sessions.delete(handle.session)
  }
}
