import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fixture } from './fixture.ts'
import { readEvidence } from '../src/direct/evidence.ts'
test('CLI records must match native thread, preserve switches and account for all turns', (t) => {
  const { root } = fixture(t)
  const id = {
    native: randomUUID(),
    session: randomUUID(),
    agent: 'codex',
    turns: 1,
    models: [],
    rerouted: undefined,
  }
  const dir = join(root, '.codex/sessions/2026/12/20')
  mkdirSync(dir, { recursive: true })
  const file = join(dir, 'rollout-now-' + id.native + '.jsonl')
  const write = (native: string) =>
    writeFileSync(
      file,
      [
        { type: 'session_meta', payload: { id: native } },
        { type: 'turn_context', payload: { model: 'beta' } },
      ]
        .map((x) => JSON.stringify(x))
        .join('\n'),
    )
  write(randomUUID())
  assert.equal(readEvidence(root, id), undefined)
  write(id.native)
  assert.equal(readEvidence(root, id)?.actual, 'beta')
  assert.equal(readEvidence(root, { ...id, turns: 2 }), undefined)
  const r = readEvidence(root, { ...id, rerouted: 'alternate' })
  assert.ok(r?.changed && r.actual === 'alternate')
  assert.equal(
    readEvidence(root, { ...id, agent: 'claude', models: ['alpha', 'other', 'alpha'] })?.changed,
    true,
  )
})
