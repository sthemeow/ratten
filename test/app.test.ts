import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, cpSync, writeFileSync, appendFileSync, chmodSync } from 'node:fs'
import { randomUUID, createHash } from 'node:crypto'
import { join } from 'node:path'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import { socketPath, listen } from '../src/direct/ipc.ts'
import { arena } from '../src/direct/pool.ts'
import { yaml } from '../src/config/index.ts'
import { readFileSync } from 'node:fs'
import { execution, healthy, preflight, serve } from '../src/service/index.ts'
import { DatabaseSync } from 'node:sqlite'
import { canonical, sha } from '../src/plan/index.ts'
import { git, resolveBase } from '../src/seal/index.ts'
import { fixture } from './fixture.ts'
import { settings, credential } from '../src/service/config.ts'
import { HostQueue } from '../src/service/queue.ts'
import { Engine } from '../src/engine/index.ts'
import { FakeExecutor } from '../src/executor/fake.ts'
import { Jobs, type Actor } from '../src/app/jobs.ts'
import { Auth } from '../src/app/auth.ts'
import { http } from '../src/app/http.ts'

const human: Actor = { type: 'human', sub: randomUUID() },
  agent: Actor = { type: 'agent', sub: randomUUID() },
  other: Actor = { type: 'human', sub: randomUUID() }
