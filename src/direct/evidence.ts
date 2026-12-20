import { lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { evidence, modelId, type Evidence } from '../executor/evidence.ts'
import type { Direct } from './cli.ts'
type Identity = ReturnType<Direct['identity']>
function rollout(home: string, native: string) {
  const root = join(home, '.codex', 'sessions')
  if (realpathSync(root) !== root) return []
  const files: string[] = []
  let budget = 20000
  function visit(dir: string, depth: number) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (--budget < 0) throw Error('SCAN_LIMIT')
      const file = join(dir, entry.name)
      if (entry.isDirectory() && depth < 5) visit(file, depth + 1)
      else if (
        entry.isFile() &&
        entry.name.startsWith('rollout-') &&
        entry.name.endsWith('-' + native + '.jsonl')
      )
        files.push(file)
    }
  }
  visit(root, 0)
  if (files.length !== 1 || lstatSync(files[0]).size > 64 * 1024 * 1024) return []
  let meta = false
  const models: string[] = []
  for (const line of readFileSync(files[0], 'utf8').split('\n')) {
    if (!line.trim()) continue
    const r = JSON.parse(line)
    if (r.type === 'session_meta') {
      if (meta || r.payload.id !== native) return []
      meta = true
    }
    if (r.type === 'turn_context') {
      if (!meta) return []
      models.push(modelId.parse(r.payload.model))
    }
  }
  return models
}
export function readEvidence(home: string, i: Identity): Evidence | undefined {
  const { session, native, agent, turns, rerouted } = i
  if (!native || !turns) return
  try {
    const claude = agent === 'claude'
    const models = claude ? i.models : rollout(home, native)
    if (models.length < turns) return
    return evidence.parse({
      session,
      native,
      observations: models.length,
      actual: rerouted ?? models.at(-1),
      changed: !!rerouted || new Set(models).size > 1,
      source: claude ? 'message.model' : rerouted ? 'model/rerouted' : 'turn_context.model',
    })
  } catch {
    return
  }
}
