import { z } from 'zod'
import { canonical, sha } from '../plan/index.ts'
import { model, requestSchema } from '../config/index.ts'
import type { Model } from '../config/index.ts'
import { validateWait } from '../executor/index.ts'
import type { Receipt } from '../executor/index.ts'
import type { Channel } from './ipc.ts'
import type { Orca } from './cli.ts'
import type { Files } from './files.ts'

export const hello = z.strictObject({
  profile: z.string().regex(/^orca-1\.4\.316-[a-f0-9]{64}$/),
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
        workflow: z.object({ formatRetries: z.int().min(0).max(2) }).passthrough(),
        prompts: z.object({ write: z.string(), review: z.string() }),
        steps: z.array(
          z.object({ id: z.string(), kind: z.string(), actor: model.nullable() }).passthrough(),
        ),
      })
      .passthrough(),
  }),
})
export interface Seat {
  cli: Orca
  close: (collect: boolean) => Promise<Files>
}
export interface Pool {
  info: Hello
  open: (actor: Model, write: boolean, files: unknown, signal: AbortSignal) => Promise<Seat>
  reserve: (key: string) => void
}
export const accepts = (info: Hello, m: Model) => info.actors.some((a) => canonical(a) === canonical(m))
export async function serveLane(pool: Pool, wire: Channel, signal: AbortSignal) {
  const send = (value: unknown) => wire.send({ ok: true, value })
  const first = await wire.receive()
  if (z.strictObject({ op: z.literal('hello') }).safeParse(first).success) return send(pool.info)
  const { grant: g, files } = initial.parse(first)
  const plan = g.plan
  const match = plan.steps.filter((s) => s.id === g.step)
  const actor = match[0]?.actor,
    kind = match[0]?.kind
  if (
    plan.execution !== pool.info.profile ||
    sha(canonical(plan)) !== g.hash ||
    match.length !== 1 ||
    !actor ||
    !accepts(pool.info, actor) ||
    (kind !== 'write' && kind !== 'review') ||
    (kind === 'write') !== (g.patch === null)
  )
    throw Error('BAD_GRANT')
  const prompt = canonical({ instructions: plan.prompts[kind], task: plan.request.task, patch: g.patch })
  if (Buffer.byteLength(prompt) > 120000) throw Error('PROMPT_LIMIT')
  pool.reserve(canonical([g.run, g.step]))
  const seat = await pool.open(actor, kind === 'write', files, signal)
  let closed = false
  try {
    signal.throwIfAborted()
    const session = await seat.cli.launch(actor)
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
        return await send({ session, files: await seat.close(kind === 'write' && state === 'end') })
      }
      if (m.op !== state || m.request !== (state === 'send' ? undefined : previous?.request))
        throw Error('BAD_TRANSITION')
      if (m.op === 'send') {
        const r = await seat.cli.send(
          turn++ === 0 ? prompt : 'Reformat your previous review as JSON only.',
        )
        if (r.request === previous?.request) throw Error('REUSED_REQUEST')
        previous = r
        state = 'wait'
        await send(r)
      } else if (m.op === 'wait') {
        const w = await seat.cli.wait(previous!)
        try {
          if (validateWait(previous!, w)) state = 'read'
        } catch {
          state = 'end'
        }
        await send(w)
      } else {
        const r = await seat.cli.read(previous!)
        state = kind === 'review' && turn <= plan.workflow.formatRetries ? 'send' : 'end'
        await send(r)
      }
    }
  } finally {
    if (!closed) await seat.close(false)
  }
}