const task = { title: 'Test 42', objective: 'write answer.txt', acceptance: ['42'] }
const body = { pipeline: 'race', repo: 'fixture', task }
function setup(t: TestContext, auto = false, slots = 1) {
  const { root, source } = fixture(t)
  const dir = join(root, '.config/ratten'),
    config = join(root, 'examples')
  mkdirSync(dir, { recursive: true })
  cpSync('examples', config, { recursive: true })
  if (auto) appendFileSync(join(config, 'workflows/race.yaml'), '\nselection: auto\n')
  const secretFile = join(root, 'secret'),
    file = join(root, 'service.yaml')
  const raw = {
    version: 1,
    origin: 'https://app.example',
    issuer: 'https://raft.example',
    server: randomUUID(),
    clientId: 'ratten',
    eventServerSlug: 'demo',
    port: 17776,
    secretFile,
    agents: { [agent.sub]: human.sub },
    repos: { fixture: source },
    pipelines: {
      race: {
        config,
        workflow: 'race',
        owners: [human.sub, other.sub],
        agents: [agent.sub],
      },
      solo: { repos: ['fixture'], config, workflow: 'solo', owners: [human.sub] },
    },
    executor: { mode: 'simulation' },
  }
  writeFileSync(secretFile, 'test-only', { mode: 0o600 })
  writeFileSync(file, JSON.stringify(raw), { mode: 0o600 })
  writeFileSync(join(dir, 'host.yaml'), JSON.stringify({ version: 1, runs: slots, sessions: slots }), {
    mode: 0o600,
  })
  const s = settings(file, root),
    cfg = s.cfg,
    executor = new FakeExecutor()
  function open() {
    const queue = new HostQueue(root, s.owner, s.limits)
    const engine = new Engine(root, executor)
    const jobs = new Jobs(root, cfg, engine, queue)
    return {
      jobs,
      queue,
      engine,
      async close() {
        await jobs.close()
        engine.close()
        queue.close()
      },
    }
  }
  let app = open()
  t.after(() => app.close())
  function preview(actor: Actor = agent) {
    const p = app.jobs.invoke(actor, 'preview', body)
    if (!('preview' in p)) throw Error()
    return { preview: p.preview, expected: p.plan_sha256 }
  }
  function run(actor: Actor = agent, input = preview(actor)) {
    const r = app.jobs.invoke(actor, 'run', input)
    if (!('run' in r)) throw Error()
    return r
  }
  async function drain() {
    for (let i = 0; i < 20; i++) {
      app.jobs.pump()
      await app.jobs.idle()
      if (!app.queue.occupied().length) return
    }
    assert.fail('stalled')
  }
  return {
    root,
    file,
    raw,
    config,
    secretFile,
    s,
    cfg,
    executor,
    preview,
    run,
    drain,
    get app() {
      return app
    },
    async restart() {
      await app.close()
      app = open()
    },
  }
}
test('actor, owner, pipeline, digest and expiry are bound at preview; one start survives restart', async (t) => {
  const x = setup(t)
  const p = x.preview(),
    j = x.app.jobs
  assert.throws(() => x.run(human, p), /INVALID_PREVIEW/)
  assert.throws(() => x.run(agent, { ...p, expected: '0'.repeat(64) }), /INVALID_PREVIEW/)
  assert.throws(() => j.invoke(agent, 'preview', { ...body, pipeline: 'solo' }), /FORBIDDEN/)
  assert.throws(() => j.invoke(agent, 'preview', { ...body, owner: agent.sub }))
  assert.throws(() => j.invoke(agent, 'run', { ...p, task }))
  const db = new DatabaseSync(join(x.root, 'app.db'))
  db.prepare('UPDATE previews SET expires=0 WHERE id=?').run(p.preview)
  db.close()
  assert.throws(() => x.run(agent, p), /EXPIRED/)
  const old = x.preview()
  appendFileSync(join(x.config, 'workflows/race.yaml'), '\ntools: {claudeWriter: [Read, Edit]}\n')
  assert.throws(() => x.run(agent, old), /PLAN_CHANGED/)
  const fresh = x.preview()
  const r = x.run(agent, fresh)
  await x.restart()
  assert.equal(x.run(agent, fresh).run, r.run)
  assert.equal(x.app.jobs.history(human).runs.length, 1)
  assert.equal(x.app.jobs.history(other).runs.length, 0)
  x.cfg.agents[agent.sub] = other.sub
  for (const a of [human, other, agent])
    assert.throws(() => x.app.jobs.invoke(a, 'status', { run: r.run }), /FORBIDDEN/)
  x.app.jobs.pump()
  await x.app.jobs.idle()
  assert.equal(x.app.engine.status(r.run).outcome, 'cancelled')
  assert.equal(x.executor.calls.length, 0)
})
for (const auto of [true, false])
  test(
    'agent-owned task, immutable ' +
      (auto ? 'automatic' : 'manual') +
      ' selection, owner-only revalidated patch',
    async (t) => {
      const x = setup(t, auto)
      const { run } = x.run(),
        choice = { run, candidate: 1 }
      await x.drain()
      const j = x.app.jobs
      for (const actor of [agent, other]) {
        assert.throws(() => j.pick(actor, choice), /FORBIDDEN/)
        assert.throws(() => j.export(actor, { run }), /FORBIDDEN/)
      }
      assert.throws(() => j.invoke(other, 'report', { run }), /FORBIDDEN/)
      const r = j.invoke(agent, 'report', { run })
      if (!('text' in r)) throw Error()
      assert.match(String(r.text), /eligible=2/)
      if (!auto) assert.throws(() => j.export(human, { run }), /NO_SELECTION/)
      assert.equal(j.pick(human, choice).selected, 1)
      await x.restart()
      assert.throws(() => x.app.jobs.pick(human, { run, candidate: 2 }), /CHOICE_LOCKED/)
      assert.match(x.app.jobs.export(human, { run }).toString(), /answer.txt/)
      const db = new DatabaseSync(join(x.root, 'app.db'))
      db.exec("UPDATE picks SET digest='changed'")
      db.close()
      assert.throws(() => x.app.jobs.export(human, { run }), /MISMATCH/)
    },
  )
