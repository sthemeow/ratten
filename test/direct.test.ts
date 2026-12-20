import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { mkdirSync, writeFileSync, readFileSync, chmodSync, symlinkSync, cpSync } from 'node:fs'
import { fixture } from './fixture.ts'
import { Bridge } from '../src/raft/index.ts'
import { FakeRaft } from '../src/raft/fake.ts'
import { Engine } from '../src/engine/index.ts'
import { FakeExecutor } from '../src/executor/fake.ts'
import { yaml } from '../src/config/index.ts'
import { Direct, command, parseStream } from '../src/direct/cli.ts'
import { Remote } from '../src/direct/client.ts'
import { serveLane } from '../src/direct/protocol.ts'
import { connect, listen } from '../src/direct/ipc.ts'
import { pack, restore } from '../src/direct/files.ts'
import { args, loginFile } from '../src/direct/sandbox.ts'
import { prepare } from '../src/direct/pool.ts'

const alpha = { agent: 'claude', family: 'claude', model: 'alpha', effort: 'high' as const }
const beta = { agent: 'codex', family: 'openai', model: 'beta', effort: 'high' as const }
const cfg = {
  version: 1,
  actors: [alpha, beta],
  seats: [
    { name: 'first', agent: 'claude' },
    { name: 'second', agent: 'codex' },
  ],
  address: 'unix:///srv/racer/ipc/a.sock',
  reserveMiB: 2048,
  extraPerSeatMiB: 1024,
}
const uid = process.getuid!()

