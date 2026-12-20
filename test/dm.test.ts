import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID as id } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fixture } from './fixture.ts'
import { FakeExecutor } from '../src/executor/fake.ts'
import { Engine } from '../src/engine/index.ts'
import { Bridge } from '../src/raft/index.ts'
import { FakeRaft } from '../src/raft/fake.ts'
import { policySchema, type Policy } from '../src/raft/port.ts'

function setup(t: TestContext) {
  const { root, source } = fixture(t)
  const who = { server: id(), self: id(), handle: 'Racer' }
  const owner = id()
  const dm = (name: string, human = id(), type: 'human' | 'agent' = 'human') => ({
    id: id(),
    target: 'dm:@' + name,
    senders: [{ type, id: human }],
    pickers: [type === 'human' ? human : owner],
    repositories: ['demo'],
  })
  const human = dm('Owner', owner),
    other = dm('Other'),
    agent = dm('Helper', id(), 'agent')
  const room = { ...human, id: id(), target: '#arena' }
  const policy = {
    ...who,
    rooms: [agent, human, other, room],
    repositories: { demo: { repo: source, config: 'examples' } },
  }
  const raft = new FakeRaft(who)
  const fake = new FakeExecutor()
  const engine = new Engine(join(root, 'engine'), fake)
  const file = join(root, 'dm.db')
  const create = () => new Bridge({ file, engine, raft, policy: () => policy })
  let bridge = create()
  t.after(() => {
    bridge.close()
    engine.close()
  })
  const restart = () => {
    bridge.close()
    bridge = create()
  }
  const task = id()
  raft.files.set(
    task,
    Buffer.from(readFileSync('examples/request.yaml', 'utf8').replace('race', 'solo')),
  )
  let seq = 0
  const send = async (
    from: Policy['rooms'][number],
    content: string,
    patch: Record<string, unknown> = {},
  ) => {
    raft.queue.push({
      id: id(),
      channel: from.id,
      target: from.target,
      sender: from.senders[0],
      seq: ++seq,
      timestamp: new Date().toISOString(),
      attachments: content.includes('repo=') ? [task] : [],
      content,
      mentioned: false,
      original: true,
      direct: true,
      ...patch,
    })
    const n = raft.posts.length
    await bridge.sync()
    return raft.posts.slice(n)
  }
  async function plan() {
    const [preview] = await send(agent, 'plan v1 repo=demo')
    return preview.content.replace('Racer ', 'run v1 ')
  }
  return {
    human,
    other,
    agent,
    room,
    policy,
    raft,
    send,
    plan,
    restart,
    drain: () => bridge.sync(),
    fake,
  }
}

test('DM only by default even with a configured channel, refuses confused peers and indirect starts', async (t) => {
  const { human, agent, room, policy, send, raft, other } = setup(t)
  assert.equal(policySchema.parse(policy).channelsEnabled, false)
  await send(room, '@Racer run v1 repo=demo', { mentioned: true })
  await send(human, 'run v1 repo=demo', { sender: other.senders[0] })
  await send(human, 'run v1 repo=demo', { channel: other.id })
  await send(human, 'run v1 repo=demo', { target: other.target })
  await send(human, 'run v1 repo=demo', { sender: { id: human.senders[0].id, type: 'agent' } })
  await send(agent, 'run v1 repo=demo')
  await send(human, '> run v1 repo=demo')
  await send(human, 'run v1 repo=demo', { original: false })
  await send(human, 'run v1 repo=demo', { target: human.target + ':12345678' })
  assert.equal(raft.posts.length, 0)
  for (const pickers of [[], [id()], [agent.senders[0].id], [human.pickers[0], other.pickers[0]]]) {
    assert.throws(() => policySchema.parse({ ...policy, rooms: [{ ...agent, pickers }, human, other] }))
  }
  assert.throws(() => policySchema.parse({ ...policy, rooms: [agent, { ...human, repositories: [] }] }))
  assert.throws(() =>
    policySchema.parse({ ...policy, rooms: [agent, { ...human, pickers: other.pickers }, other] }),
  )
  assert.throws(() =>
    policySchema.parse({ ...policy, rooms: [human, { ...agent, target: 'dm:@Helper~human' }] }),
  )
  assert.throws(() => policySchema.parse({ ...policy, rooms: [human, { ...agent, senders: [] }] }))
  const replies = await send(human, 'run v1 repo=demo')
  assert.equal(replies.length, 2)
  assert.ok(replies.every((p) => p.channel === human.id))
  const choice = ' run=' + replies[0].content.split(' ')[1] + ' candidate=1'
  assert.equal((await send(other, 'pick' + choice)).length, 0)
  assert.equal((await send(human, 'export' + choice))[0].content, 'Racer rejected')
  assert.match((await send(human, 'pick' + choice))[0].content, /selected/)
  assert.match((await send(human, 'export' + choice))[0].content, /exported/)
})