test('queue survives restart, cancellation releases a waiting job and parallel sessions overlap', async (t) => {
  const x = setup(t, false, 2)
  const first = x.run(human),
    second = x.run(),
    third = x.run()
  assert.equal(third.position, 1)
  await x.restart()
  const j = x.app.jobs
  assert.throws(() => j.invoke(agent, 'cancel', { run: first.run }), /FORBIDDEN/)
  assert.equal((j.invoke(agent, 'cancel', { run: third.run }) as { status: string }).status, 'cancelled')
  let max = 0,
    live = 0
  const launch = x.executor.launch.bind(x.executor)
  x.executor.launch = async (job) => {
    max = Math.max(++live, max)
    await new Promise((r) => setTimeout(r, 30))
    live--
    return launch(job)
  }
  await x.drain()
  assert.equal(max, 2)
  for (const r of [first, second]) assert.equal(x.app.engine.status(r.run).eligible, 2)
})
test('private client secret must remain 0600; server-local Agent handoff has no human fallback', async (t) => {
  const x = setup(t)
  assert.equal(credential(x.s), 'test-only')
  chmodSync(x.secretFile, 0o644)
  assert.throws(() => credential(x.s), /INVALID_CREDENTIAL/)
  x.cfg.agentHandoff = 'v1'
  delete x.cfg.eventServerSlug
  const auth = new Auth(x.cfg, 'test', async (input, init) => {
    if (String(input).endsWith('/token')) {
      assert.equal((init!.body as URLSearchParams).get('agent_handoff_verifier'), 'v'.repeat(43))
      return Response.json({ access_token: 'fake', scope: 'identity', expires_in: 300 })
    }
    return Response.json({
      ...agent,
      scope: 'identity',
      client_id: x.cfg.clientId,
      server_id: x.cfg.server,
    })
  })
  await assert.rejects(
    auth.callback(new URLSearchParams({ code: randomUUID() }), '', x.app.jobs),
    /LOGIN_REQUIRED/,
  )
  const r = await auth.complete({ code: randomUUID(), verifier: 'v'.repeat(43) }, x.app.jobs)
  assert.match(r.cookie, /^__Host-raft_app_admin_agent_session=.*SameSite=Strict/)
  await assert.rejects(auth.actor(r.cookie, 'human'))
  assert.deepEqual(await auth.actor(r.cookie, 'agent'), agent)
})
test('login, seven HTTP actions, gated website, completion event retry with one request and durable event id', async (t) => {
  const x = setup(t),
    { cfg } = x
  const calls: string[] = [],
    events: unknown[] = []
  const code = randomUUID(),
    request = randomUUID()
  let challenge = '',
    invalid = false,
    granted = false
  const mock: typeof fetch = async (url, init) => {
    assert.equal(init?.redirect, 'error')
    const path = String(url).slice((cfg.issuer + '/api/oauth/').length)
    calls.push(path)
    const auth = new Headers(init?.headers).get('authorization')
    const p = init?.body as URLSearchParams
    if (path === 'token') {
      if (p.get('requestId') === request) {
        assert.equal(p.get('grant_type'), 'urn:slock:grant-type:agent_request')
        assert.equal(p.get('resource'), 'urn:raft:server:' + cfg.server + ':agent-inbound')
        return Response.json({
          scope: 'agent:event:write',
          resource: p.get('resource'),
          access_token: 'event',
          expires_in: 60,
        })
      }
      const h = p.get('code') === 'human'
      if (h)
        assert.equal(createHash('sha256').update(p.get('code_verifier')!).digest('base64url'), challenge)
      else assert.equal(p.get('code'), code)
      return Response.json({
        scope: h ? 'openid profile' : 'identity',
        access_token: h ? 'human' : 'agent',
        expires_in: 1800,
      })
    }
    if (path === 'userinfo')
      return Response.json({
        ...(auth === 'Bearer human' ? human : agent),
        scope: auth === 'Bearer human' ? 'openid profile' : 'identity',
        server_id: invalid ? randomUUID() : cfg.server,
        client_id: cfg.clientId,
      })
    if (path === 'requests/agent') {
      assert.equal(JSON.parse(String(init?.body)).agentId, agent.sub)
      return Response.json({
        requestId: request,
        agent: { id: agent.sub, serverId: cfg.server },
        status: 'pending',
      })
    }
    if (path === 'agent-events') {
      assert.equal(auth, 'Bearer event')
      events.push(JSON.parse(String(init?.body)))
      return Response.json({}, { status: granted ? 200 : 503 })
    }
    throw Error('unexpected')
  }
  const j = x.app.jobs,
    auth = new Auth(cfg, 'fake', mock),
    server = http(cfg, auth, j)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.close()
    server.closeAllConnections()
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw Error()
  const url = 'http://127.0.0.1:' + address.port
  const get = (path: string, cookie = '') =>
    fetch(url + path, { headers: { cookie }, redirect: 'manual' })
  const post = (path: string, cookie: string, data: unknown, web = false) =>
    fetch(url + path, {
      method: 'POST',
      headers: {
        cookie,
        'Content-Type': 'application/json',
        ...(web ? { Origin: cfg.origin, 'X-Ratten': '1' } : {}),
      },
      body: JSON.stringify(data),
    })
  const cookie = (r: Response) => r.headers.get('set-cookie')!.split(';')[0]
  const manifest = await (await get('/.well-known/raft-agent-manifest.json')).json()
  assert.equal(manifest.actions.length, 7)
  assert.ok(
    manifest.actions
      .find((a: { name: string }) => a.name === 'preview')
      .input_schema.required.includes('repo'),
  )
  assert.equal(manifest.actions.filter((a: { effect: string }) => a.effect === 'read').length, 4)
  assert.equal((await get('/callback?code=human&state=bad')).status, 401)
  assert.equal((await post('/actions/list_pipelines', '', {})).status, 401)
  const login = await get('/login')
  const u = new URL(login.headers.get('location')!)
  challenge = u.searchParams.get('code_challenge')!
  const cb = '/callback?code=human&state=' + u.searchParams.get('state')
  const h = cookie(await get(cb, cookie(login)))
  assert.equal((await get(cb, cookie(login))).status, 401)
  const a = cookie(await get('/callback?code=' + code))
  assert.equal((await post('/actions/list_pipelines', h, {})).status, 401)
  assert.equal((await post('/web/history', a, {}, true)).status, 401)
  assert.equal((await post('/web/history', h, {})).status, 403)
  assert.deepEqual(await (await post('/web/inspect', h, {})).json(), {
    error: 'FORBIDDEN',
    code: 'FORBIDDEN',
  })
  const action = async (op: string, data: object) => {
    const res = await post('/actions/' + op, a, data)
    assert.equal(res.status, 200, op)
    return res.json()
  }
  assert.equal((await action('list_pipelines', {})).pipelines.length, 1)
  assert.equal((await action('describe_pipeline', { pipeline: 'race' })).selection, 'manual')
  assert.equal((await post('/actions/preview', a, { pipeline: 'race', task })).status, 400)
  assert.equal((await post('/web/preview', h, { ...body, repo: 'not-allowed' }, true)).status, 403)
  const p = await action('preview', body)
  assert.equal(p.repo, 'fixture')
  const { run } = await action('run', { preview: p.preview, expected: p.plan_sha256 })
  assert.equal((await action('status', { run })).mode, 'offline_simulation')
  await x.drain()
  assert.equal((await action('report', { run })).eligible, 2)
  assert.equal((await post('/actions/inspect', a, { run, candidate: 1 })).status, 400)
  assert.equal((await post('/web/inspect', h, { run, candidate: 1 }, true)).status, 200)
  assert.equal((await post('/actions/pick', a, { run, candidate: 1 })).status, 400)
  assert.equal((await post('/web/pick', h, { run, candidate: 1 }, true)).status, 200)
  assert.match(await (await post('/web/export', h, { run }, true)).text(), /answer.txt/)
  assert.equal((await action('cancel', { run })).outcome, 'complete')
  const notify = () => {
    j.pump((sub, id) => auth.notify(sub, id))
    return j.idle()
  }
  await notify()
  const db = new DatabaseSync(join(x.root, 'app.db'))
  db.exec('UPDATE previews SET retry=0')
  await notify()
  db.exec('UPDATE previews SET retry=0')
  granted = true
  await notify()
  await notify()
  db.close()
  assert.equal(calls.filter((p) => p === 'requests/agent').length, 1)
  assert.deepEqual(
    events,
    [0, 1].map(() => ({
      agentId: agent.sub,
      kind: 'event',
      summary: 'Ratten run ' + run + ' finished. Use report to view the results.',
      externalEventId: 'ratten-' + run,
      payload: { run },
    })),
  )
  invalid = true
  assert.notEqual((await post('/actions/report', a, { run })).status, 200)
})
test('service config accepts the hpv address and rejects addresses containing ports', (t) => {
  const { root, file, raw } = setup(t)
  writeFileSync(file, JSON.stringify({ ...raw, host: '10.13.21.5' }))
  const { cfg } = settings(file, root)
  assert.equal(cfg.host, '10.13.21.5')
  assert.equal(cfg.origin, raw.origin)
  writeFileSync(file, JSON.stringify({ ...raw, host: '10.13.21.5:9060' }))
  assert.throws(() => settings(file, root))
})
for (const host of [undefined, '127.0.0.2'])
  test('service binds ' + (host ?? 'default loopback') + ' and updates health', async (t) => {
    const { root, file, raw } = setup(t)
    writeFileSync(file, JSON.stringify({ ...raw, host }))
    const s = settings(file, root)
    const address = host ?? '127.0.0.1'
    assert.equal(s.cfg.host, address)
    const sock = createServer()
    sock.listen(0, address)
    await once(sock, 'listening')
    const addr = sock.address()
    if (!addr || typeof addr === 'string') throw Error()
    s.cfg.port = addr.port
    sock.close()
    await once(sock, 'close')
    const ac = new AbortController()
    const serving = serve(s, ac.signal, async () => {
      throw Error('NETWORK')
    })
    try {
      for (let i = 0; i < 100 && !healthy(s); i++) await delay(10)
      assert.ok(healthy(s))
      assert.ok(!healthy(s, Date.now() + 100000))
      const response = await fetch('http://' + address + ':' + s.cfg.port + '/')
      assert.match(await response.text(), /Sign in with Raft/)
    } finally {
      ac.abort()
      await serving
    }
    assert.ok(!healthy(s))
  })
