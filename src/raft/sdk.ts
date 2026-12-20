import { createRaftAgent, type RaftMessage } from '@botiverse/raft-sdk/agent'
import { createRaftClient } from '@botiverse/raft-sdk'
import { randomUUID } from 'node:crypto'
import type { Address, File, Post, RaftPort, Status } from './port.ts'
import { dmTarget, envelope } from './port.ts'

// The human-readable projection drops security-relevant fields. Never recover
// an identity, mention or provenance from formatted text or a display name.
export function fromSdk(m: RaftMessage) {
  const r = m.raw
  const dm = dmTarget.exec(m.target)
  if (dm) {
    if (
      r?.channel_type !== 'dm' ||
      r.channel_name !== m.target.slice(4) ||
      r.sender_name !== dm[1] ||
      m.sender.name !== dm[1] ||
      (dm[2] && dm[2] !== m.sender.type) ||
      r.parent_channel_type ||
      r.parent_channel_id
    )
      return null
  } else if (
    !r ||
    !['channel', 'private', 'thread'].includes(String(r.channel_type)) ||
    (r.channel_type === 'thread') !== m.target.includes(':') ||
    r.mentioned !== true ||
    r.personal_mention !== true ||
    m.mentioned !== true
  )
    return null
  if (
    !r ||
    !m.id ||
    m.id !== r.message_id ||
    !r.channel_id ||
    m.content !== r.content ||
    r.sender_type !== m.sender.type ||
    m.sender.external ||
    m.sender.noCurrentHandle ||
    m.editedAt ||
    m.deletedAt ||
    (r.id != null && r.id !== m.id) ||
    (r.senderId != null && r.senderId !== r.sender_id) ||
    (r.channelId != null && r.channelId !== r.channel_id) ||
    Object.entries(r).some(
      ([k, v]) =>
        v != null &&
        v !== false &&
        /^(forward|quoted?|reply_to|replyTo|delegated|posted_by|voiceCall|external_|third_party|message_card|action_card|message_ui|system_parts|edited|deleted|body_cut|task_conversation|sender_origin|senderOrigin|model_output|is_forward|non_member_mention|non_conversation_notice)/i.test(
          k,
        ),
    )
  )
    return null
  const parsed = envelope.safeParse({
    id: r.message_id,
    seq: r.seq,
    channel: r.channel_id,
    target: m.target,
    timestamp: r.timestamp,
    sender: { id: r.sender_id, type: r.sender_type },
    content: r.content,
    attachments: (r.attachments ?? []).map((a) => a.id),
    sizeBytes: r.attachments?.[0]?.sizeBytes ?? r.attachments?.[0]?.size_bytes,
    mentioned: r.mentioned === true && r.personal_mention === true && m.mentioned === true,
    direct: true,
    original: true,
  })
  return parsed.success ? parsed.data : null
}