function transcript(agent: string, change?: (key: string, r: Record<string, unknown>) => void) {
  const native = randomUUID()
  const cli = new Direct(async (cmd) => {
    if ('check' in cmd) return { code: 0, stdout: '' }
    const r = { entries: [{}, { text: '{"verdict":"pass","findings":[]}' }] }
    change?.('agent read', r)
    return stream(agent, native, r.entries.at(-1)?.text ?? '')
  }, true)
  return { cli }
}
function stream(agent: string, native: string, text: string) {
  const rows =
    agent === 'claude'
      ? [
          { type: 'system', subtype: 'init', session_id: native },
          { type: 'assistant', session_id: native, message: { model: 'alpha' } },
          { type: 'result', subtype: 'success', is_error: false, session_id: native, result: text },
        ]
      : [
          { type: 'thread.started', thread_id: native },
          { type: 'turn.started' },
          { type: 'item.completed', item: { type: 'agent_message', text } },
          { type: 'turn.completed' },
        ]
  return { code: 0, stdout: rows.map((x) => JSON.stringify(x)).join('\n') }
}
test('direct structured output, native resume IDs, errors and reroute', async () => {
  for (const actor of [alpha, beta]) {
    const native = randomUUID()
    const raw = stream(actor.agent, native, 'answer')
    const r = parseStream(actor.agent, raw)
    assert.equal(r.text, 'answer')
    assert.throws(() => parseStream(actor.agent, raw, randomUUID()))
    assert.throws(() => parseStream(actor.agent, { ...raw, code: 1 }))
    assert.throws(() =>
      parseStream(actor.agent, { code: 0, stdout: raw.stdout.split('\n').slice(0, -1).join('\n') }),
    )
    const args = command(actor, true, native)
    assert.equal(args[args.indexOf(native) - 1], actor === alpha ? '--resume' : 'resume')
    assert.ok(!args.includes('--ephemeral'))
    if (actor === alpha)
      assert.throws(() =>
        parseStream(actor.agent, {
          ...raw,
          stdout: raw.stdout.replace('"is_error":false', '"is_error":true'),
        }),
      )
    else {
      const lines = raw.stdout.split('\n')
      lines.splice(
        2,
        0,
        JSON.stringify({
          type: 'item.completed',
          item: { type: 'error', message: 'model rerouted: beta -> beta2 (reason)' },
        }),
      )
      assert.equal(parseStream('codex', { code: 0, stdout: lines.join('\n') }).rerouted, 'beta2')
    }
  }
})
test('Unix IPC requires both peer UIDs, rejects unknown operations before launch', async (t) => {
  const { root } = fixture(t),
    path = join(root, 'ipc')
  let received = 0
  const server = await listen(path, uid, async (c) => {
    await c.receive()
    received++
    await c.send({ ok: true, value: 'hello' })
  })
  await assert.rejects(connect(path, uid + 1), /PEER_UID/)
  const good = await connect(path, uid)
  assert.equal(await good.rpc({ op: 'hello' }), 'hello')
  good.close()
  assert.equal(received, 1)
  server.close()
  const wrong = await listen(path + 'x', uid + 1, async () => {
    received++
  })
  const bad = await connect(path + 'x', uid)
  await assert.rejects(bad.rpc({ op: 'hello' }))
  bad.close()
  wrong.close()
  assert.equal(received, 1)
})
test('seat may not inherit auth or host filesystem and file transfer refuses escapes', (t) => {
  const { root } = fixture(t),
    slot = { name: 'a', agent: 'codex' as const }
  assert.throws(() => loginFile(root, slot))
  const dir = join(root, 'seats/a/.codex')
  mkdirSync(dir, { recursive: true })
  const file = join(dir, 'auth.json')
  writeFileSync(file, 'fixture', { mode: 0o600 })
  assert.equal(loginFile(root, slot), file)
  chmodSync(file, 0o644)
  assert.throws(() => loginFile(root, slot))
  const setup = args(slot, file, '/example', false, '/private')
  for (const flag of ['--unshare-pid', '--die-with-parent', '--clearenv'])
    assert.ok(setup.includes(flag))
  assert.equal(setup[setup.indexOf('/example') - 1], '--ro-bind')
  assert.ok(!setup.includes('/srv/racer/ipc'))
  for (const path of ['../x', 'a/../../x', '/x', '.git/hook', '.env', 'foo\\x'])
    assert.throws(() => restore(dir, [{ path, executable: false, data: '' }]))
  symlinkSync(file, join(dir, 'x'))
  assert.throws(() => pack(dir))
})
async function pair(
  t: TestContext,
  customize?: (seat: import('../src/direct/sandbox.ts').Sandbox, write: boolean, agent: string) => void,
) {
  const { root, source } = fixture(t),
    path = join(root, 'ipc'),
    config = join(root, 'config')
  cpSync('examples', config, { recursive: true })
  writeFileSync(join(config, 'models.yaml'), JSON.stringify({ models: { alpha, beta } }))
  const ops = new Set<string>()
  const reserve = (op: string) => {
    if (ops.has(op)) throw Error('REPLAY')
    ops.add(op)
  }
  const { pool } = await prepare(
    cfg,
    reserve,
    (slot, write, files) => {
      const { cli } = transcript(slot.agent)
      const seat: import('../src/direct/sandbox.ts').Sandbox = {
        cli,

        memory: () => 250,
        close: async (collect) => ({
          evidence: {
            session: seat.cli.identity().session,
            native: randomUUID(),
            source: slot.agent === 'claude' ? 'message.model' : 'turn_context.model',
            actual: slot.agent === 'claude' ? 'alpha' : 'beta',
            changed: false,
            observations: 1,
          },
          files:
            collect && write
              ? [...(files as []), { path: 'answer.txt', data: 'NDIK', executable: false }]
              : [],
        }),
      }
      customize?.(seat, write, slot.agent)
      return seat
    },
    () => 4096,
  )
  assert.equal(pool.info.capacity, 1)
  const errors: unknown[] = []
  const server = await listen(path, uid, async (c, s) => {
    try {
      await serveLane(pool, c, s)
    } catch (e) {
      errors.push(e)
      throw e
    }
  })
  t.after(() => {
    server.close()
  })
  const remote = await Remote.open(path, uid)
  const engine = new Engine(join(root, 'engine'), remote)
  t.after(() => engine.close())
  return { root, path, engine, source, config, pool, ops, errors }
}
test('real socket and full pilot lifecycle: quiescent snapshot, evidence gate, CLI model records and human pick', async (t) => {
  const { root, path, engine, source, config, ops, errors } = await pair(t)
  const identity = { self: randomUUID(), server: randomUUID(), handle: 'Racer' }
  const raft = new FakeRaft(identity)
  const id = randomUUID(),
    sender = { id: randomUUID(), type: 'human' }
  const policy = {
    ...identity,
    channelsEnabled: true,
    rooms: [{ id, target: '#test', pickers: [sender.id], senders: [sender], repositories: ['demo'] }],
    repositories: { demo: { repo: source, config } },
  }
  const bridge = new Bridge({ engine, raft, policy: () => policy, file: join(root, 'journal.db') })
  t.after(() => bridge.close())
  const task = randomUUID()
  raft.files.set(task, readFileSync('examples/request.yaml'))
  let seq = 0
  async function send(content: string, attachments: string[] = []) {
    raft.queue.push({
      id: randomUUID(),
      channel: id,
      target: '#test',
      sender,
      content: '@Racer ' + content,
      seq: ++seq,
      attachments,
      mentioned: true,
      direct: true,
      original: true,
      timestamp: new Date().toISOString(),
    })
    await bridge.sync()
    return raft.posts.at(-1)!.content
  }
  const rid = (await send('run v1 repo=demo', [task])).split(' ')[1]
  assert.deepEqual(errors, [])
  assert.equal(ops.size, 4)
  assert.equal(engine.status(rid).eligible, 2)
  assert.match(engine.report(rid), /actual=alpha source=message.model/)
  assert.match(engine.report(rid), /actual=beta source=turn_context.model/)
  const choice = ' run=' + rid + ' candidate=1'
  assert.equal(await send('export' + choice), 'Racer rejected')
  assert.match(await send('pick' + choice), / selected$/)
  assert.match(await send('export' + choice), / exported$/)
  assert.match(Buffer.from(raft.uploads.at(-1)!.file.bytes).toString(), /answer.txt/)
  const evil = await connect(path, uid)
  await assert.rejects(evil.rpc({ op: 'shell', args: ['untrusted'] }))
  evil.close()
  assert.equal(ops.size, 4)
})
test('stop timeout keeps stop_pending without releasing evidence', async (t) => {
  const { source, root } = fixture(t)
  const exec = Object.assign(new FakeExecutor(), {
    stopMs: 20,
    stop: async () => new Promise<void>(() => {}),
  })
  const e = new Engine(join(root, 'e'), exec)
  t.after(() => e.close())
  const id = e.start({
    key: '1',
    repo: source,
    principal: 'test',
    config: 'examples',
    request: yaml(readFileSync('examples/request.yaml', 'utf8')),
  })
  assert.equal((await e.run(id)).status, 'stop_pending')
  assert.equal(e.status(id).eligible, 0)
})
test('measured peak reserves headroom and pending launch waits for both seat release and memory', async () => {
  let mem = 5000
  const { pool, per } = await prepare(
    cfg,
    () => {},
    (slot) => ({
      cli: transcript(slot.agent).cli,

      memory: () => (slot.agent === 'codex' ? 390 : 200),
      close: async () => ({ files: [] }),
    }),
    () => mem,
  )
  assert.equal(per, 1414)
  assert.equal(pool.info.capacity, 2)
  const ac = new AbortController()
  const first = await pool.open(alpha, true, [], ac.signal)
  mem = 2500
  let acquired = false
  const second = pool.open(alpha, true, [], ac.signal).then((s) => {
    acquired = true
    return s
  })
  await first.close(false)
  await new Promise((r) => setTimeout(r, 550))
  assert.equal(acquired, false)
  mem = 5000
  await (await second).close(false)
  assert.equal(acquired, true)
})
test('same-role changes to the frozen grant and duplicate dispatches are refused before a new launch', async (t) => {
  const { engine, path, source, config, ops } = await pair(t)
  const request = yaml(readFileSync('examples/request.yaml', 'utf8'))
  const { plan, plan_sha256 } = engine.preview({ repo: source, config, request })
  const grant = { plan, hash: plan_sha256, run: randomUUID(), step: 'X.write', epoch: 1, patch: null }
  const call = async (data: unknown) => {
    const wire = await connect(path, uid)
    try {
      return await wire.rpc({ op: 'launch', files: [], grant: data })
    } finally {
      wire.close()
    }
  }
  await assert.rejects(
    call({ ...grant, plan: { ...plan, prompts: { ...plan.prompts, write: 'other' } } }),
  )
  assert.equal(ops.size, 0)
  await call(grant)
  await assert.rejects(call({ ...grant, epoch: 2 }))
  assert.equal(ops.size, 1)
})

