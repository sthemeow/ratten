#!/usr/bin/env node
import { DatabaseSync } from 'node:sqlite'
import { lstatSync, unlinkSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { privateConfig } from '../service/config.ts'
import { arena, prepare } from '../direct/pool.ts'
import { socketPath, listen } from '../direct/ipc.ts'
import { home } from '../direct/local.ts'
import { serveLane } from '../direct/protocol.ts'
import { sha } from '../plan/index.ts'

process.umask(0o077)
async function main() {
  const [action, file, ...extra] = process.argv.slice(2)
  if (!file || !['check', 'start'].includes(action)) throw Error()
  if (action === 'check' && (extra.length !== 1 || extra[0] !== '--online'))
    throw Error('ONLINE_FLAG_REQUIRED')
  if (action === 'start' && extra.length) throw Error()
  const cfg = arena.parse(privateConfig(file))
  const root = join(home(), '.local/state/ratten')
  const path = socketPath(root, cfg.socket)
  // Only one local arena (or online probe) runs at a time.
  const lock = new DatabaseSync(join(root, 'arena.lock.db'))
  lock.exec('BEGIN EXCLUSIVE')
  const ledger = new DatabaseSync(join(root, 'operations.db'))
  ledger.exec('PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS launched(id TEXT PRIMARY KEY)')
  if (action === 'check') console.error('ONLINE_LOGIN_CHECK_ONE_REQUEST_PER_SEAT')
  const { pool, report, per } = await prepare(
    cfg,
    (key) => ledger.prepare('INSERT INTO launched VALUES(?)').run(sha(key)),
    undefined,
    undefined,
    action === 'check',
  )
  console.log(JSON.stringify({ mode: 'direct', capacity: pool.info.capacity, perSeatMiB: per, report }))
  if (action === 'check') {
    ledger.close()
    lock.close()
    return
  }
  if (existsSync(path)) {
    const old = lstatSync(path)
    if (!old.isSocket() || old.uid !== process.getuid!()) throw Error()
    unlinkSync(path)
  }
  const server = await listen(path, (c, s) => serveLane(pool, c, s))
  const stop = () =>
    server.close(() => {
      ledger.close()
      lock.close()
    })
  process.once('SIGTERM', stop)
  process.once('SIGINT', stop)
}
main().catch((e) => {
  const errors = [
    'ONLINE_FLAG_REQUIRED',
    'BAD_CONFIG',
    'PRIVATE_STATE_REQUIRED',
    'SOCKET_PATH_TOO_LONG',
    'PROBE_FAILED',
    'PROBE_TIMEOUT',
    'PROBE_MODEL_MISMATCH',
    'PREFLIGHT_FAILED',
    'WORKER_FAILED',
    'NO_QUOTA',
    'MEMORY_UNKNOWN',
    'MEMORY_LOW',
    'MISSING_AGENT',
    'UNKNOWN_MODEL',
    'STOP_UNKNOWN',
  ]
  console.error(e instanceof Error && errors.includes(e.message) ? e.message : 'ARENA_UNAVAILABLE')
  process.exitCode = 1
})
