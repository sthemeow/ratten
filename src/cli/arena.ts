#!/usr/bin/env node
import { DatabaseSync } from 'node:sqlite'
import { lstatSync, unlinkSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { privateConfig } from '../service/config.ts'
import { arena, prepare } from '../orca/pool.ts'
import { uid, listen } from '../orca/ipc.ts'
import { home } from '../orca/sandbox.ts'
import { serveLane } from '../orca/protocol.ts'
import { sha } from '../plan/index.ts'

process.umask(0o077)
async function main() {
  const [action, file, ...extra] = process.argv.slice(2)
  if (!file || extra.length || !['check', 'start'].includes(action)) throw Error()
  const peer = uid('racer'),
    self = uid('orca-racer')
  if (process.getuid!() !== self || peer === self) throw Error()
  const cfg = arena.parse(privateConfig(file))
  const path = cfg.address.slice('unix://'.length)
  const dir = lstatSync('/srv/racer/ipc')
  if (
    !dir.isDirectory() ||
    dir.uid !== self ||
    !process.getgroups!().includes(dir.gid) ||
    (dir.mode & 0o7777) !== 0o2770
  )
    throw Error()
  // One arena owns all seat credentials, including during startup checks.
  const lock = new DatabaseSync(join(home(), 'arena.lock.db'))
  lock.exec('BEGIN EXCLUSIVE')
  const ledger = new DatabaseSync(join(home(), 'operations.db'))
  ledger.exec('PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS launched(id TEXT PRIMARY KEY)')
  const { pool, report, per } = await prepare(cfg, (key) =>
    ledger.prepare('INSERT INTO launched VALUES(?)').run(sha(key)),
  )
  console.log(
    JSON.stringify({ version: '1.4.316', capacity: pool.info.capacity, perSeatMiB: per, report }),
  )
  if (action === 'check') {
    ledger.close()
    lock.close()
    return
  }
  if (existsSync(path)) {
    const old = lstatSync(path)
    if (!old.isSocket() || old.uid !== self) throw Error()
    unlinkSync(path)
  }
  const server = await listen(path, peer, (c, s) => serveLane(pool, c, s))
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
    'BAD_CONFIG',
    'VERSION_MISMATCH',
    'WORKER_FAILED',
    'NO_QUOTA',
    'LOGIN_REQUIRED',
    'UNTRUSTED_BINARY',
    'MEMORY_UNKNOWN',
    'MEMORY_LOW',
    'MISSING_AGENT',
    'UNKNOWN_MODEL',
    'STOP_UNKNOWN',
  ]
  console.error(e instanceof Error && errors.includes(e.message) ? e.message : 'ARENA_UNAVAILABLE')
  process.exitCode = 1
})
