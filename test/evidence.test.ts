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
import { parseStream, command } from '../src/direct/cli.ts'
import { seatPolicy } from '../src/config/index.ts'
test('quota diagnostics survive a noisy stdout and tool policy stays role specific', () => {
  for (const stdout of [
    'rate-limit',
    'warning\n{"type":"error","message":"billing_error"}',
    'credit balance is too low',
  ])
    assert.throws(() => parseStream('claude', { code: 1, stdout }), /NO_QUOTA/)
  const actor = { agent: 'claude', model: 'alpha', family: 'claude', effort: 'high' as const }
  assert.ok(command(actor, true).join(' ').includes('Bash'))
  assert.doesNotMatch(command(actor, false).join(' '), /Bash|Edit|Write/)
  const limited = seatPolicy.parse({ claudeWriter: ['Read'] })
  assert.ok(!command(actor, true, undefined, limited).includes('Bash'))
  assert.ok(command(actor, false).includes('plan'))
  assert.ok(command({ ...actor, agent: 'codex' }, false).includes('read-only'))
  assert.ok(command({ ...actor, agent: 'codex' }, true).includes('workspace-write'))
  assert.throws(() => seatPolicy.parse({ claudeWriter: ['other'] }))
})
