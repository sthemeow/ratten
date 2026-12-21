import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fixture } from './fixture.ts'
import { HostQueue } from '../src/service/queue.ts'
test('identity lock is exclusive across OS processes and released on close', (t) => {
  const { root: home } = fixture(t)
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
import { waitForRunner } from '../src/service/index.ts'
test('delayed arena startup retries absent sockets but does not conceal configuration errors', async () => {
  let tries = 0
  const ac = new AbortController()
  assert.equal(
    await waitForRunner(
      async () => {
        if (++tries < 3)
          throw Object.assign(Error('socket'), { code: tries === 1 ? 'ENOENT' : 'ECONNREFUSED' })
        return 'ready'
      },
      ac.signal,
      1,
    ),
    'ready',
  )
  await assert.rejects(
    waitForRunner(
      async () => {
        throw Error('PRIVATE_STATE_REQUIRED')
      },
      ac.signal,
      1,
    ),
    /PRIVATE_STATE_REQUIRED/,
  )
  ac.abort()
  await assert.rejects(
    waitForRunner(async () => 1, ac.signal, 1),
    /abort/i,
  )
})