export function requestUrl(input: Parameters<typeof fetch>[0]) {
  return typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
}
type Options = { serverUrl: string; credential: string; fetch?: typeof fetch }
export class SdkRaft implements RaftPort {
  private agent: ReturnType<typeof createRaftAgent>
  private client: ReturnType<typeof createRaftClient>
  private options: Options
  private last = 0
  constructor(options: Options) {
    const url = new URL(options.serverUrl)
    if (url.protocol !== 'https:' || url.origin !== options.serverUrl) throw Error('INVALID_ORIGIN')
    this.options = { ...options }
    this.agent = createRaftAgent({ ...options, conversationCards: true })
    this.agent.frontier.setContext('racer')
    this.client = createRaftClient(options)
  }
  async identity() {
    const r = await this.agent.identity.whoami()
    if (!r.ok || !r.data.agent.external) throw Error('IDENTITY')
    return { server: r.data.server.id, self: r.data.agent.id, handle: r.data.agent.name }
  }
  wakes(signal: AbortSignal) {
    return this.agent.wake.stream({ signal })
  }
  async check(since?: number) {
    const r = await this.agent.inbox.check({ since, ack: 'cursor', limit: 50 })
    if (!r.ok) throw Error('INBOX')
    return {
      messages: r.data.messages.map(fromSdk),
      observed: r.data.messages
        .filter((m) => !m.raw.body_cut)
        .map((m) => ({ channel: m.raw.channel_id, target: m.target, seq: m.seq })),
      cursor: r.data.cursor,
      more: r.data.hasMore,
      ack: r.data.ackMode,
    }
  }
  async writable(to: Address) {
    const r = await this.client.routes.channels.resolve({ body: { target: to.target } })
    if (!r.ok) {
      if (r.status === 403 || r.status === 404) return false
      throw Error('RESOLVE')
    }
    return r.data.channelId === to.channel
  }
  async download(id: string) {
    // The SDK materializes the entire response. Bound it before handing it
    // back, including chunked transfers without any size metadata.
    let tooLarge = false
    const downloadAgent = createRaftAgent({
      ...this.options,
      fetch: async (input, init) => {
        const response = await (this.options.fetch ?? fetch)(input, init)
        if (!response.ok || !response.body) return response
        const reader = response.body.getReader()
        const chunks: Uint8Array[] = []
        let size = 0
        while (true) {
          const { value, done } = await reader.read()
          if (done) break
          size += value.byteLength
          if (size > 65536) {
            tooLarge = true
            void reader.cancel().catch(() => {})
            return new Response(null, { status: 413 })
          }
          chunks.push(value)
        }
        return new Response(Buffer.concat(chunks), { headers: response.headers })
      },
    })
    const r = await downloadAgent.attachments.download({ attachmentId: id })
    if (tooLarge) return null
    if (
      !r.ok &&
      (r.error.code === 'NOT_FOUND' ||
        r.error.status === 404 ||
        r.error.status === 403 ||
        r.error.code === 'SCOPE_DENIED')
    )
      return null
    if (!r.ok || r.data.attachmentId !== id) throw Error('DOWNLOAD')
    return r.data.bytes
  }
  async upload(to: Address, file: File) {
    if (!(await this.writable(to))) throw Error('REVOKED')
    // The SDK resolves a human-readable target a second time internally.
    // Check that resolution too, before it may send any file bytes.
    const uploadAgent = createRaftAgent({
      ...this.options,
      fetch: async (input, init) => {
        const response = await (this.options.fetch ?? fetch)(input, init)
        if (
          requestUrl(input) === this.options.serverUrl + '/internal/agent-api/resolve-channel' &&
          response.ok
        ) {
          const data = (await response.clone().json()) as { channelId?: string }
          if (data.channelId !== to.channel) throw Error('REBOUND_TARGET')
        }
        return response
      },
    })
    const r = await uploadAgent.attachments.upload({
      target: to.target,
      filename: file.name,
      bytes: file.bytes,
      mimeType: 'text/plain',
    })
    if (!r.ok) throw Error('UPLOAD')
    return r.data.id
  }
  async post(p: Post): Promise<void | 'unread' | 'held'> {
    const seqs = p.exact ?? [p.seen]
    this.agent.frontier.recordExact(p.target, seqs)
    for (let attempt = 0; attempt < 2; attempt++) {
      if (!(await this.writable(p))) throw Error('REVOKED')
      const r = await this.agent.messages.send({
        target: p.target,
        content: p.content,
        idempotencyKey: p.key,
        attachmentIds: p.attachment ? [p.attachment] : undefined,
        mentions: [],
        seen: { exactSeqs: seqs },
      })
      if (!r.ok) throw Error('SEND_PENDING')
      if (r.state === 'sent') return
      const h = r.interrupt
      if (
        h.reason === 'unread_messages' ||
        h.newMessageCount ||
        h.heldMessages.length ||
        h.omittedMessageCount
      )
        return 'unread'
      const dm = dmTarget.exec(p.target)
      const peer = h.cards?.peer
      const expectedCard = dm
        ? !!peer &&
          !h.cards?.channel &&
          peer.kind === p.peer &&
          peer.name === dm[1] &&
          (!dm[2] || dm[2] === peer.kind)
        : !peer && h.cards?.channel?.id === p.channel
      if (
        attempt ||
        h.reason !== 'unseen_card' ||
        h.withheld ||
        !h.contextComplete ||
        !expectedCard ||
        h.target !== p.target
      )
        return 'held'
      // Consume the authenticated conversation card only. Never attest a message
      // boundary inferred from a hold response, even if one was supplied.
      this.agent.frontier.recordHeld({ ...h, seenUpToSeq: null })
    }
    return 'held'
  }
  // raft-agent-status.v1 uses the activity ingest. It is not an /agent SDK method.
  async presence(status: Status) {
    this.last = Math.max(this.last + 1, Date.now())
    const response = await (this.options.fetch ?? fetch)(
      this.options.serverUrl + '/internal/agent-api/activity',
      {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(10000),
        headers: {
          authorization: 'Bearer ' + this.options.credential,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          schema: 'raft-agent-activity-ingest.v1',
          events: [
            {
              eventId: randomUUID(),
              status,
              occurredAt: new Date(this.last).toISOString(),
            },
          ],
        }),
      },
    )
    if (!response.ok) throw Error('PRESENCE')
    const data = (await response.json()) as { ok?: boolean; rejectedCount?: number }
    if (!data.ok || data.rejectedCount) throw Error('PRESENCE')
  }
}
