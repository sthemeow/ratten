import { randomUUID } from 'node:crypto'
import type { Address, File, Identity, Page, Post, RaftPort, Status } from './port.ts'

// A wake can be duplicated or absent. Only check(since) acknowledges durable rows.
export class FakeRaft implements RaftPort {
  who: Identity
  queue: Array<{ seq: number; [key: string]: unknown }> = []
  pages: Array<number | undefined> = []
  statuses: Status[] = []
  files = new Map<string, Uint8Array>()
  uploads: Array<{ channel: string; target: string; file: File }> = []
  posts: Post[] = []
  hints: unknown[] = []
  revoked = false
  lostResponse = false
  pageSize = 16
  constructor(identity: Identity) {
    this.who = identity
  }
  async identity() {
    return this.who
  }
  async *wakes(signal: AbortSignal) {
    for (const hint of this.hints) {
      if (signal.aborted) return
      yield hint
    }
  }
  async check(since?: number): Promise<Page> {
    this.pages.push(since)
    this.queue = this.queue.filter((m) => m.seq > (since ?? 0))
    const messages = this.queue.slice(0, this.pageSize)
    return {
      messages,
      cursor: messages.at(-1)?.seq ?? since ?? null,
      more: messages.length < this.queue.length,
      ack: 'cursor',
    }
  }
  async writable() {
    return !this.revoked
  }
  async download(id: string) {
    const data = this.files.get(id)
    if (!data) return null
    return data
  }
  async upload(to: Address, file: File) {
    const id = randomUUID()
    this.files.set(id, file.bytes)
    this.uploads.push({ channel: to.channel, target: to.target, file })
    return id
  }
  async post(reply: Post): Promise<void | 'unread' | 'held'> {
    if (this.revoked) throw Error('REVOKED')
    const prior = this.posts.find((p) => p.key === reply.key)
    if (!prior) this.posts.push({ ...reply })
    else if (
      prior.attachment !== reply.attachment ||
      prior.content !== reply.content ||
      prior.channel !== reply.channel ||
      prior.target !== reply.target
    )
      throw Error('REUSED_KEY')
    if (this.lostResponse) {
      this.lostResponse = false
      throw Error('LOST')
    }
  }
  async presence(status: Status) {
    this.statuses.push(status)
  }
}
