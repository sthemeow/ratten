import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { cliVersion, counters, usage, exitInfo, type Usage } from '../executor/usage.ts'
import { modelId } from '../executor/evidence.ts'
import { seatPolicy, type SeatPolicy, type Model } from '../config/index.ts'
import type { Receipt, Wait } from '../executor/index.ts'
export type Raw = { code: number; stdout: string; stderr?: string; noQuota?: boolean }
type Invoke = (
  input: { check: true } | { args: string[]; prompt: string; stdoutBytes: number },
) => Promise<Raw>
const id = z.uuid()
export const receipt = z.strictObject({ session: id, request: id })
export const wait = receipt.extend({
  status: z.enum(['done', 'timed_out']),
  turn: z.literal('own').optional(),
  usage: usage.optional(),
  exit: exitInfo.optional(),
  noQuota: z.boolean().optional(),
  outcome: z.enum(['success', 'failure']).optional(),
})
export class MissingFinal extends Error {
  entries = 0
  truncated = false
}
export function command(
  actor: Model,
  write: boolean,
  resume?: string,
  policy: SeatPolicy = seatPolicy.parse({}),
) {
  const { model, effort } = actor
  if (resume) id.parse(resume)
  if (actor.agent === 'claude')
    return [
      '-p',
      '--verbose',
      '--safe-mode',
      '--output-format',
      'stream-json',
      '--model',
      model,
      '--effort',
      effort,
      '--permission-mode',
      write ? 'acceptEdits' : 'plan',
      '--tools',
      write ? policy.claudeWriter.join(',') : 'Read,Glob,Grep',
      ...(write ? ['--allowedTools', policy.claudeWriter.join(',')] : []),
      ...(resume ? ['--resume', resume] : []),
    ]
  if (actor.agent !== 'codex') throw Error('MISSING_AGENT')
  return [
    'exec',
    '--json',
    '--ignore-user-config',
    '--ignore-rules',
    ...(!write ? ['--skip-git-repo-check'] : []),
    '--model',
    model,
    '-c',
    'model_reasoning_effort="' + effort + '"',
    '--sandbox',
    write ? 'workspace-write' : 'read-only',
    ...(resume ? ['resume', resume] : []),
    '-',
  ]
}
export const quota =
  /billing_error|credit balance is too low|usage limit|rate.limit|out of credits|quota exceeded|insufficient.quota|reached your .*limit|hit your .*limit/i
