import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../src/store/index.ts'
import { compile } from '../src/plan/index.ts'
import { DatabaseSync } from 'node:sqlite'
const input = {
  workflow: 'solo',
  base: 'main',
  task: { title: 'fixture', objective: 'test', acceptance: ['ok'] },
}
const make = () => compile('examples', input, 'repo', 'a'.repeat(40))
test('16 clients with one key, one lease, no implicit replay across restart', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'runs-'))
  const path = join(dir, 'db')
  let now = 0
  const connections = Array.from({ length: 16 }, () => new Store(path, () => now))
  t.after(() => {
    for (const c of connections) c.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const first = connections[0]
  const id = first.start('user', 'req', input, make)
  for (const c of connections)
    assert.equal(
      c.start('user', 'req', input, () => {
        throw Error('must not resolve ref twice')
      }),
      id,
    )
  assert.throws(() => first.start('user', 'req', { ...input, base: 'other' }, make), /CONFLICT/)
  assert.notEqual(first.start('user2', 'req', input, make), id)
  first.finish(first.claim(id)!.lease, 'ok', { code: 'ok' })
  const owners = connections.map((c) => c.claim(id)).filter((c) => !!c)
  assert.equal(owners.length, 1)
  const lease = owners[0].lease
  first.record(lease, 'send.intent', {})
  now = lease.until
  const next = connections[1].claim(id)!
  assert.equal(next.step.kind, 'report')
  assert.equal(first.get(id).rows[1].status, 'unknown')
  assert.equal(first.finish(lease, 'ok', { code: 'ok' }), false)
  assert.throws(() => first.record(lease, 'wait', {}), /STALE/)
  first.cancel(id)
  assert.equal(first.finish(next.lease, 'ok', { code: 'ok' }), false)
  assert.equal(first.claim(id), null)
  const db = new DatabaseSync(path)
  db.prepare('UPDATE run SET plan=? WHERE id=?').run('{}', id)
  db.close()
  assert.throws(() => first.get(id), /PLAN_CHANGED/)
})

import { Worker } from 'node:worker_threads'
test('16 concurrent deliveries and lease requests', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'contention-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'db')
  new Store(file).close()
  const built = make()
  const start = new SharedArrayBuffer(4)
  const gate = new Int32Array(start)
  let ready = 0
  const results = await Promise.all(
    Array.from(
      { length: 16 },
      () =>
        new Promise<{ id: string; leased: boolean }>((resolve, reject) => {
          const w = new Worker(new URL('./contender.ts', import.meta.url), {
            workerData: { file, built, start },
          })
          w.on('error', reject)
          w.on('message', (message) => {
            if (message !== 'ready') return resolve(message)
            if (++ready === 16) {
              Atomics.store(gate, 0, 1)
              Atomics.notify(gate, 0)
            }
          })
        }),
    ),
  )
  assert.equal(new Set(results.map((r) => r.id)).size, 1)
  assert.equal(results.filter((r) => r.leased).length, 1)
})

import { summary } from '../src/report/index.ts'
test('expiry with a live dispatch stays stop_pending until confirmed', (t) => {
  let now = 0
  const db = new Store(':memory:', () => now)
  t.after(() => db.close())
  const id = db.start('user', 'deadline', input, make)
  db.finish(db.claim(id)!.lease, 'ok', { code: 'ok' })
  const { lease, run } = db.claim(id)!
  db.record(lease, 'launch.intent', { role: 'write' })
  const current = () => summary(db.get(id))
  assert.equal(current().status, 'running')
  assert.equal(current().outcome, null)
  now = run.deadline
  assert.equal(db.claim(id), null)
  assert.equal(current().status, 'stop_pending')
  assert.equal(current().outcome, 'expired')
  assert.equal(current().unconfirmed_stops, 1)
  db.confirmStop(lease, 'session')
  assert.equal(current().status, 'expired')
  assert.equal(current().outcome, 'expired')
  assert.equal(current().unconfirmed_stops, 0)
})
test('store connection rejects orphaned receipts', (t) => {
  const store = new Store(':memory:')
  t.after(() => store.close())
  assert.throws(
    () =>
      store['db'].prepare("INSERT INTO receipt(epoch,operation,payload) VALUES(99,'launch','{}')").run(),
    /FOREIGN KEY/,
  )
})
