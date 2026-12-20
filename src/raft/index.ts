import { requestSchema, yaml } from '../config/index.ts'
import { canonical, sha } from '../plan/index.ts'
import { parseCommand } from './commands.ts'
import { Journal, type Incoming, type Out, type Race } from './journal.ts'
import {
  envelope,
  policySchema,
  roomFor,
  sameSender,
  isDm,
  ownerFor,
  sameRecipient,
  type Recipient,
  type Envelope,
  uuid,
  type RaceEngine,
  type RaftPort,
} from './port.ts'

export interface Admission {
  enter(id: string): { position: number; capacity: number }
  finish(id: string): void
  occupied(): string[]
}
type Options = {
  admission?: Admission
  simulation?: boolean
  health?: (state: 'ok' | 'error') => void
  file: string
  raft: RaftPort
  engine: RaceEngine
  policy: () => unknown
  now?: () => number
}
function isDatabaseError(error: unknown) {
  return error instanceof Error && 'code' in error && /^(ERR_SQLITE|SQLITE_)/.test(String(error.code))
}
const rejected = 'Racer rejected'
const expiryMs = 15 * 60 * 1000
function report(engine: RaceEngine, id: string) {
  return { name: 'report.txt' as const, bytes: Buffer.from(engine.report(id)) }
}
// Single consumer per external identity. Calls to sync() are serialized. The SDK
// frontier is not our acknowledgement cursor and an SSE event has no command body.
export class Bridge {
  private options: Options
  private journal: Journal
  private chain = Promise.resolve()
  private identity
  private dirty = false
  private signal?: AbortSignal
  constructor(options: Options) {
    this.options = options
    const { server, self, handle } = policySchema.parse(options.policy())
    this.identity = { server, self, handle }
    this.journal = new Journal(options.file, this.identity)
  }
  close() {
    this.journal.close()
  }
  private config() {
    const p = policySchema.parse(this.options.policy())
    if (
      p.self !== this.identity.self ||
      p.server !== this.identity.server ||
      p.handle !== this.identity.handle
    )
      throw Error('IDENTITY')
    return p
  }
  private async authenticate() {
    const who = await this.options.raft.identity()
    if (
      who.self !== this.identity.self ||
      who.server !== this.identity.server ||
      who.handle !== this.identity.handle
    )
      throw Error('IDENTITY')
  }
  private async receive() {
    const { raft } = this.options
    for (let page = 0; page < 100; page++) {
      const since = this.journal.cursor()
      const batch = await raft.check(since ?? undefined)
      if (batch.ack !== 'cursor') throw Error('CURSOR_REQUIRED')
      const p = this.config()
      const commands: Incoming[] = []
      for (const raw of batch.messages) {
        const parsed = envelope.safeParse(raw)
        if (!parsed.success) continue
        const m = parsed.data
        const room = roomFor(p, m)
        if (!room) continue
        const cmd = parseCommand(m, p.handle)
        if (!cmd) continue
        if (cmd.op === 'pick' && (m.sender.type !== 'human' || !room.pickers.includes(m.sender.id)))
          continue
        if (isDm(m.target) && m.sender.type === 'agent' && (cmd.op === 'export' || cmd.op === 'report'))
          continue
        commands.push({ m, cmd, owner: ownerFor(p, m) })
      }
      if (commands.length && (batch.cursor === null || commands.some((c) => c.m.seq > batch.cursor!)))
        throw Error('MISSING_CURSOR')
      const marks = []
      for (const value of batch.observed ?? batch.messages) {
        if (!value || typeof value !== 'object') continue
        const { channel, target, seq } = value as Partial<Envelope>
        if (
          typeof channel === 'string' &&
          typeof target === 'string' &&
          typeof seq === 'number' &&
          Number.isSafeInteger(seq) &&
          seq > 0 &&
          (isDm(target) || p.channelsEnabled) &&
          p.rooms.some((r) => r.id === channel && r.target === target)
        )
          marks.push({ channel, target, seq })
      }
      this.journal.ingest(commands, batch.cursor, marks)
      // The next check acknowledges only a committed page. Never infer a cursor from a hint.
      if (!batch.more && (!batch.messages.length || batch.cursor === since)) return
      if (batch.cursor === null || batch.cursor === since) throw Error('STALLED_CURSOR')
    }
  }
  private allowed(m: Recipient, r?: Race) {
    const p = this.config(),
      room = roomFor(p, m)
    if (!room) return false
    if (!r) return true
    const source = roomFor(p, r.m)
    if (
      !source?.repositories.includes(r.alias) ||
      !room.repositories.includes(r.alias) ||
      sha(canonical(p.repositories[r.alias])) !== r.repository
    )
      return false
    if (isDm(r.m.target)) {
      // An ACL update may revoke a run, never transfer it to someone else.
      return (
        !!r.owner &&
        sameRecipient(r.owner, ownerFor(p, r.m)) &&
        (sameRecipient(m, r.m) || sameRecipient(m, r.owner))
      )
    }
    return (
      r.m.channel === m.channel &&
      r.m.target === m.target &&
      (sameSender(m, r.m) || (m.sender.type === 'human' && room.pickers.includes(m.sender.id)))
    )
  }
  private async process({ m, cmd, owner }: Incoming) {
    const { engine, raft } = this.options
    const now = this.options.now ?? Date.now
    const db = this.journal
    const finish = (out?: Out) => db.finish('commands', m.id, out)
    const reject = () => finish({ m, content: rejected })
    const bound = () => this.allowed(m) && sameRecipient(owner, ownerFor(this.config(), m))
    if (!bound() || !(await raft.writable(m)) || !bound()) return finish()
    if ('run' in cmd) {
      try {
        const r = db.get('races', cmd.run)
        if (!r || !this.allowed(m, r)) return finish()
        if (r.owner && cmd.op !== 'status' && cmd.op !== 'cancel' && !sameRecipient(m, r.owner))
          return finish()
        const reply = (content: string, file?: Out['file']) => finish({ m, content, file, race: r.id })
        const s = engine.status(r.id)
        if (cmd.op === 'cancel') {
          const state = engine.cancel(r.id)
          if (!state.unconfirmed_stops) this.options.admission?.finish(r.id)
          return reply('Racer ' + r.id + ' ' + state.status)
        }
        if (cmd.op === 'status' || cmd.op === 'report') {
          const position = s.outcome === null ? this.options.admission?.enter(r.id).position : 0
          return reply(
            'Racer ' +
              r.id +
              ' ' +
              (position ? 'queued position=' + position : s.status + ' eligible=' + s.eligible),
            cmd.op === 'report' ? report(engine, r.id) : undefined,
          )
        }
        if (!('candidate' in cmd)) return finish()
        const choice = s.candidates[cmd.candidate - 1]?.status
        const manual = choice === 'model_unverified'
        if (s.outcome !== 'complete' || (!manual && choice !== 'eligible')) return reject()
        const label = 'Racer ' + r.id + ' candidate=' + cmd.candidate
        if (manual) {
          if (m.sender.type !== 'human' || !roomFor(this.config(), m)?.pickers.includes(m.sender.id))
            return reject()
          if (cmd.op === 'pick') {
            if (!cmd.confirm) return reply(label + ' cross_model_requested_unverified confirm=' + m.id)
            if (!db.warned(cmd.confirm, m, r.id, cmd.candidate)) return reject()
          }
        }
        const bytes = engine.patch(r.id, cmd.candidate, manual)
        if (
          (manual || r.owner) &&
          cmd.op === 'export' &&
          !db.picked(r.id, cmd.candidate, m.sender.id, sha(bytes))
        )
          return reject()
        if (cmd.op === 'pick') {
          if (m.sender.type !== 'human' || !roomFor(this.config(), m)?.pickers.includes(m.sender.id))
            return finish()
          return db.pick(r.id, cmd.candidate, sha(bytes), m)
            ? reply(label + (manual ? ' selected_unverified' : ' selected'))
            : reject()
        }
        return reply(label + (manual ? ' exported_unverified' : ' exported'), {
          name: 'candidate.patch',
          bytes,
        })
      } catch (error) {
        if (isDatabaseError(error)) throw error
        return reject()
      }
    }
    const saved = cmd.op === 'resume' ? db.get('previews', cmd.plan) : undefined
    if (
      cmd.op === 'resume' &&
      (!saved ||
        !sameRecipient(owner, saved.owner) ||
        saved.m.channel !== m.channel ||
        saved.m.target !== m.target ||
        !sameSender(m, saved.m) ||
        saved.expires <= now() ||
        saved.hash !== cmd.expected)
    )
      return reject()
    const alias = cmd.op === 'resume' ? saved!.alias : cmd.repo
    if (!roomFor(this.config(), m)?.repositories.includes(alias)) return finish()
    let request: unknown = saved?.request
    if (cmd.op !== 'resume') {
      if (m.sizeBytes !== undefined && m.sizeBytes > 65536) return reject()
      const bytes = await raft.download(cmd.file)
      if (!bytes || bytes.length > 65536) return reject()
      try {
        request = requestSchema.parse(yaml(new TextDecoder('utf-8', { fatal: true }).decode(bytes)))
      } catch {
        return reject()
      }
    }
    if (owner && !sameRecipient(m, owner) && !(await raft.writable(owner))) return reject()
    const p = this.config()
    if (!sameRecipient(owner, ownerFor(p, m)) || !roomFor(p, m)?.repositories.includes(alias))
      return finish()
    const repo = p.repositories[alias]
    const input = { ...repo, request }
    if (cmd.op === 'plan') {
      let hash: string
      try {
        hash = engine.preview(input).plan_sha256
      } catch (e) {
        if (isDatabaseError(e)) throw e
        return reject()
      }
      const preview = db.preview(m.id, { m, owner, alias, request, hash, expires: now() + expiryMs })
      return finish({ m, content: 'Racer plan=' + m.id + ' expected=' + preview.hash, alias })
    }
    const principal = [p.server, p.self, m.channel, m.sender.type, m.sender.id].join('/')
    const key = cmd.op === 'resume' ? 'plan/' + cmd.plan : cmd.key ? 'key/' + cmd.key : 'message/' + m.id
    let id: string
    try {
      id = engine.start({
        ...input,
        key,
        principal,
        expected: saved?.hash,
        queued: !!this.options.admission,
      })
    } catch (e) {
      if (isDatabaseError(e)) throw e
      return reject()
    }
    db.bind({ id, m, owner, alias, repository: sha(canonical(repo)) })
    if (!this.allowed(m, db.get('races', id))) return reject()
    const position = this.options.admission?.enter(id).position
    finish({
      m,
      race: id,
      content: 'Racer ' + id + (position ? ' queued position=' + position : ' accepted'),
    })
  }
  private async advance(deferred: Set<string>) {
    const { engine, raft, admission } = this.options
    if (this.signal?.aborted) return false
    const pending = this.journal.pending('races')
    const runOne = async (r: Race) => {
      const valid = () => this.allowed(r.m, r)
      if (
        !valid() ||
        !(await raft.writable(r.m)) ||
        (r.owner && !sameRecipient(r.owner, r.m) && !(await raft.writable(r.owner))) ||
        !valid()
      ) {
        const stopped = engine.cancel(r.id)
        if (!stopped.unconfirmed_stops) admission?.finish(r.id)
        this.journal.finish('races', r.id)
        return true
      }
      const limit = admission?.enter(r.id)
      if (limit?.position || this.signal?.aborted) return false
      const progress = limit?.capacity === 0 ? 0 : await engine.tick(r.id, limit?.capacity)
      const s = engine.status(r.id)
      if (s.outcome === null) return !!progress
      if (!s.unconfirmed_stops) admission?.finish(r.id)
      const manual = s.candidates
        .filter((c) => c.status === 'model_unverified')
        .map((c) => c.candidate)
        .join('_')
      this.journal.finish(
        'races',
        r.id,
        {
          m: r.m,
          race: r.id,
          content:
            'Racer ' +
            r.id +
            ' ' +
            s.status +
            ' eligible=' +
            s.eligible +
            (s.mode === 'orca'
              ? ' cross_model_requested_unverified manual_candidates=' + (manual || 'none')
              : ''),
          file: report(engine, r.id),
        },
        r.owner && !sameRecipient(r.m, r.owner) ? r.owner : undefined,
      )
      return true
    }
    if (!admission) {
      let progress = false
      for (const r of pending) if (await runOne(r)) progress = true
      return progress
    }
    // Admission runs before network waits so arrival order is independent
    // of the time taken by permission checks. Always join all active jobs.
    // A terminal report may precede a late stop receipt. Keep its capacity
    // reserved until the engine can actually account for all sessions.
    const ids = new Set(pending.map((r) => r.id))
    for (const id of admission.occupied()) {
      if (ids.has(id)) continue
      const s = engine.status(id)
      if (s.outcome !== null && !s.unconfirmed_stops) admission.finish(id)
    }
    const admitted = pending.filter((r) => !admission.enter(r.id).position)
    const joined = Promise.allSettled(admitted.map(runOne))
    // Continue to receive cancellation and status while remote calls wait.
    // There is still only one reader and no nested execution loop.
    let notify: (() => void) | undefined
    let done = false
    let heartbeat = Date.now()
    void joined.then(() => {
      done = true
      notify?.()
    })
    try {
      while (!done && !this.signal?.aborted) {
        if (Date.now() - heartbeat >= 30000) {
          this.options.health?.('ok')
          heartbeat = Date.now()
        }
        if (this.dirty) {
          this.dirty = false
          await this.receive()
          for (const incoming of this.journal.pending('commands')) await this.process(incoming)
          await this.flush(deferred)
        } else {
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, 200)
            notify = () => {
              clearTimeout(timer)
              resolve()
            }
          })
        }
      }
    } finally {
      await joined
    }
    const results = await joined
    for (const result of results) if (result.status === 'rejected') throw result.reason
    return results.some((r) => r.status === 'fulfilled' && r.value)
  }
  private async flush(deferred: Set<string>) {
    const { raft } = this.options
    for (const out of this.journal.messages()) {
      const { m, key, race, content, file, alias } = out
      if (deferred.has(key)) continue
      const r = race ? this.journal.get('races', race) : undefined
      const valid = () =>
        this.allowed(m, r) &&
        (!race || !!r) &&
        (!alias || roomFor(this.config(), m)?.repositories.includes(alias))
      if (!valid() || !(await raft.writable(m)) || !valid()) {
        this.journal.settle(key, true)
        continue
      }
      // Fail closed even if a future engine includes a user-supplied field in its summary.
      if (!/^[a-zA-Z0-9_ =-]{1,256}$/.test(content)) throw Error('UNSAFE_REPLY')
      let attachment = out.attachment
      if (file && !attachment) {
        attachment = uuid.parse(await raft.upload(m, file))
        this.journal.uploaded(key, attachment)
      }
      if (!valid() || !(await raft.writable(m)) || !valid()) {
        this.journal.settle(key, true)
        continue
      }
      const send = () => {
        const exact = this.journal.seen(m)
        return raft.post({
          channel: m.channel,
          target: m.target,
          key,
          content: this.options.simulation ? 'Simulation ' + content : content,
          attachment,
          peer: isDm(m.target) ? m.sender.type : undefined,
          seen: exact.at(-1) ?? 0,
          exact,
        })
      }
      let held = await send()
      if (held === 'unread') {
        await this.receive()
        for (const incoming of this.journal.pending('commands')) await this.process(incoming)
        if (!valid() || !(await raft.writable(m)) || !valid()) {
          this.journal.settle(key, true)
          continue
        }
        held = await send()
      }
      if (held) {
        deferred.add(key)
        continue
      }
      this.journal.settle(key)
    }
  }
  private async drain() {
    const { raft } = this.options
    await this.authenticate()
    const deferred = new Set<string>()
    try {
      await this.receive()
      const active = () =>
        this.journal.pending('commands').length +
        this.journal.pending('races').length +
        this.journal.messages().length
      if (active()) await raft.presence('working')
      for (const incoming of this.journal.pending('commands')) await this.process(incoming)
      await this.flush(deferred)
      while (await this.advance(deferred)) {
        await this.flush(deferred)
        // A new hint may arrive while one batch is in flight. Check the
        // durable inbox before issuing the next batch (especially cancel).
        if (this.dirty) {
          this.dirty = false
          await this.receive()
          for (const incoming of this.journal.pending('commands')) await this.process(incoming)
          await this.flush(deferred)
        }
      }
      await this.flush(deferred)
      await raft.presence(active() ? 'working' : 'online')
    } catch (e) {
      await raft.presence('error').catch(() => {})
      throw e
    }
  }
  sync() {
    this.dirty = true
    const next = this.chain.then(() => {
      this.dirty = false
      return this.drain()
    })
    this.chain = next.catch(() => {})
    return next
  }
  async serve(signal: AbortSignal) {
    this.signal = signal
    if (signal.aborted) return
    // Coalesce duplicate wakes while leaving a trailing pull. The periodic
    // pull covers a late inbox row, a lost wake, or an outstanding lease.
    let active: Promise<void> | undefined
    let trailing = false
    const wake = () => {
      if (signal.aborted) return
      if (active) {
        this.dirty = true
        trailing = true
        return
      }
      active = this.sync()
        .then(() => this.options.health?.('ok'))
        .catch(() => {
          this.options.health?.('error')
          /* error status reported, retry on next pull */
        })
        .finally(() => {
          active = undefined
          if (trailing) {
            trailing = false
            wake()
          }
        })
    }
    await this.authenticate()
    const timer = setInterval(wake, 30000)
    try {
      wake()
      for await (const _hint of this.options.raft.wakes(signal)) {
        if (signal.aborted) break
        wake()
      }
    } finally {
      clearInterval(timer)
      while (active) await active
    }
  }
}
