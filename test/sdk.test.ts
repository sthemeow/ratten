import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID as uuid } from 'node:crypto'
import { projectRaftMessage } from '@botiverse/raft-sdk/agent'
import { SdkRaft, requestUrl, fromSdk } from '../src/raft/sdk.ts'
const event = {
  message_id: uuid(),
  seq: 8,
  channel_id: uuid(),
  channel_name: 'arena',
  channel_type: 'private',
  sender_id: uuid(),
  sender_name: 'User',
  sender_type: 'human',
  mentioned: true,
  personal_mention: true,
  timestamp: new Date().toISOString(),
  content: '@Racer run v1 repo=demo',
  attachments: [{ id: uuid(), filename: 'task.yaml' }],
}
test('SDK projection requires authoritative identity and original direct mention', () => {
  const message = projectRaftMessage(event)!
  assert.equal(fromSdk(message)?.sender.id, event.sender_id)
  for (const patch of [
    { sender_id: undefined },
    { sender_origin: { kind: 'remote' } },
    { message_id: '12345678' },
    { channel_id: undefined },
    { personal_mention: undefined },
    { personal_mention: false },
    { mentioned: false },
    { forwarded_from: event.message_id },
    { quoted: true },
    { edited_at: event.timestamp },
    { delegated_by: { name: 'helper' } },
    { posted_by: 'voice_call' },
    { third_party_event: {} },
    { external_message: {} },
    { message_card: {} },
    { body_cut: true },
    { sender_type: 'system' },
    { model_output: true },
    { non_member_mention: true },
  ])
    assert.equal(
      fromSdk({ ...message, raw: { ...event, ...patch } as typeof message.raw }),
      null,
      JSON.stringify(patch),
    )
})
test('real SDK on a synthetic transport: cursor, identity, raw IDs, attachment bytes, activity and keyed reply', async () => {
  const self = uuid(),
    server = uuid(),
    attachment = uuid(),
    key = uuid()
  const target = '#arena'
  const destination = { target, channel: event.channel_id }
  const urls: string[] = []
  const activity: string[] = []
  const contents: unknown[] = []
  const mock: typeof fetch = async (url, init) => {
    const u = new URL(String(url))
    assert.equal(u.origin, 'https://offline.invalid')
    const path = u.pathname.replace('/internal/agent-api', '')
    urls.push(path)
    switch (path) {
      case '/context':
        return Response.json({
          agent: {
            id: self,
            name: 'Racer',
            displayName: null,
            description: null,
            runtime: 'external',
            external: true,
          },
          server: { id: server, name: 'Local', slug: 'local' },
          credential: { capabilities: ['send', 'read'] },
          prompt: null,
        })
      case '/events':
        assert.equal(u.searchParams.get('ack'), 'cursor')
        assert.equal(u.searchParams.get('since'), '7')
        return Response.json({
          events: [event],
          last_seen_seq: 8,
          last_seen_msgId: event.message_id,
          reply_target: target,
          ack_mode: 'cursor',
          has_more: false,
        })
      case '/resolve-channel':
        assert.equal(JSON.parse(String(init?.body)).target, target)
        return Response.json({ channelId: event.channel_id })
      case '/activity': {
        const { schema, events } = JSON.parse(String(init!.body))
        assert.equal(schema, 'raft-agent-activity-ingest.v1')
        assert.ok(events[0].eventId && events[0].occurredAt)
        activity.push(events[0].status)
        return Response.json({ ok: true, rejectedCount: 0 })
      }
      case '/attachments/' + event.attachments[0].id:
        return new Response('task')
      case '/attachment-upload-capabilities':
        return Response.json({
          maxBytes: 65536,
          directUploadEnabled: false,
          directUploadThresholdBytes: 65536,
        })
      case '/upload':
        assert.equal((init!.body as FormData).get('channelId'), event.channel_id)
        return Response.json({
          id: attachment,
          filename: 'report.txt',
          mimeType: 'text/plain',
          thumbnailUrl: null,
          sizeBytes: 5,
        })
      case '/v2/send':
        contents.push(JSON.parse(String(init!.body)))
        return Response.json({ ok: true, state: 'sent', messageId: uuid() })
      default:
        throw Error('unexpected path ' + path)
    }
  }
  const port = new SdkRaft({
    serverUrl: 'https://offline.invalid',
    credential: 'sk_agent_' + uuid(),
    fetch: mock,
  })
  assert.deepEqual(await port.identity(), { self, server, handle: 'Racer' })
  const page = await port.check(7)
  assert.equal(page.ack, 'cursor')
  assert.equal(page.cursor, 8)
  assert.equal(page.messages[0]?.id, event.message_id)
  assert.equal(page.messages[0]?.sender.id, event.sender_id)
  assert.equal(page.messages[0]?.channel, event.channel_id)
  assert.equal(await port.writable({ ...destination, channel: uuid() }), false)
  for (const state of ['online', 'working', 'error'] as const) await port.presence(state)
  assert.deepEqual(activity, ['online', 'working', 'error'])
  assert.equal(Buffer.from((await port.download(event.attachments[0].id))!).toString(), 'task')
  assert.equal(
    await port.upload(destination, { name: 'report.txt', bytes: Buffer.from('hello') }),
    attachment,
  )
  await port.post({ ...destination, seen: 8, content: 'Racer', key, attachment })
  assert.deepEqual(contents, [
    {
      target,
      content: 'Racer',
      attachmentIds: [attachment],
      idempotencyKey: key,
      seenExactSeqs: [8],
      seenCards: { channel: null },
    },
  ])
  assert.ok(urls.includes('/upload'))
})

