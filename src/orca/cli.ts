import { z } from 'zod'
import type { Model } from '../config/index.ts'
import type { Receipt, Wait } from '../executor/index.ts'
export const versions = { orca: '1.4.316', claude: '2.1.353', codex: '0.179.0' } as const
export type Raw = { code: number; stdout: string }
export type Invoke = (args: string[]) => Promise<Raw>
const id = z.uuid()
const text = z.string().min(1)
const address = (session: string) => 'orca_session_id:' + id.parse(session)
export const receipt = z.strictObject({ session: id, request: id })
export const wait = z.strictObject({
  ...receipt.shape,
  status: z.enum(['done', 'timed_out', 'fenced', 'refused', 'unproven']),
  turn: z.enum(['own', 'shared']).optional(),
  outcome: z.enum(['success', 'failure', 'cancellation']).optional(),
  blockedOn: z.string().optional(),
})
const window = z.object({ usedPercent: z.number().min(0).max(100) }).nullish()
const usage = z.object({ status: z.literal('ok'), session: window, weekly: window })
export class MissingFinal extends Error {
  entries: number
  truncated: boolean
  constructor(entries: number, truncated: boolean) {
    super('FINAL_MISSING')
    this.entries = entries
    this.truncated = truncated
  }
}
export class Orca {
  private invoke: Invoke
  private runtime = ''
  private session = ''
  private agent = ''
  private prompt = ''
  private context = ''
  private users = 0
  constructor(invoke: Invoke) {
    this.invoke = invoke
  }
  private async call(args: string[]) {
    const { code, stdout } = await this.invoke([...args, '--json'])
    const output = z
      .object({
        ok: z.literal(true),
        result: z.record(z.string(), z.unknown()),
        _meta: z.object({ runtimeId: text }),
      })
      .parse(JSON.parse(stdout))
    if (this.runtime && output._meta.runtimeId !== this.runtime) throw Error('RUNTIME_CHANGED')
    const expected = args[1] === 'wait' && output.result.status === 'timed_out' ? 2 : 0
    if (code !== expected) throw Error('CLI_EXIT')
    return output.result
  }
  async check(agent: string, models: string[]) {
    const s = z
      .object({ reachable: z.literal(true), appVersion: z.literal(versions.orca), runtimeId: text })
      .parse((await this.call(['status'])).runtime)
    this.runtime = s.runtimeId
    const agents = z
      .array(z.object({ id: text }))
      .parse((await this.call(['agent', 'installed'])).agents)
    if (!agents.some((a) => a.id === agent)) throw Error('MISSING_AGENT')
    const catalog = await this.call(['agent', 'models', '--agent', agent])
    if (
      catalog.agent !== agent ||
      !catalog.origin ||
      catalog.origin === 'unknown' ||
      catalog.waitExpired ||
      catalog.unavailable
    )
      throw Error('MODEL_CATALOG')
    const ids = z.array(z.object({ id: text })).parse(catalog.models)
    if (!models.length || models.some((m) => !ids.some((i) => i.id === m))) throw Error('UNKNOWN_MODEL')
    const limits = await this.call(['account', 'list']).catch(() => null)
    const r = usage.safeParse((limits?.rateLimits as Record<string, unknown> | undefined)?.[agent])
    return r.success
      ? { session: r.data.session?.usedPercent ?? null, week: r.data.weekly?.usedPercent ?? null }
      : null
  }
  async launch(actor: Model) {
    if (!this.runtime || this.session) throw Error('LAUNCH_STATE')
    const repo = z
      .object({ id: text, path: z.literal('/work'), kind: z.literal('folder') })
      .parse((await this.call(['repo', 'add', '--kind', 'folder', '--path', '/work'])).repo)
    const r = await this.call([
      'agent',
      'launch',
      '--worktree',
      'path:/work',
      '--agent',
      actor.agent,
      '--surface',
      'chat',
      '--model',
      actor.model,
      '--effort',
      actor.effort,
    ])
    const tree = text.parse(r.worktreeId)
    if (
      tree.replace(/::workspace:[a-f0-9-]{36}$/, '') !== repo.id + '::/work' ||
      r.warning ||
      r.setupTrustMismatch ||
      r.prompt
    )
      throw Error('WRONG_WORKSPACE')
    const o = z.object({ kind: z.literal('structured'), sessionId: id }).parse(r.outcome)
    this.agent = actor.agent
    this.session = o.sessionId
    return this.session
  }
  async send(prompt: string) {
    if (Buffer.byteLength(prompt) > 120000) throw Error('PROMPT_LIMIT')
    const r = await this.call(['agent', 'send', address(this.session), prompt])
    if (r.status !== 'accepted') throw Error('SEND')
    const a = z
      .object({
        v: z.literal(1),
        kind: z.literal('chat'),
        requestId: id,
        orcaSessionId: z.literal(this.session),
        delivery: z.literal('admitted_submitted'),
        chat: z.object({
          sessionId: z.literal(this.session),
          operationId: text,
          epoch: text,
          fence: z.int(),
          fingerprint: text,
        }),
      })
      .parse(r.receipt)
    const context = JSON.stringify([a.chat.epoch, a.chat.fence])
    if (this.context && this.context !== context) throw Error('FENCED')
    this.context = context
    this.prompt = prompt
    this.users++
    return { session: this.session, request: a.requestId }
  }
  async wait(r: Receipt): Promise<Wait> {
    const w = await this.call(['agent', 'wait', r.request, '--timeout', '5'])
    if (w.requestId !== r.request || w.orcaSessionId !== this.session || r.session !== this.session)
      throw Error('UNBOUND')
    return wait.parse({
      ...r,
      status: w.status,
      turn: w.turn,
      outcome: w.outcome,
      blockedOn: w.blockedOn,
    })
  }
  identity() {
    return { session: this.session, agent: this.agent, turns: this.users }
  }
  async read(r: Receipt) {
    const a = await this.call(['agent', 'read', address(this.session), '--limit', '100'])
    if (
      a.orcaSessionId !== r.session ||
      a.agent !== this.agent ||
      a.kind !== 'chat' ||
      a.source !== 'chat' ||
      typeof a.limited !== 'boolean'
    )
      throw Error('INCOMPLETE')
    const entries = z
      .array(
        z.object({
          kind: text,
          role: text.optional(),
          text: z.string().optional(),
          shortened: z.boolean().optional(),
          pending: z.boolean().optional(),
        }),
      )
      .max(100)
      .parse(a.entries)
    const users = entries.filter((e) => e.kind === 'message' && e.role === 'user')
    const last = entries.at(-1)
    const truncated = a.limited || entries.some((e) => e.shortened)
    // v1.4.316 journalTurnState only emits done for the latest successful
    // turn's own final assistant reply. Older entries may have left this window.
    if (
      a.state !== 'done' ||
      last?.kind !== 'message' ||
      last.role !== 'assistant' ||
      !last.text?.trim() ||
      last.shortened ||
      last.pending
    )
      throw new MissingFinal(entries.length, truncated)
    const visible = users.at(-1)
    if (
      (!a.limited && users.length !== this.users) ||
      users.length > this.users ||
      (visible && !visible.shortened && visible.text !== this.prompt)
    )
      throw Error('STALE_TRANSCRIPT')
    return { ...r, text: last.text, complete: true, truncated, entries: entries.length }
  }
}