test('agent DM and owner DM each get a separate durable delivery, including after lost owner acknowledgement', async (t) => {
  const { agent, human, other, send, plan, restart, drain, raft } = setup(t)
  const resume = await plan()
  const post = raft.post.bind(raft)
  let lost = false
  raft.post = async (p) => {
    if (!lost && p.target === human.target) {
      raft.lostResponse = lost = true
    }
    return post(p)
  }
  await assert.rejects(send(agent, resume), /LOST/)
  restart()
  await drain()
  const reports = raft.posts.filter((p) => p.attachment)
  assert.equal(reports.length, 2)
  assert.equal(raft.uploads.length, 2)
  const [a, b] = reports
  assert.equal(a.channel, agent.id)
  assert.equal(b.channel, human.id)
  assert.notEqual(a.key, b.key)
  assert.notEqual(a.attachment, b.attachment)
  assert.deepEqual(b.exact, [])
  assert.deepEqual(a.exact, [1, 2])
  assert.deepEqual(raft.files.get(a.attachment!), raft.files.get(b.attachment!))
  const run = ' run=' + a.content.split(' ')[1]
  for (const peer of [agent, other]) {
    for (const op of ['pick', 'export', 'report']) {
      assert.deepEqual(await send(peer, op + run + (op === 'report' ? '' : ' candidate=1')), [])
    }
  }
  const [requested] = await send(human, 'report' + run)
  assert.ok(requested.attachment && requested.channel === human.id)
  assert.match((await send(human, 'pick' + run + ' candidate=1'))[0].content, /selected/)
  assert.match((await send(human, 'export' + run + ' candidate=1'))[0].content, /exported/)
  assert.equal(raft.uploads.at(-1)!.channel, human.id)
  assert.equal((await send(agent, resume)).length, 1)
  assert.equal(
    raft.posts.filter((p) => p.target === human.target && p.content.includes('complete')).length,
    2,
  )
})

test('reassignment invalidates a preview and never routes old reports or pending files to a replacement', async (t) => {
  const { agent, human, other, send, plan, restart, drain, raft, fake } = setup(t)
  const resume = await plan()
  agent.pickers = other.pickers
  assert.equal((await send(agent, resume))[0].content, 'Racer rejected')
  assert.equal(fake.calls.length, 0)
  agent.pickers = human.pickers
  const post = raft.post.bind(raft)
  raft.post = async (p) => (p.channel === human.id ? 'held' : post(p))
  const [started] = await send(agent, await plan())
  const run = started.content.split(' ')[1]
  assert.equal(raft.uploads.length, 2)
  agent.pickers = other.pickers
  raft.post = post
  restart()
  await drain()
  for (const peer of [human, other]) assert.deepEqual(await send(peer, 'report run=' + run), [])
  assert.ok(raft.posts.every((p) => p.channel === agent.id))
  agent.pickers = human.pickers
  await drain()
  assert.ok(raft.posts.every((p) => p.channel === agent.id))
})