test('reject channel remapping during SDK upload before sending bytes', async () => {
  const channel = uuid()
  let calls = 0,
    uploads = 0
  const port = new SdkRaft({
    serverUrl: 'https://offline.invalid',
    credential: 'sk_agent_' + uuid(),
    fetch: async (input) => {
      if (String(input).endsWith('/resolve-channel'))
        return Response.json({ channelId: ++calls === 1 ? channel : uuid() })
      if (String(input).endsWith('/upload')) uploads++
      return Response.json({})
    },
  })
  await assert.rejects(
    port.upload({ channel, target: '#arena' }, { name: 'report.txt', bytes: Buffer.from('safe') }),
  )
  assert.equal(calls, 2)
  assert.equal(uploads, 0)
})
test('card-only hold attests the actual channel card and retries once, unread requires inbox first', async () => {
  for (const kind of ['card', 'mixed', 'unread', 'persistent']) {
    const bodies: Record<string, any>[] = []
    const port = new SdkRaft({
      serverUrl: 'https://offline.invalid',
      credential: 'sk_agent_' + uuid(),
      fetch: async (input, init) => {
        if (requestUrl(input).endsWith('/resolve-channel'))
          return Response.json({ channelId: event.channel_id })
        bodies.push(JSON.parse(String(init!.body)))
        if (kind === 'card' && bodies.length === 2)
          return Response.json({ ok: true, state: 'sent', messageId: uuid() })
        const unread = kind === 'mixed' || kind === 'unread'
        return Response.json({
          ok: true,
          state: 'held',
          holdReasons: [
            ...(kind === 'unread' ? [] : ['channel_card']),
            ...(unread ? ['unread_messages'] : []),
          ],
          channelCard:
            kind === 'unread'
              ? undefined
              : { id: event.channel_id, name: 'arena', description: 'rules', type: 'private' },
          heldMessages: [],
          newMessageCount: unread ? 1 : 0,
        })
      },
    })
    const key = uuid()
    const result = await port.post({
      channel: event.channel_id,
      target: '#arena',
      key,
      seen: 10,
      exact: [8, 10],
      content: 'Racer',
    })
    if (kind === 'mixed' || kind === 'unread') {
      assert.equal(result, 'unread')
      assert.equal(bodies.length, 1)
      continue
    }
    assert.equal(result, kind === 'card' ? undefined : 'held')
    assert.equal(bodies.length, 2)
    assert.ok(bodies[1].seenCards.channel)
    assert.equal(bodies[1].idempotencyKey, key)
    assert.deepEqual(bodies[1].seenExactSeqs, [8, 10])
    assert.equal(bodies[1].seenUpToSeq, undefined)
  }
})
test('resolve guard handles every fetch input, SDK attachment permission errors are terminal', async () => {
  const url = 'https://offline.invalid/internal/agent-api/resolve-channel'
  for (const input of [url, new URL(url), new Request(url)]) assert.equal(requestUrl(input), url)
  const port = new SdkRaft({
    serverUrl: 'https://offline.invalid',
    credential: 'sk_agent_' + uuid(),
    fetch: async () => Response.json({ error: 'Forbidden' }, { status: 403 }),
  })
  assert.equal(await port.download(uuid()), null)
  const m = projectRaftMessage({
    ...event,
    attachments: [{ ...event.attachments[0], sizeBytes: 70000 }],
  })!
  assert.equal(fromSdk(m)?.sizeBytes, 70000)
})
test('missing size and chunked response still enforce the task cap', async () => {
  let cancelled = false
  const port = new SdkRaft({
    serverUrl: 'https://offline.invalid',
    credential: 'sk_agent_' + uuid(),
    fetch: async () =>
      new Response(
        new ReadableStream({
          pull(c) {
            c.enqueue(new Uint8Array(40000))
          },
          cancel() {
            cancelled = true
          },
        }),
      ),
  })
  assert.equal(await port.download(uuid()), null)
  assert.equal(cancelled, true)
})

