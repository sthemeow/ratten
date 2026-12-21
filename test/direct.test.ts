import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { mkdirSync, writeFileSync, readFileSync, chmodSync, symlinkSync, cpSync } from 'node:fs'
import { fixture } from './fixture.ts'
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
  address: 'unix:///srv/ratten/ipc/a.sock',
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
  assert.ok(!setup.includes('/srv/ratten/ipc'))
  for (const path of [
    'src/.Claude/config',
    '.codex/config.toml',
    'lib/.mcp.json',
    '../x',
    'a/../../x',
    '/x',
    '.git/hook',
    '.env',
    'foo\\x',
  ])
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
test('real socket and full pilot lifecycle: quiescent snapshot, evidence gate, CLI model records and export', async (t) => {
  const { path, engine, source, config, ops, errors } = await pair(t)
  const rid = engine.start({
    key: randomUUID(),
    principal: 'pilot',
    repo: source,
    config,
    request: yaml(readFileSync('examples/request.yaml', 'utf8')),
  })
  await engine.run(rid)
  assert.deepEqual(errors, [])
  assert.equal(ops.size, 4)
  assert.equal(engine.status(rid).eligible, 2)
  assert.match(engine.report(rid), /actual=alpha source=message.model/)
  assert.match(engine.report(rid), /actual=beta source=turn_context.model/)
  assert.match(engine.patch(rid, 1).toString(), /answer.txt/)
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
  assert.deepEqual(
    await call({ ...grant, plan: { ...plan, prompts: { ...plan.prompts, write: 'other' } } }),
    {
      run: grant.run,
      step: grant.step,
      epoch: grant.epoch,
      stopped: true,
      started: false,
      error: 'BAD_GRANT',
    },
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
  const db = new DatabaseSync(join(root, 'engine/ratten.db'))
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
test('cancelling before a seat is available gets a positive idle ack and the next run proceeds', async (t) => {
  const { engine, source, config, pool, ops, errors } = await pair(t)
  const ac = new AbortController()
  const occupied = await pool.open(alpha, true, [], ac.signal)
  const input = {
    principal: 'pilot',
    repo: source,
    config,
    request: { ...(yaml(readFileSync('examples/request.yaml', 'utf8')) as object), workflow: 'solo' },
  }
  const id = engine.start({ ...input, key: 'busy' })
  await engine.tick(id, 1)
  const tick = engine.tick(id, 1)
  for (let n = 0; n < 200 && !ops.size; n++) await new Promise((r) => setTimeout(r, 10))
  assert.equal(ops.size, 1)
  engine.cancel(id)
  await tick
  assert.equal(engine.status(id).status, 'cancelled')
  assert.equal(engine.status(id).unconfirmed_stops, 0)
  await occupied.close(false)
  const next = engine.start({ ...input, key: 'next' })
  assert.equal((await engine.run(next)).eligible, 1)
  assert.deepEqual(errors, [])
})
test('a 100 KB diff is passed separately from the prompt, refusal before launch leaves no reservation', async (t) => {
  let prompt = '',
    diff = ''
  const { engine, config, source, pool, errors } = await pair(t, (seat, write) => {
    if (write) {
      const close = seat.close
      seat.close = async (c) => {
        const r = await close(c)
        if (c && r.files)
          r.files.push({
            path: 'doc.md',
            data: Buffer.from('note\n'.repeat(20000)).toString('base64'),
            executable: false,
          })
        return r
      }
    } else {
      const send = seat.cli.send.bind(seat.cli)
      seat.cli.send = async (msg) => {
        prompt = msg
        return send(msg)
      }
    }
  })
  const open = pool.open
  pool.open = (...args) => {
    if (args[4]) diff = args[4].toString()
    return open(...args)
  }
  const input = {
    principal: 'pilot',
    repo: source,
    config,
    request: { ...(yaml(readFileSync('examples/request.yaml', 'utf8')) as object), workflow: 'solo' },
  }
  const id = engine.start({ ...input, key: 'large' })
  assert.equal((await engine.run(id)).eligible, 1)
  assert.ok(diff.length > 100000 && prompt.length < 2000)
  assert.equal(JSON.parse(prompt).patch, '/work/.ratten/review.patch')
  writeFileSync(join(config, 'templates/write.md'), 'a'.repeat(120000))
  const fail = await engine.run(engine.start({ ...input, key: 'limit' }))
  assert.equal(fail.unconfirmed_stops, 0)
  assert.equal(fail.candidates[0].reason, 'prompt_limit')
  assert.deepEqual(errors, [])
})

import { DatabaseSync } from 'node:sqlite'
import { execFileSync } from 'node:child_process'
import { reportedUsage } from '../src/direct/cli.ts'
import { stderr } from '../src/executor/usage.ts'
test('pilot defaults isolate CLI settings, freeze output limits and reject repository customizations', async (t) => {
  const { engine, source, config } = await pair(t)
  const req = { repo: source, config, request: yaml(readFileSync('examples/request.yaml', 'utf8')) }
  const before = engine.preview(req)
  assert.equal(before.plan.workflow.limits.runMs, 2700000)
  assert.equal(before.plan.workflow.limits.stepMs, 600000)
  assert.equal(before.plan.workflow.tools.codexSandbox, 'outer')
  assert.equal(before.plan.workflow.selection, 'manual')
  for (const write of [true, false]) {
    assert.ok(command(alpha, write).includes('--safe-mode'))
    for (const flag of ['--ignore-rules', '--ignore-user-config', 'danger-full-access'])
      assert.ok(command(beta, write).includes(flag))
  }
  const path = join(config, 'workflows/race.yaml'),
    original = readFileSync(path, 'utf8')
  writeFileSync(path, original + '\ntools: {stdoutBytes: 65536}\n')
  assert.notEqual(engine.preview(req).plan_sha256, before.plan_sha256)
  writeFileSync(path, original + '\ntools: {stdoutBytes: 1}\n')
  assert.throws(() => engine.preview(req))
  writeFileSync(path, original)
  writeFileSync(join(source, '.mcp.json'), '{}')
  const { git } = await import('../src/seal/index.ts')
  git(source, ['add', '.mcp.json'])
  git(source, ['commit', '-qm', 'customizations'])
  const r = await engine.run(engine.start({ ...req, key: 'deny', principal: 'pilot' }))
  assert.equal(r.candidates[0].reason, 'baseline_failed')
})
test('numeric turn usage is bound to the native invocation and stderr stays private', async (t) => {
  const native = randomUUID()
  const before = stream('claude', native, 'hello').stdout
  assert.equal(reportedUsage('claude', before, randomUUID()), undefined)
  const diagnostic = execFileSync('/usr/bin/python3', [
    '-I',
    '-S',
    '-B',
    '-c',
    "import runpy;print(runpy.run_path('src/direct/worker.py')['redact'](b'401 '+b'X'*18000+b' 403 unknown option --abc Authorization: Bearer secret'))",
  ])
    .toString()
    .trim()
  assert.equal(stderr.parse(diagnostic), '403 unknown option [redacted]')
  assert.throws(() => stderr.parse('raw error'))
  let bad = false
  const { root, engine, config, source } = await pair(t, (seat, write, agent) => {
    seat.cli = new Direct(async (cmd) => {
      if ('check' in cmd) return { code: 0, stdout: '' }
      assert.equal(cmd.stdoutBytes, 16777216)
      const raw = stream(agent, randomUUID(), '{"verdict":"pass","findings":[]}')
      const events = raw.stdout.split('\n')
      const end = JSON.parse(events.pop()!)
      end.usage = write
        ? {
            input_tokens: 19,
            output_tokens: 8,
            cache_creation_input_tokens: 3,
            cache_read_input_tokens: 4,
          }
        : { input_tokens: 33, cached_input_tokens: 9, reasoning_output_tokens: 12, output_tokens: 17 }
      if (write) end.total_cost_usd = 0.125
      return {
        code: bad ? 7 : 0,
        stdout: [...events, JSON.stringify(end)].join('\n'),
        stderr: diagnostic,
      }
    }, write)
  })
  const start = (key: string) =>
    engine.start({
      principal: 'pilot',
      key,
      config,
      repo: source,
      request: { ...(yaml(readFileSync('examples/request.yaml', 'utf8')) as object), workflow: 'solo' },
    })
  const id = start('ok')
  assert.equal((await engine.run(id)).eligible, 1)
  const report = engine.report(id)
  for (const detail of [
    'input=19',
    'cacheWrite=3',
    'cached=4',
    'usd=0.125',
    'reasoning=12',
    'input=33',
    'output=17',
    'cached=9',
    'usd=unknown',
  ])
    assert.ok(report.includes(detail), detail)
  bad = true
  const failed = start('failed')
  assert.equal((await engine.run(failed)).unconfirmed_stops, 0)
  assert.match(engine.report(failed), /usd=0.125/)
  assert.doesNotMatch(report + engine.report(failed), /unknown option|redacted/)
  const db = new DatabaseSync(join(root, 'engine/ratten.db'))
  const exit = db
    .prepare("select payload from receipt where operation='cli.exit' order by seq desc limit 1")
    .get()
  assert.deepEqual(JSON.parse(String(exit?.payload)), { code: 7, stderr: diagnostic, turn: 0 })
  db.close()
})

import { subscription, prepareHistory } from '../src/direct/sandbox.ts'
import { renameSync, rmSync } from 'node:fs'
import { probeLogin } from '../src/direct/pool.ts'
test('each seat alone owns a writable login directory and transient session mounts', (t) => {
  const { root } = fixture(t)
  for (const agent of ['claude', 'codex'] as const) {
    const slot = { name: agent, agent }
    const conf = '.' + agent
    const dir = join(root, 'seats', agent, conf)
    const path = join(dir, agent === 'claude' ? '.credentials.json' : 'auth.json')
    const history = join(root, 'empty-' + agent)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    writeFileSync(path, '{}', { mode: 0o600 })
    assert.throws(() => subscription(root, slot), /LOGIN_REQUIRED/)
    writeFileSync(
      path,
      JSON.stringify(
        agent === 'claude'
          ? { claudeAiOauth: { accessToken: 'fixture' } }
          : { tokens: { access_token: 'fixture' } },
      ),
    )
    const login = subscription(root, slot)
    prepareHistory(slot, login, history)
    const options = args(slot, login, '/sample', false, history)
    assert.equal(options[options.indexOf(dir) - 1], '--bind')
    assert.ok(!options.includes(path))
    const log = agent === 'codex' ? 'sessions' : 'projects'
    const index = options.indexOf(join(history, conf, log))
    assert.ok(index > options.indexOf(dir))
    assert.equal(options[index + 1], '/home/seat/' + conf + '/' + log)
    writeFileSync(path + '.new', readFileSync(path), { mode: 0o600 })
    renameSync(path + '.new', path)
    assert.equal(subscription(root, slot), path)
    rmSync(join(dir, log), { recursive: true })
    symlinkSync(history, join(dir, log))
    assert.throws(() => prepareHistory(slot, login, history + '-next'), /LOGIN_REQUIRED/)
  }
})
test('only explicit online check sends one fixed request per seat and validates attached model evidence', async () => {
  let calls = 0,
    closed = 0,
    mode = 'ok'
  const run = (online: boolean) =>
    prepare(
      cfg,
      () => {},
      (slot, write, files) => {
        assert.equal(write, false)
        assert.deepEqual(files, [])
        const cli = new Direct(async (command) => {
          if ('check' in command) return { code: 0, stdout: '' }
          calls++
          assert.equal(command.prompt, 'Reply with OK only. Do not use tools or inspect files.')
          if (mode === 'quota') return { code: 1, stdout: 'rate limit' }
          if (mode === 'expired') return { code: 1, stdout: '' }
          return stream(slot.agent, randomUUID(), 'OK')
        }, false)
        const claude = slot.agent === 'claude'
        return {
          cli,
          memory: () => 200,
          close: async () => {
            closed++
            return {
              files: [],
              evidence: {
                session: cli.identity().session,
                native: randomUUID(),
                source: claude ? 'message.model' : 'turn_context.model',
                actual: mode === 'mismatch' ? 'other' : claude ? 'alpha' : 'beta',
                changed: false,
                observations: 1,
              },
            }
          },
        }
      },
      () => 5000,
      online,
    )
  await run(false)
  assert.equal(calls, 0)
  assert.equal((await run(true)).report[1].login, 'online')
  assert.equal(calls, 2)
  for (const [failure, expected] of [
    ['expired', /PROBE_FAILED/],
    ['quota', /NO_QUOTA/],
    ['mismatch', /PROBE_MODEL_MISMATCH/],
  ] as const) {
    mode = failure
    await assert.rejects(run(true), expected)
  }
  assert.equal(closed, 7)
  const slow = new Direct(
    async (cmd) => ('check' in cmd ? { code: 0, stdout: '' } : new Promise(() => {})),
    false,
  )
  await slow.check('claude', ['alpha'])
  await assert.rejects(probeLogin(slow, alpha, 20), /PROBE_TIMEOUT/)
})
test('cancel during a live CLI wait still acknowledges shutdown and frees the seat', async (t) => {
  let abort = true
  const started = Promise.withResolvers<void>()
  const { engine, config, source, errors } = await pair(t, (seat, write) => {
    if (abort && write)
      seat.cli = new Direct(async (cmd) => {
        if ('check' in cmd) return { code: 0, stdout: '' }
        started.resolve()
        return new Promise(() => {})
      }, true)
  })
  const start = (key: string) =>
    engine.start({
      principal: 'pilot',
      key,
      config,
      repo: source,
      request: { ...(yaml(readFileSync('examples/request.yaml', 'utf8')) as object), workflow: 'solo' },
    })
  const id = start('cancel')
  const done = engine.run(id)
  await started.promise
  engine.cancel(id)
  await done
  assert.equal(engine.status(id).unconfirmed_stops, 0)
  assert.equal(engine.status(id).status, 'cancelled')
  abort = false
  assert.equal((await engine.run(start('again'))).eligible, 1)
  assert.deepEqual(errors, [])
})
