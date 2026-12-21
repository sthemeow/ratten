import { z } from 'zod'
import { connect, maxFrame, type Channel } from './ipc.ts'
import { evidence } from '../executor/evidence.ts'
import { ConfirmedFailure } from '../executor/index.ts'
import { closeCode, diagnostic } from './closed.ts'
import { pack, restore } from './files.ts'
import { receipt, wait } from './cli.ts'
import { accepts, hello, type Hello } from './protocol.ts'
import type { Executor, Job, Launch, Receipt } from '../executor/index.ts'
import type { Model } from '../config/index.ts'

export class Remote implements Executor {
  readonly profile: string
  readonly capacity: number
  readonly stopMs = 15000
  private path: string
  private peer: number
  private info: Hello
  private live = new Map<string, { wire: Channel; job: Job; read: boolean }>()
  private constructor(path: string, peer: number, info: Hello) {
    this.path = path
    this.peer = peer
    this.info = info
    this.profile = info.profile
    this.capacity = info.capacity
  }
  static async open(path: string, peer: number) {
    const c = await connect(path, peer)
    try {
      return new Remote(
        path,
        peer,
        hello.parse(await c.rpc({ op: 'hello' }, AbortSignal.timeout(10000))),
      )
    } finally {
      c.close()
    }
  }
  accepts(m: Model) {
    return accepts(this.info, m)
  }
  private active(h: { session: string }) {
    const state = this.live.get(h.session)
    if (!state) throw Error('SESSION_MISSING')
    return state
  }
  async launch(job: Job): Promise<Launch> {
    const { actor, grant } = job
    if (!grant || !this.accepts(actor) || grant.plan.execution !== this.profile)
      throw new ConfirmedFailure('bad_grant')
    let files, wire
    try {
      files = pack(job.cwd, true)
      wire = await connect(this.path, this.peer)
    } catch (e) {
      throw new ConfirmedFailure(diagnostic(e, 'PREFLIGHT_FAILED').toLowerCase())
    }
    try {
      const initial = { op: 'launch', grant, files }
      if (job.signal.aborted) throw new ConfirmedFailure('cancelled')
      if (Buffer.byteLength(JSON.stringify(initial)) + 1 > maxFrame) throw new ConfirmedFailure('size')
      // Don't drop the RPC on cancel. Either no seat was started, or we
      // receive a handle and Engine.session stops it in the usual finally.
      let response = await wire.rpc(initial)
      while (z.strictObject({ waiting: z.literal(true) }).safeParse(response).success)
        response = await wire.rpc({ op: job.signal.aborted ? 'cancel' : 'poll' })
      const refused = z
        .strictObject({
          stopped: z.literal(true),
          started: z.literal(false),
          epoch: z.literal(grant.epoch),
          run: z.literal(grant.run),
          step: z.literal(grant.step),
          error: closeCode,
        })
        .safeParse(response)
      if (refused.success) throw new ConfirmedFailure(refused.data.error.toLowerCase())
      const { session } = z.strictObject({ session: z.uuid() }).parse(response)
      if (this.live.has(session)) throw Error('DUPLICATE_SESSION')
      this.live.set(session, { wire, job, read: false })
      return { session, kind: 'structured', model: actor.model, family: actor.family }
    } catch (e) {
      wire.close()
      throw e
    }
  }
  async send(h: Launch, _prompt: string, signal: AbortSignal) {
    signal.throwIfAborted()
    return receipt.parse(await this.active(h).wire.rpc({ op: 'send', session: h.session }))
  }
  async wait(r: Receipt, signal: AbortSignal) {
    signal.throwIfAborted()
    return wait.parse(await this.active(r).wire.rpc({ op: 'wait', ...r }))
  }
  async read(r: Receipt, signal: AbortSignal) {
    signal.throwIfAborted()
    const state = this.active(r)
    const value = await state.wire.rpc({ op: 'read', ...r })
    const window = receipt.extend({ truncated: z.boolean(), entries: z.int().min(0).max(1000000) })
    const answer = z
      .discriminatedUnion('complete', [
        window.extend({
          complete: z.literal(true),
          text: z.string().min(1),
          entries: z.int().min(1).max(1000000),
        }),
        window.extend({ complete: z.literal(false), text: z.literal('') }),
      ])
      .parse(value)
    state.read = answer.complete
    return answer
  }
  async stop(h: Launch) {
    const { wire, job, read } = this.active(h)
    try {
      const value = await wire.rpc(
        { op: 'stop', session: h.session },
        AbortSignal.timeout(this.stopMs - 500),
      )
      const ack = { session: z.literal(h.session), stopped: z.literal(true) }
      const result = z
        .union([
          z.strictObject({ ...ack, error: closeCode }),
          z.strictObject({ ...ack, files: z.array(z.unknown()), evidence: z.unknown().optional() }),
        ])
        .parse(value)
      if ('error' in result) throw new ConfirmedFailure(result.error.toLowerCase())
      if (job.role === 'write' && read && !job.signal.aborted) {
        try {
          restore(job.cwd, result.files)
        } catch (e) {
          throw new ConfirmedFailure(diagnostic(e, 'DELIVERY_INVALID').toLowerCase())
        }
      }
      const proof = evidence.safeParse(result.evidence)
      if (proof.success && proof.data.session === h.session) return proof.data
    } finally {
      wire.close()
      this.live.delete(h.session)
    }
  }
}