// Failure events may still carry billable usage. Do not attribute unrelated or nested turns.
export function reportedUsage(agent: string, stdout: string, resume?: string) {
  let session: string | undefined
  let result: Usage | undefined
  const claude = agent === 'claude'
  for (const line of stdout.split('\n')) {
    let e
    try {
      e = JSON.parse(line)
    } catch {
      continue
    }
    if (!e || e.parent_tool_use_id != null) continue
    if (claude ? e.type === 'system' && e.subtype === 'init' : e.type === 'thread.started') {
      if (session) return
      session = id.safeParse(claude ? e.session_id : e.thread_id).data
      if (!session || (resume && session !== resume)) return
    }
    if (claude ? e.type === 'result' : e.type === 'turn.completed' || e.type === 'turn.failed') {
      if (result || !session || (claude && e.session_id !== session)) return
      result = counters(agent, e)
    }
  }
  return result
}
export function parseStream(agent: string, raw: Raw, resume?: string) {
  if (raw.noQuota) throw Error('NO_QUOTA')
  for (const line of raw.stdout.split('\n')) {
    if (!line.trim()) continue
    let e
    try {
      e = JSON.parse(line)
    } catch {
      if (raw.code !== 0 && quota.test(line)) throw Error('NO_QUOTA')
      continue
    }
    if (!e) continue
    const reason =
      e.type === 'error'
        ? e.message
        : e.type === 'turn.failed'
          ? e.error?.message
          : e.type === 'result' && e.is_error
            ? e.result
            : null
    if (
      (e.type === 'assistant' && ['rate_limit', 'billing_error'].includes(e.error)) ||
      (typeof reason === 'string' && quota.test(reason))
    )
      throw Error('NO_QUOTA')
  }
  if (raw.code !== 0) throw Error('EXIT')
  let native = '',
    text = '',
    done = false,
    started = false,
    entries = 0,
    rerouted: string | undefined
  const models: string[] = []
  for (const line of raw.stdout.split('\n')) {
    if (!line.trim()) continue
    const e = JSON.parse(line)
    entries++
    if (agent === 'claude') {
      if (e.type === 'system' && e.subtype === 'init') {
        if (native) throw Error('DUPLICATE')
        native = id.parse(e.session_id)
      }
      if (e.parent_tool_use_id != null) continue
      if (e.type === 'assistant' || e.type === 'result') {
        if (!native || native !== e.session_id || done || e.error) throw Error('BAD_CLAUDE_TURN')
        if (e.type === 'assistant') models.push(modelId.parse(e.message.model))
        else {
          if (e.subtype !== 'success' || e.is_error !== false) throw Error('RESULT_FAILED')
          done = true
          text = e.result
        }
      }
    } else {
      if (e.type === 'thread.started') {
        if (native) throw Error('DUPLICATE')
        native = id.parse(e.thread_id)
      }
      if (!native || e.type === 'turn.failed' || e.type === 'error' || done)
        throw Error('BAD_CODEX_TURN')
      if (e.type === 'turn.started') {
        if (started) throw Error('DUPLICATE')
        started = true
      }
      if (e.type === 'item.completed') {
        if (!started) throw Error('BAD_ORDER')
        if (e.item.type === 'agent_message' && (!e.item.phase || e.item.phase === 'final_answer'))
          text = e.item.text
        if (
          e.item.type === 'error' &&
          typeof e.item.message === 'string' &&
          e.item.message.startsWith('model rerouted:')
        ) {
          rerouted = modelId.parse(/^model rerouted: \S+ -> (\S+) \(/.exec(e.item.message)?.[1])
        }
      }
      if (e.type === 'turn.completed') done = started
    }
  }
  if (!done || !native || (resume && resume !== native)) throw Error('INCOMPLETE')
  return { native, models, rerouted, text: z.string().parse(text), entries }
}
export class Direct {
  version = 'unknown'
  private invoke: Invoke
  private write: boolean
  private actor?: Model
  private agent = ''
  private session = ''
  private request = ''
  private pending?: Promise<boolean>
  private noQuota = false
  private usage?: Usage
  private exit?: Wait['exit']
  private native?: string
  private turns = 0
  private models: string[] = []
  private rerouted?: string
  private answer?: ReturnType<typeof parseStream>
  constructor(invoke: Invoke, write: boolean) {
    this.invoke = invoke
    this.write = write
  }
  async check(agent: string, models: string[]) {
    if (!models.length) throw Error('PREFLIGHT_FAILED')
    const result = await this.invoke({ check: true })
    if (result.code !== 0) throw Error('PREFLIGHT_FAILED')
    this.version = cliVersion.parse(
      result.stdout
        .trim()
        .split(/\s+/)
        .find((s) => /^v?\d+\./.test(s)),
    )
    this.agent = agent
  }
  private policy = seatPolicy.parse({})
  async launch(actor: Model, policy?: SeatPolicy) {
    this.policy = seatPolicy.parse(policy ?? {})
    if (this.session || actor.agent !== this.agent) throw Error('BAD_LAUNCH')
    this.session = randomUUID()
    this.actor = actor
    return this.session
  }
  async send(prompt: string) {
    if (!this.actor || this.pending) throw Error('BAD_SEND')
    this.noQuota = false
    this.usage = undefined
    this.exit = undefined
    this.request = randomUUID()
    this.turns++
    this.answer = undefined
    this.pending = this.invoke({
      args: command(this.actor, this.write, this.native, this.policy),
      stdoutBytes: this.policy.stdoutBytes,
      prompt,
    })
      .then((raw) => {
        this.exit = exitInfo.parse({ code: raw.code, stderr: raw.stderr ?? '' })
        this.usage = reportedUsage(this.agent, raw.stdout, this.native)
        const result = parseStream(this.agent, raw, this.native)
        this.native = result.native
        this.models.push(...result.models)
        if (result.rerouted) this.rerouted = result.rerouted
        this.answer = result
        return true
      })
      .catch((e) => {
        this.noQuota = e instanceof Error && e.message === 'NO_QUOTA'
        return false
      })
    return { session: this.session, request: this.request }
  }
  async wait(r: Receipt): Promise<Wait> {
    if (!this.pending || r.session !== this.session || r.request !== this.request)
      throw Error('BAD_WAIT')
    let timer: NodeJS.Timeout | undefined
    const ok = await Promise.race([
      this.pending,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), 1000)
      }),
    ]).finally(() => clearTimeout(timer))
    if (ok === null) return { ...r, status: 'timed_out' }
    return {
      ...r,
      status: 'done',
      turn: 'own',
      ...(this.exit ? { exit: this.exit } : {}),
      ...(this.usage ? { usage: this.usage } : {}),
      ...(this.noQuota ? { noQuota: true } : {}),
      outcome: ok ? 'success' : 'failure',
    }
  }
  async read(r: Receipt) {
    if (r.session !== this.session || r.request !== this.request || !this.answer?.text.trim())
      throw new MissingFinal()
    this.pending = undefined
    return {
      ...r,
      complete: true,
      text: this.answer.text,
      truncated: false,
      entries: this.answer.entries,
    }
  }
  identity() {
    return {
      session: this.session,
      native: this.native,
      agent: this.agent,
      turns: this.turns,
      models: this.models,
      rerouted: this.rerouted,
    }
  }
}
