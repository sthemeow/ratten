import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { Engine } from '../src/engine/index.ts'
import { FakeExecutor } from '../src/executor/fake.ts'
import type { RepositoryChecks } from '../src/service/config.ts'
import { fixture } from './fixture.ts'

const command = (script: string, timeoutMs = 5000) => ({
  command: [process.execPath, '-e', script],
  timeoutMs,
})
function start(t: TestContext, checks: RepositoryChecks) {
  const { root, source } = fixture(t)
  const executor = new FakeExecutor()
  const engine = new Engine(root, executor)
  t.after(() => engine.close())
  const id = engine.start({
    principal: 'local',
    key: 'test',
    repo: source,
    config: 'examples',
    checks,
    request: {
      workflow: 'race',
      base: 'main',
      task: { title: 'Test', objective: 'Write answer.txt', acceptance: ['42'] },
    },
  })
  return { engine, executor, id }
}

test('an already failing baseline allows a fix and does not attribute failures to a candidate', async (t) => {
  const { engine, executor, id } = start(t, {
    test: command(
      "if (!require('fs').existsSync('fixed')) { console.log('known failure'); process.exit(29) }",
    ),
  })
  const launch = executor.launch.bind(executor)
  executor.launch = async (job) => {
    if (job.grant?.step === 'X.write') writeFileSync(join(job.cwd, 'fixed'), 'yes')
    return launch(job)
  }
  const r = await engine.run(id)
  assert.equal(r.baseline?.exitCode, 29)
  assert.equal(r.eligible, 1)
  assert.equal(r.candidates[0].repositoryTest?.status, 'passed')
  assert.equal(r.candidates[1].repositoryTest?.status, 'failed')
  assert.equal(r.candidates[1].reason, 'baseline_also_failed')
  assert.equal(r.candidates[1].status, 'manual_review')
  assert.match(engine.report(id), /Baseline repository test failed exit=29.*known failure/)
  assert.throws(() => engine.patch(id, 2), /NOT_ELIGIBLE/)
})

test('a newly failing test and a timeout both block selection, with distinct diagnostics', async (t) => {
  const { engine, executor, id } = start(t, {
    test: command(
      `
      const fs = require('fs')
      if (fs.existsSync('answer.txt')) {
        if (fs.existsSync('slow')) { console.log('started'); setInterval(() => {}, 1000) }
        else { console.error('failed'); process.exit(23) }
      }
    `,
      1200,
    ),
  })
  const launch = executor.launch.bind(executor)
  executor.launch = async (job) => {
    if (job.grant?.step === 'X.write') writeFileSync(join(job.cwd, 'slow'), 'yes')
    return launch(job)
  }
  const r = await engine.run(id)
  assert.equal(r.baseline?.status, 'passed')
  assert.equal(r.eligible, 0)
  const [slow, bad] = r.candidates
  assert.equal(slow.reason, 'repository_test_error')
  assert.equal(slow.repositoryTest?.reason, 'timeout')
  assert.match(slow.repositoryTest!.tail, /started/)
  assert.equal(bad.reason, 'repository_test_failed')
  assert.equal(bad.repositoryTest?.exitCode, 23)
  assert.match(bad.repositoryTest!.tail, /failed/)
})

test('failed setup and missing executables stop before dispatch', async (t) => {
  const missing = { command: ['./missing'], timeoutMs: 1000 }
  for (const checks of [{ setup: command('process.exit(9)'), test: missing }, { test: missing }]) {
    const { engine, executor, id } = start(t, checks)
    const r = await engine.run(id)
    assert.equal(executor.calls.length, 0)
    assert.equal(r.baseline?.phase, checks.setup ? 'setup' : 'test')
    assert.equal(r.baseline?.status, checks.setup ? 'failed' : 'error')
    if (!checks.setup) assert.equal(r.baseline?.reason, 'launch')
    assert.equal(r.candidates[0].reason, 'baseline_failed')
  }
})

for (const cancel of [false, true])
  test((cancel ? 'cancellation' : 'timeout') + ' stops the whole setup process group', async (t) => {
    const { root } = fixture(t)
    const marker = join(root, 'pid')
    const child = `require('fs').writeFileSync(${JSON.stringify(marker)}, String(process.pid)); setInterval(() => {}, 1000)`
    const { engine, id } = start(t, {
      setup: command(
        `require('child_process').spawn(process.execPath, ['-e', ${JSON.stringify(child)}], {stdio:'ignore'})`,
        cancel ? 10000 : 1200,
      ),
      test: command('process.exit(0)'),
    })
    const running = engine.run(id)
    if (cancel) {
      for (let i = 0; i < 250 && !existsSync(marker); i++) await delay(20)
      engine.cancel(id)
    }
    const r = await running
    if (cancel) assert.equal(r.status, 'cancelled')
    else assert.equal(r.baseline?.reason, 'timeout')
    const pid = readFileSync(marker, 'utf8')
    const alive = () => {
      try {
        return !readFileSync('/proc/' + pid + '/stat', 'utf8').includes(') Z ')
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') return false
        throw e
      }
    }
    for (let i = 0; i < 50 && alive(); i++) await delay(20)
    assert.equal(alive(), false)
  })
