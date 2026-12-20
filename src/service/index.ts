import {
  existsSync,
  mkdirSync,
  realpathSync,
  statSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { Engine } from '../engine/index.ts'
import { Remote } from '../direct/client.ts'
import { uid } from '../direct/ipc.ts'
import { catalog, yaml } from '../config/index.ts'
import { FakeExecutor } from '../executor/fake.ts'
import { Bridge } from '../raft/index.ts'
import { SdkRaft } from '../raft/sdk.ts'
import type { RaftPort } from '../raft/port.ts'
import { credential, type Settings } from './config.ts'
import { HostQueue } from './queue.ts'

function privateDir(dir: string) {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const st = statSync(dir)
  if (realpathSync(dir) !== dir || st.uid !== process.getuid!() || (st.mode & 0o077) !== 0)
    throw Error('PRIVATE_STATE_REQUIRED')
}
function heartbeat(state: string, status: string) {
  const file = join(state, 'health.json')
  const tmp = file + '.' + randomUUID()
  writeFileSync(tmp, JSON.stringify({ pid: process.pid, at: Date.now(), status }), {
    mode: 0o600,
    flag: 'wx',
  })
  renameSync(tmp, file)
}
export function healthy({ state }: Settings, now = Date.now()) {
  try {
    const { pid, at, status } = JSON.parse(readFileSync(join(state, 'health.json'), 'utf8'))
    if (
      !Number.isSafeInteger(pid) ||
      pid <= 0 ||
      !Number.isSafeInteger(at) ||
      at > now ||
      now - at > 90000 ||
      status !== 'ok'
    )
      return false
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

export function preflight(s: Settings) {
  return credential(s)
}
export async function execution(s: Settings) {
  if (s.cfg.executor.mode === 'simulation') return new FakeExecutor()
  const peer = uid('orca-racer')
  if (process.getuid!() !== uid('racer') || process.getuid!() === peer) throw Error('WRONG_USER')
  const remote = await Remote.open(s.cfg.executor.address.slice('unix://'.length), peer)
  const repos = Object.values(s.who.repositories)
  if (!repos.length || !s.who.rooms.length) throw Error('BAD_CONFIG')
  for (const repo of repos) {
    const { models } = catalog.parse(yaml(readFileSync(join(repo.config, 'models.yaml'), 'utf8')))
    if (!Object.keys(models).length || Object.values(models).some((m) => !remote.accepts(m)))
      throw Error('MODEL_UNAVAILABLE')
  }
  return remote
}
export async function serve(s: Settings, signal: AbortSignal, transport?: RaftPort) {
  const token = preflight(s)
  const { root, state, owner, limits, policy } = s
  privateDir(root)
  privateDir(state)
  const executor = await execution(s)
  const sessions =
    executor instanceof Remote ? Math.min(limits.sessions, executor.capacity) : limits.sessions
  const admission = new HostQueue(root, owner, { ...limits, sessions })
  let engine: Engine | undefined, bridge: Bridge | undefined
  try {
    // Never replay simulation inbox or outbox rows through a real executor.
    const marker = join(state, 'executor-mode')
    const mode = s.cfg.executor.mode
    const prior = existsSync(marker) ? readFileSync(marker, 'utf8') : 'simulation'
    if (prior !== mode && existsSync(join(state, 'inbox.db'))) {
      const journal = new DatabaseSync(join(state, 'inbox.db'), { readOnly: true })
      try {
        for (const table of ['commands', 'races', 'outbox'])
          if (journal.prepare('SELECT 1 FROM ' + table + ' WHERE done=0').get())
            throw Error('MODE_CHANGED')
        if (admission.occupied().length) throw Error('MODE_CHANGED')
      } finally {
        journal.close()
      }
    }
    if (!existsSync(marker) || prior !== mode) {
      const temp = marker + '.' + randomUUID()
      writeFileSync(temp, mode, { flag: 'wx', mode: 0o600 })
      renameSync(temp, marker)
    }
    heartbeat(state, 'starting')
    const raft = transport ?? new SdkRaft({ serverUrl: s.cfg.origin, credential: token })
    engine = new Engine(state, executor)
    bridge = new Bridge({
      file: join(state, 'inbox.db'),
      admission,
      engine,
      raft,
      policy,
      health: (status) => heartbeat(state, status),
      simulation: s.cfg.executor.mode === 'simulation',
    })
    await bridge.serve(signal)
    if (!signal.aborted) throw Error('STREAM_CLOSED')
  } finally {
    try {
      heartbeat(state, signal.aborted ? 'stopped' : 'error')
    } finally {
      try {
        bridge?.close()
        engine?.close()
      } finally {
        admission.close()
      }
    }
  }
}
