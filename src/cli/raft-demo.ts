// Entirely local integration rehearsal. Never constructs an SDK transport.
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { yaml } from '../config/index.ts'
import { git } from '../seal/index.ts'
import { Engine } from '../engine/index.ts'
import { FakeExecutor } from '../executor/fake.ts'
import { FakeRaft } from '../raft/fake.ts'
import { policySchema } from '../raft/port.ts'
import { member } from '../raft/member.ts'

const state = mkdtempSync(join(tmpdir(), 'racer-demo-'))
const repo = join(state, 'fixture')
mkdirSync(repo)
git(repo, ['init', '-q', '-b', 'main'])
git(repo, ['commit', '-qm', 'base', '--allow-empty'])
const policyFile = join(state, 'policy.json')
const policy = policySchema.parse(yaml(readFileSync('examples/raft.yaml', 'utf8')))
policy.repositories.demo.repo = repo
writeFileSync(policyFile, JSON.stringify(policy))
const { server, self, handle } = policy
const raft = new FakeRaft({ server, self, handle })
const engine = new Engine(state, new FakeExecutor())
const runner = member({ state, policyFile, raft, engine })
const [agent, human] = policy.rooms.map((r) => r.senders[0])
const task = randomUUID()
raft.files.set(task, readFileSync('examples/request.yaml'))
let seq = 0
async function send(sender: typeof agent, body: string, attachments: string[] = []) {
  const room = policy.rooms.find((r) => r.senders[0].id === sender.id)!
  const before = raft.posts.length
  raft.queue.push({
    id: randomUUID(),
    seq: ++seq,
    timestamp: new Date().toISOString(),
    channel: room.id,
    target: room.target,
    sender,
    content: body,
    attachments,
    mentioned: false,
    direct: true,
    original: true,
  })
  await runner.sync()
  const replies = raft.posts.slice(before)
  if (!replies.length) throw Error('MISSING_REPLY')
  for (const post of replies) console.log(post.content)
  return replies[0].content
}
try {
  const plan = await send(agent, 'plan v1 repo=demo', [task])
  const accepted = await send(agent, plan.replace('Racer ', 'run v1 '))
  const run = accepted.split(' ')[1]
  await send(human, 'pick run=' + run + ' candidate=1')
  await send(human, 'export run=' + run + ' candidate=1')
  const patch = raft.uploads.at(-1)!.file
  if (patch.name !== 'candidate.patch') throw Error('MISSING_PATCH')
  git(repo, ['apply', '--check', '--index', '-'], Buffer.from(patch.bytes))
  console.log('Simulated replies and patch verified.')
} finally {
  runner.close()
  engine.close()
  rmSync(state, { recursive: true, force: true })
}
