import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { readFileSync } from 'node:fs'
import { fixture } from './fixture.ts'
import { Engine } from '../src/engine/index.ts'
import { FakeOrca } from '../src/executor/fake.ts'

test('CLI preview, pin, run, resume, status, report, export and cancel across processes', (t) => {
  const { source, root } = fixture(t)
  const state = join(root, 'state')
  const cli = (...args: string[]) =>
    execFileSync(process.execPath, ['src/cli/main.ts', ...args, '--state', state], {
      encoding: 'utf8',
      stdio: 'pipe',
    })
  const input = ['--repo', source, '--request', 'examples/request.yaml']
  const { plan, plan_sha256 } = JSON.parse(cli('plan', ...input))
  const run = ['run', ...input, '--key', 'repeat', '--expected']
  for (const value of ['wrong', '']) assert.throws(() => cli(...run, value), /PLAN_CHANGED/)
  const first = JSON.parse(cli(...run, plan_sha256))
  assert.equal(first.eligible, 2)
  const id = ['--id', first.run_id]
  assert.deepEqual(JSON.parse(cli(...run, plan_sha256)), first)
  for (const cmd of ['run', 'status']) assert.deepEqual(JSON.parse(cli(cmd, ...id)), first)
  assert.match(cli('report', ...id), /simulated.*eligible=2/)
  const out = join(root, 'result.patch')
  const args = ['export', ...id, '--candidate', '2', '--out', out]
  cli(...args)
  assert.match(readFileSync(out, 'utf8'), /answer.txt/)
  assert.throws(() => cli(...args))
  const engine = new Engine(state, new FakeOrca())
  const pending = engine.start({
    principal: 'local',
    key: 'pending',
    config: 'examples',
    repo: source,
    request: plan.request,
  })
  engine.close()
  assert.equal(JSON.parse(cli('cancel', '--id', pending)).status, 'cancelled')
  assert.equal(JSON.parse(cli('run', '--id', pending)).eligible, 0)
})
