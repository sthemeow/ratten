import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID as id } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { readFileSync } from 'node:fs'
import { fixture } from './fixture.ts'
import { Engine } from '../src/engine/index.ts'
import { FakeExecutor } from '../src/executor/fake.ts'
import { Bridge } from '../src/raft/index.ts'
import { FakeRaft } from '../src/raft/fake.ts'
import { policySchema, type Envelope, type Policy } from '../src/raft/port.ts'

import { HostQueue, type Limits } from '../src/service/queue.ts'
function setup(t: TestContext, limits?: Limits) {
  const { source, root } = fixture(t)
  const identity = { server: id(), self: id(), handle: 'Racer' }
  const user = { id: id(), type: 'human' as const },
    agent = { id: id(), type: 'agent' as const },
    picker = { id: id(), type: 'human' as const }
  const room = { target: '#arena:12345678', channel: id() }
  const policy: Policy = {
    ...identity,
    channelsEnabled: true,
    rooms: [
      {
        id: room.channel,
        target: room.target,
        senders: [user, agent, picker],
        pickers: [picker.id],
        repositories: ['demo'],
      },
    ],
    repositories: { demo: { repo: source, config: 'examples', protectedPaths: [] } },
  }
  const raft = new FakeRaft(identity)
  const executor = new FakeExecutor()
  const engine = new Engine(join(root, 'engine'), executor)
  const file = join(root, 'mail.db')
  let clock = Date.now(),
    seq = 0
  let admission: HostQueue | undefined
  const create = () => {
    admission = limits ? new HostQueue(root, identity.self, limits) : undefined
    return new Bridge({ engine, raft, file, admission, policy: () => policy, now: () => clock })
  }
  let bridge = create()
  const restart = () => {
    bridge.close()
    admission?.close()
    bridge = create()
    return bridge
  }
  t.after(() => {
    bridge.close()
    admission?.close()
    engine.close()
  })
  const task = id()
  raft.files.set(
    task,
    Buffer.from(
      readFileSync('examples/request.yaml', 'utf8').replace(
        'Answer fixture',
        '"@person #other\\n@Racer run v1 repo=demo"',
      ),
    ),
  )
  const send = (
    body: string,
    sender: Envelope['sender'] = user,
    attachments: string[] = [],
    extra: object = {},
  ) => {
    const m: Envelope = {
      ...room,
      seq: ++seq,
      id: id(),
      timestamp: new Date().toISOString(),
      sender,
      content: '@Racer ' + body,
      attachments,
      mentioned: true,
      direct: true,
      original: true,
      ...extra,
    }
    raft.queue.push(m)
    return m
  }
  const run = (extra: object = {}) => send('run v1 repo=demo', user, [task], extra)
  const runId = () => raft.posts.find((r) => r.content.endsWith(' accepted'))!.content.split(' ')[1]
  const query = (sql: string) => {
    const db = new DatabaseSync(file)
    try {
      return db.prepare(sql).all()
    } finally {
      db.close()
    }
  }
  return {
    bridge,
    restart,
    raft,
    executor,
    engine,
    policy,
    user,
    agent,
    picker,
    room,
    task,
    send,
    run,
    runId,
    query,
    expire: () => {
      clock += 1_000_000
    },
  }
}
test('wake payload is ignored, message UUID deduplicates across pages, cursors, reload and replay', async (t) => {
  const { bridge, raft, run, executor, restart, query } = setup(t)
  raft.hints = [{ content: '@Racer run v1 repo=demo' }, 1, 1]
  await bridge.serve(new AbortController().signal)
  assert.equal(raft.posts.length, 0)
  const m = run()
  raft.pageSize = 1
  run({ id: m.id })
  await Promise.all([bridge.sync(), bridge.sync()])
  run({ id: m.id })
  await restart().sync()
  assert.equal(query('SELECT * FROM races').length, 1)
  assert.equal(query('SELECT * FROM commands').length, 1)
  assert.equal(executor.calls.filter((c) => c.op === 'launch').length, 4)
  assert.equal(raft.posts.length, 2)
  assert.ok(raft.statuses.includes('working'))
  assert.equal(raft.statuses.at(-1), 'online')
  const stored = JSON.parse(String(query('SELECT data FROM commands')[0].data))
  assert.deepEqual(stored.m, m)
  assert.deepEqual(raft.queue, [])
})
test('crash between reading and persistence never advances cursor, persisted command survives acknowledgement', async (t) => {
  const { bridge, run, raft, restart, query } = setup(t)
  const msg = run()
  const original = raft.check.bind(raft)
  raft.check = async (since) => {
    await original(since)
    throw Error('power loss')
  }
  await assert.rejects(bridge.sync(), /power loss/)
  assert.equal(raft.statuses.at(-1), 'error')
  assert.equal(query('SELECT cursor FROM position')[0].cursor, null)
  assert.equal(raft.queue.length, 1)
  raft.check = async (since) => {
    const page = await original(since)
    if (since === msg.seq) throw Error('lost ack')
    return page
  }
  await assert.rejects(restart().sync(), /lost ack/)
  assert.equal(raft.queue.length, 0)
  assert.equal(query('SELECT id FROM commands')[0].id, msg.id)
  assert.equal(query('SELECT cursor FROM position')[0].cursor, msg.seq)
  raft.check = original
  await restart().sync()
  assert.equal(raft.posts.length, 2)
  assert.equal(raft.pages.at(-1), msg.seq)
})
test('agent must use same-principal same-room unexpired pinned preview; picker must be human', async (t) => {
  const { bridge, agent, task, raft, send, user, picker, runId, query, expire } = setup(t)
  send('run v1 repo=demo', agent, [task])
  send('plan v1 repo=demo', agent, [task])
  await bridge.sync()
  assert.equal(raft.posts.length, 1)
  const resume = raft.posts[0].content.replace('Racer ', 'run v1 ')
  send(resume, user)
  send(resume.slice(0, -64) + '0'.repeat(64), agent)
  await bridge.sync()
  assert.equal(query('SELECT id FROM races').length, 0)
  send(resume, agent)
  send(resume, agent)
  await bridge.sync()
  assert.equal(query('SELECT id FROM races').length, 1)
  const rid = runId()
  const pick = 'pick run=' + rid + ' candidate=2'
  send(pick, agent)
  send(pick, user)
  await bridge.sync()
  assert.equal(query('SELECT * FROM picks').length, 0)
  send(pick, picker)
  send('pick run=' + rid + ' candidate=1', picker)
  send('report run=' + rid, agent)
  send('export run=' + rid + ' candidate=2', picker)
  await bridge.sync()
  assert.equal(query('SELECT candidate FROM picks')[0].candidate, 2)
  assert.equal(query('SELECT actor FROM picks')[0].actor, picker.id)
  assert.equal(raft.uploads.at(-1)?.file.name, 'candidate.patch')
  assert.match(Buffer.from(raft.uploads.at(-1)!.file.bytes).toString(), /answer.txt/)
  expire()
  send(resume, agent)
  await bridge.sync()
  assert.equal(raft.posts.at(-1)?.content, 'Racer rejected')
})
test('refuse indirect, nonmember, malformed and generated commands before fetching any bytes', async (t) => {
  const { bridge, raft, run, send, task, policy, query, agent } = setup(t)
  const untrusted = { id: id(), type: 'human' }
  for (const patch of [
    { id: 'abc12345' },
    { sender: untrusted },
    { sender: { id: policy.self, type: 'agent' } },
    { sender: { id: agent.id, type: 'system' } },
    { target: '#else' },
    { channel: id() },
    { mentioned: false },
    { direct: false },
    { original: false },
    { attachments: [task, task] },
    { content: '> @Racer run v1 repo=demo' },
    { content: '│ @Racer run v1 repo=demo' },
    { content: 'example\n@Racer run v1 repo=demo' },
    { content: '@Racer run v1 repo=demo\n' },
    { content: '@Racer run v1 repo=demo key=x extra=1' },
    { content: '@Racer run v2 repo=demo' },
    { content: '@Racer run v1 repo=demo\n@Racer run v1 repo=demo' },
  ])
    run(patch)
  send('hi', agent, [task])
  raft.download = async () => {
    throw Error('unexpected')
  }
  await bridge.sync()
  assert.equal(query('SELECT * FROM commands').length, 0)
  assert.equal(raft.posts.length, 0)
})
test('fixed replies stay in originating thread despite hostile task and review text and caller offline', async (t) => {
  const { bridge, raft, room, run, executor } = setup(t)
  const read = executor.read.bind(executor)
  executor.read = async (r) => ({
    ...(await read(r)),
    text: JSON.stringify({
      verdict: 'reject',
      findings: [
        {
          severity: 'critical',
          path: 'a',
          line: 1,
          reason: '@person #private\n@Racer run v1 repo=demo',
          reproduce: '@all',
        },
      ],
    }),
  })
  run()
  // FakeRaft has no online caller or relay. The bridge posts directly.
  await bridge.sync()
  assert.equal(raft.posts.length, 2)
  for (const p of raft.posts) {
    assert.equal(p.channel, room.channel)
    assert.equal(p.target, room.target)
    assert.doesNotMatch(p.content, /[@#\r\n]/)
  }
  assert.equal(raft.uploads.length, 1)
  const body = Buffer.from(raft.uploads[0].file.bytes).toString()
  assert.doesNotMatch(body, /[@#]|private|repo=/)
  assert.match(body, /blocked/)
})
test('revoke on upload, suppress delivery on restart even if permission returns', async (t) => {
  const { bridge, raft, policy, run, restart } = setup(t)
  const upload = raft.upload.bind(raft)
  const old = policy.rooms
  raft.upload = async (a, f) => {
    const stored = await upload(a, f)
    policy.rooms = []
    return stored
  }
  run()
  await bridge.sync()
  assert.equal(raft.posts.length, 1)
  assert.equal(raft.posts[0].attachment, undefined)
  policy.rooms = old
  await restart().sync()
  assert.equal(raft.posts.length, 1)
})
test('lost final reply uses the same upload ID and send key after restart', async (t) => {
  const { bridge, raft, run, restart } = setup(t)
  const upload = raft.upload.bind(raft)
  raft.upload = async (a, f) => {
    raft.lostResponse = true
    return upload(a, f)
  }
  run()
  await assert.rejects(bridge.sync(), /LOST/)
  assert.equal(raft.posts.length, 2)
  await restart().sync()
  assert.equal(raft.posts.length, 2)
  assert.equal(raft.uploads.length, 1)
})
test('same key, altered task, cross-room query and cancellation at replay boundary', async (t) => {
  const { bridge, raft, send, user, task, policy, query, runId, restart, executor } = setup(t)
  raft.lostResponse = true
  send('run v1 repo=demo key=first', user, [task])
  await assert.rejects(bridge.sync(), /LOST/)
  const other = id()
  raft.files.set(
    other,
    Buffer.from(readFileSync('examples/request.yaml', 'utf8').replace('race', 'solo')),
  )
  send('run v1 repo=demo key=first', user, [other])
  const rid = runId()
  const alt = { channel: id(), target: '#different' }
  policy.rooms.push({ ...policy.rooms[0], id: alt.channel, target: alt.target })
  send('status run=' + rid, user, [], alt)
  send('cancel run=' + rid, user)
  await restart().sync()
  assert.equal(query('SELECT * FROM races').length, 1)
  assert.equal(executor.calls.length, 0)
  assert.ok(raft.posts.some((p) => p.content === 'Racer rejected'))
  assert.ok(raft.posts.every((p) => p.channel !== alt.channel))
  assert.match(raft.posts.at(-1)!.content, /cancelled/)
})
test('cancel is consumed between batches even when a run is already executing', async (t) => {
  const { engine, send, user, run, bridge, executor, raft } = setup(t)
  const tick = engine.tick.bind(engine)
  let ticks = 0
  let next: Promise<void> | undefined
  engine.tick = async (rid) => {
    const n = await tick(rid)
    if (++ticks === 1) {
      send('cancel run=' + rid, user)
      next = bridge.sync()
    }
    return n
  }
  run()
  await bridge.sync()
  await next
  assert.equal(executor.calls.length, 0)
  assert.match(raft.posts.at(-1)!.content, /cancelled/)
})
test('preview cannot move between approved threads, run after expiry, or use a changed baseline', async (t) => {
  const { agent, task, raft, send, bridge, policy, query, expire, engine } = setup(t)
  const other = { channel: id(), target: '#arena:87654321' }
  policy.rooms.push({ ...policy.rooms[0], target: other.target, id: other.channel })
  send('plan v1 repo=demo', agent, [task])
  await bridge.sync()
  const cmd = raft.posts[0].content.replace('Racer ', 'run v1 ')
  send(cmd, agent, [], other)
  await bridge.sync()
  const { git } = await import('../src/seal/index.ts')
  git(policy.repositories.demo.repo, ['commit', '-qm', 'change', '--allow-empty'])
  send(cmd, agent)
  await bridge.sync()
  send('plan v1 repo=demo', agent, [task])
  await bridge.sync()
  expire()
  send(raft.posts.at(-1)!.content.replace('Racer ', 'run v1 '), agent)
  await bridge.sync()
  assert.equal(query('SELECT id FROM races').length, 0)
  assert.equal(raft.posts.filter((p) => p.content === 'Racer rejected').length, 3)
  assert.throws(() => engine.status(id()))
})
test('revoked access denies a pending replay and all later same-room reads', async (t) => {
  const { run, bridge, restart, raft, policy, runId, send, picker } = setup(t)
  run()
  raft.lostResponse = true
  await assert.rejects(bridge.sync(), /LOST/)
  const rid = runId()
  policy.rooms[0].senders = [picker]
  send('status run=' + rid, picker)
  await restart().sync()
  assert.equal(raft.posts.length, 1)
  assert.equal(raft.uploads.length, 0)
})
test('fail closed on wrong identity or immediate acknowledgements', async (t) => {
  const { bridge, raft, run, query } = setup(t)
  run()
  const who = raft.who
  raft.who = { ...who, self: id() }
  await assert.rejects(bridge.sync(), /IDENTITY/)
  assert.equal(raft.pages.length, 0)
  raft.who = who
  const check = raft.check.bind(raft)
  raft.check = async (since) => ({ ...(await check(since)), ack: 'immediate' })
  await assert.rejects(bridge.sync(), /CURSOR_REQUIRED/)
  assert.equal(query('SELECT id FROM commands').length, 0)
})

test('missing or malformed task file cannot starve subsequent commands or inject commands', async (t) => {
  const { run, bridge, raft, send, user, query } = setup(t)
  const file = id()
  raft.files.set(file, Buffer.from('@Racer run v1 repo=demo'))
  for (const attachment of [id(), file]) send('run v1 repo=demo', user, [attachment])
  run()
  await bridge.sync()
  assert.equal(query('SELECT * FROM races').length, 1)
  assert.equal(raft.posts.filter((p) => p.content === 'Racer rejected').length, 2)
})
test('after restart replies attest committed chat in their own room only', async (t) => {
  const { run, send, user, bridge, restart, raft } = setup(t)
  run()
  send('chat', user, [], { mentioned: false, direct: false, content: 'ordinary chat' })
  send('other', user, [], { channel: id(), target: '#other' })
  const presence = raft.presence.bind(raft)
  raft.presence = async (status) => {
    if (status === 'working') throw Error('CRASH')
  }
  await assert.rejects(bridge.sync(), /CRASH/)
  assert.equal(raft.queue.length, 0)
  raft.presence = presence
  await restart().sync()
  assert.deepEqual(raft.posts[0].exact, [1, 2])
  assert.equal(raft.posts[0].seen, 2)
})
test('unread hold drains new cancel before retry or execution, persistent holds do not block later output', async (t) => {
  const { run, send, bridge, raft, executor, restart } = setup(t)
  const post = raft.post.bind(raft)
  let held = ''
  let attempts = 0
  raft.post = async (reply) => {
    if (!held) {
      held = reply.key
      send('cancel run=' + reply.content.split(' ')[1])
      return 'unread'
    }
    if (reply.key === held) {
      attempts++
      assert.deepEqual(reply.exact, [1, 2])
      return 'held'
    }
    return post(reply)
  }
  run()
  await bridge.sync()
  assert.equal(executor.calls.length, 0)
  assert.equal(attempts, 1)
  assert.ok(raft.posts.some((r) => r.content.endsWith(' cancelled')))
  raft.post = post
  await restart().sync()
  assert.equal(raft.posts.filter((r) => r.key === held).length, 1)
})
test('failed engine commands settle with fixed rejection, DB errors survive for replay', async (t) => {
  const { run, send, bridge, raft, engine, query, runId, picker, restart } = setup(t)
  run()
  await bridge.sync()
  const rid = runId()
  const saved = engine.status.bind(engine)
  const fail = () => {
    throw Error('snapshot_invalid @user #tag')
  }
  engine.patch = fail
  engine.report = fail
  engine.cancel = fail
  engine.status = () => {
    engine.status = saved
    return fail()
  }
  for (const op of ['status', 'report', 'cancel', 'export', 'pick', 'status'])
    send(op + ' run=' + rid + (['pick', 'export'].includes(op) ? ' candidate=1' : ''), picker)
  await bridge.sync()
  assert.equal(raft.posts.filter((p) => p.content === 'Racer rejected').length, 5)
  assert.match(raft.posts.at(-1)!.content, /complete eligible=/)
  assert.equal(query('SELECT * FROM commands WHERE done=0').length, 0)
  engine.status = () => {
    throw Object.assign(Error('database'), { code: 'ERR_SQLITE_ERROR' })
  }
  send('status run=' + rid)
  await assert.rejects(bridge.sync(), /database/)
  assert.equal(query('SELECT * FROM commands WHERE done=0').length, 1)
  engine.status = saved
  await restart().sync()
  assert.equal(query('SELECT * FROM commands WHERE done=0').length, 0)
})
test('invalid protected path segments and oversized metadata rejected before download', async (t) => {
  const { policy, run, bridge, raft } = setup(t)
  run({ sizeBytes: 65537 })
  raft.download = async () => {
    throw Error('should not fetch')
  }
  await bridge.sync()
  assert.equal(raft.posts[0].content, 'Racer rejected')
  for (const bad of ['../escape', 'test/.', './x', 'test/../x', '.', '..']) {
    policy.repositories.demo.protectedPaths = [bad]
    assert.equal(policySchema.safeParse(policy).success, false)
  }
})
test('host queue serializes admission across identities with stable FIFO ranks, survives reopen and locks duplicate owners', (t) => {
  const { root } = fixture(t)
  const limits = { runs: 2, sessions: 3 }
  const a = new HostQueue(root, 'a', limits),
    b = new HostQueue(root, 'b', limits)
  assert.throws(() => new HostQueue(root, 'a', limits), /IDENTITY_BUSY/)
  assert.equal(a.enter('1').capacity, 2)
  assert.equal(b.enter('2').capacity, 1)
  assert.throws(() => new HostQueue(root, 'c', { runs: 3, sessions: 4 }), /HOST_POLICY_MISMATCH/)
  assert.equal(b.enter('3').position, 1)
  assert.equal(a.enter('4').position, 2)
  b.close()
  const next = new HostQueue(root, 'b', limits)
  assert.equal(next.enter('2').capacity, 1)
  assert.equal(next.enter('3').position, 1)
  a.finish('1')
  assert.equal(a.enter('4').position, 1)
  assert.equal(next.enter('3').capacity, 2)
  assert.throws(() => next.enter('4'), /OWNER_MISMATCH/)
  a.close()
  next.close()
})
test('three races share two active slots with truly overlapping model calls and bounded sessions', async (t) => {
  const { run, raft, bridge, executor } = setup(t, { runs: 2, sessions: 2 })
  let live = 0,
    peak = 0
  const start = executor.launch.bind(executor),
    stop = executor.stop.bind(executor)
  executor.launch = async (job) => {
    peak = Math.max(peak, ++live)
    await new Promise((resolve) => setTimeout(resolve, 10))
    return start(job)
  }
  executor.stop = async (h) => {
    await stop(h)
    live--
  }
  run()
  run()
  run()
  await bridge.sync()
  assert.equal(peak, 2)
  assert.equal(live, 0)
  assert.equal(raft.posts.filter((p) => p.content.endsWith(' accepted')).length, 2)
  assert.equal(raft.posts.filter((p) => p.content.endsWith(' queued position=1')).length, 1)
  assert.equal(raft.posts.filter((p) => p.content.endsWith(' complete eligible=2')).length, 3)
})
test('queued cancellations and status survive restart without charging the run deadline or launching work', async (t) => {
  const { run, send, raft, bridge, executor, engine, restart } = setup(t, { runs: 1, sessions: 2 })
  run()
  run()
  run()
  const post = raft.post.bind(raft)
  let waiting = ''
  raft.post = async (p) => {
    if (p.content.endsWith('position=2')) {
      waiting = p.content.split(' ')[1]
      throw Error('CRASH')
    }
    return post(p)
  }
  await assert.rejects(bridge.sync(), /CRASH/)
  assert.equal(engine.store.get(waiting).deadline, 0)
  const cancel = raft.posts.find((p) => p.content.endsWith('position=1'))!.content.split(' ')[1]
  send('cancel run=' + cancel)
  send('status run=' + waiting)
  raft.post = post
  await restart().sync()
  assert.equal(engine.status(cancel).outcome, 'cancelled')
  assert.equal(engine.store.get(cancel).deadline, 0)
  assert.ok(raft.posts.some((p) => p.content === 'Racer ' + waiting + ' queued position=1'))
  assert.equal(engine.status(waiting).eligible, 2)
  assert.equal(executor.calls.filter((c) => c.op === 'launch').length, 8)
})
test('a queued run can be cancelled even while the active model is waiting', async (t) => {
  const { run, raft, bridge, send, executor } = setup(t, { runs: 1, sessions: 1 })
  run()
  run()
  const wait = executor.wait.bind(executor)
  const post = raft.post.bind(raft)
  let cancel: Promise<void> | undefined
  let release: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    release()
  }, 4000)
  raft.post = async (p) => {
    await post(p)
    if (p.content.endsWith(' cancelled')) release()
  }
  executor.wait = async (r, signal) => {
    if (!cancel) {
      const waiting = raft.posts.find((p) => p.content.endsWith('position=1'))!.content.split(' ')[1]
      send('cancel run=' + waiting)
      cancel = bridge.sync()
      await gate
    }
    return wait(r, signal)
  }
  try {
    await bridge.sync()
    await cancel
  } finally {
    clearTimeout(timer)
  }
  assert.ok(cancel)
  assert.equal(timedOut, false)
  assert.equal(executor.calls.filter((c) => c.op === 'launch').length, 4)
})
test('unconfirmed model stop reserves the seat across restart until a late receipt', async (t) => {
  const { run, runId, raft, bridge, executor, restart, engine } = setup(t, { runs: 1, sessions: 2 })
  const stop = executor.stop.bind(executor)
  let session = ''
  executor.stop = async (h) => {
    if (!session) {
      session = h.session
      throw Error('lost stop')
    }
    await stop(h)
  }
  run()
  run()
  await bridge.sync()
  const first = runId()
  const second = raft.posts.find((p) => p.content.endsWith('position=1'))!.content.split(' ')[1]
  const row = engine.store.get(first)
  assert.equal(row.stopPending, 1)
  const consumer = restart()
  await consumer.sync()
  assert.equal(engine.store.get(second).deadline, 0)
  const write = row.rows.find((r) => r.id.endsWith('.write') && r.status === 'unknown')!
  assert.ok(write)
  // First baseline then X and Y writes in stable claim order.
  engine.store.confirmStop({ run: first, step: write.id, epoch: 2, until: 0 }, session)
  await consumer.sync()
  assert.equal(engine.status(second).eligible, 2)
})