test('denied browser, legacy and v1 identities allocate no session and leave an authorized session intact', async (t) => {
  const x = setup(t),
    { cfg } = x
  let actor = agent
  const auth = new Auth(cfg, 'test', async (url) =>
    Response.json(
      String(url).endsWith('/token')
        ? { access_token: 'fake', scope: 'identity openid', expires_in: 300 }
        : { ...actor, scope: 'identity openid', client_id: cfg.clientId, server_id: cfg.server },
    ),
  )
  const j = x.app.jobs
  const legacy = () => auth.callback(new URLSearchParams({ code: randomUUID() }), '', j)
  const prior = await legacy()
  const sessions = auth['sessions']
  assert.equal(sessions.size, 1)
  actor = { type: 'agent', sub: randomUUID() }
  await assert.rejects(legacy(), /FORBIDDEN/)
  cfg.agentHandoff = 'v1'
  await assert.rejects(auth.complete({ code: randomUUID(), verifier: 'v'.repeat(43) }, j), /FORBIDDEN/)
  actor = { type: 'human', sub: randomUUID() }
  const start = auth.begin()
  await assert.rejects(
    auth.callback(
      new URLSearchParams({ code: 'human', state: new URL(start.location).searchParams.get('state')! }),
      start.cookie,
      j,
    ),
    /FORBIDDEN/,
  )
  assert.equal(sessions.size, 1)
  actor = agent
  assert.deepEqual(await auth.actor(prior.cookie, 'agent'), agent)
})
test('owner can compare both verified changes, checks and blocked findings before choosing', async (t) => {
  const x = setup(t)
  const read = x.executor.read.bind(x.executor)
  let i = 0
  x.executor.read = async (r) => {
    const answer = await read(r)
    // Solo capacity dispatches both writers before the first reviewer.
    if (++i === 3)
      answer.text = JSON.stringify({
        verdict: 'reject',
        findings: [
          {
            severity: 'critical',
            reason: 'private <img> @test',
            reproduce: 'run example',
            path: 'answer.txt',
            line: 1,
          },
        ],
      })
    return answer
  }
  const { run } = x.run()
  await x.drain()
  await x.restart()
  const j = x.app.jobs
  const report = j.invoke(agent, 'report', { run })
  if (!('text' in report)) throw Error()
  const blocked = report.candidates.find((c) => c.reason === 'blocked')!
  assert.equal(blocked.issues, 1)
  assert.doesNotMatch(JSON.stringify(report), /private|reproduce|diff --git/)
  const request = { run, candidate: blocked.candidate }
  for (const actor of [agent, other]) assert.throws(() => j.inspect(actor, request), /FORBIDDEN/)
  for (const candidate of [1, 2]) {
    const d = j.inspect(human, { run, candidate })
    assert.equal(d.test.status, 'ok')
    assert.match(d.changes!.text, /answer.txt/)
    assert.deepEqual(d.changes!.files, ['answer.txt'])
    if (candidate === blocked.candidate) assert.equal(d.reviews[0].findings[0].reproduce, 'run example')
  }
  assert.throws(() => j.inspect(human, { ...request, path: 'file' }))
  assert.throws(() => j.export(human, { run }), /NO_SELECTION/)
  assert.throws(() => j.pick(human, request), /NOT_ELIGIBLE/)
  const valid = 3 - blocked.candidate
  assert.equal(j.pick(human, { run, candidate: valid }).selected, valid)
})

