import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, cpSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { Engine, preview } from '../src/engine/index.ts'
import { FakeExecutor, type Fault } from '../src/executor/fake.ts'
import { validateWait, type Wait } from '../src/executor/index.ts'
import { git } from '../src/seal/index.ts'
import { fixture } from './fixture.ts'
import { review } from '../src/review/index.ts'

function setup(t: TestContext, faults: Record<string, Fault> = {}, wf = 'race') {
  const { source, root } = fixture(t)
  const state = join(root, 'state')
  const fake = new FakeExecutor(faults)
  const engine = new Engine(state, fake)
  const input = {
    principal: 'local',
    key: 'abc',
    config: 'examples',
    repo: source,
    request: {
      workflow: wf,
      base: 'HEAD',
      task: { title: '@secret', objective: '#private', acceptance: ['@other'] },
    },
  }
  const id = engine.start(input)
  return { source, state, engine, input, fake, id, root }
}

test('two independent implementations, recover at a completed boundary, no re-dispatch, export verified tree', async (t) => {
  const { source, state, engine, input, fake, id, root } = setup(t)
  assert.equal(await engine.tick(id), 1)
  assert.equal(await engine.tick(id), 2)
  engine.close()
  git(source, ['commit', '--allow-empty', '-qm', 'base moved'])
  const restarted = new Engine(state, fake)
  assert.equal(restarted.start(input), id)
  assert.notEqual(preview(input).plan_sha256, restarted.store.get(id).plan_sha256)
  const r = await restarted.run(id)
  assert.equal(r.eligible, 2)
  assert.equal(fake.calls.filter((c) => c.op === 'launch').length, 4)
  assert.equal((await restarted.run(id)).eligible, 2)
  assert.equal(fake.calls.filter((c) => c.op === 'launch').length, 4)
  assert.doesNotMatch(restarted.report(id), /@|#|secret|private/)
  const out = join(root, 'export.patch')
  restarted.export(id, 1, out)
  const snap = restarted.store.get(id).rows.find((r) => r.id === 'X.seal')!.result
  git(source, ['apply', '--index', '--binary', '-'], readFileSync(out))
  assert.equal(git(source, ['write-tree']).toString().trim(), snap.tree)
  writeFileSync(join(state, id, snap.patch + '.patch'), 'bad')
  assert.throws(() => restarted.export(id, 1, out + '2'), /snapshot_invalid/)
  restarted.close()
})
test('independent branch failures preserve report structure', async (t) => {
  for (const faults of [
    { 'write:alpha-1': 'timeout' },
    { 'write:alpha-1': 'timeout', 'review:alpha-1': 'malformed' },
  ] as Record<string, Fault>[]) {
    const { engine, id, fake } = setup(t, faults)
    const s = await engine.run(id)
    assert.equal(s.eligible, Object.keys(faults).length === 1 ? 1 : 0)
    assert.equal(s.candidates[0].reason, 'timeout')
    assert.equal(s.candidates[1].reason, s.eligible ? 'ok' : 'review_invalid')
    assert.equal(
      fake.calls.filter((x) => x.role === 'review' && x.op === 'send').length,
      s.eligible ? 1 : 2,
    )
    assert.ok(engine.store.get(id).rows.every((r) => !['active', 'pending'].includes(r.status)))
    assert.equal(engine.report(id).split('\n').length, 3)
    assert.doesNotMatch(engine.report(id), /@|#|untrusted/)
    engine.close()
  }
})
test('failure injection with solo workflow', async (t) => {
  const cases: { [key: string]: string } = {
    lost: 'receipt_lost',
    cancel: 'cancelled',
    failure: 'model_failure',
    shared: 'unproven',
    wrong_session: 'unbound',
    wrong_model: 'model_mismatch',
    terminal: 'not_structured',
    no_change: 'no_change',
    bad_test: 'verification_failed',
    repair: 'ok',
    wait_once: 'ok',
    blocking: 'blocked',
  }
  for (const [fault, expected] of Object.entries(cases)) {
    const rev = fault === 'blocking' || fault === 'repair'
    const { engine, id, fake } = setup(
      t,
      { [rev ? 'review:beta-1' : 'write:alpha-1']: fault as Fault },
      'solo',
    )
    const result = await engine.run(id)
    assert.equal(result.candidates[0].reason, expected, fault)
    assert.equal(result.eligible, expected === 'ok' ? 1 : 0)
    if (fault === 'lost' || fault === 'wait_once')
      assert.equal(fake.calls.filter((c) => c.op === 'send' && c.role === 'write').length, 1)
    assert.doesNotMatch(engine.report(id), /@|#|untrusted/)
    engine.close()
  }
})
test('late verification for a different tree cannot pass report', async (t) => {
  const { engine, id, state } = setup(t, {}, 'solo')
  for (let i = 0; i < 5; i++) await engine.tick(id)
  const db = new DatabaseSync(join(state, 'ratten.db'))
  db.prepare("UPDATE step SET result=json_set(result,'$.tree','other') WHERE id='X.test'").run()
  db.close()
  assert.equal((await engine.run(id)).candidates[0].reason, 'mismatch')
  assert.throws(() => engine.export(id, 1, 'unused.patch'), /NOT_ELIGIBLE/)
  engine.close()
})
test('cancel leaves no new jobs', async (t) => {
  const { engine, id, fake } = setup(t)
  await engine.tick(id)
  const active = engine.tick(id)
  engine.cancel(id)
  await active
  assert.equal((await engine.run(id)).eligible, 0)
  assert.equal(fake.calls.filter((c) => c.op === 'send').length, 0)
  engine.close()
})
test('frozen scripts survive deletion of config and parallel review has separate input', async (t) => {
  const cfg = mkdtempSync(join(tmpdir(), 'workflow-'))
  t.after(() => rmSync(cfg, { recursive: true, force: true }))
  cpSync('examples', cfg, { recursive: true })
  const path = join(cfg, 'workflows/race.yaml')
  writeFileSync(path, readFileSync(path, 'utf8').replace('review: [test]', 'review: [seal]'))
  const { engine, input } = setup(t)
  const id = engine.start({ ...input, config: cfg, key: 'parallel' })
  rmSync(cfg, { recursive: true })
  assert.equal((await engine.run(id)).eligible, 2)
  engine.close()
})
test('wait verdict and review structure both fail closed', () => {
  const r = { request: 'q', session: 's' }
  const done: Wait = { ...r, status: 'done', turn: 'own', outcome: 'success' }
  for (const w of [
    { turn: 'shared' },
    { outcome: 'failure' },
    { request: 'other' },
    { status: 'refused' },
    { status: 'timed_out', blockedOn: 'question' },
    { status: 'fenced' },
    { status: 'unproven' },
    { session: undefined },
    { turn: undefined },
  ]) {
    assert.throws(() => validateWait(r, { ...done, ...w } as Wait))
  }
  assert.equal(review('{"verdict":"pass","findings":[],"message":"hello"}', 'major'), null)
  assert.equal(review('{}', 'critical'), null)
})

test('late stop may resolve a cancellation but never make a candidate eligible', async (t) => {
  const { engine, id, fake } = setup(t, {}, 'solo')
  await engine.tick(id)
  const running = engine.tick(id)
  assert.equal(engine.cancel(id).status, 'stop_pending')
  assert.equal(engine.status(id).outcome, 'cancelled')
  await running
  assert.equal(engine.status(id).status, 'cancelled')
  assert.equal(engine.status(id).unconfirmed_stops, 0)
  assert.equal(engine.status(id).eligible, 0)
  assert.equal(fake.calls.length, 1)
  engine.close()
})
test('same bytes cannot substitute evidence from a different lane, model or attempt', async (t) => {
  const { engine, id, state } = setup(t)
  assert.equal((await engine.run(id)).eligible, 2)
  const db = new DatabaseSync(join(state, 'ratten.db'))
  const old = db.prepare("SELECT result FROM step WHERE id='X.review.0'").get()!.result as string
  for (const [field, value] of Object.entries({
    run: 'other',
    plan: 'other',
    step: 'Y.review.0',
    epoch: 999,
    model: 'alpha-1',
  })) {
    const result = JSON.parse(old)
    result.binding[field] = value
    db.prepare("UPDATE step SET result=? WHERE id='X.review.0'").run(JSON.stringify(result))
    assert.equal(engine.status(id).eligible, 1, field)
    assert.throws(() => engine.export(id, 1, join(state, 'invalid')), /mismatch/)
  }
  db.close()
  engine.close()
})

test('opposite completion orders give the same logical report for both success and double failure', async (t) => {
  for (const faults of [{}, { 'write:alpha-1': 'timeout', 'review:alpha-1': 'malformed' }] as Record<
    string,
    Fault
  >[]) {
    const outputs = []
    for (const slow of ['alpha-1', 'beta-1']) {
      const { engine, id, fake } = setup(t, faults)
      const send = fake.send.bind(fake)
      const wait = fake.wait.bind(fake)
      const models = new Map<string, string>()
      const order: string[] = []
      let release!: () => void
      const fastDone = new Promise<void>((r) => {
        release = r
      })
      fake.send = async (handle, ...args) => {
        models.set(handle.session, handle.model)
        return send(handle, ...args)
      }
      fake.wait = async (receipt, signal) => {
        const model = models.get(receipt.session)!
        if (model === slow) await fastDone
        else release()
        order.push(model)
        return wait(receipt, signal)
      }
      const result = await engine.run(id)
      assert.notEqual(order[0], slow)
      assert.equal(order[1], slow)
      outputs.push({
        candidates: result.candidates,
        steps: engine.store.get(id).rows.map((r) => [r.id, r.status, r.result.code]),
      })
      engine.close()
    }
    assert.deepEqual(outputs[0], outputs[1])
  }
})
test('simulated Raft duplicate delivery and failed stop across engine restart', async (t) => {
  const { engine, input, state, id, fake } = setup(t, {}, 'solo')
  const deliver = (sender: string, messageId: string, request: unknown) =>
    engine.start({ ...input, principal: sender, key: messageId, request })
  assert.equal(deliver('local', 'abc', input.request), id)
  assert.throws(() => deliver('local', 'abc', { ...input.request, base: 'main' }), /CONFLICT/)
  fake.stop = async () => {
    throw Error('@other #secret')
  }
  const result = await engine.run(id)
  assert.equal(result.unconfirmed_stops, 1)
  assert.equal(result.candidates[0].reason, 'stop_unknown')
  assert.equal(result.eligible, 0)
  engine.close()
  const next = new FakeExecutor()
  const restarted = new Engine(state, next)
  assert.deepEqual(await restarted.run(id), result)
  assert.equal(next.calls.length, 0)
  assert.doesNotMatch(restarted.report(id), /@|#|secret/)
  restarted.close()
})

test('duplicate verdicts and contradictory critical findings cannot pass', () => {
  assert.equal(review('{"verdict":"reject","verdict":"pass","findings":[]}', 'major'), null)
  const finding = { path: 'file', severity: 'major', line: 1, reason: 'broken', reproduce: 'demo' }
  const answer = JSON.stringify({ verdict: 'pass', findings: [finding] })
  assert.equal(review(answer, 'major')?.passed, false)
  assert.equal(review(answer, 'critical')?.passed, true)
  assert.equal(review(answer.replace('major', 'critical'), 'critical')?.passed, false)
})

test('one shared baseline control prevents dispatch when the requested fix already passes', async (t) => {
  const { engine, source, input, fake } = setup(t)
  writeFileSync(join(source, 'answer.txt'), '42\n')
  git(source, ['add', 'answer.txt'])
  git(source, ['commit', '-qm', 'already fixed'])
  const id = engine.start({ ...input, key: 'new' })
  const result = await engine.run(id)
  assert.equal(result.status, 'complete')
  assert.deepEqual(
    result.candidates.map((c) => c.reason),
    ['baseline_failed', 'baseline_failed'],
  )
  assert.equal(fake.calls.length, 0)
  engine.close()
})

test('completed race keeps the other candidate eligible while one stop is unconfirmed', async (t) => {
  const { engine, id, fake, root } = setup(t)
  const stop = fake.stop.bind(fake)
  let missed = ''
  const record = engine.store.record.bind(engine.store)
  let missingLease: import('../src/store/index.ts').Lease | undefined
  engine.store.record = (lease, op, payload) => {
    if (op === 'launch' && lease.step === 'X.write') missingLease = lease
    record(lease, op, payload)
  }
  fake.stop = async (handle) => {
    if (handle.model === 'alpha-1' && !missed) {
      missed = handle.session
      throw Error('missing stop')
    }
    return stop(handle)
  }
  const pending = await engine.run(id)
  assert.equal(pending.status, 'stop_pending')
  assert.equal(pending.outcome, 'complete')
  assert.equal(pending.eligible, 1)
  assert.equal(pending.candidates[1].status, 'eligible')
  assert.match(engine.report(id), /stop_pending outcome=complete/)
  engine.export(id, 2, join(root, 'winner.patch'))
  assert.ok(missingLease)
  engine.store.confirmStop(missingLease, missed)
  const confirmed = engine.status(id)
  assert.equal(confirmed.status, 'complete')
  assert.equal(confirmed.outcome, 'complete')
  assert.deepEqual(confirmed.candidates, pending.candidates)
  engine.close()
})
test('protected changes, deletions and custom paths go to a human and cannot be selected', async (t) => {
  const { engine, input, source, state, fake } = setup(t, {}, 'solo')
  for (const path of ['.github/workflows/check.yml', 'scripts/acceptance.sh', 'checks/rule.ts']) {
    const id = engine.start({ ...input, key: path, protectedPaths: ['checks'] })
    await engine.tick(id)
    await engine.tick(id)
    const dir = join(state, id, 'writer-X')
    const file = join(dir, path)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, 'test')
    const result = await engine.run(id)
    assert.equal(result.candidates[0].status, 'manual_review')
    assert.throws(() => engine.patch(id, 1), /NOT_ELIGIBLE/)
  }
  const toDelete = join(source, 'test', 'must.ts')
  mkdirSync(dirname(toDelete))
  writeFileSync(toDelete, 'check')
  git(source, ['add', '.'])
  git(source, ['commit', '-qm', 'checks'])
  const id = engine.start({ ...input, key: 'deleted' })
  await engine.tick(id)
  await engine.tick(id)
  rmSync(join(state, id, 'writer-X/test/must.ts'))
  assert.equal((await engine.run(id)).candidates[0].reason, 'protected_path')
  assert.ok(fake.calls.every((call) => call.role === 'write'))
  engine.close()
})