test('confirmed rejection releases both queue and seat, keeps diagnostics and permits the next run', async (t) => {
  let fault = ''
  const { engine, source, config, errors } = await pair(t, (seat, write) => {
    if (!write) return
    const mode = fault
    if (mode === 'NO_QUOTA' || mode === 'LOGIN_REQUIRED') {
      seat.cli.check = async () => {
        if (mode === 'LOGIN_REQUIRED') throw Error('LOGIN_REQUIRED')
        return { session: 100, week: null }
      }
      seat.close = async () => ({ error: 'WORKER_FAILED' })
    }
    if (mode === 'BAD_FILE' || mode === 'BAD_PATH') seat.close = async () => ({ error: mode })
    if (mode === 'LAUNCH_FAILED')
      seat.cli.launch = async () => {
        throw Error('ignored')
      }
    if (mode === 'FINAL_MISSING')
      seat.cli.read = async () => {
        throw new (await import('../src/direct/cli.ts')).MissingFinal()
      }
  })
  const request = {
    ...(yaml(readFileSync('examples/request.yaml', 'utf8')) as object),
    workflow: 'solo',
  }
  for (const mode of [
    'BAD_FILE',
    'BAD_PATH',
    'NO_QUOTA',
    'LOGIN_REQUIRED',
    'LAUNCH_FAILED',
    'FINAL_MISSING',
  ]) {
    fault = mode
    const id = engine.start({ key: mode, principal: 'pilot', repo: source, config, request })
    const result = await engine.run(id)
    assert.equal(result.status, 'complete', mode)
    assert.equal(result.unconfirmed_stops, 0, mode)
    const candidate = result.candidates[0]
    assert.equal(candidate.status, 'failed')
    assert.equal(candidate.reason, mode.toLowerCase())
    assert.throws(() => engine.patch(id, 1), /NOT_ELIGIBLE/)
  }
  assert.deepEqual(errors, [])
})

