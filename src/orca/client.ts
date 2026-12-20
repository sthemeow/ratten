import { z } from 'zod'
import { connect, type Channel } from './ipc.ts'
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
    if (!grant || !this.accepts(actor) || grant.plan.execution !== this.profile) throw Error('NO_GRANT')
    const wire = await connect(this.path, this.peer)
    try {
      const { session } = z
        .strictObject({ session: z.uuid() })
        .parse(await wire.rpc({ op: 'launch', grant, files: pack(job.cwd, true) }, job.signal))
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
    const answer = receipt
      .extend({ complete: z.literal(true), text: z.string().min(1) })
      .parse(await state.wire.rpc({ op: 'read', ...r }))
    state.read = true
    return answer
  }
  async stop(h: Launch) {
    const { wire, job, read } = this.active(h)
    try {
      const value = await wire.rpc(
        { op: 'stop', session: h.session },
        AbortSignal.timeout(this.stopMs - 500),
      )
      const result = z
        .strictObject({ session: z.literal(h.session), files: z.array(z.unknown()) })
        .parse(value)
      if (job.role === 'write' && read && !job.signal.aborted) restore(job.cwd, result.files)
    } finally {
      wire.close()
      this.live.delete(h.session)
    }
  }
}
