import { mkdirSync, realpathSync, statSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { Engine } from '../engine/index.ts'
import { FakeOrca } from '../executor/fake.ts'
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
  if (s.cfg.executor.mode !== 'simulation') throw Error('ORCA_ADAPTER_UNAVAILABLE')
  return credential(s)
}
export async function serve(s: Settings, signal: AbortSignal, transport?: RaftPort) {
  const token = preflight(s)
  const { root, state, owner, limits, policy } = s
  privateDir(root)
  privateDir(state)
  const admission = new HostQueue(root, owner, limits)
  let engine: Engine | undefined, bridge: Bridge | undefined
  try {
    heartbeat(state, 'starting')
    const raft = transport ?? new SdkRaft({ serverUrl: s.cfg.origin, credential: token })
    engine = new Engine(state, new FakeOrca())
    bridge = new Bridge({
      file: join(state, 'inbox.db'),
      admission,
      engine,
      raft,
      policy,
      health: (status) => heartbeat(state, status),
      simulation: true,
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