test('direct App discovers the same private socket as the arena without system accounts', async (t) => {
  const { root, file, raw } = setup(t)
  const cfg = arena.parse(yaml(readFileSync('examples/arena.yaml', 'utf8')))
  assert.deepEqual(
    cfg.seats.map((s) => s.cli),
    ['~/.local/bin/claude', '~/.local/bin/codex'],
  )
  assert.throws(() =>
    arena.parse({ ...cfg, seats: cfg.seats.map((s) => ({ ...s, cli: '~/../other' })) }),
  )
  writeFileSync(file, JSON.stringify({ ...raw, executor: { mode: 'direct', socket: '../x.sock' } }))
  assert.throws(() => settings(file, root))
  writeFileSync(file, JSON.stringify({ ...raw, executor: { mode: 'direct' } }))
  const s = settings(file, root)
  writeFileSync(
    join(root, 'examples/models.yaml'),
    JSON.stringify({ models: { alpha: cfg.actors[0], beta: cfg.actors[1] } }),
  )
  const profile = 'direct-' + 'a'.repeat(64)
  const server = await listen(socketPath(s.root, cfg.socket), async (c) => {
    const op = await c.receive()
    if ((op as { op?: string })?.op === 'hello')
      await c.send({ ok: true, value: { profile, capacity: 2, actors: cfg.actors } })
  })
  t.after(() => server.close())
  const remote = await execution(s)
  assert.ok('profile' in remote)
  assert.equal(remote.profile, profile)
})