test('unconfirmed stop never frees capacity on the arena or the controller', async (t) => {
  const { engine, source, config, pool } = await pair(t, (seat, write) => {
    if (write)
      seat.close = async () => {
        throw Error('STOP_UNKNOWN')
      }
  })
  const request = {
    ...(yaml(readFileSync('examples/request.yaml', 'utf8')) as object),
    workflow: 'solo',
  }
  const id = engine.start({ key: 'timeout', principal: 'pilot', repo: source, config, request })
  const result = await engine.run(id)
  assert.equal(result.status, 'stop_pending')
  assert.equal(result.unconfirmed_stops, 1)
  const ac = new AbortController()
  const other = pool.open(alpha, true, [], ac.signal)
  setTimeout(() => ac.abort(), 50)
  await assert.rejects(other, /abort/i)
})

for (const selection of ['manual', 'auto'])
  test('private agent owner has exclusive export in ' + selection + ' mode', async (t) => {
    const { engine, source, config, root } = await pair(t)
    const identity = { self: randomUUID(), server: randomUUID(), handle: 'Racer' }
    const raft = new FakeRaft(identity)
    const wf = join(config, 'workflows/solo.yaml')
    writeFileSync(wf, readFileSync(wf, 'utf8') + '\nselection: ' + selection + '\n')
    const human = randomUUID()
    const dm = (target: string, id: string, type = 'human') => ({
      id: randomUUID(),
      target: 'dm:@' + target,
      senders: [{ type, id }],
      pickers: [type === 'agent' ? human : id],
      repositories: ['demo'],
    })
    const agent = dm('Helper', randomUUID(), 'agent'),
      owner = dm('Owner', human),
      other = dm('Other', randomUUID())
    const policy = {
      ...identity,
      rooms: [agent, owner, other],
      repositories: { demo: { repo: source, config } },
    }
    const bridge = new Bridge({ engine, raft, policy: () => policy, file: join(root, 'pilot-dm.db') })
    t.after(() => bridge.close())
    let seq = 0
    async function send(peer: typeof agent, content: string, file?: string) {
      raft.queue.push({
        id: randomUUID(),
        sender: peer.senders[0],
        channel: peer.id,
        target: peer.target,
        seq: ++seq,
        timestamp: new Date().toISOString(),
        original: true,
        direct: true,
        mentioned: false,
        content,
        attachments: file ? [file] : [],
      })
      const n = raft.posts.length
      await bridge.sync()
      return raft.posts.slice(n)
    }
    const task = randomUUID()
    raft.files.set(
      task,
      Buffer.from(readFileSync('examples/request.yaml', 'utf8').replace('race', 'solo')),
    )
    const [plan] = await send(agent, 'plan v1 repo=demo', task)
    const [accepted, a, b] = await send(agent, plan.content.replace('Racer ', 'run v1 '))
    assert.equal(a.channel, agent.id)
    assert.equal(b.channel, owner.id)
    assert.match(b.content, /eligible=1/)
    assert.equal(b.content.includes('auto_selected=1'), selection === 'auto')
    assert.match(Buffer.from(raft.files.get(b.attachment!)!).toString(), /source=turn_context.model/)
    const choice = ' run=' + accepted.content.split(' ')[1] + ' candidate=1'
    for (const outsider of [agent, other]) {
      assert.deepEqual(await send(outsider, 'pick' + choice), [])
      assert.deepEqual(await send(outsider, 'export' + choice), [])
    }
    assert.deepEqual(await send(owner, 'pick' + choice + ' confirm=' + randomUUID()), [])
    if (selection === 'manual') {
      assert.equal((await send(owner, 'export' + choice))[0].content, 'Racer rejected')
      assert.match((await send(owner, 'pick' + choice))[0].content, / selected$/)
    }
    assert.deepEqual(await send(agent, 'export' + choice), [])
    const [exported] = await send(owner, 'export' + choice)
    assert.equal(exported.channel, owner.id)
    assert.match(exported.content, / exported$/)
    assert.equal(raft.uploads.filter((u) => u.file.name === 'candidate.patch').length, 1)
    assert.equal(raft.uploads.at(-1)?.channel, owner.id)
  })

