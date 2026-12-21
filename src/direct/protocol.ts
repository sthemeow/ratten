import { z } from 'zod'
import { canonical, sha } from '../plan/index.ts'
import { model, requestSchema, seatPolicy } from '../config/index.ts'
import type { Model } from '../config/index.ts'
import { validateWait } from '../executor/index.ts'
import type { Receipt } from '../executor/index.ts'
import { maxFrame, type Channel } from './ipc.ts'
import { MissingFinal, type Direct } from './cli.ts'
import { IdleFailure, closeCode, type Closed } from './closed.ts'

export const hello = z.strictObject({
  profile: z.string().regex(/^direct-[a-f0-9]{64}$/),
  actors: z.array(model).nonempty(),
  capacity: z.int().positive().max(256),
})
export type Hello = z.infer<typeof hello>
const nonce = z.uuid()
const initial = z.strictObject({
  op: z.literal('launch'),
  files: z.unknown(),
  grant: z.strictObject({
    run: nonce,
    step: z.string(),
    epoch: z.int().positive(),
    hash: z.string().length(64),
    patch: z.string().nullable(),
    plan: z
      .object({
        execution: z.string(),
        request: requestSchema,
        workflow: z.object({ tools: seatPolicy, formatRetries: z.int().min(0).max(2) }).passthrough(),
        prompts: z.object({ write: z.string(), review: z.string() }),
        steps: z.array(
          z.object({ id: z.string(), kind: z.string(), actor: model.nullable() }).passthrough(),
        ),
      })
      .passthrough(),
  }),
})
export interface Seat {
  cli: Direct
  close: (collect: boolean) => Promise<Closed>
}
export interface Pool {
  info: Hello
  open: (
    actor: Model,
    write: boolean,
    files: unknown,
    signal: AbortSignal,
    patch?: Buffer,
    waiting?: () => Promise<void>,
  ) => Promise<Seat>
  reserve: (key: string) => void
}
export const accepts = (info: Hello, m: Model) => info.actors.some((a) => canonical(a) === canonical(m))
export async function serveLane(pool: Pool, wire: Channel, signal: AbortSignal) {
  const send = (value: unknown) => wire.send({ ok: true, value })
  const first = await wire.receive()
  if (z.strictObject({ op: z.literal('hello') }).safeParse(first).success) return send(pool.info)
  const { grant: g, files } = initial.parse(first)
  const refused = (error: string) =>
    send({
      stopped: true,
      started: false,
      epoch: g.epoch,
      run: g.run,
      step: g.step,
      error: closeCode.parse(error),
    })
  const plan = g.plan
  const match = plan.steps.filter((s) => s.id === g.step)
  const actor = match[0]?.actor,
    kind = match[0]?.kind
  if (
    (g.patch !== null && !z.base64().safeParse(g.patch).success) ||
    sha(canonical(plan)) !== g.hash ||
    match.length !== 1 ||
    !actor ||
    (kind !== 'write' && kind !== 'review') ||
    (kind === 'write') !== (g.patch === null)
  )
    return refused('BAD_GRANT')
  if (plan.execution !== pool.info.profile || !accepts(pool.info, actor)) return refused('BAD_GRANT')
  const prompt = canonical({
    instructions: plan.prompts[kind],
    task: plan.request.task,
    patch: kind === 'review' ? '/work/.ratten/review.patch' : null,
  })
  if (Buffer.byteLength(prompt) > 120000) return refused('PROMPT_LIMIT')
  pool.reserve(canonical([g.run, g.step]))
  let seat: Seat
  let session: string
  try {
    seat = await pool.open(
      actor,
      kind === 'write',
      files,
      signal,
      g.patch === null ? undefined : Buffer.from(g.patch, 'base64'),
      async () => {
        // Keep the connection alive while queued. No worker exists yet.
        await send({ waiting: true })
        const next = z.strictObject({ op: z.enum(['poll', 'cancel']) }).parse(await wire.receive())
        if (next.op === 'cancel') throw new IdleFailure(Error('CANCELLED'), 'CANCELLED')
      },
    )
    try {
      signal.throwIfAborted()
      session = await seat.cli.launch(actor, plan.workflow.tools)
    } catch (e) {
      await seat.close(false)
      throw new IdleFailure(e, 'LAUNCH_FAILED')
    }
  } catch (e) {
    if (!(e instanceof IdleFailure)) throw e
    return refused(e.message)
  }
  let closed = false
  try {
    let delivered = false
    await send({ session })
    let state: 'send' | 'wait' | 'read' | 'end' = 'send'
    let previous: Receipt | undefined,
      turn = 0
    while (!signal.aborted) {
      const m = z
        .strictObject({
          op: z.enum(['send', 'wait', 'read', 'stop']),
          session: z.literal(session),
          request: nonce.optional(),
        })
        .parse(await wire.receive())
      if (m.op === 'stop') {
        closed = true
        const result = await seat.close(kind === 'write' && delivered)
        // Even a result with too many encoded path bytes must return the stop ack.
        if (result.files && Buffer.byteLength(JSON.stringify(result)) > maxFrame - 256)
          return await send({ session, stopped: true, error: 'SIZE' })
        return await send({ session, stopped: true, ...result })
      }
      if (m.op !== state || m.request !== (state === 'send' ? undefined : previous?.request))
        throw Error('BAD_TRANSITION')
      let value: unknown
      try {
        if (m.op === 'send') {
          const r = await seat.cli.send(
            turn++ === 0 ? prompt : 'Reformat your previous review as JSON only.',
          )
          if (r.request === previous?.request) throw Error('REUSED_REQUEST')
          previous = r
          state = 'wait'
          value = r
        } else if (m.op === 'wait') {
          const w = await seat.cli.wait(previous!)
          try {
            if (validateWait(previous!, w)) state = 'read'
          } catch {
            state = 'end'
          }
          value = w
        } else {
          const r = await seat.cli.read(previous!)
          if (Buffer.byteLength(JSON.stringify(r)) > maxFrame - 256) throw new MissingFinal()
          delivered = true
          state = kind === 'review' && turn <= plan.workflow.formatRetries ? 'send' : 'end'
          value = r
        }
      } catch (e) {
        // Leave the control channel usable for a separate stop acknowledgement.
        state = 'end'
        value =
          e instanceof MissingFinal
            ? {
                ...previous,
                complete: false,
                truncated: e.truncated,
                entries: e.entries,
                text: '',
              }
            : { session, error: 'COMMAND_FAILED' }
      }
      await send(value)
    }
  } finally {
    if (!closed) await seat.close(false)
  }
}
