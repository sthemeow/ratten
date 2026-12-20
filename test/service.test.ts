import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  linkSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fixture } from './fixture.ts'
import { FakeRaft } from '../src/raft/fake.ts'
import { policySchema } from '../src/raft/port.ts'
import { yaml } from '../src/config/index.ts'
import { settings } from '../src/service/config.ts'
import { serve, healthy, preflight } from '../src/service/index.ts'
import { HostQueue } from '../src/service/queue.ts'

function sample(t: TestContext) {
  const { root: home, source } = fixture(t)
  const dir = join(home, '.config/orcaft')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const save = (file: string, value: unknown) =>
    writeFileSync(file, JSON.stringify(value), { mode: 0o600 })
  const host = join(dir, 'host.yaml')
  const policyFile = join(dir, 'a.policy.yaml')
  const profile = join(dir, 'credential.json')
  const path = join(dir, 'a.yaml')
  const policy = policySchema.parse(yaml(readFileSync('examples/raft.yaml', 'utf8')))
  policy.repositories.demo.repo = source
  policy.repositories.demo.config = resolve('examples')
  const { self, server, handle } = policy
  const cfg = {
    version: 1,
    origin: 'https://offline.invalid',
    identity: { profileDir: dir },
    executor: { mode: 'simulation' },
    policyFile,
  }
  const login = {
    serverUrl: cfg.origin,
    agentId: self,
    serverId: server,
    apiKey: 'sk_agent_' + randomUUID(),
  }
  save(profile, login)
  save(host, yaml(readFileSync('examples/host.yaml', 'utf8')))
  save(policyFile, policy)
  save(path, cfg)
  const read = () => settings(path, home)
  const raft = new FakeRaft({ server, self, handle })
  return { home, path, policy, policyFile, dir, save, read, cfg, profile, login, host, raft }
}
test('profile/0600 credential selection rejects unsafe ownership surface and mismatched identities', (t) => {
  const { path, policy, policyFile, save, read, cfg, profile, login, dir, host } = sample(t)
  const s = read()
  assert.equal(preflight(s), login.apiKey)
  chmodSync(profile, 0o640)
  assert.throws(() => preflight(s), /INVALID_CREDENTIAL/)
  chmodSync(profile, 0o600)
  for (const change of [
    { agentId: randomUUID() },
    { serverId: randomUUID() },
    { serverUrl: 'https://other.invalid' },
    { apiKey: 'one\ntwo' },
  ]) {
    save(profile, { ...login, ...change })
    assert.throws(() => preflight(s), /INVALID_CREDENTIAL/)
  }
  save(profile, login)
  const key = join(dir, 'test.key')
  linkSync(profile, key)
  assert.throws(() => preflight(s), /INVALID_CREDENTIAL/)
  unlinkSync(key)
  symlinkSync(profile, key)
  save(path, { ...cfg, identity: { credentialFile: key } })
  assert.throws(() => preflight(read()), /INVALID_CREDENTIAL/)
  unlinkSync(key)
  writeFileSync(key, login.apiKey + '\n', { mode: 0o600 })
  assert.equal(preflight(read()), login.apiKey)
  save(path, { ...cfg, executor: { mode: 'orca', address: 'unix:///srv/racer/ipc/worker.sock' } })
  assert.throws(() => preflight(read()), /ORCA_ADAPTER_UNAVAILABLE/)
  for (const patch of [
    { origin: 'http://localhost' },
    { executor: { mode: 'orca', address: 'unix:///tmp/a.sock' } },
    { identity: { profileDir: dir, credentialFile: key } },
    { token: 'no' },
  ]) {
    save(path, { ...cfg, ...patch })
    assert.throws(read)
  }
  save(path, cfg)
  save(policyFile, { ...policy, self: randomUUID() })
  assert.throws(s.policy, /IDENTITY/)
  save(host, { version: 1, runs: 0, sessions: 4 })
  assert.throws(read)
})
test('identity lock is exclusive across OS processes and released on close', (t) => {
  const { home } = sample(t)
  const lock = new HostQueue(home, 'only', { runs: 2, sessions: 4 })
  const probe = () =>
    spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
 import {HostQueue} from './src/service/queue.ts'
 new HostQueue(process.argv[1],'only',{runs:2,sessions:4}).close()
 `,
        home,
      ],
      { encoding: 'utf8' },
    )
  const busy = probe()
  assert.match(busy.stderr, /IDENTITY_BUSY/)
  lock.close()
  assert.equal(probe().status, 0)
})
test('service uses isolated persistent state, checks identity before reading, handles shutdown and stale health', async (t) => {
  const { read, raft, policy, login } = sample(t)
  const s = read()
  const signal = new AbortController()
  const room = policy.rooms[0]
  const task = randomUUID()
  raft.files.set(task, readFileSync('examples/request.yaml'))
  raft.queue.push({
    id: randomUUID(),
    channel: room.id,
    target: room.target,
    sender: room.senders[1],
    content: '@Racer run v1 repo=demo',
    timestamp: new Date().toISOString(),
    seq: 1,
    mentioned: true,
    direct: true,
    original: true,
    attachments: [task],
  })
  raft.wakes = async function* (signal) {
    yield 1
    if (!signal.aborted)
      await new Promise<void>((resolve) =>
        signal.addEventListener('abort', () => resolve(), { once: true }),
      )
  }
  assert.equal(healthy(s), false)
  const service = serve(s, signal.signal, raft)
  try {
    for (let i = 0; i < 100 && !healthy(s); i++) await delay(10)
    assert.equal(healthy(s), true)
    assert.equal(healthy(s, Date.now() + 100000), false)
    await assert.rejects(serve(s, signal.signal, raft), /IDENTITY_BUSY/)
    assert.equal(healthy(s), true)
    assert.equal(raft.posts.length, 2)
    assert.ok(raft.posts.every((p) => p.content.startsWith('Simulation Racer ')))
    assert.equal(readFileSync(join(s.state, 'health.json'), 'utf8').includes(login.apiKey), false)
  } finally {
    signal.abort()
    await service
  }
  assert.equal(healthy(s), false)
  raft.who.self = randomUUID()
  const pages = raft.pages.length
  await assert.rejects(serve(s, new AbortController().signal, raft), /IDENTITY/)
  assert.equal(raft.pages.length, pages)
  assert.equal(healthy(s), false)
})

test('service CLI offline check never logs secrets and a stopped member is unhealthy', (t) => {
  const { path, home, profile, login } = sample(t)
  // Give only the test subprocess a synthetic login home. The shipping CLI
  // obtains the home from the OS user database, never an override in YAML.
  const load =
    'data:text/javascript,' +
    encodeURIComponent(`
 import os from 'node:os'
 import {syncBuiltinESMExports} from 'node:module'
 const info=os.userInfo()
 os.userInfo=()=>({...info,homedir:${JSON.stringify(home)}})
 syncBuiltinESMExports()
 `)
  const cli = (action: string) =>
    spawnSync(process.execPath, ['--import', load, 'src/cli/service.ts', action, path], {
      encoding: 'utf8',
    })
  const result = cli('check')
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout.trim(), 'valid simulation')
  assert.equal(cli('health').status, 1)
  chmodSync(profile, 0o644)
  const invalid = cli('check')
  assert.equal(invalid.status, 1)
  assert.equal(invalid.stderr.trim(), 'INVALID_CREDENTIAL')
  assert.equal((invalid.stdout + invalid.stderr).includes(login.apiKey), false)
})