test('a missing, unrelated, changed or mismatched model excludes the lane without losing stop confirmation', async (t) => {
  let fault = ''
  const { engine, config, source } = await pair(t, (seat, write, agent) => {
    const close = seat.close
    seat.close = async (collect) => {
      const result = await close(collect)
      if (!result.error && result.evidence && !write && agent === 'codex') {
        if (fault === 'unbound') result.evidence.session = randomUUID()
        if (fault === 'mismatch') result.evidence.actual = 'other'
        if (fault === 'switched') result.evidence.source = 'model/rerouted'
        if (fault === 'missing') delete result.evidence
      }
      return result
    }
  })
  const request = yaml(readFileSync('examples/request.yaml', 'utf8'))
  for (fault of ['missing', 'unbound', 'mismatch', 'switched']) {
    const id = engine.start({ key: fault, principal: 'pilot', repo: source, config, request })
    const r = await engine.run(id)
    assert.equal(r.unconfirmed_stops, 0)
    assert.equal(r.eligible, 1)
    assert.equal(r.candidates[0].reason, 'model_' + (fault === 'unbound' ? 'missing' : fault))
    assert.throws(() => engine.patch(id, 1), /NOT_ELIGIBLE/)
    assert.ok(engine.patch(id, 2).length)
  }
})