test('server repository names are required, filtered per pipeline and bound to the preview', (t) => {
  const x = setup(t)
  const j = x.app.jobs
  const path = x.raw.repos.fixture
  x.cfg.repos.alias = path
  const list = j.invoke(agent, 'list_pipelines', {})
  if (!('pipelines' in list) || !list.pipelines) throw Error()
  assert.deepEqual(
    list.pipelines.map((p) => p.repos),
    [['fixture', 'alias']],
  )
  assert.ok(!JSON.stringify(list).includes(path))
  const solo = j.invoke(human, 'describe_pipeline', { pipeline: 'solo' })
  if (!('repos' in solo)) throw Error()
  assert.deepEqual(solo.repos, ['fixture'])
  for (const repo of [path, '../fixture', 'constructor', 'unknown', undefined]) {
    assert.throws(() => j.invoke(agent, 'preview', { ...body, repo }))
  }
  assert.throws(
    () => j.invoke(human, 'preview', { ...body, pipeline: 'solo', repo: 'alias' }),
    /FORBIDDEN/,
  )
  const stale = x.preview()
  git(path, ['commit', '--allow-empty', '-qm', 'advance base'])
  assert.throws(() => x.run(agent, stale), /PLAN_CHANGED/)
  const p = x.preview()
  const alias = j.invoke(agent, 'preview', { ...body, repo: 'alias' })
  if (!('preview' in alias)) throw Error()
  assert.notEqual(p.expected, alias.plan_sha256)
  assert.throws(() => j.invoke(agent, 'run', { ...p, repo: 'alias' }))
  x.cfg.repos.fixture = { path, base: 'main' }
  assert.throws(() => x.run(agent, p), /INVALID_PREVIEW/)
  x.cfg.repos.fixture = path
  x.cfg.pipelines.race.repos = ['alias']
  assert.throws(() => x.run(agent, p), /INVALID_PREVIEW/)
  delete x.cfg.pipelines.race.repos
  x.cfg.repos.fixture = x.root
  assert.throws(() => x.run(agent, p), /INVALID_PREVIEW/)
})

