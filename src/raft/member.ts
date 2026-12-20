import { readFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { yaml } from '../config/index.ts'
import { Bridge } from './index.ts'
import type { RaftPort, RaceEngine } from './port.ts'

// R1 composition boundary. No process-global credentials and no network on import.
// Deployment supplies a transport and owns the engine's lifetime.
export function member(options: {
  state: string
  policyFile: string
  raft: RaftPort
  engine: RaceEngine
}) {
  mkdirSync(options.state, { recursive: true, mode: 0o700 })
  return new Bridge({
    file: join(options.state, 'inbox.db'),
    raft: options.raft,
    engine: options.engine,
    policy: () => yaml(readFileSync(options.policyFile, 'utf8')),
  })
}
