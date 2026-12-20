import type { Engine } from '../engine/index.ts'
import { z } from 'zod'

export type RaceEngine = Pick<
  Engine,
  'preview' | 'start' | 'status' | 'tick' | 'cancel' | 'report' | 'patch'
>
export const uuid = z.uuid().refine((s) => s === s.toLowerCase())
export const target = z.string().regex(/^#[\p{L}\p{N}_-]+(?::[a-f0-9]{8})?$/u)
const alias = z.string().regex(/^[a-z][a-z0-9_-]{0,47}$/)
const member = z.strictObject({ type: z.enum(['human', 'agent']), id: uuid })
const room = z.strictObject({
  id: uuid,
  target,
  senders: z.array(member),
  pickers: z.array(uuid),
  repositories: z.array(alias),
})
export const policySchema = z
  .strictObject({
    server: uuid,
    self: uuid,
    handle: z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,39}$/),
    rooms: z.array(room),
    repositories: z.record(
      alias,
      z.strictObject({
        repo: z.string().min(1),
        config: z.string().min(1),
        protectedPaths: z
          .array(
            z
              .string()
              .regex(/^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*$/)
              .refine((p) => !p.split('/').some((c) => c === '.' || c === '..')),
          )
          .default([]),
      }),
    ),
  })
  .superRefine((p, ctx) => {
    for (const r of p.rooms) {
      if (
        p.rooms.filter((x) => x.id === r.id || x.target === r.target).length !== 1 ||
        r.repositories.some((k) => !Object.hasOwn(p.repositories, k)) ||
        r.pickers.some((id) => !r.senders.some((s) => s.type === 'human' && s.id === id))
      )
        ctx.addIssue({ code: 'custom', message: 'INVALID_BINDING' })
    }
  })
export type Policy = z.infer<typeof policySchema>
export type Address = { channel: string; target: string }
export type Identity = { server: string; self: string; handle: string }
export const envelope = z.strictObject({
  id: uuid,
  channel: uuid,
  target,
  seq: z.int().positive(),
  timestamp: z.iso.datetime({ offset: true }),
  sender: member,
  content: z.string().max(512),
  attachments: z.array(uuid).max(1),
  sizeBytes: z.int().nonnegative().optional(),
  mentioned: z.literal(true),
  direct: z.literal(true),
  original: z.literal(true),
})
export type Envelope = z.infer<typeof envelope>
export type Page = {
  messages: unknown[]
  observed?: unknown[]
  cursor: number | null
  more: boolean
  ack: 'cursor' | 'immediate'
}
export type Status = 'online' | 'working' | 'error'
export type File = { name: 'report.txt' | 'candidate.patch'; bytes: Uint8Array }
export type Post = Address & {
  content: string
  key: string
  attachment?: string
  seen: number
  exact?: number[]
}
export interface RaftPort {
  identity(): Promise<Identity>
  wakes(signal: AbortSignal): AsyncIterable<unknown>
  check(since?: number): Promise<Page>
  writable(to: Address): Promise<boolean>
  download(id: string): Promise<Uint8Array | null>
  upload(to: Address, file: File): Promise<string>
  post(reply: Post): Promise<void | 'unread' | 'held'>
  presence(status: Status): Promise<void>
}
export function roomFor(p: Policy, m: Envelope) {
  if (m.sender.id === p.self) return undefined
  return p.rooms.find(
    (r) =>
      r.id === m.channel &&
      r.target === m.target &&
      r.senders.some((s) => s.type === m.sender.type && s.id === m.sender.id),
  )
}
export const sameSender = (a: Envelope, b: Envelope) =>
  a.sender.id === b.sender.id && a.sender.type === b.sender.type