test('the selected repository and ref supply detached worktrees across restart', async (t) => {
  const x = setup(t)
  const { source } = fixture(t)
  git(source, ['checkout', '-qb', 'release'])
  writeFileSync(join(source, 'marker'), 'release')
  git(source, ['add', 'marker'])
  git(source, ['commit', '-qm', 'release'])
  const base = resolveBase(source, 'release')
  git(source, ['checkout', '-q', 'main'])
  x.cfg.repos.project = { path: source, base: 'release' }
  const p = x.app.jobs.invoke(agent, 'preview', { ...body, repo: 'project' })
  if (!('preview' in p)) throw Error()
  assert.equal(p.base, base)
  assert.equal(p.repo, 'project')
  assert.ok(!JSON.stringify(p).includes(source))
  await x.restart()
  const dirs = new Set<string>()
  const launch = x.executor.launch.bind(x.executor)
  x.executor.launch = async (job) => {
    if (job.role === 'write') {
      dirs.add(job.cwd)
      assert.equal(resolveBase(job.cwd, 'HEAD'), base)
      assert.equal(git(job.cwd, ['rev-parse', '--abbrev-ref', 'HEAD']).toString().trim(), 'HEAD')
      assert.equal(readFileSync(join(job.cwd, 'marker'), 'utf8'), 'release')
    }
    return launch(job)
  }
  const { run } = x.run(agent, { preview: p.preview, expected: p.plan_sha256 })
  await x.drain()
  assert.equal(x.app.engine.status(run).eligible, 2)
  assert.equal(dirs.size, 2)
  assert.equal(git(source, ['status', '--porcelain']).length, 0)
  await x.restart()
  assert.equal(x.app.jobs.history(human).runs[0].repo, 'project')
  const report = x.app.jobs.invoke(agent, 'report', { run })
  if (!('text' in report)) throw Error()
  assert.equal(report.repo, 'project')
  delete x.cfg.repos.project
  assert.throws(() => x.app.jobs.invoke(agent, 'status', { run }), /FORBIDDEN/)
  assert.deepEqual(x.app.jobs.history(human).runs, [])
})

test('legacy runs retain their exact binding and owner, never a default repository', async (t) => {
  const x = setup(t)
  const { run } = x.run()
  await x.drain()
  const db = new DatabaseSync(join(x.root, 'app.db'))
  const binding = sha(
    canonical({
      repo: x.raw.repos.fixture,
      config: x.config,
      workflow: 'race',
      base: 'HEAD',
      protectedPaths: [],
    }),
  )
  db.prepare('UPDATE previews SET binding=?, body=? WHERE run=?').run(binding, JSON.stringify(task), run)
  db.close()
  await x.restart()
  const j = x.app.jobs
  assert.equal(j.history(human).runs[0].title, task.title)
  assert.equal(j.history(human).runs[0].repo, 'fixture')
  assert.equal(j.history(other).runs.length, 0)
  assert.equal(j.pick(human, { run, candidate: 1 }).selected, 1)
  x.cfg.repos.alias = x.raw.repos.fixture
  assert.equal(j.history(human).runs.length, 0)
  delete x.cfg.repos.alias
  x.cfg.pipelines.race.protectedPaths.push('deploy')
  assert.throws(() => j.export(human, { run }), /FORBIDDEN/)
})

test('preflight checks every allowed repository and rejects invalid lists', (t) => {
  const x = setup(t)
  for (const repos of [[], ['missing'], ['fixture', 'fixture']]) {
    writeFileSync(
      x.file,
      JSON.stringify({ ...x.raw, pipelines: { race: { ...x.raw.pipelines.race, repos } } }),
    )
    assert.throws(() => settings(x.file, x.root))
  }
  writeFileSync(x.file, readFileSync('examples/service.yaml'))
  const sample = settings(x.file, x.root)
  assert.deepEqual(Object.keys(sample.cfg.repos), ['fixture'])
  writeFileSync(
    x.file,
    JSON.stringify({
      ...x.raw,
      repos: { fixture: x.raw.repos.fixture, broken: { path: x.raw.repos.fixture, base: 'not-a-ref' } },
    }),
  )
  x.cfg.repos = settings(x.file, x.root).cfg.repos
  assert.throws(() => preflight(x.s))
  x.cfg.pipelines.race.repos = ['fixture']
  assert.doesNotThrow(() => preflight(x.s))
})