test('auto selection freezes with the workflow, prefers fewer findings, and rechecks the receipt at export', async (t) => {
  const { engine, root, source, config } = await pair(t, (seat, write, agent) => {
    if (!write && agent === 'codex')
      seat.cli = transcript(agent, (key, r) => {
        if (key === 'agent read') {
          const messages = r.entries as { text: string }[]
          messages[1].text = JSON.stringify({
            verdict: 'pass',
            findings: [
              { severity: 'minor', path: 'answer.txt', line: 1, reason: 'style', reproduce: 'inspect' },
            ],
          })
        }
      }).cli
  })
  const request = yaml(readFileSync('examples/request.yaml', 'utf8'))
  const input = { key: 'auto', principal: 'pilot', repo: source, config, request }
  const file = join(config, 'workflows/race.yaml')
  const before = engine.preview(input)
  const original = readFileSync(file, 'utf8')
  writeFileSync(file, original + '\nselection: auto\n')
  assert.notEqual(before.plan_sha256, engine.preview(input).plan_sha256)
  const id = engine.start(input)
  writeFileSync(file, original)
  const r = await engine.run(id)
  assert.equal(r.eligible, 2)
  assert.equal(r.automatic, 2)
  assert.ok(engine.patch(id, 2).length)
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(join(root, 'engine/racer.db'))
  try {
    db.exec(
      "DELETE FROM receipt WHERE operation='model.evidence' AND epoch IN (SELECT epoch FROM attempt WHERE step='Y.write')",
    )
  } finally {
    db.close()
  }
  assert.throws(() => engine.patch(id, 2), /mismatch/)
  assert.equal(engine.status(id).eligible, 1)
})

test('bad writer model and exhausted CLI quota stop before tests and review, releasing the reservation', async (t) => {
  let quota = false
  const { engine, source, config, ops } = await pair(t, (seat, write) => {
    if (!write) return
    if (quota)
      seat.cli = new Direct(
        async (req) =>
          'check' in req
            ? { code: 0, stdout: '' }
            : { code: 1, stdout: '{"type":"assistant","error":"rate_limit"}' },
        true,
      )
    else {
      const close = seat.close
      seat.close = async (collect) => {
        const r = await close(collect)
        if (!r.error && r.evidence) r.evidence.actual = 'incorrect'
        return r
      }
    }
  })
  for (const code of ['model_mismatch', 'no_quota']) {
    quota = code === 'no_quota'
    const request = {
      ...(yaml(readFileSync('examples/request.yaml', 'utf8')) as object),
      workflow: 'solo',
    }
    const id = engine.start({ key: code, principal: 'pilot', repo: source, config, request })
    const r = await engine.run(id)
    assert.equal(r.unconfirmed_stops, 0)
    assert.equal(r.candidates[0].reason, code)
    assert.equal(r.candidates[0].tests + r.candidates[0].reviews, 0)
    assert.match(engine.report(id), /额度未知/)
  }
  assert.equal(ops.size, 2)
})
test('repair commands resume the exact native session and reject a different completion', async () => {
  for (const actor of [alpha, beta]) {
    let count = 0
    const native = randomUUID()
    const cli = new Direct(async (req) => {
      if ('check' in req) return { code: 0, stdout: '' }
      if (count++) assert.ok(req.args.includes(native))
      return stream(actor.agent, count === 3 ? randomUUID() : native, 'ok')
    }, false)
    await cli.check(actor.agent, [actor.model])
    await cli.launch(actor)
    for (let i = 0; i < 3; i++) {
      const receipt = await cli.send('test')
      assert.equal((await cli.wait(receipt)).outcome, i === 2 ? 'failure' : 'success')
      if (i !== 2) await cli.read(receipt)
    }
  }
})