test('DM projection binds actual sender and peer with no native mention, never a thread or forward', () => {
  const dm = {
    ...event,
    channel_type: 'dm',
    channel_name: 'User',
    content: 'plan v1 repo=demo',
    mentioned: undefined,
    personal_mention: undefined,
  }
  const message = projectRaftMessage(dm)!
  assert.equal(fromSdk(message)?.target, 'dm:@User')
  assert.equal(fromSdk(message)?.mentioned, false)
  assert.equal(
    fromSdk(projectRaftMessage({ ...dm, channel_name: 'User~human' })!)?.sender.id,
    event.sender_id,
  )
  for (const patch of [
    { sender_name: 'Someone' },
    { channel_name: 'Someone' },
    { channel_name: 'User~agent' },
    { sender_id: undefined },
    { parent_channel_type: 'dm' },
    { forwarded_from: uuid() },
    { model_output: true },
    {
      channel_type: 'thread',
      parent_channel_type: 'dm',
      parent_channel_name: 'User',
      channel_name: '12345678',
    },
  ]) {
    const item = projectRaftMessage({ ...dm, ...patch })
    assert.equal(item && fromSdk(item), null)
  }
})

test('SDK proactive DM only acknowledges the pinned peer card without inventing a seen message', async () => {
  for (const mode of ['ok', 'name', 'kind', 'mixed', 'remapped']) {
    const bodies: Record<string, any>[] = []
    let resolves = 0
    const port = new SdkRaft({
      serverUrl: 'https://offline.invalid',
      credential: 'sk_agent_' + uuid(),
      fetch: async (input, init) => {
        if (requestUrl(input).endsWith('/resolve-channel'))
          return Response.json({
            channelId: ++resolves === 2 && mode === 'remapped' ? uuid() : event.channel_id,
          })
        bodies.push(JSON.parse(String(init!.body)))
        if (bodies.length === 2) return Response.json({ ok: true, state: 'sent', messageId: uuid() })
        return Response.json({
          ok: true,
          state: 'held',
          holdReasons: mode === 'mixed' ? ['peer_card', 'unread_messages'] : ['peer_card'],
          peerCard: {
            kind: mode === 'kind' ? 'agent' : 'human',
            name: mode === 'name' ? 'Other' : 'User',
            description: 'private',
          },
          heldMessages: [],
          newMessageCount: mode === 'mixed' ? 1 : 0,
        })
      },
    })
    const key = uuid()
    const sent = port.post({
      target: 'dm:@User',
      peer: 'human',
      channel: event.channel_id,
      key,
      seen: 0,
      exact: [],
      content: 'Racer',
    })
    if (mode === 'remapped') await assert.rejects(sent, /REVOKED/)
    else if (mode === 'ok') {
      assert.equal(await sent, undefined)
      assert.ok(bodies[1].seenCards.peer)
      assert.equal(bodies[1].idempotencyKey, key)
      assert.equal(bodies[1].seenUpToSeq, undefined)
      assert.deepEqual(bodies[1].seenExactSeqs ?? [], [])
    } else assert.equal(await sent, mode === 'mixed' ? 'unread' : 'held')
    assert.equal(bodies.length, mode === 'ok' ? 2 : 1)
  }
})