test('repository commands come only from service settings and change the plan digest', (t) => {
  const x = setup(t)
  const j = x.app.jobs
  const path = x.raw.repos.fixture
  const check = { command: ['npm', 'run', 'check'], timeoutMs: 600000 }
  const configure = (test: unknown, setup?: unknown) => {
    writeFileSync(x.file, JSON.stringify({ ...x.raw, repos: { fixture: { path, test, setup } } }))
    x.cfg.repos = settings(x.file, x.root).cfg.repos
  }
  for (const invalid of [
    [],
    'npm test',
    { ...check, command: [] },
    { ...check, command: [''] },
    { ...check, command: ['npm', 'a\0b'] },
    { ...check, timeoutMs: 0 },
    { ...check, env: { EXTRA: 'bad' } },
    { command: ['test'] },
  ])
    assert.throws(() => configure(invalid))
  assert.throws(() => j.invoke(agent, 'preview', { ...body, test: check }))
  assert.throws(() => j.invoke(agent, 'preview', { ...body, task: { ...task, setup: check } }))
  const plain = x.preview()
  configure(undefined, check)
  assert.equal(x.preview().expected, plain.expected)
  configure(check)
  const p = j.invoke(agent, 'preview', body)
  if (!('preview' in p)) throw Error()
  assert.deepEqual(p.checks, { test: check })
  assert.notEqual(p.plan_sha256, plain.expected)
  configure({ ...check, timeoutMs: 123 })
  assert.throws(() => x.run(agent, { preview: p.preview, expected: p.plan_sha256 }), /PLAN_CHANGED/)
  configure(check, { ...check, command: ['npm', 'ci'] })
  assert.notEqual(x.preview().expected, p.plan_sha256)
})

test('one baseline and two frozen repository checks use clean disposable copies across restart', async (t) => {
  const x = setup(t)
  const path = x.raw.repos.fixture
  const log = join(x.root, 'copies')
  const setupScript = `
    const fs = require('node:fs')
    if (process.env.RATTEN_ENV_CANARY || fs.existsSync('.git')) process.exit(8)
    fs.appendFileSync(process.argv[1], process.cwd() + '\\n')
    fs.mkdirSync('node_modules')
    fs.mkdirSync('.venv/bin', { recursive: true })
    fs.symlinkSync(process.execPath, '.venv/bin/node')
    fs.writeFileSync('a', process.env.HOME)
  `
  const testScript = `
    const fs = require('node:fs')
    if (process.env.RATTEN_ENV_CANARY || process.env.HOME !== fs.readFileSync('a','utf8') ||
      !fs.existsSync('node_modules') || process.argv[1] !== '$HOME') process.exit(7)
    console.error('x'.repeat(10000) + (fs.existsSync('answer.txt') ? 'candidate' : 'baseline'))
  `
  x.cfg.repos.fixture = {
    path,
    setup: { command: [process.execPath, '-e', setupScript, log], timeoutMs: 5000 },
    test: { command: ['.venv/bin/node', '-e', testScript, '$HOME'], timeoutMs: 5000 },
  }
  process.env.RATTEN_ENV_CANARY = 'must stay private'
  t.after(() => {
    delete process.env.RATTEN_ENV_CANARY
  })
  const { run } = x.run()
  x.cfg.repos.fixture = path
  await x.restart()
  await x.drain()
  const copies = readFileSync(log, 'utf8').trim().split('\n')
  assert.equal(copies.length, 3)
  assert.equal(new Set(copies).size, 3)
  for (const dir of copies) assert.throws(() => readFileSync(join(dir, 'a')), /ENOENT/)
  assert.equal(readFileSync(join(path, 'a'), 'utf8'), 'original\n')
  for (const op of ['status', 'report'] as const) {
    const r = x.app.jobs.invoke(agent, op, { run })
    if (!('candidates' in r)) throw Error()
    assert.equal(r.eligible, 2)
    assert.equal(r.baseline?.status, 'passed')
    assert.match(r.baseline!.tail, /baseline/)
    for (const c of r.candidates) {
      assert.equal(c.repositoryTest?.status, 'passed')
      assert.equal(c.repositoryTest?.truncated, true)
      assert.ok(c.repositoryTest!.tail.length <= 2048)
      assert.match(c.repositoryTest!.tail, /candidate/)
    }
    if (op === 'report')
      assert.match((r as { text: string }).text, /Candidate 2 repository test passed.*candidate/)
  }
  x.app.jobs.pick(human, { run, candidate: 1 })
  assert.doesNotMatch(
    x.app.jobs.export(human, { run }).toString(),
    /\.venv|node_modules|diff --git a\/a /,
  )
})
